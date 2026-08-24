/**
 * Usage, cost and health readings for the web channel.
 *
 * Four numbers a chat UI wants that no other surface here exposes: how full
 * the agent's context window is, what the tokens have cost, whether the host
 * and its other adapters are alive, and how busy the last day was. `ncl` has
 * none of them — there is no `usage` resource — so a `control` frame cannot
 * reach them and they need their own reader.
 *
 * ## Where the numbers come from, and why that limits them
 *
 * Token and context readings are recovered from the provider's own transcript,
 * not from anything NanoClaw records. For Claude that is the Agent SDK's JSONL
 * under `data/v2-sessions/<agent-group>/.claude-shared/projects/`, whose
 * `assistant` rows carry a `usage` block. **No other provider writes that
 * file.** An `opencode` or `codex` group therefore has no reading at all, and
 * this module says so — `{ supported: false }` — rather than reporting a
 * confident zero. That distinction is the whole reason the flag exists: a UI
 * that renders 0% for a Codex agent is lying, one that renders "not available
 * for codex" is not.
 *
 * The context reading is deliberately per SESSION, resolved through the
 * `continuation:<provider>` row in that session's `outbound.db` — the provider
 * session id the agent-runner persisted, which is exactly the JSONL basename.
 * Picking the most recently modified transcript in the group instead (what the
 * dashboard pusher does) is right often enough to be misleading: an agent
 * group with two live conversations would show one conversation's context
 * against the other's name.
 *
 * ## Cost of reading
 *
 * A context reading opens ONE file and reads its last CONTEXT_TAIL_BYTES, so
 * it is bounded no matter how long the session ran — it is pushed after every
 * agent turn and cannot be allowed to scale with transcript length.
 *
 * The token rollup is inherently a walk of every transcript, so it is
 * incremental: each file's aggregate is cached against its size and mtime, and
 * a grown file is re-read only from the byte where the last scan stopped
 * (JSONL is append-only; a shrunk file is re-read whole). That makes the
 * steady-state cost proportional to what was written since the last call, not
 * to what exists. It is still not something to put on a timer — it is served
 * on demand, when a client opens a panel that shows it.
 */
import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';

import { getAllAgentGroups } from '../db/agent-groups.js';
import { getContainerConfig } from '../db/container-configs.js';
import { ASSISTANT_NAME, DATA_DIR } from '../config.js';
import { log } from '../log.js';
import { getActiveAdapters, getRegisteredChannelNames } from './channel-registry.js';

/** Providers that leave a transcript this module can read. */
const TRANSCRIPT_PROVIDERS = new Set(['claude']);

/**
 * Which provider a session ran on: `sessions.agent_provider`, then the group's
 * container config, then the default.
 *
 * Kept in sync with `resolveProviderName` (container-runner.ts) by hand, the
 * same way `web-workspace.ts` tracks `buildMounts`. Importing it would pull
 * the driver seam, the gateway providers and the Docker CLI dialect into an
 * adapter that only wants a string.
 */
export async function resolveSessionProvider(
  agentGroupId: string,
  sessionProvider: string | null | undefined,
): Promise<string> {
  if (sessionProvider) return sessionProvider.toLowerCase();
  const config = await getContainerConfig(agentGroupId);
  return (config?.provider || 'claude').toLowerCase();
}

/** How much of a transcript's tail to read for a context reading. Large enough
 *  that the last assistant turn is in it even with a long tool result; small
 *  enough that the read is O(1) against a session that ran for weeks. */
const CONTEXT_TAIL_BYTES = 512 * 1024;

/**
 * Context window sizes, by model id prefix, longest match first.
 *
 * A map and not a constant, because the dashboard's hardcoded 200_000 turns
 * every reading on a 1M-context model into a number roughly five times too
 * alarming. A model absent from here reports `maxContext: null` and no
 * percentage: "unknown" is a state a UI can render honestly, a wrong
 * denominator is not.
 */
const MAX_CONTEXT: Array<[prefix: string, max: number]> = [
  ['claude-sonnet-4-5', 1_000_000],
  ['claude-sonnet-5', 1_000_000],
  ['claude-opus-4', 200_000],
  ['claude-opus-5', 200_000],
  ['claude-haiku-4', 200_000],
  ['claude-3', 200_000],
  ['claude-', 200_000],
];

