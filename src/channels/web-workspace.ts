/**
 * Workspace file access for the web channel — the operator's view of an agent
 * group's own directory (`groups/<folder>/`, mounted in the container at
 * `/workspace/agent`).
 *
 * An agent's behavior lives in files, not in the database: standing
 * instructions in `instructions.prepend.md`, durable facts in `memory/`, plus
 * whatever the agent has accumulated in its working directories. The owner is
 * expected to read and edit those — that is what "customize your agent" means
 * — and until now the only ways were a shell on the host or asking the agent
 * to edit itself in chat. This module is the third: a small file API, scoped
 * to one group's directory, that a UI can build a tree and an editor on.
 *
 * WHAT THE OPERATOR MAY WRITE IS EXACTLY WHAT THE AGENT MAY WRITE. The
 * container mounts the group directory read-write and then re-mounts four
 * paths read-only on top (`buildMounts` in container-runner.ts): the composed
 * `CLAUDE.md`, `.claude-fragments/`, `container.json`, `plugins/`. Each is
 * regenerated or stamped from another source, so a write to it is not
 * forbidden so much as futile — the next spawn silently discards it. The same
 * set is refused here, with a message naming the source that actually governs
 * the file. Mirroring the container's mount policy rather than inventing a
 * second one is what keeps the two from drifting apart.
 *
 * CONCURRENCY IS NOT HYPOTHETICAL. The agent is editing `memory/` while the
 * operator has it open — that is the normal case, not the race. So a write
 * carries a precondition (`If-Match` with the ETag the read returned) and is
 * refused with `412` when the file moved underneath, and a write with no
 * precondition at all is refused with `428` rather than being treated as
 * "clobber whatever is there". Writes land through a temp file and a rename,
 * so a container reading the file concurrently sees either version, never a
 * half-written one.
 *
 * TWO SCOPES, ONE SET OF RULES. `scope=workspace` (the default) is the group
 * directory described above. `scope=skills` is a second, read-only plane over
 * the same routes: the skills this group's container actually gets, rooted at
 * the per-group skill store `data/v2-sessions/<group-id>/.claude-shared/skills`
 * — real directories for template-stamped skills, symlinks into
 * `/app/skills/<name>` for the shared ones, which are mapped back to
 * `container/skills/<name>` on the host. It answers the question the config
 * cannot: `container_configs.skills` is `"all"` for nearly every group, and
 * "all" is not a list. The plane is read-only in both directions of the mount
 * (shared skills are a read-only mount for the container too), so a write is
 * refused rather than accepted into a file the next spawn re-links over.
 *
 * PATHS ARE HOSTILE INPUT. `..` and NUL are rejected outright, the resolved
 * path must sit inside the group directory, and the parent is `realpath`d
 * before use so a symlinked directory cannot walk out of the workspace. The
 * final component is opened `O_NOFOLLOW`, which is also how `readGroupPersona`
 * reads `instructions.prepend.md`: a symlink is shown in a listing but is
 * never read, written or deleted through.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, GROUPS_DIR } from '../config.js';
import { getAgentGroup } from '../db/agent-groups.js';
import { contentTypeFor } from './web-files.js';

/** URL prefix the adapter serves the workspace routes on. */
export const WORKSPACE_ROUTE = '/api/workspace';

/**
 * Which plane a request addresses. `workspace` is the group directory;
 * `skills` is the read-only view of the skills the container gets.
 */
export type WorkspaceScope = 'workspace' | 'skills';

/**
 * Read the `scope` query parameter. Absent or empty means `workspace`, so
 * every protocol-10 URL keeps its meaning; anything else is a typo worth a
 * `400` rather than a silent fallback to the wrong plane.
 */
export function parseWorkspaceScope(raw: string | null | undefined): WorkspaceScope | null {
  if (raw === null || raw === undefined || raw === '') return 'workspace';
  return raw === 'workspace' || raw === 'skills' ? raw : null;
}

/** Why nothing in the skills plane is writable. */
const SKILLS_READ_ONLY =
  'skills are read-only here: shared skills are a read-only mount owned by container/skills, ' +
  'and template-stamped ones are re-stamped from the template';

