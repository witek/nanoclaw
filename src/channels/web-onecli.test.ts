/**
 * Tests for `onecli` frames — the credential-vault surface over the web socket.
 *
 * The gateway is stubbed (it is another process, and the mutating half of the
 * catalog would attach real grants to a real vault), but everything on this
 * side of the seam is real: the catalog, the redactor, the agent-group
 * annotation against a real central DB, and — in the socket suite — the adapter
 * itself. The request the stub receives is asserted, so a wrong method, path or
 * body is a failure here rather than a 4xx nobody reads.
 */
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, initTestDb } from '../db/connection.js';
import { runMigrations } from '../db/migrations/index.js';
import { createWebAdapter } from './web.js';
import { onecliCapabilities, parseOneCLIFrame, redact, runOneCLI } from './web-onecli.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_DATA_DIR = path.join(os.tmpdir(), 'nanoclaw-test-web-onecli');
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  const nodePath = await import('path');
  const nodeOs = await import('os');
  return {
    ...actual,
    DATA_DIR: nodePath.join(nodeOs.tmpdir(), 'nanoclaw-test-web-onecli'),
    ONECLI_URL: 'http://gateway.test:10254',
    ONECLI_API_KEY: 'k-test',
  };
});

const GATEWAY = 'http://gateway.test:10254';

/** One recorded gateway call. */
interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A stub `fetch` that answers every call with `reply`, recording what it got. */
function stubFetch(reply: { status?: number; body?: unknown } = {}): {
  fetchImpl: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string, init: RequestInit = {}) => {
    calls.push({
      url: String(input),
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : null,
    });
    const status = reply.status ?? 200;
    const text = reply.body === undefined ? '' : JSON.stringify(reply.body);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: 'stub',
      text: () => Promise.resolve(text),
    } as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function seedAgent(id: string, name: string): Promise<void> {
  await createAgentGroup({
    id,
    name,
    folder: name.toLowerCase(),
    agent_provider: null,
    created_at: new Date().toISOString(),
  } as Parameters<typeof createAgentGroup>[0]);
}