export function maxContextFor(model: string): number | null {
  for (const [prefix, max] of MAX_CONTEXT) if (model.startsWith(prefix)) return max;
  return null;
}

// ── Context window ──

export interface ContextWindow {
  provider: string;
  /** False when the provider writes no readable transcript. Every numeric
   *  field is then absent — not zero. */
  supported: boolean;
  model?: string;
  /** Everything the model had to read on its last turn: fresh input plus both
   *  halves of the cache. This, not `input_tokens` alone, is "how full". */
  contextTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Null when the model is not in MAX_CONTEXT. */
  maxContext?: number | null;
  /** Null whenever `maxContext` is. */
  usagePercent?: number | null;
  /** ISO-8601, as the transcript stamped it. */
  timestamp?: string;
}

interface UsageBlock {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

const projectsDir = (agentGroupId: string): string =>
  path.join(DATA_DIR, 'v2-sessions', agentGroupId, '.claude-shared', 'projects');

/** The provider session id the agent-runner persisted for this session — the
 *  transcript's basename. Read-only, and absent until the first turn lands. */
function continuationId(agentGroupId: string, sessionId: string, provider: string): string | null {
  const dbPath = path.join(DATA_DIR, 'v2-sessions', agentGroupId, sessionId, 'outbound.db');
  if (!fs.existsSync(dbPath)) return null;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare('SELECT value FROM session_state WHERE key = ?').get(`continuation:${provider}`) as
      | { value?: unknown }
      | undefined;
    return typeof row?.value === 'string' && row.value ? row.value : null;
  } catch {
    return null; // pre-migration DB, or no session_state table yet
  } finally {
    db?.close();
  }
}

/** Locate `<continuation>.jsonl` under the group's projects tree. */
function transcriptPath(agentGroupId: string, continuation: string): string | null {
  const root = projectsDir(agentGroupId);
  if (!fs.existsSync(root)) return null;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === `${continuation}.jsonl`) return full;
    }
  }
  return null;
}

/** The last CONTEXT_TAIL_BYTES of a file as whole lines. A partial first line
 *  is dropped: half a JSON object is not a record. */
function tailLines(file: string, bytes: number): string[] {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, start);
  } finally {
    fs.closeSync(fd);
  }
  const lines = buf.toString('utf-8').split('\n');
  if (start > 0) lines.shift();
  return lines.filter((l) => l.trim());
}

function readingFromUsage(model: string, u: UsageBlock, timestamp: unknown): ContextWindow {
  const contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const maxContext = maxContextFor(model);
  return {
    provider: 'claude',
    supported: true,
    model,
    contextTokens,
    outputTokens: u.output_tokens || 0,
    cacheReadTokens: u.cache_read_input_tokens || 0,
    cacheCreationTokens: u.cache_creation_input_tokens || 0,
    maxContext,
    usagePercent: maxContext ? Math.round((contextTokens / maxContext) * 100) : null,
    ...(typeof timestamp === 'string' ? { timestamp } : {}),
  };
}

/**
 * How full one session's context window is, as of its last assistant turn.
 *
 * Returns `{ supported: false }` for a provider with no readable transcript,
 * and `null` when the session simply has not produced a turn yet (no
 * continuation, no file, nothing in the tail) — a UI shows nothing for that,
 * which is different from showing "unsupported".
 */
export function readContextWindow(
  agentGroupId: string,
  sessionId: string,
  provider: string | null,
): ContextWindow | null {
  const name = (provider || 'claude').toLowerCase();
  if (!TRANSCRIPT_PROVIDERS.has(name)) return { provider: name, supported: false };

  try {
    const continuation = continuationId(agentGroupId, sessionId, name);
    if (!continuation) return null;
    const file = transcriptPath(agentGroupId, continuation);
    if (!file) return null;

    const lines = tailLines(file, CONTEXT_TAIL_BYTES);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const row = JSON.parse(lines[i]) as {
          type?: string;
          timestamp?: unknown;
          message?: { model?: string; usage?: UsageBlock };
        };
        if (row.type === 'assistant' && row.message?.usage) {
          return readingFromUsage(row.message.model || 'unknown', row.message.usage, row.timestamp);
        }
      } catch {
        /* not a record we understand */
      }
    }
    return null;
  } catch (err) {
    log.debug('Web usage: context reading failed', { agentGroupId, sessionId, err });
    return null;
  }
}