/**
 * Ceiling on a single write. Generous for anything hand-edited (the largest
 * plausible memory file is a few hundred KB) and small enough that a runaway
 * client cannot fill the disk one request at a time. Attachments have their
 * own, larger budget — this route is for authored content, not for shipping
 * bytes into the workspace.
 */
export const MAX_WORKSPACE_WRITE_BYTES = 8 * 1024 * 1024;

/**
 * Paths the container mounts read-only over the group directory, and the
 * reason each one is not yours to edit. Keys are workspace-relative; a key
 * ending in `/` covers everything beneath it.
 *
 * Kept in sync with `buildMounts` (container-runner.ts) by hand — there is no
 * shared constant to import, because the mount list is built from live paths
 * at spawn time. A drift here fails safe in the annoying direction (a refused
 * write that would have been futile anyway), never in the dangerous one.
 */
const READ_ONLY_PATHS: Record<string, string> = {
  'CLAUDE.md':
    'composed fresh on every container spawn from the shared base, skill fragments and instructions.prepend.md — edit instructions.prepend.md instead',
  '.claude-fragments/':
    'generated by the CLAUDE.md composer on every spawn — edit instructions.prepend.md or the skill that owns the fragment',
  'container.json':
    'materialized from the container_configs table on every spawn — change it with `ncl groups config update`',
  'plugins/': 'stamped plugin content, immutable at runtime — plugin writes belong in plugin-data/',
  '.claude-shared.md': 'a symlink to the shared project document, which is read-only for every group',
};

/** One directory entry as the protocol describes it to the client. */
export interface WorkspaceEntry {
  name: string;
  /** Workspace-relative POSIX path — pass it straight back as `path`. */
  path: string;
  /**
   * `symlink` is reported for what it is rather than resolved: a link may
   * point outside the workspace (`.claude-shared.md` → `/app/CLAUDE.md`), and
   * following one is exactly the escape the path rules exist to prevent.
   */
  type: 'file' | 'dir' | 'symlink' | 'other';
  /** Bytes, files only. */
  size?: number;
  /** Last modification, ISO-8601 UTC. */
  modified?: string;
  /** False for the container's read-only set; `reason` says why. */
  writable: boolean;
  reason?: string;
  /**
   * Skills scope, top level only: where this skill came from. `shared` is
   * `container/skills/<name>`, installed for every group that selects it;
   * `group` is a real directory in this group's own store, stamped from a
   * template.
   */
  source?: 'shared' | 'group';
  /**
   * Skills scope, top level only: the `description:` from the skill's
   * `SKILL.md` frontmatter, so a client can label the list without fetching
   * every skill's file. Absent when there is no SKILL.md or no description.
   */
  description?: string;
}

/** Every failure a caller can produce, as an HTTP status and a message. */
export interface WorkspaceFailure {
  ok: false;
  status: number;
  error: string;
}

export interface WorkspaceListing {
  ok: true;
  group: string;
  /** The group's directory name under `groups/`, for display. */
  folder: string;
  /** Which plane this listing came from — echoed so a client can assert it. */
  scope: WorkspaceScope;
  path: string;
  entries: WorkspaceEntry[];
}

export interface WorkspaceFileRead {
  ok: true;
  scope: WorkspaceScope;
  path: string;
  /** Absolute host path — for streaming the response, never for the client. */
  absolutePath: string;
  size: number;
  modified: string;
  etag: string;
  contentType: string;
  writable: boolean;
  reason?: string;
}

export interface WorkspaceWriteResult {
  ok: true;
  path: string;
  size: number;
  modified: string;
  etag: string;
  /** True when the write created the file rather than replacing it. */
  created: boolean;
}

export interface WorkspaceDeleteResult {
  ok: true;
  path: string;
  deleted: true;
}

/**
 * Preconditions as the HTTP headers express them. `ifMatch` of `'*'` means
 * "it must exist, whatever version"; `ifNoneMatch` is only ever `'*'`, meaning
 * "it must not exist".
 */
export interface WorkspacePrecondition {
  ifMatch?: string;
  ifNoneMatch?: string;
}