describe('onecli catalog', () => {
  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await seedAgent('ag-nano', 'Nano');
  });

  afterEach(async () => {
    await closeDb();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  it('advertises a closed catalog with argument names and a mutation flag', () => {
    const caps = onecliCapabilities();
    expect(caps.map((c) => c.name)).toEqual([...caps.map((c) => c.name)].sort());
    expect(caps.find((c) => c.name === 'agents-list')).toMatchObject({ resource: 'agents', mutates: false, args: [] });
    expect(caps.find((c) => c.name === 'grants-attach-connection')).toMatchObject({
      resource: 'grants',
      mutates: true,
      args: ['agentId', 'connectionId', 'allow?', 'ask?'],
    });
    // Everything that writes says so — a UI confirms on this flag alone.
    expect(caps.filter((c) => c.mutates).every((c) => c.name.startsWith('grants-'))).toBe(true);
  });

  it('sends the bearer header and the gateway url from config', async () => {
    const { fetchImpl, calls } = stubFetch({ body: { status: 'ok' } });
    const res = await runOneCLI({ id: 'a', command: 'health', args: {} }, { fetchImpl });
    expect(res).toMatchObject({ id: 'a', ok: true, data: { status: 'ok' } });
    expect(calls[0]).toMatchObject({
      url: `${GATEWAY}/v1/health`,
      method: 'GET',
      headers: { Authorization: 'Bearer k-test' },
    });
  });

  it('redacts credential-bearing fields before they reach the client', async () => {
    const { fetchImpl } = stubFetch({
      body: [{ id: 'a1', identifier: 'ag-nano', accessToken: 'aoc_deadbeef', isDefault: false }],
    });
    const res = await runOneCLI({ id: 'b', command: 'agents-list', args: {} }, { fetchImpl });
    const rows = (res as { data: Array<Record<string, unknown>> }).data;
    expect(rows[0].accessToken).toBe('[redacted]');
    expect(JSON.stringify(res)).not.toContain('aoc_deadbeef');
  });

  it('leaves lookalike keys alone — redaction is exact-match', () => {
    expect(redact({ valueSource: 'inline', hasCredentials: true, value: 'sk-real' })).toEqual({
      valueSource: 'inline',
      hasCredentials: true,
      value: '[redacted]',
    });
    // A null stays null: "has no token" and "has one you may not see" differ.
    expect(redact({ accessToken: null })).toEqual({ accessToken: null });
  });

  it('annotates gateway agents with the NanoClaw agent group behind them', async () => {
    const { fetchImpl } = stubFetch({
      body: [
        { id: 'a1', identifier: 'ag-nano' },
        { id: 'a2', identifier: 'default' },
      ],
    });
    const res = await runOneCLI({ id: 'c', command: 'agents-list', args: {} }, { fetchImpl });
    const rows = (res as { data: Array<Record<string, unknown>> }).data;
    expect(rows[0].agentGroup).toEqual({ id: 'ag-nano', name: 'Nano' });
    // An agent no group here owns reads as null, which is the useful answer.
    expect(rows[1].agentGroup).toBeNull();
  });

  it('attaches a connection with full access when no tools are named', async () => {
    const { fetchImpl, calls } = stubFetch({ body: { ok: true } });
    const res = await runOneCLI(
      { id: 'd', command: 'grants-attach-connection', args: { agentId: 'a1', connectionId: 'c1' } },
      { fetchImpl },
    );
    expect(res).toMatchObject({ ok: true });
    expect(calls[0]).toMatchObject({
      url: `${GATEWAY}/v1/agents/a1/grants/connections/c1`,
      method: 'PUT',
      body: { access: 'full' },
    });
  });

  it('sends both arrays on a scoped grant, even when one is empty', async () => {
    // The gateway's union requires `allow` AND `ask` in the custom arm; a
    // missing one is a validation error, not a default.
    const { fetchImpl, calls } = stubFetch({ body: { ok: true } });
    await runOneCLI(
      {
        id: 'e',
        command: 'grants-attach-connection',
        args: { agentId: 'a1', connectionId: 'c1', allow: ['search_messages'] },
      },
      { fetchImpl },
    );
    expect(calls[0].body).toEqual({ access: 'custom', allow: ['search_messages'], ask: [] });
  });

  it('detaches with a DELETE and no body, and tolerates the empty response', async () => {
    const { fetchImpl, calls } = stubFetch({ status: 200 });
    const res = await runOneCLI(
      { id: 'f', command: 'grants-detach-secret', args: { agentId: 'a1', secretId: 's1' } },
      { fetchImpl },
    );
    expect(res).toMatchObject({ ok: true, data: null });
    expect(calls[0]).toMatchObject({ url: `${GATEWAY}/v1/agents/a1/grants/secrets/s1`, method: 'DELETE', body: null });
  });

  it('percent-encodes ids into the path', async () => {
    const { fetchImpl, calls } = stubFetch({ body: {} });
    await runOneCLI({ id: 'g', command: 'agents-grants', args: { agentId: 'a/../b' } }, { fetchImpl });
    expect(calls[0].url).toBe(`${GATEWAY}/v1/agents/a%2F..%2Fb/grants`);
  });

  it('accepts a space-separated command name', async () => {
    const parsed = parseOneCLIFrame({ id: 'h', command: 'grants attach-secret' });
    expect(parsed).toMatchObject({ command: 'grants-attach-secret' });
  });

  it('rejects an unknown command and a missing argument as results, not throws', async () => {
    const { fetchImpl, calls } = stubFetch({ body: {} });
    const unknown = await runOneCLI({ id: 'i', command: 'agents-nuke', args: {} }, { fetchImpl });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'unknown-command' } });

    const bad = await runOneCLI({ id: 'j', command: 'agents-grants', args: {} }, { fetchImpl });
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid-args' } });
    expect((bad as { error: { message: string } }).error.message).toContain('agentId');
    // Neither reached the gateway.
    expect(calls).toHaveLength(0);
  });

  it('maps gateway failures to typed errors, message intact', async () => {
    const notFound = stubFetch({ status: 404, body: { error: { message: 'Secret not found.' } } });
    const res = await runOneCLI(
      { id: 'k', command: 'grants-attach-secret', args: { agentId: 'a1', secretId: 'nope' } },
      { fetchImpl: notFound.fetchImpl },
    );
    expect(res).toMatchObject({ ok: false, error: { code: 'handler-error' } });
    expect((res as { error: { message: string } }).error.message).toContain('Secret not found.');

    const denied = stubFetch({ status: 401, body: { error: 'bad key' } });
    expect(await runOneCLI({ id: 'l', command: 'health', args: {} }, { fetchImpl: denied.fetchImpl })).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('reports an unreachable gateway as transport-error, not a hang', async () => {
    const fetchImpl = (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch;
    const res = await runOneCLI({ id: 'm', command: 'health', args: {} }, { fetchImpl });
    expect(res).toMatchObject({ ok: false, error: { code: 'transport-error' } });
    expect((res as { error: { message: string } }).error.message).toContain('ECONNREFUSED');
  });

  it('says so when the host has no gateway configured', async () => {
    const { fetchImpl, calls } = stubFetch({ body: {} });
    const res = await runOneCLI({ id: 'n', command: 'health', args: {} }, { fetchImpl, url: '' });
    expect(res).toMatchObject({ ok: false, error: { code: 'transport-error' } });
    expect((res as { error: { message: string } }).error.message).toContain('/init-onecli');
    expect(calls).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ socket */

const TEST_TOKEN = 'secret';

function bearerValue(token: string): string {
  return Buffer.from(token, 'utf8').toString('base64url');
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

function connect(url: string): {
  socket: WebSocket;
  open: Promise<void>;
  next(): Promise<Record<string, unknown>>;
} {
  const socket = new WebSocket(url, ['nanoclaw', `bearer.${bearerValue(TEST_TOKEN)}`]);
  const queue: Array<Record<string, unknown>> = [];
  let wake: (() => void) | null = null;

  socket.on('message', (data) => {
    queue.push(JSON.parse(data.toString()) as Record<string, unknown>);
    wake?.();
    wake = null;
  });

  const open = new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });

  async function next(): Promise<Record<string, unknown>> {
    if (queue.length === 0) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 2000);
      });
    }
    const frame = queue.shift();
    if (!frame) throw new Error('timed out waiting for frame');
    return frame;
  }

  return { socket, open, next };
}