// ── Token rollup ──

export interface TokenAgg {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface TokenUsage {
  totals: TokenAgg;
  byModel: Record<string, TokenAgg>;
  byGroup: Record<string, TokenAgg & { name: string }>;
  /** Agent groups whose provider writes no transcript, so they contribute
   *  nothing above. Named so a UI can caption the gap instead of implying
   *  those groups were free. */
  unsupported: Array<{ agentGroupId: string; name: string; provider: string }>;
}

const emptyAgg = (): TokenAgg => ({
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
});

function addAgg(into: TokenAgg, from: TokenAgg): void {
  into.requests += from.requests;
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cacheReadTokens += from.cacheReadTokens;
  into.cacheCreationTokens += from.cacheCreationTokens;
}

/** One transcript's aggregate, and how far into it we have read. */
interface FileCacheEntry {
  size: number;
  mtimeMs: number;
  /** Byte offset just past the last COMPLETE line consumed. */
  offset: number;
  byModel: Record<string, TokenAgg>;
}

const fileCache = new Map<string, FileCacheEntry>();

/** Read `[from, to)` of a file and fold whole lines into `byModel`. Returns
 *  the offset just past the last complete line — a trailing partial write is
 *  left for the next call rather than parsed half-formed. */
function foldRange(file: string, from: number, to: number, byModel: Record<string, TokenAgg>): number {
  if (to <= from) return from;
  const buf = Buffer.alloc(to - from);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, from);
  } finally {
    fs.closeSync(fd);
  }
  const text = buf.toString('utf-8');
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline === -1) return from; // no complete line yet
  for (const line of text.slice(0, lastNewline).split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { type?: string; message?: { model?: string; usage?: UsageBlock } };
      if (row.type !== 'assistant' || !row.message?.usage) continue;
      const model = row.message.model || 'unknown';
      const u = row.message.usage;
      if (!byModel[model]) byModel[model] = emptyAgg();
      byModel[model].requests++;
      byModel[model].inputTokens += u.input_tokens || 0;
      byModel[model].outputTokens += u.output_tokens || 0;
      byModel[model].cacheReadTokens += u.cache_read_input_tokens || 0;
      byModel[model].cacheCreationTokens += u.cache_creation_input_tokens || 0;
    } catch {
      /* skip line */
    }
  }
  return from + Buffer.byteLength(text.slice(0, lastNewline + 1), 'utf-8');
}

/** Aggregate for one transcript, reading only what is new since last time. */
function aggregateFile(file: string): Record<string, TokenAgg> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    fileCache.delete(file);
    return {};
  }

  const cached = fileCache.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.byModel;

  // Shrunk or rewritten: the cached aggregate describes bytes that are gone.
  const entry: FileCacheEntry =
    cached && stat.size >= cached.size ? cached : { size: 0, mtimeMs: 0, offset: 0, byModel: {} };

  entry.offset = foldRange(file, entry.offset, stat.size, entry.byModel);
  entry.size = stat.size;
  entry.mtimeMs = stat.mtimeMs;
  fileCache.set(file, entry);
  return entry.byModel;
}

function transcriptsUnder(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const found: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith('.jsonl')) found.push(full);
    }
  }
  return found;
}

/** Token spend so far, by model and by agent group. Incremental — see the
 *  cost note at the top of this file. */