/**
 * The group's directory, or a failure. A group with no directory on disk is a
 * `404` rather than an empty listing: it means the group was created but never
 * spawned (or its folder was moved by hand), and inventing an empty tree for
 * it would invite a write that lands somewhere the container never mounts.
 */
export async function resolveWorkspaceRoot(
  agentGroupId: string,
): Promise<{ ok: true; root: string; folder: string } | WorkspaceFailure> {
  const group = agentGroupId ? await getAgentGroup(agentGroupId) : undefined;
  if (!group) return { ok: false, status: 404, error: 'unknown agent group' };

  const root = path.resolve(GROUPS_DIR, group.folder);
  // The folder comes from the DB, but the DB is not a trust boundary for the
  // filesystem: a folder of `../..` would escape GROUPS_DIR entirely.
  if (root !== GROUPS_DIR && !root.startsWith(GROUPS_DIR + path.sep)) {
    return { ok: false, status: 500, error: 'agent group folder resolves outside the groups directory' };
  }
  if (!fs.existsSync(root)) {
    return { ok: false, status: 404, error: 'this agent group has no workspace on disk yet' };
  }
  return { ok: true, root, folder: group.folder };
}

/**
 * Normalize a client-supplied path to a workspace-relative POSIX path, or null
 * if it is not one.
 *
 * A leading `/` is accepted and stripped — a UI that renders `/memory/index.md`
 * as the path of a tree node should not have to remember that the API wants it
 * bare. `.` and empty segments are dropped; `..` is rejected outright rather
 * than resolved, because a path that needed resolving to stay inside is a path
 * worth refusing.
 */
export function normalizeWorkspacePath(raw: string): string | null {
  if (raw.includes('\0')) return null;
  const segments = raw.split('/');
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return null;
    out.push(segment);
  }
  return out.join('/');
}

/**
 * Resolve a workspace-relative path to an absolute one whose PARENT is proven
 * to be inside the workspace.
 *
 * The parent is what gets `realpath`d: resolving the target itself would
 * follow a final-component symlink, which is the one thing the callers must
 * decide about themselves (they open `O_NOFOLLOW`). `mustExistParent: false`
 * lets a write create `memory/people/alice.md` in a directory that does not
 * exist yet — the missing ancestors are checked lexically and created later.
 */
function resolveInside(
  root: string,
  rel: string,
  opts: { requireParent?: boolean } = {},
): { ok: true; abs: string } | WorkspaceFailure {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return { ok: false, status: 404, error: 'this agent group has no workspace on disk yet' };
  }

  const abs = path.resolve(realRoot, rel);
  if (abs !== realRoot && !abs.startsWith(realRoot + path.sep)) {
    return { ok: false, status: 400, error: 'path escapes the workspace' };
  }
  if (abs === realRoot) return { ok: true, abs };

  // Walk up to the deepest ancestor that exists and realpath THAT. Anything
  // below it does not exist yet, so it cannot be a symlink pointing away.
  let ancestor = path.dirname(abs);
  const missing: string[] = [];
  while (ancestor !== realRoot && !fs.existsSync(ancestor)) {
    missing.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  if (opts.requireParent && missing.length > 0) {
    return { ok: false, status: 404, error: 'parent directory does not exist' };
  }

  let realAncestor: string;
  try {
    realAncestor = fs.realpathSync(ancestor);
  } catch {
    return { ok: false, status: 404, error: 'not found' };
  }
  if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + path.sep)) {
    return { ok: false, status: 400, error: 'path escapes the workspace through a symlink' };
  }

  return { ok: true, abs: path.join(realAncestor, ...missing, path.basename(abs)) };
}

/** The container's read-only verdict for a workspace-relative path. */
export function writeDenial(rel: string): string | null {
  for (const [prefix, reason] of Object.entries(READ_ONLY_PATHS)) {
    if (prefix.endsWith('/') ? rel === prefix.slice(0, -1) || rel.startsWith(prefix) : rel === prefix) {
      return reason;
    }
  }
  return null;
}

/** Strong ETag over the bytes: two hosts, or the same file twice, agree. */
export function etagFor(contents: Buffer): string {
  return `"${createHash('sha256').update(contents).digest('hex')}"`;
}

