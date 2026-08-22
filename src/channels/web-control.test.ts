/**
 * Tests for `control` frames — the `ncl` surface over the web socket.
 *
 * Runs against a real in-memory central DB and the real command registry: the
 * point of the feature is that the client reaches the SAME dispatcher `ncl`
 * reaches, so stubbing either end would test the stub.
 */
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { createAgentGroup, getAgentGroup } from '../db/agent-groups.js';
import { closeDb, initTestDb } from '../db/connection.js';
import { runMigrations } from '../db/migrations/index.js';
import { createWebAdapter } from './web.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_DATA_DIR = path.join(os.tmpdir(), 'nanoclaw-test-web-control');
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  const nodePath = await import('path');
  const nodeOs = await import('os');
  return { ...actual, DATA_DIR: nodePath.join(nodeOs.tmpdir(), 'nanoclaw-test-web-control') };
});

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

async function seedAgent(id: string, name: string): Promise<void> {
  await createAgentGroup({
    id,
    name,
    folder: name.toLowerCase(),
    agent_provider: null,
    created_at: new Date().toISOString(),
  } as Parameters<typeof createAgentGroup>[0]);
}

describe('web channel control frames', () => {
  let adapter: ChannelAdapter;
  let port: number;
  let client: ReturnType<typeof connect>;
  let hello: Record<string, unknown>;

  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await seedAgent('ag-nano', 'Nano');
    port = await getFreePort();
    adapter = createWebAdapter({ port, authToken: TEST_TOKEN });
    await adapter.setup(makeSetup());
    client = connect(`ws://127.0.0.1:${port}`);
    await client.open;
    hello = await client.next();
  });

  afterEach(async () => {
    client.socket.close();
    await adapter.teardown();
    await closeDb();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  /** Send a control frame and wait for its result. */
  async function control(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
    client.socket.send(JSON.stringify({ type: 'control', ...frame }));
    return client.next();
  }

  it('advertises the command registry in hello.capabilities', async () => {
    expect(hello.protocol).toBe(12);
    const caps = hello.capabilities as Array<{ name: string; description: string; resource?: string; access: string }>;
    expect(caps.length).toBeGreaterThan(10);
    const listGroups = caps.find((c) => c.name === 'groups-list');
    expect(listGroups).toMatchObject({ resource: 'groups', access: 'open' });
    expect(listGroups!.description).toBeTruthy();
    // `hidden` commands are omitted, exactly as `ncl help` omits them.
    expect(caps.every((c) => c.access === 'open' || c.access === 'approval')).toBe(true);
  });

  it('runs a read command and returns the rows', async () => {
    const res = await control({ id: 'r1', command: 'groups-list' });
    expect(res).toMatchObject({ type: 'control-result', id: 'r1', ok: true });
    expect(res.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'ag-nano' })]));
  });

  it('accepts a space-separated command with a trailing target id', async () => {
    const res = await control({ id: 'r2', command: 'groups get ag-nano' });
    expect(res).toMatchObject({ id: 'r2', ok: true });
    expect(res.data).toMatchObject({ id: 'ag-nano', name: 'Nano' });
  });

  it('writes through to the DB — no agent, no approval card', async () => {
    const res = await control({ id: 'r3', command: 'groups-update', args: { id: 'ag-nano', name: 'Nano II' } });
    expect(res).toMatchObject({ id: 'r3', ok: true });
    expect((await getAgentGroup('ag-nano'))!.name).toBe('Nano II');
  });

  it('reports an unknown command as a failed result, not a dropped frame', async () => {
    const res = await control({ id: 'r4', command: 'groups-explode' });
    expect(res).toMatchObject({ type: 'control-result', id: 'r4', ok: false });
    expect((res.error as { code: string }).code).toBe('unknown-command');
  });

  it('surfaces a rejected command as a result, message intact', async () => {
    // Whether a bad call lands as `invalid-args` or `handler-error` is the
    // dispatcher's business; what the adapter owes the client is the frame.
    const res = await control({ id: 'r5', command: 'wirings-create', args: {} });
    expect(res).toMatchObject({ type: 'control-result', id: 'r5', ok: false });
    expect((res.error as { message: string }).message).toBeTruthy();
  });

  it('answers --help without executing', async () => {
    const res = await control({ id: 'r6', command: 'groups-delete', args: { help: true } });
    expect(res).toMatchObject({ id: 'r6', ok: true });
    expect(String(res.human)).toContain('groups');
    expect(await getAgentGroup('ag-nano')).toBeTruthy();
  });

  it('rejects a frame with no command, and one with non-object args', async () => {
    expect(await control({ id: 'r7' })).toMatchObject({
      type: 'error',
      error: 'control frame requires a command',
    });
    expect(await control({ id: 'r8', command: 'groups-list', args: [] })).toMatchObject({
      type: 'error',
      error: 'control args must be an object',
    });
  });

  it('echoes a generated id when the client omits one', async () => {
    const res = await control({ command: 'groups-list' });
    expect(res.ok).toBe(true);
    expect(typeof res.id).toBe('string');
    expect(String(res.id).length).toBeGreaterThan(0);
  });

  it('answers only the socket that asked', async () => {
    const other = connect(`ws://127.0.0.1:${port}`);
    await other.open;
    await other.next(); // hello

    const seen: Array<Record<string, unknown>> = [];
    other.socket.on('message', (d) => seen.push(JSON.parse(d.toString()) as Record<string, unknown>));

    const res = await control({ id: 'r9', command: 'groups-list' });
    expect(res.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.filter((f) => f.type === 'control-result')).toHaveLength(0);
    other.socket.close();
  });

  it('needs the token like every other frame — the upgrade is the gate', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, ['nanoclaw', 'bearer.d3Jvbmc']);
    await expect(
      new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      }),
    ).rejects.toThrow(/401/);
  });
});