export async function collectTokenUsage(): Promise<TokenUsage> {
  const totals = emptyAgg();
  const byModel: Record<string, TokenAgg> = {};
  const byGroup: Record<string, TokenAgg & { name: string }> = {};
  const unsupported: TokenUsage['unsupported'] = [];

  for (const group of await getAllAgentGroups()) {
    const provider = await resolveSessionProvider(group.id, group.agent_provider);
    if (!TRANSCRIPT_PROVIDERS.has(provider)) {
      unsupported.push({ agentGroupId: group.id, name: group.name, provider });
      continue;
    }

    const groupAgg: TokenAgg & { name: string } = { ...emptyAgg(), name: group.name };
    for (const file of transcriptsUnder(projectsDir(group.id))) {
      for (const [model, agg] of Object.entries(aggregateFile(file))) {
        if (!byModel[model]) byModel[model] = emptyAgg();
        addAgg(byModel[model], agg);
        addAgg(groupAgg, agg);
        addAgg(totals, agg);
      }
    }
    if (groupAgg.requests > 0) byGroup[group.id] = groupAgg;
  }

  return { totals, byModel, byGroup, unsupported };
}

// ── Activity ──

export interface ActivityBucket {
  /** "YYYY-MM-DDTHH" in the host's local time — these are hour labels a human
   *  reads, so they bucket by local hour, not UTC. */
  hour: string;
  inbound: number;
  outbound: number;
}

function localHourKey(d: Date): string {
  return d
    .toLocaleString('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false })
    .replace(' ', 'T');
}

/** Message counts per hour for the last 24 hours, across every session on
 *  every channel — not just this one's conversations. */
export function collectActivity(): ActivityBucket[] {
  const now = Date.now();
  const buckets: Record<string, { inbound: number; outbound: number }> = {};
  for (let i = 0; i < 24; i++) buckets[localHourKey(new Date(now - i * 3600000))] = { inbound: 0, outbound: 0 };

  const sessionsDir = path.join(DATA_DIR, 'v2-sessions');
  if (!fs.existsSync(sessionsDir)) return toBucketArray(buckets);

  const cutoff = new Date(now - 86400000).toISOString();
  try {
    for (const agDir of fs.readdirSync(sessionsDir)) {
      const agPath = path.join(sessionsDir, agDir);
      let sessions: string[];
      try {
        sessions = fs.readdirSync(agPath).filter((d) => d.startsWith('sess-'));
      } catch {
        continue;
      }
      for (const sessDir of sessions) {
        for (const [file, table, direction] of [
          ['inbound.db', 'messages_in', 'inbound'],
          ['outbound.db', 'messages_out', 'outbound'],
        ] as const) {
          const dbPath = path.join(agPath, sessDir, file);
          if (!fs.existsSync(dbPath)) continue;
          let db: Database.Database | null = null;
          try {
            db = new Database(dbPath, { readonly: true, fileMustExist: true });
            const rows = db.prepare(`SELECT timestamp FROM ${table} WHERE timestamp > ?`).all(cutoff) as Array<{
              timestamp: string;
            }>;
            for (const row of rows) {
              const key = localHourKey(new Date(row.timestamp));
              if (buckets[key]) buckets[key][direction]++;
            }
          } catch {
            /* a session mid-write, or a DB predating the table */
          } finally {
            db?.close();
          }
        }
      }
    }
  } catch (err) {
    log.debug('Web usage: activity scan failed', { err });
  }

  return toBucketArray(buckets);
}

function toBucketArray(buckets: Record<string, { inbound: number; outbound: number }>): ActivityBucket[] {
  return Object.entries(buckets)
    .map(([hour, counts]) => ({ hour, ...counts }))
    .sort((a, b) => a.hour.localeCompare(b.hour));
}

// ── Host ──

export interface HostInfo {
  assistantName: string;
  /** Seconds since the host process started. */
  uptime: number;
  /** Every channel the host knows about, and whether it is actually running.
   *  A client showing Telegram conversations has no other way to learn that
   *  the Telegram adapter failed to start. */
  adapters: Array<{ channelType: string; isLive: boolean; isRegistered: boolean }>;
}

export function hostInfo(): HostInfo {
  const live = new Set(getActiveAdapters().map((a) => a.channelType));
  const registered = getRegisteredChannelNames();
  const names = [...new Set([...registered, ...live])].sort();
  return {
    assistantName: ASSISTANT_NAME,
    uptime: Math.floor(process.uptime()),
    adapters: names.map((channelType) => ({
      channelType,
      isLive: live.has(channelType),
      isRegistered: registered.includes(channelType),
    })),
  };
}

/** Test seam: the incremental token cache is process-global. */
export function resetUsageCache(): void {
  fileCache.clear();
}