/** Compare an `If-Match` header value against the current ETag. */
function etagMatches(header: string, current: string): boolean {
  return header
    .split(',')
    .map((v) => v.trim().replace(/^W\//, ''))
    .some((v) => v === current);
}

function isoOf(stat: fs.Stats): string {
  return new Date(stat.mtimeMs).toISOString();
}

function entryType(stat: fs.Stats): WorkspaceEntry['type'] {
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isDirectory()) return 'dir';
  if (stat.isFile()) return 'file';
  return 'other';
}

/**
 * One directory, one level deep. Deliberately not recursive: a workspace can
 * hold a `node_modules/` with tens of thousands of files, and a tree the UI
 * expands lazily never pays for what nobody opened. Directories sort first,
 * then case-insensitively by name — the order a file tree wants to render.
 */
export async function listWorkspace(
  agentGroupId: string,
  rawPath: string,
): Promise<WorkspaceListing | WorkspaceFailure> {
  const rootResult = await resolveWorkspaceRoot(agentGroupId);
  if (!rootResult.ok) return rootResult;

  const rel = normalizeWorkspacePath(rawPath);
  if (rel === null) return { ok: false, status: 400, error: 'invalid path' };

  const resolved = resolveInside(rootResult.root, rel);
  if (!resolved.ok) return resolved;

  const entries = readDirEntries(resolved.abs, (name) => (rel ? `${rel}/${name}` : name), writeDenial);
  if ('error' in entries) return entries;

  return { ok: true, group: agentGroupId, folder: rootResult.folder, scope: 'workspace', path: rel, entries };
}

/**
 * List one directory, one level deep, as the protocol describes it.
 *
 * `relOf` maps a child name to the path the client passes back — the two
 * scopes number their paths differently (`memory/index.md` in the workspace,
 * `welcome/SKILL.md` in the skills plane, where the first segment is a skill
 * name rather than a real directory under the root).
 */
function readDirEntries(
  absDir: string,
  relOf: (name: string) => string,
  denialOf: (rel: string) => string | null,
): WorkspaceEntry[] | WorkspaceFailure {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absDir);
  } catch {
    return { ok: false, status: 404, error: 'not found' };
  }
  if (stat.isSymbolicLink()) return { ok: false, status: 400, error: 'refusing to list through a symlink' };
  if (!stat.isDirectory()) return { ok: false, status: 400, error: 'not a directory' };

  let names: string[];
  try {
    names = fs.readdirSync(absDir);
  } catch (err) {
    return { ok: false, status: 500, error: `could not read directory: ${(err as Error).message}` };
  }

  const entries: WorkspaceEntry[] = [];
  for (const name of names) {
    const childRel = relOf(name);
    let childStat: fs.Stats;
    try {
      childStat = fs.lstatSync(path.join(absDir, name));
    } catch {
      // Vanished between readdir and lstat — the agent is live in here.
      continue;
    }
    const type = entryType(childStat);
    const denial = denialOf(childRel);
    entries.push({
      name,
      path: childRel,
      type,
      ...(type === 'file' ? { size: childStat.size } : {}),
      modified: isoOf(childStat),
      writable: type !== 'symlink' && denial === null,
      ...(denial ? { reason: denial } : type === 'symlink' ? { reason: 'symlink' } : {}),
    });
  }

  return sortEntries(entries);
}

