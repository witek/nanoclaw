/**
 * Tests for the workspace file routes.
 *
 * Runs against a real temp `groups/` tree and the adapter's real HTTP server:
 * the whole surface is filesystem semantics — symlinks, atomic replace, the
 * container's read-only set — and a mocked `fs` would assert nothing about
 * any of it.
 */
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, initTestDb } from '../db/connection.js';
import { runMigrations } from '../db/migrations/index.js';
import { createWebAdapter } from './web.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_ROOT = path.join(os.tmpdir(), 'nanoclaw-test-web-workspace');
const TEST_GROUPS_DIR = path.join(TEST_ROOT, 'groups');

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  const nodePath = await import('path');
  const nodeOs = await import('os');
  const root = nodePath.join(nodeOs.tmpdir(), 'nanoclaw-test-web-workspace');
  return {
    ...actual,
    DATA_DIR: nodePath.join(root, 'data'),
    // web-workspace derives the shared-skills dir from GROUPS_DIR's parent,
    // so relocating GROUPS_DIR relocates it too.
    GROUPS_DIR: nodePath.join(root, 'groups'),
  };
});

const TEST_TOKEN = 'secret';

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function request(
  port: number,
  method: string,
  urlPath: string,
  opts: { headers?: http.OutgoingHttpHeaders; body?: Buffer | string; noAuth?: boolean } = {},
): Promise<Res> {
  const headers: http.OutgoingHttpHeaders = {
    ...(opts.noAuth ? {} : { Authorization: `Bearer ${TEST_TOKEN}` }),
    ...opts.headers,
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c as Buffer));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function jsonOf(res: Res): Record<string, unknown> {
  return JSON.parse(res.body.toString('utf8')) as Record<string, unknown>;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function makeSetup(): ChannelSetup {
  return { onInbound: vi.fn(), onInboundEvent: vi.fn(), onMetadata: vi.fn(), onAction: vi.fn() };
}

/** The shape `initGroupFilesystem` leaves behind, plus a little agent debris. */
function seedWorkspace(folder: string): string {
  const dir = path.join(TEST_GROUPS_DIR, folder);
  fs.mkdirSync(path.join(dir, 'memory', 'system'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.claude-fragments'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'instructions.prepend.md'), 'You are Nano.\n');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '<!-- composed -->\n');
  fs.writeFileSync(path.join(dir, 'container.json'), '{"provider":"claude"}\n');
  fs.writeFileSync(path.join(dir, 'memory', 'index.md'), '# Core Memory\n');
  fs.writeFileSync(path.join(dir, 'memory', 'system', 'definition.md'), '# How memory works\n');
  return dir;
}

async function seedAgent(id: string, name: string, folder: string): Promise<void> {
  await createAgentGroup({
    id,
    name,
    folder,
    agent_provider: null,
    created_at: new Date().toISOString(),
  } as Parameters<typeof createAgentGroup>[0]);
}

const q = (group: string, p: string): string => `?group=${encodeURIComponent(group)}&path=${encodeURIComponent(p)}`;
const qs = (group: string, p: string): string => `${q(group, p)}&scope=skills`;

const TEST_SHARED_SKILLS = path.join(TEST_ROOT, 'container', 'skills');

/** A shared skill on the host, as `container/skills/<name>` holds it. */
function seedSharedSkill(name: string, frontmatter: string, body = '# body\n'): void {
  const dir = path.join(TEST_SHARED_SKILLS, name);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n${frontmatter}---\n\n${body}`);
  fs.writeFileSync(path.join(dir, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n');
}

/**
 * The per-group skill store as `syncSkillSymlinks` leaves it: symlinks into
 * the container's /app/skills for shared skills, real dirs for stamped ones.
 */
function seedSkillStore(agentGroupId: string, shared: string[], stamped: string[] = []): string {
  const store = path.join(TEST_ROOT, 'data', 'v2-sessions', agentGroupId, '.claude-shared', 'skills');
  fs.mkdirSync(store, { recursive: true });
  for (const name of shared) fs.symlinkSync(`/app/skills/${name}`, path.join(store, name));
  for (const name of stamped) {
    fs.mkdirSync(path.join(store, name), { recursive: true });
    fs.writeFileSync(path.join(store, name, 'SKILL.md'), `---\nname: ${name}\ndescription: stamped one\n---\n`);
  }
  return store;
}

describe('web channel workspace routes', () => {
  let adapter: ChannelAdapter;
  let port: number;
  let groupDir: string;

  beforeEach(async () => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    fs.mkdirSync(TEST_GROUPS_DIR, { recursive: true });
    await runMigrations(await initTestDb());
    await seedAgent('ag-nano', 'Nano', 'nano');
    groupDir = seedWorkspace('nano');
    port = await getFreePort();
    adapter = createWebAdapter({ port, authToken: TEST_TOKEN });
    await adapter.setup(makeSetup());
  });

  afterEach(async () => {
    await adapter.teardown();
    await closeDb();
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  describe('listing', () => {
    it('lists the workspace root, directories first', async () => {
      const res = await request(port, 'GET', `/api/workspace/list${q('ag-nano', '')}`);
      expect(res.status).toBe(200);
      const body = jsonOf(res) as { folder: string; entries: Array<Record<string, unknown>> };
      expect(body.folder).toBe('nano');
      const names = body.entries.map((e) => e.name);
      expect(names.slice(0, 3)).toEqual(['.claude-fragments', 'memory', 'plugins']);
      expect(names).toContain('instructions.prepend.md');

      const instructions = body.entries.find((e) => e.name === 'instructions.prepend.md');
      expect(instructions).toMatchObject({ type: 'file', writable: true, path: 'instructions.prepend.md' });
      expect(typeof instructions!.size).toBe('number');
      expect(typeof instructions!.modified).toBe('string');
    });

    it('marks the container read-only set unwritable, with the reason', async () => {
      const res = await request(port, 'GET', `/api/workspace/list${q('ag-nano', '')}`);
      const entries = (jsonOf(res) as { entries: Array<Record<string, unknown>> }).entries;
      const claudeMd = entries.find((e) => e.name === 'CLAUDE.md')!;
      expect(claudeMd.writable).toBe(false);
      expect(String(claudeMd.reason)).toContain('instructions.prepend.md');
      expect(entries.find((e) => e.name === 'container.json')!.writable).toBe(false);
      expect(entries.find((e) => e.name === 'plugins')!.writable).toBe(false);
      expect(entries.find((e) => e.name === '.claude-fragments')!.writable).toBe(false);
    });

    it('lists a nested directory', async () => {
      const res = await request(port, 'GET', `/api/workspace/list${q('ag-nano', 'memory')}`);
      expect(res.status).toBe(200);
      const body = jsonOf(res) as { path: string; entries: Array<Record<string, unknown>> };
      expect(body.path).toBe('memory');
      expect(body.entries.map((e) => e.path)).toEqual(['memory/system', 'memory/index.md']);
    });

    it('reports a symlink as a symlink instead of resolving it', async () => {
      fs.symlinkSync('/app/CLAUDE.md', path.join(groupDir, '.claude-shared.md'));
      const res = await request(port, 'GET', `/api/workspace/list${q('ag-nano', '')}`);
      const entry = (jsonOf(res) as { entries: Array<Record<string, unknown>> }).entries.find(
        (e) => e.name === '.claude-shared.md',
      )!;
      expect(entry).toMatchObject({ type: 'symlink', writable: false });
    });

    it('404s an unknown group and a group with no directory', async () => {
      expect((await request(port, 'GET', `/api/workspace/list${q('ag-nope', '')}`)).status).toBe(404);
      await seedAgent('ag-ghost', 'Ghost', 'ghost');
      const res = await request(port, 'GET', `/api/workspace/list${q('ag-ghost', '')}`);
      expect(res.status).toBe(404);
      expect(String(jsonOf(res).error)).toContain('no workspace');
    });

    it('400s a file and a missing directory', async () => {
      expect((await request(port, 'GET', `/api/workspace/list${q('ag-nano', 'CLAUDE.md')}`)).status).toBe(400);
      expect((await request(port, 'GET', `/api/workspace/list${q('ag-nano', 'nope')}`)).status).toBe(404);
    });
  });

  describe('containment', () => {
    it('refuses traversal, however it is spelled', async () => {
      for (const bad of ['../../etc/passwd', 'memory/../../escape', '..']) {
        const res = await request(port, 'GET', `/api/workspace/file${q('ag-nano', bad)}`);
        expect(res.status).toBe(400);
        expect(jsonOf(res).error).toBe('invalid path');
      }
    });

    it('treats an absolute-looking path as workspace-relative', async () => {
      const res = await request(port, 'GET', `/api/workspace/file${q('ag-nano', '/memory/index.md')}`);
      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe('# Core Memory\n');
    });

    it('will not read through a symlink that points outside', async () => {
      const outside = path.join(TEST_ROOT, 'outside.md');
      fs.writeFileSync(outside, 'secret\n');
      fs.symlinkSync(outside, path.join(groupDir, 'link.md'));
      const res = await request(port, 'GET', `/api/workspace/file${q('ag-nano', 'link.md')}`);
      expect(res.status).toBe(400);
      expect(String(jsonOf(res).error)).toContain('symlink');
    });

    it('will not walk out through a symlinked directory', async () => {
      const outside = path.join(TEST_ROOT, 'elsewhere');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.md'), 'secret\n');
      fs.symlinkSync(outside, path.join(groupDir, 'escape'));

      expect((await request(port, 'GET', `/api/workspace/list${q('ag-nano', 'escape')}`)).status).toBe(400);
      const read = await request(port, 'GET', `/api/workspace/file${q('ag-nano', 'escape/secret.md')}`);
      expect(read.status).toBe(400);
      expect(String(jsonOf(read).error)).toContain('symlink');
    });
  });

  describe('reading', () => {
    it('returns the bytes, a strong ETag and no cache', async () => {
      const res = await request(port, 'GET', `/api/workspace/file${q('ag-nano', 'instructions.prepend.md')}`);
      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe('You are Nano.\n');
      expect(res.headers['content-type']).toBe('text/markdown');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(String(res.headers.etag)).toMatch(/^"[0-9a-f]{64}"$/);
    });

    it('answers HEAD with the same headers and no body', async () => {
      const head = await request(port, 'HEAD', `/api/workspace/file${q('ag-nano', 'memory/index.md')}`);
      const get = await request(port, 'GET', `/api/workspace/file${q('ag-nano', 'memory/index.md')}`);
      expect(head.status).toBe(200);
      expect(head.body.length).toBe(0);
      expect(head.headers.etag).toBe(get.headers.etag);
      expect(head.headers['content-length']).toBe(get.headers['content-length']);
    });

    it('404s a missing file', async () => {
      expect((await request(port, 'GET', `/api/workspace/file${q('ag-nano', 'memory/nope.md')}`)).status).toBe(404);
    });
  });

  describe('writing', () => {
    async function etagOf(rel: string): Promise<string> {
      const res = await request(port, 'GET', `/api/workspace/file${q('ag-nano', rel)}`);
      return String(res.headers.etag);
    }

    it('refuses a write with no precondition', async () => {
      const res = await request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'instructions.prepend.md')}`, {
        body: 'You are Nano II.\n',
      });
      expect(res.status).toBe(428);
      expect(String(jsonOf(res).error)).toContain('If-Match');
      expect(fs.readFileSync(path.join(groupDir, 'instructions.prepend.md'), 'utf8')).toBe('You are Nano.\n');
    });

    it('replaces a file when the ETag matches', async () => {
      const etag = await etagOf('instructions.prepend.md');
      const res = await request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'instructions.prepend.md')}`, {
        headers: { 'If-Match': etag },
        body: 'You are Nano II.\n',
      });
      expect(res.status).toBe(200);
      expect(jsonOf(res)).toMatchObject({ path: 'instructions.prepend.md', created: false, size: 17 });
      expect(fs.readFileSync(path.join(groupDir, 'instructions.prepend.md'), 'utf8')).toBe('You are Nano II.\n');
      expect(res.headers.etag).toBe(String(jsonOf(res).etag));
      expect(res.headers.etag).not.toBe(etag);
    });

    it('refuses a stale write — the agent got there first', async () => {
      const stale = await etagOf('memory/index.md');
      fs.writeFileSync(path.join(groupDir, 'memory', 'index.md'), '# Core Memory\n\n- the agent learned something\n');

      const res = await request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'memory/index.md')}`, {
        headers: { 'If-Match': stale },
        body: '# Core Memory\n\n- what the operator had on screen\n',
      });
      expect(res.status).toBe(412);
      expect(String(jsonOf(res).error)).toContain('changed since you read it');
      expect(fs.readFileSync(path.join(groupDir, 'memory', 'index.md'), 'utf8')).toContain('the agent learned');
    });

    it('overwrites unconditionally with If-Match: *', async () => {
      const res = await request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'memory/index.md')}`, {
        headers: { 'If-Match': '*' },
        body: '# replaced\n',
      });
      expect(res.status).toBe(200);
      expect(fs.readFileSync(path.join(groupDir, 'memory', 'index.md'), 'utf8')).toBe('# replaced\n');
    });

    it('creates with If-None-Match: *, and refuses the second time', async () => {
      const url = `/api/workspace/file${q('ag-nano', 'memory/people/witek.md')}`;
      const first = await request(port, 'PUT', url, {
        headers: { 'If-None-Match': '*' },
        body: '---\ntype: person\n---\n',
      });
      expect(first.status).toBe(201);
      expect(jsonOf(first)).toMatchObject({ created: true });
      expect(fs.readFileSync(path.join(groupDir, 'memory', 'people', 'witek.md'), 'utf8')).toContain('type: person');

      const second = await request(port, 'PUT', url, { headers: { 'If-None-Match': '*' }, body: 'again\n' });
      expect(second.status).toBe(412);
      expect(String(jsonOf(second).error)).toContain('already exists');
    });

    it('refuses If-Match on a file that does not exist', async () => {
      const res = await request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'memory/ghost.md')}`, {
        headers: { 'If-Match': '"deadbeef"' },
        body: 'x\n',
      });
      expect(res.status).toBe(412);
      expect(String(jsonOf(res).error)).toContain('does not exist');
    });

    it('refuses the container read-only set and says what to edit instead', async () => {
      for (const [rel, hint] of [
        ['CLAUDE.md', 'instructions.prepend.md'],
        ['container.json', 'ncl groups config update'],
        ['plugins/foo.md', 'plugin-data'],
        ['.claude-fragments/x.md', 'composer'],
      ] as const) {
        const res = await request(port, 'PUT', `/api/workspace/file${q('ag-nano', rel)}`, {
          headers: { 'If-Match': '*' },
          body: 'nope\n',
        });
        expect(res.status).toBe(403);
        expect(String(jsonOf(res).error)).toContain(hint);
      }
      expect(fs.readFileSync(path.join(groupDir, 'CLAUDE.md'), 'utf8')).toBe('<!-- composed -->\n');
    });

    it('will not replace a symlink with a regular file', async () => {
      fs.symlinkSync('/app/CLAUDE.md', path.join(groupDir, '.claude-shared.md'));
      fs.symlinkSync(path.join(TEST_ROOT, 'outside.md'), path.join(groupDir, 'link.md'));
      const res = await request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'link.md')}`, {
        headers: { 'If-Match': '*' },
        body: 'x\n',
      });
      expect(res.status).toBe(400);
      expect(String(jsonOf(res).error)).toContain('symlink');
    });

    it('rejects a body over the cap before reading it', async () => {
      const body = Buffer.alloc(9 * 1024 * 1024, 1);
      const res = await request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'big.bin')}`, {
        headers: { 'If-None-Match': '*', 'Content-Length': String(body.length) },
        body,
      });
      expect(res.status).toBe(413);
      expect(fs.existsSync(path.join(groupDir, 'big.bin'))).toBe(false);
    });

    it('cuts off an oversized body that declares no length', async () => {
      // Chunked, so the declared-length check cannot fire: `readBody` destroys
      // the request at the cap and the client sees a reset rather than a 413.
      // What matters is that nothing lands on disk.
      await expect(
        request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'big.bin')}`, {
          headers: { 'If-None-Match': '*', 'Transfer-Encoding': 'chunked' },
          body: Buffer.alloc(9 * 1024 * 1024, 1),
        }),
      ).rejects.toThrow();
      expect(fs.existsSync(path.join(groupDir, 'big.bin'))).toBe(false);
    });

    it('leaves no temp files behind', async () => {
      await request(port, 'PUT', `/api/workspace/file${q('ag-nano', 'memory/index.md')}`, {
        headers: { 'If-Match': '*' },
        body: '# replaced\n',
      });
      expect(fs.readdirSync(path.join(groupDir, 'memory')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    });
  });

  describe('deleting', () => {
    it('deletes a file the caller has seen', async () => {
      const read = await request(port, 'GET', `/api/workspace/file${q('ag-nano', 'memory/system/definition.md')}`);
      const res = await request(port, 'DELETE', `/api/workspace/file${q('ag-nano', 'memory/system/definition.md')}`, {
        headers: { 'If-Match': String(read.headers.etag) },
      });
      expect(res.status).toBe(200);
      expect(jsonOf(res)).toMatchObject({ deleted: true });
      expect(fs.existsSync(path.join(groupDir, 'memory', 'system', 'definition.md'))).toBe(false);
    });

    it('needs a precondition, and refuses a directory or a read-only path', async () => {
      expect((await request(port, 'DELETE', `/api/workspace/file${q('ag-nano', 'memory/index.md')}`)).status).toBe(428);
      expect(
        (
          await request(port, 'DELETE', `/api/workspace/file${q('ag-nano', 'memory')}`, {
            headers: { 'If-Match': '*' },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(port, 'DELETE', `/api/workspace/file${q('ag-nano', 'CLAUDE.md')}`, {
            headers: { 'If-Match': '*' },
          })
        ).status,
      ).toBe(403);
      expect(fs.existsSync(path.join(groupDir, 'CLAUDE.md'))).toBe(true);
    });
  });

  describe('the skills scope', () => {
    beforeEach(async () => {
      seedSharedSkill('welcome', 'description: Greet a new operator.\n');
      seedSharedSkill('agent-browser', 'description: Drive a real browser.\n');
      seedSkillStore('ag-nano', ['welcome', 'agent-browser'], ['house-style']);
    });

    it('lists the skills the container gets, with source and description', async () => {
      const res = await request(port, 'GET', `/api/workspace/list${qs('ag-nano', '')}`);
      expect(res.status).toBe(200);
      const body = jsonOf(res) as { scope: string; entries: Array<Record<string, unknown>> };
      expect(body.scope).toBe('skills');
      expect(body.entries.map((e) => e.name)).toEqual(['agent-browser', 'house-style', 'welcome']);
      expect(body.entries.find((e) => e.name === 'welcome')).toMatchObject({
        type: 'dir',
        path: 'welcome',
        source: 'shared',
        writable: false,
        description: 'Greet a new operator.',
      });
      expect(body.entries.find((e) => e.name === 'house-style')).toMatchObject({
        source: 'group',
        description: 'stamped one',
      });
    });

    it('lists inside a skill and reads a file out of it', async () => {
      const listing = await request(port, 'GET', `/api/workspace/list${qs('ag-nano', 'welcome')}`);
      expect(listing.status).toBe(200);
      const entries = (jsonOf(listing) as { entries: Array<Record<string, unknown>> }).entries;
      expect(entries.map((e) => e.path)).toEqual(['welcome/scripts', 'welcome/SKILL.md']);
      expect(entries.every((e) => e.writable === false)).toBe(true);

      const nested = await request(port, 'GET', `/api/workspace/list${qs('ag-nano', 'welcome/scripts')}`);
      expect((jsonOf(nested) as { entries: Array<Record<string, unknown>> }).entries.map((e) => e.name)).toEqual([
        'run.sh',
      ]);

      const file = await request(port, 'GET', `/api/workspace/file${qs('ag-nano', 'welcome/SKILL.md')}`);
      expect(file.status).toBe(200);
      expect(file.body.toString('utf8')).toContain('description: Greet a new operator.');
      expect(typeof file.headers.etag).toBe('string');
    });

    it('lists nothing for a group that has never spawned', async () => {
      await seedAgent('ag-fresh', 'Fresh', 'fresh');
      const res = await request(port, 'GET', `/api/workspace/list${qs('ag-fresh', '')}`);
      expect(res.status).toBe(200);
      expect((jsonOf(res) as { entries: unknown[] }).entries).toEqual([]);
    });

    it('omits a store entry whose files are not on the host', async () => {
      const store = seedSkillStore('ag-nano', []);
      fs.symlinkSync('/app/skills/deleted-upstream', path.join(store, 'deleted-upstream'));
      fs.symlinkSync('/etc', path.join(store, 'elsewhere'));
      const res = await request(port, 'GET', `/api/workspace/list${qs('ag-nano', '')}`);
      const names = (jsonOf(res) as { entries: Array<Record<string, unknown>> }).entries.map((e) => e.name);
      expect(names).not.toContain('deleted-upstream');
      expect(names).not.toContain('elsewhere');
    });

    it('refuses to escape a skill, and 404s an unknown one', async () => {
      expect((await request(port, 'GET', `/api/workspace/list${qs('ag-nano', 'welcome/../../etc')}`)).status).toBe(400);
      expect((await request(port, 'GET', `/api/workspace/file${qs('ag-nano', 'nope/SKILL.md')}`)).status).toBe(404);
      expect((await request(port, 'GET', `/api/workspace/list${qs('ag-missing', '')}`)).status).toBe(404);
    });

    it('is read-only: a write or a delete is refused before it touches disk', async () => {
      const put = await request(port, 'PUT', `/api/workspace/file${qs('ag-nano', 'welcome/SKILL.md')}`, {
        headers: { 'If-Match': '*' },
        body: 'overwritten\n',
      });
      expect(put.status).toBe(403);
      const del = await request(port, 'DELETE', `/api/workspace/file${qs('ag-nano', 'welcome/SKILL.md')}`, {
        headers: { 'If-Match': '*' },
      });
      expect(del.status).toBe(403);
      expect(fs.readFileSync(path.join(TEST_SHARED_SKILLS, 'welcome', 'SKILL.md'), 'utf8')).toContain('Greet a new');
    });

    it('400s an unknown scope rather than falling back to the workspace', async () => {
      const res = await request(port, 'GET', `/api/workspace/list${q('ag-nano', '')}&scope=bogus`);
      expect(res.status).toBe(400);
      expect(String(jsonOf(res).error)).toContain('scope');
    });
  });

  describe('the route itself', () => {
    it('401s without the bearer token, before touching the filesystem', async () => {
      const res = await request(port, 'GET', `/api/workspace/list${q('ag-nano', '')}`, { noAuth: true });
      expect(res.status).toBe(401);
    });

    it('400s with no group, 404s an unknown sub-route, 405s a bad method', async () => {
      expect((await request(port, 'GET', '/api/workspace/list?path=')).status).toBe(400);
      expect((await request(port, 'GET', `/api/workspace/nope${q('ag-nano', '')}`)).status).toBe(404);
      expect((await request(port, 'POST', `/api/workspace/file${q('ag-nano', 'x.md')}`)).status).toBe(405);
    });

    it('advertises the write methods and precondition headers on a preflight', async () => {
      const res = await request(port, 'OPTIONS', '/api/workspace/file', {
        headers: { Origin: 'http://localhost:5173' },
        noAuth: true,
      });
      expect(res.status).toBe(204);
      expect(String(res.headers['access-control-allow-methods'])).toContain('PUT');
      expect(String(res.headers['access-control-allow-methods'])).toContain('DELETE');
      expect(String(res.headers['access-control-allow-headers'])).toContain('if-match');
    });

    it('exposes ETag to a cross-origin reader', async () => {
      const res = await request(port, 'GET', `/api/workspace/file${q('ag-nano', 'memory/index.md')}`, {
        headers: { Origin: 'http://localhost:5173' },
      });
      expect(String(res.headers['access-control-expose-headers'])).toContain('ETag');
    });
  });
});