function makeSetup(): ChannelSetup {
  return { onInbound: vi.fn(), onInboundEvent: vi.fn(), onMetadata: vi.fn(), onAction: vi.fn() };
}

describe('web channel onecli frames', () => {
  let adapter: ChannelAdapter;
  let port: number;
  let client: ReturnType<typeof connect>;
  let hello: Record<string, unknown>;

  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await seedAgent('ag-nano', 'Nano');
    // The adapter reads the global fetch, so the gateway is stubbed there.
    vi.stubGlobal(
      'fetch',
      stubFetch({ body: [{ id: 'a1', identifier: 'ag-nano', accessToken: 'aoc_live' }] }).fetchImpl,
    );
    port = await getFreePort();
    adapter = createWebAdapter({ port, authToken: TEST_TOKEN });
    await adapter.setup(makeSetup());
    client = connect(`ws://127.0.0.1:${port}`);
    await client.open;
    hello = await client.next();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    client.socket.close();
    await adapter.teardown();
    await closeDb();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  async function onecli(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
    client.socket.send(JSON.stringify({ type: 'onecli', ...frame }));
    return client.next();
  }

  it('advertises the vault menu on hello, separately from hello.capabilities', () => {
    const info = hello.onecli as { configured: boolean; url: string; commands: Array<{ name: string }> };
    expect(info.configured).toBe(true);
    expect(info.url).toBe(GATEWAY);
    expect(info.commands.map((c) => c.name)).toContain('grants-attach-connection');
    // The `ncl` menu is unchanged and does not gain vault commands.
    const caps = hello.capabilities as Array<{ name: string }>;
    expect(caps.some((c) => c.name.startsWith('grants-'))).toBe(false);
  });

  it('runs a vault read and answers with a redacted result', async () => {
    const res = await onecli({ id: 'o1', command: 'agents-list' });
    expect(res).toMatchObject({ type: 'onecli-result', id: 'o1', ok: true });
    expect(JSON.stringify(res)).not.toContain('aoc_live');
    expect((res.data as Array<Record<string, unknown>>)[0].agentGroup).toEqual({ id: 'ag-nano', name: 'Nano' });
  });

  it('rejects a malformed frame with a plain error — there is nothing to correlate to', async () => {
    expect(await onecli({ id: 'o2' })).toMatchObject({ type: 'error', error: 'onecli frame requires a command' });
    expect(await onecli({ id: 'o3', command: 'health', args: [] })).toMatchObject({
      type: 'error',
      error: 'onecli args must be an object',
    });
  });

  it('answers only the socket that asked', async () => {
    const other = connect(`ws://127.0.0.1:${port}`);
    await other.open;
    await other.next(); // hello
    const seen: Array<Record<string, unknown>> = [];
    other.socket.on('message', (d) => seen.push(JSON.parse(d.toString()) as Record<string, unknown>));

    expect(await onecli({ id: 'o4', command: 'agents-list' })).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.filter((f) => f.type === 'onecli-result')).toHaveLength(0);
    other.socket.close();
  });
});