function sortEntries(entries: WorkspaceEntry[]): WorkspaceEntry[] {
  return entries.sort((a, b) => {
    const aDir = a.type === 'dir' ? 0 : 1;
    const bDir = b.type === 'dir' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

/**
 * Stat one file and compute its ETag. The bytes are read to hash them, so the
 * caller gets `absolutePath` and streams the response itself rather than
 * holding a second copy — this is the path an image or a PDF in the workspace
 * takes, not only a Markdown file.
 */
export async function readWorkspaceFile(
  agentGroupId: string,
  rawPath: string,
): Promise<WorkspaceFileRead | WorkspaceFailure> {
  const rootResult = await resolveWorkspaceRoot(agentGroupId);
  if (!rootResult.ok) return rootResult;

  const rel = normalizeWorkspacePath(rawPath);
  if (rel === null) return { ok: false, status: 400, error: 'invalid path' };
  if (rel === '') return { ok: false, status: 400, error: 'path required' };

  const resolved = resolveInside(rootResult.root, rel);
  if (!resolved.ok) return resolved;

  const contents = readRegularFile(resolved.abs);
  if ('error' in contents) return contents;

  const denial = writeDenial(rel);
  return {
    ok: true,
    scope: 'workspace',
    path: rel,
    absolutePath: resolved.abs,
    size: contents.stat.size,
    modified: isoOf(contents.stat),
    etag: etagFor(contents.buffer),
    contentType: contentTypeFor(rel),
    writable: denial === null,
    ...(denial ? { reason: denial } : {}),
  };
}

/**
 * Open + stat + read in one `O_NOFOLLOW` descriptor, so nothing can be swapped
 * for a symlink between the check and the read.
 */
function readRegularFile(abs: string): { buffer: Buffer; stat: fs.Stats } | WorkspaceFailure {
  let fd: number | undefined;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) return { ok: false, status: 400, error: 'not a file' };
    if (!stat.isFile()) return { ok: false, status: 400, error: 'not a regular file' };
    return { buffer: fs.readFileSync(fd), stat };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, status: 404, error: 'not found' };
    // ELOOP is O_NOFOLLOW refusing a symlink; say so rather than "not found",
    // since the entry IS in the listing and the client needs the distinction.
    if (code === 'ELOOP') return { ok: false, status: 400, error: 'refusing to read through a symlink' };
    if (code === 'EISDIR') return { ok: false, status: 400, error: 'not a file' };
    return { ok: false, status: 500, error: `could not read file: ${(err as Error).message}` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Replace or create one file, under a precondition.
 *
 * The write is a temp file plus a rename, which is atomic within a directory:
 * a container reading `memory/index.md` at that moment gets the old bytes or
 * the new ones. Writing in place would let it read a truncated file and then
 * "repair" what it found — the worst available outcome for a memory store.
 */
export async function writeWorkspaceFile(
  agentGroupId: string,
  rawPath: string,
  body: Buffer,
  pre: WorkspacePrecondition,
): Promise<WorkspaceWriteResult | WorkspaceFailure> {
  const rootResult = await resolveWorkspaceRoot(agentGroupId);
  if (!rootResult.ok) return rootResult;

  const rel = normalizeWorkspacePath(rawPath);
  if (rel === null) return { ok: false, status: 400, error: 'invalid path' };
  if (rel === '') return { ok: false, status: 400, error: 'path required' };
  if (body.length > MAX_WORKSPACE_WRITE_BYTES) {
    return { ok: false, status: 413, error: `write exceeds ${MAX_WORKSPACE_WRITE_BYTES} bytes` };
  }

  const denial = writeDenial(rel);
  if (denial) return { ok: false, status: 403, error: `${rel} is read-only: ${denial}` };

  const resolved = resolveInside(rootResult.root, rel);
  if (!resolved.ok) return resolved;

  // Current state, for the precondition. A symlink is refused here rather than
  // silently replaced: the operator asked to edit a file, and swapping a link
  // for a regular file is a different act than the one they asked for.
  let current: Buffer | null = null;
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(resolved.abs);
  } catch {
    existing = null;
  }
  if (existing?.isSymbolicLink()) return { ok: false, status: 400, error: 'refusing to write through a symlink' };
  if (existing?.isDirectory()) return { ok: false, status: 400, error: 'not a file' };
  if (existing) {
    const read = readRegularFile(resolved.abs);
    if ('error' in read) return read;
    current = read.buffer;
  }

  const check = checkPrecondition(pre, current === null ? null : etagFor(current));
  if (check) return check;

  const dir = path.dirname(resolved.abs);
  const tmp = path.join(dir, `.${path.basename(resolved.abs)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, body, { mode: 0o644 });
    fs.renameSync(tmp, resolved.abs);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best-effort: the temp file is already gone, or was never created
    }
    return { ok: false, status: 500, error: `could not write file: ${(err as Error).message}` };
  }

  const stat = fs.statSync(resolved.abs);
  return {
    ok: true,
    path: rel,
    size: stat.size,
    modified: isoOf(stat),
    etag: etagFor(body),
    created: current === null,
  };
}

/**
 * Delete one file. Directories are refused: a recursive delete is the one
 * operation in this module whose blast radius is unbounded, and nothing about
 * editing an agent's instructions or memory needs it.
 */
export async function deleteWorkspaceFile(
  agentGroupId: string,
  rawPath: string,
  pre: WorkspacePrecondition,
): Promise<WorkspaceDeleteResult | WorkspaceFailure> {
  const rootResult = await resolveWorkspaceRoot(agentGroupId);
  if (!rootResult.ok) return rootResult;

  const rel = normalizeWorkspacePath(rawPath);
  if (rel === null) return { ok: false, status: 400, error: 'invalid path' };
  if (rel === '') return { ok: false, status: 400, error: 'path required' };

  const denial = writeDenial(rel);
  if (denial) return { ok: false, status: 403, error: `${rel} is read-only: ${denial}` };

  const resolved = resolveInside(rootResult.root, rel, { requireParent: true });
  if (!resolved.ok) return resolved;

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved.abs);
  } catch {
    return { ok: false, status: 404, error: 'not found' };
  }
  if (stat.isDirectory()) return { ok: false, status: 400, error: 'refusing to delete a directory' };
  if (stat.isSymbolicLink()) return { ok: false, status: 400, error: 'refusing to delete a symlink' };

  const read = readRegularFile(resolved.abs);
  if ('error' in read) return read;

  const check = checkPrecondition(pre, etagFor(read.buffer));
  if (check) return check;

  try {
    fs.unlinkSync(resolved.abs);
  } catch (err) {
    return { ok: false, status: 500, error: `could not delete file: ${(err as Error).message}` };
  }
  return { ok: true, path: rel, deleted: true };
}

/**
 * The precondition rules, in HTTP's own vocabulary.
 *
 * The unusual one is the last: a write with NO precondition is refused with
 * `428 Precondition Required` instead of clobbering. The agent writes to this
 * directory too, so "save what I have" without saying which version it is
 * based on is a lost update waiting to happen. A client that genuinely means
 * "overwrite whatever is there" says so with `If-Match: *`.
 */
function checkPrecondition(pre: WorkspacePrecondition, currentEtag: string | null): WorkspaceFailure | null {
  if (pre.ifNoneMatch) {
    if (pre.ifNoneMatch.trim() !== '*') {
      return { ok: false, status: 400, error: 'If-None-Match must be *' };
    }
    if (currentEtag !== null) {
      return { ok: false, status: 412, error: 'file already exists' };
    }
    return null;
  }

  if (pre.ifMatch) {
    const header = pre.ifMatch.trim();
    if (currentEtag === null) {
      return { ok: false, status: 412, error: 'file does not exist' };
    }
    if (header !== '*' && !etagMatches(header, currentEtag)) {
      return {
        ok: false,
        status: 412,
        error: 'file changed since you read it — re-read it and reapply your edit',
      };
    }
    return null;
  }

  return {
    ok: false,
    status: 428,
    error:
      'precondition required: send If-Match with the ETag you read, If-Match: * to overwrite, or If-None-Match: * to create',
  };
}

/* ------------------------------------------------------------------------ *
 * The skills plane (`scope=skills`)
 *
 * Read-only, and rooted somewhere else entirely: a skill the container gets is
 * almost never a file in the group directory. The authority is the per-group
 * skill store the container mounts at `~/.claude/skills`, which
 * `syncSkillSymlinks` (container-runner.ts) rewrites on every spawn from the
 * group's `container.json` selection. Reading THAT is what makes the answer
 * match the container instead of restating a config field that says `"all"`.
 * ------------------------------------------------------------------------ */

/** One skill the group has, resolved to a directory that exists on the host. */
export interface GroupSkill {
  name: string;
  /** Absolute host path of the skill directory. */
  dir: string;
  source: 'shared' | 'group';
}

/** Container path prefix the store's shared-skill symlinks point at. */
const CONTAINER_SKILLS_PREFIX = '/app/skills/';

/**
 * The shared container skills as they sit on the host — the other side of the
 * `/app/skills` read-only mount the per-group store symlinks into, so a
 * `/app/skills/<name>` target maps back through here.
 *
 * Derived here rather than exported from config.ts: trunk resolves this same
 * path inline at each of its own call sites (container-runner, claude-md
 * compose, the docker driver), and matching that keeps config.ts identical to
 * upstream instead of carrying a one-line local delta through every merge.
 *
 * Anchored on GROUPS_DIR's parent rather than a fresh `process.cwd()` read so
 * it tracks the single project root config.ts already resolved — which is also
 * what lets a test relocate the whole tree by mocking config.
 */
const SHARED_SKILLS_DIR = path.resolve(GROUPS_DIR, '..', 'container', 'skills');

/** Where the container's `~/.claude/skills` lives on the host. */
function skillStoreDir(agentGroupId: string): string {
  return path.join(DATA_DIR, 'v2-sessions', agentGroupId, '.claude-shared', 'skills');
}

/**
 * Every skill this group's container gets, sorted by name.
 *
 * Two entry shapes in the store, because two things put them there: a symlink
 * to `/app/skills/<name>` (a shared skill, selected by container.json) is
 * mapped back to `container/skills/<name>` on the host, and a real directory
 * (stamped from a template by `create-agent.ts`) is already a host path.
 *
 * An entry that resolves to nothing on the host — a symlink to some other
 * container path, a shared skill deleted from `container/skills/` since the
 * last spawn — is omitted rather than listed as broken. The store is a spawn
 * artifact, not a record: the next spawn prunes it, and a client cannot act on
 * a skill whose files are not there to read.
 *
 * A group that has never spawned has no store and gets an empty list, not a
 * `404` — nothing is wrong, the container simply has not been built yet.
 */
export function listGroupSkills(agentGroupId: string): GroupSkill[] {
  const store = skillStoreDir(agentGroupId);
  let names: string[];
  try {
    names = fs.readdirSync(store);
  } catch {
    return [];
  }

  const skills: GroupSkill[] = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const entry = path.join(store, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(entry);
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      skills.push({ name, dir: entry, source: 'group' });
      continue;
    }
    if (!stat.isSymbolicLink()) continue;

    let target: string;
    try {
      target = fs.readlinkSync(entry);
    } catch {
      continue;
    }
    if (!target.startsWith(CONTAINER_SKILLS_PREFIX)) continue;
    const shared = path.join(SHARED_SKILLS_DIR, path.basename(target));
    // The link target is a container path; the host copy is what we serve, and
    // it has to be a real directory under container/skills/ — a name with a
    // slash in it would otherwise walk out of that tree.
    if (path.dirname(shared) !== SHARED_SKILLS_DIR) continue;
    try {
      if (!fs.statSync(shared).isDirectory()) continue;
    } catch {
      continue;
    }
    skills.push({ name, dir: shared, source: 'shared' });
  }

  return skills.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

/**
 * The `description:` from a skill's `SKILL.md` frontmatter, or undefined.
 *
 * A deliberately small YAML reader rather than a parser dependency: the field
 * is a label for a list item, and the failure mode of getting it wrong is a
 * missing subtitle. Handles the one shape skills actually use — `description:`
 * on one line, optionally continued by indented lines.
 */
function readSkillDescription(dir: string): string | undefined {
  let head: string;
  try {
    const fd = fs.openSync(path.join(dir, 'SKILL.md'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const buf = Buffer.alloc(8192);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, read).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }

  if (!head.startsWith('---\n')) return undefined;
  const end = head.indexOf('\n---', 3);
  const lines = head.slice(4, end === -1 ? undefined : end).split('\n');

  const index = lines.findIndex((line) => /^description:/.test(line));
  if (index === -1) return undefined;
  const parts = [lines[index].replace(/^description:\s*/, '')];
  for (let i = index + 1; i < lines.length && /^\s+\S/.test(lines[i]); i++) parts.push(lines[i].trim());

  const text = parts
    .join(' ')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
  return text || undefined;
}

/** The group's folder name, or a `404` — the skills plane's group check. */
async function skillsGroupFolder(agentGroupId: string): Promise<{ ok: true; folder: string } | WorkspaceFailure> {
  const group = agentGroupId ? await getAgentGroup(agentGroupId) : undefined;
  if (!group) return { ok: false, status: 404, error: 'unknown agent group' };
  return { ok: true, folder: group.folder };
}

/**
 * Split a skills-plane path into the skill and the path inside it. The first
 * segment is a skill NAME, not a directory under a common root, so it is
 * matched against the resolved list rather than joined onto anything.
 */
function resolveSkillPath(
  agentGroupId: string,
  rel: string,
): { ok: true; skill: GroupSkill; inner: string } | WorkspaceFailure {
  const [name, ...rest] = rel.split('/');
  const skill = listGroupSkills(agentGroupId).find((s) => s.name === name);
  if (!skill) return { ok: false, status: 404, error: `this agent group has no skill named ${name}` };
  return { ok: true, skill, inner: rest.join('/') };
}

/**
 * List the group's skills, or one directory inside one of them.
 *
 * The empty path is the index: one entry per skill, each carrying its source
 * and its `SKILL.md` description. Below that it is an ordinary directory
 * listing rooted at the skill.
 */
export async function listSkills(
  agentGroupId: string,
  rawPath: string,
): Promise<WorkspaceListing | WorkspaceFailure> {
  const group = await skillsGroupFolder(agentGroupId);
  if (!group.ok) return group;

  const rel = normalizeWorkspacePath(rawPath);
  if (rel === null) return { ok: false, status: 400, error: 'invalid path' };

  const listing = { ok: true as const, group: agentGroupId, folder: group.folder, scope: 'skills' as const };

  if (rel === '') {
    const entries: WorkspaceEntry[] = [];
    for (const skill of listGroupSkills(agentGroupId)) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(skill.dir);
      } catch {
        continue;
      }
      const description = readSkillDescription(skill.dir);
      entries.push({
        name: skill.name,
        path: skill.name,
        type: 'dir',
        modified: isoOf(stat),
        writable: false,
        reason: SKILLS_READ_ONLY,
        source: skill.source,
        ...(description ? { description } : {}),
      });
    }
    return { ...listing, path: '', entries };
  }

  const resolvedSkill = resolveSkillPath(agentGroupId, rel);
  if (!resolvedSkill.ok) return resolvedSkill;
  const { skill, inner } = resolvedSkill;

  const resolved = resolveInside(skill.dir, inner);
  if (!resolved.ok) return resolved;

  const entries = readDirEntries(
    resolved.abs,
    (name) => `${rel}/${name}`,
    () => SKILLS_READ_ONLY,
  );
  if ('error' in entries) return entries;

  return { ...listing, path: rel, entries };
}

/** Stat one file inside a skill and compute its ETag. Read-only throughout. */
export async function readSkillFile(
  agentGroupId: string,
  rawPath: string,
): Promise<WorkspaceFileRead | WorkspaceFailure> {
  const group = await skillsGroupFolder(agentGroupId);
  if (!group.ok) return group;

  const rel = normalizeWorkspacePath(rawPath);
  if (rel === null) return { ok: false, status: 400, error: 'invalid path' };
  if (rel === '') return { ok: false, status: 400, error: 'path required' };

  const resolvedSkill = resolveSkillPath(agentGroupId, rel);
  if (!resolvedSkill.ok) return resolvedSkill;
  const { skill, inner } = resolvedSkill;
  if (inner === '') return { ok: false, status: 400, error: 'not a file' };

  const resolved = resolveInside(skill.dir, inner);
  if (!resolved.ok) return resolved;

  const contents = readRegularFile(resolved.abs);
  if ('error' in contents) return contents;

  return {
    ok: true,
    scope: 'skills',
    path: rel,
    absolutePath: resolved.abs,
    size: contents.stat.size,
    modified: isoOf(contents.stat),
    etag: etagFor(contents.buffer),
    contentType: contentTypeFor(rel),
    writable: false,
    reason: SKILLS_READ_ONLY,
  };
}
