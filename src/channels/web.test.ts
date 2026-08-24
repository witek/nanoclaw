/**
 * Tests for the v2 web channel adapter.
 *
 * Exercises the WebSocket surface (hello / new / message / ack / history /
 * rename / auth), the one-messaging-group-per-conversation model that keeps
 * conversations isolated and lets each pick its own agent, and the
 * ChannelAdapter lifecycle. Runs against a real in-memory central DB — the
 * conversation registry IS the DB, so mocking it would test nothing.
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
import { getMessagingGroupAgents, getMessagingGroupsByChannel } from '../db/messaging-groups.js';
import { runMigrations } from '../db/migrations/index.js';
import { createWebAdapter, resolveAuthToken } from './web.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Attachments are written to DATA_DIR/web-files and never pruned, so point
// the store at a temp dir the suite can delete wholesale.
// The literal is repeated inside the factory because vi.mock is hoisted above
// every top-level binding in this file.
const TEST_DATA_DIR = path.join(os.tmpdir(), 'nanoclaw-test-web-adapter');
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  const nodePath = await import('path');
  const nodeOs = await import('os');
  return { ...actual, DATA_DIR: nodePath.join(nodeOs.tmpdir(), 'nanoclaw-test-web-adapter') };
});

/** Fetch a path off the adapter's own HTTP server. */
async function httpGet(
  port: number,
  urlPath: string,
  method: 'GET' | 'HEAD' = 'GET',
  headers: http.OutgoingHttpHeaders = { Authorization: `Bearer ${TEST_TOKEN}` },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    // agent:false — the default global agent keeps the socket alive, which
    // makes the adapter's server.close() in teardown block for seconds.
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c as Buffer));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeSetup(overrides: Partial<ChannelSetup> = {}): ChannelSetup {
  return {
    onInbound: vi.fn(),
    onInboundEvent: vi.fn(),
    onMetadata: vi.fn(),
    onAction: vi.fn(),
    ...overrides,
  };
}

/** Ask the OS for a free port, then immediately release it. Small race window
 * before the adapter grabs it, but sufficient for local test use. */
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

/** Connect and collect frames; `next()` awaits the next frame to arrive. */
/** Every adapter in this suite is authenticated — there is no no-auth mode. */
const TEST_TOKEN = 'secret';

/** The credential half of the subprotocol pair, as a browser client builds it. */
function bearerValue(token: string): string {
  return Buffer.from(token, 'utf8').toString('base64url');
}

function connect(
  url: string,
  protocols: string | string[] = ['nanoclaw', `bearer.${bearerValue(TEST_TOKEN)}`],
): {
  socket: WebSocket;
  open: Promise<void>;
  next(): Promise<Record<string, unknown>>;
} {
  const socket = new WebSocket(url, protocols);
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
        setTimeout(resolve, 1000);
      });
    }
    const frame = queue.shift();
    if (!frame) throw new Error('timed out waiting for frame');
    return frame;
  }

  return { socket, open, next };
}

/** Seed an agent group the conversation can be wired to. */
async function seedAgent(id: string, name: string): Promise<void> {
  await createAgentGroup({
    id,
    name,
    folder: name.toLowerCase(),
    agent_provider: null,
    created_at: new Date().toISOString(),
  } as Parameters<typeof createAgentGroup>[0]);
}

/** Open a client and swallow the hello frame, returning its payload. */
async function connected(port: number): Promise<{
  client: ReturnType<typeof connect>;
  hello: Record<string, unknown>;
}> {
  const client = connect(`ws://127.0.0.1:${port}`);
  await client.open;
  return { client, hello: await client.next() };
}

/** Create a conversation on the given agent and return its id. */
async function newConversation(
  client: ReturnType<typeof connect>,
  agentGroupId: string,
  title?: string,
): Promise<string> {
  client.socket.send(JSON.stringify({ type: 'new', agentGroupId, ...(title ? { title } : {}) }));
  const frame = await client.next();
  return (frame.conversation as { id: string }).id;
}

describe('web channel adapter', () => {
  let adapter: ChannelAdapter;
  let port: number;
  let setup: ChannelSetup;

  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await seedAgent('ag-nano', 'Nano');
    await seedAgent('ag-scout', 'Scout');
    port = await getFreePort();
    adapter = createWebAdapter({ port, authToken: TEST_TOKEN });
    setup = makeSetup();
    await adapter.setup(setup);
  });

  afterEach(async () => {
    await adapter.teardown();
    await closeDb();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  it('offers the available agents and no conversations yet', async () => {
    const { client, hello } = await connected(port);
    expect(hello).toMatchObject({ type: 'hello', protocol: 14, conversations: [] });
    expect(hello.agents).toEqual(
      expect.arrayContaining([
        { id: 'ag-nano', name: 'Nano' },
        { id: 'ag-scout', name: 'Scout' },
      ]),
    );
    client.socket.close();
  });

  it('carries host liveness on hello, including other adapters', async () => {
    const { client, hello } = await connected(port);
    expect(hello.host).toMatchObject({
      assistantName: expect.any(String),
      uptime: expect.any(Number),
      adapters: expect.any(Array),
    });
    client.socket.close();
  });

  it('answers a stats frame with host, tokens and 24 hourly buckets', async () => {
    const { client } = await connected(port);
    client.socket.send(JSON.stringify({ type: 'stats' }));

    const frame = await client.next();
    expect(frame).toMatchObject({ type: 'stats' });
    expect(frame.host).toMatchObject({ assistantName: expect.any(String) });
    expect((frame.tokens as { totals: unknown }).totals).toMatchObject({ requests: expect.any(Number) });
    expect(frame.activity).toHaveLength(24);
    client.socket.close();
  });

  it('answers a usage frame for a conversation with no turns yet, rather than erroring', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano', 'Fresh');
    client.socket.send(JSON.stringify({ type: 'usage', conversationId: id }));

    // No session exists until the first message routes, so there is no reading
    // to give — an empty `usage` frame, not an error.
    expect(await client.next()).toEqual({ type: 'usage', conversationId: id, supported: true });
    client.socket.close();
  });

  it('rejects a usage frame for a conversation it does not know', async () => {
    const { client } = await connected(port);
    client.socket.send(JSON.stringify({ type: 'usage', conversationId: 'c-nope' }));
    expect(await client.next()).toMatchObject({ type: 'error', error: 'unknown conversationId' });
    client.socket.close();
  });

  it('backs each conversation with its own messaging group and wiring', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano', 'Deploy notes');

    const mg = (await getMessagingGroupsByChannel('web')).find((m) => m.platform_id === id);
    expect(mg).toMatchObject({ channel_type: 'web', name: 'Deploy notes', is_group: 0 });
    expect((await getMessagingGroupAgents(mg!.id))[0]).toMatchObject({
      agent_group_id: 'ag-nano',
      engage_mode: 'pattern',
    });
    client.socket.close();
  });

  it('wires different conversations to different agents', async () => {
    const { client } = await connected(port);
    const toNano = await newConversation(client, 'ag-nano', 'Ask Nano');
    const toScout = await newConversation(client, 'ag-scout', 'Ask Scout');

    const wiringFor = async (platformId: string) => {
      const mg = (await getMessagingGroupsByChannel('web')).find((m) => m.platform_id === platformId)!;
      return (await getMessagingGroupAgents(mg.id))[0].agent_group_id;
    };
    expect(await wiringFor(toNano)).toBe('ag-nano');
    expect(await wiringFor(toScout)).toBe('ag-scout');
    client.socket.close();
  });

  it('reports the agent on the conversation so the UI can label it', async () => {
    const { client } = await connected(port);
    client.socket.send(JSON.stringify({ type: 'new', agentGroupId: 'ag-scout' }));

    expect(await client.next()).toMatchObject({
      type: 'conversation',
      conversation: { agentGroupId: 'ag-scout', agentName: 'Scout' },
    });
    client.socket.close();
  });

  it('refuses a conversation for an unknown agent', async () => {
    const { client } = await connected(port);
    client.socket.send(JSON.stringify({ type: 'new', agentGroupId: 'ag-nope' }));

    expect(await client.next()).toMatchObject({ type: 'error' });
    expect(await getMessagingGroupsByChannel('web')).toEqual([]);
    client.socket.close();
  });

  it('routes each conversation on its own platform id', async () => {
    const { client } = await connected(port);
    const first = await newConversation(client, 'ag-nano');
    const second = await newConversation(client, 'ag-scout');

    client.socket.send(JSON.stringify({ type: 'message', conversationId: first, text: 'one' }));
    await client.next(); // ack
    await client.next(); // echo of the user turn
    client.socket.send(JSON.stringify({ type: 'message', conversationId: second, text: 'two' }));
    await client.next(); // ack
    await client.next(); // echo of the user turn

    const calls = (setup.onInbound as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0]).toBe(first);
    expect(calls[1][0]).toBe(second);
    expect(calls[0][1]).toBeNull(); // no thread ids — the group IS the conversation
    // One operator, one user id: deriving it per conversation would mint an
    // unknown sender each time and `strict` would drop every message.
    expect(calls[0][2].content.senderId).toBe('web:default');
    expect(calls[1][2].content.senderId).toBe('web:default');
    client.socket.close();
  });

  it('refuses a message for an unknown conversation', async () => {
    const { client } = await connected(port);
    client.socket.send(JSON.stringify({ type: 'message', conversationId: 'c-nope', text: 'hi' }));

    expect(await client.next()).toMatchObject({ type: 'error' });
    expect(setup.onInbound).not.toHaveBeenCalled();
    client.socket.close();
  });

  it('rejects an empty message instead of waking the agent', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');

    client.socket.send(JSON.stringify({ type: 'message', conversationId: id, text: '   ' }));

    expect(await client.next()).toMatchObject({ type: 'error' });
    expect(setup.onInbound).not.toHaveBeenCalled();
    client.socket.close();
  });

  it('pushes a delivered reply tagged with its conversation', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');

    const messageId = await adapter.deliver(id, null, { kind: 'chat', content: { text: 'agent reply' } });

    expect(messageId).toBeTruthy();
    expect(await client.next()).toMatchObject({
      type: 'message',
      conversationId: id,
      role: 'agent',
      text: 'agent reply',
    });
    client.socket.close();
  });

  it('echoes the operator turn to every socket, tagged as a user message', async () => {
    const { client } = await connected(port);
    const other = await connected(port);
    const id = await newConversation(client, 'ag-nano');
    await other.client.next(); // the `conversation` frame from the sibling tab

    client.socket.send(JSON.stringify({ type: 'message', conversationId: id, text: 'typed here' }));

    expect(await client.next()).toMatchObject({ type: 'ack', conversationId: id });
    // The sender sees its own turn as a message too, so the transcript can be
    // rendered from the stream alone rather than from optimistic local state.
    expect(await client.next()).toMatchObject({
      type: 'message',
      conversationId: id,
      role: 'user',
      text: 'typed here',
    });
    expect(await other.client.next()).toMatchObject({
      type: 'message',
      conversationId: id,
      role: 'user',
      text: 'typed here',
    });
    client.socket.close();
    other.client.socket.close();
  });

  it('pushes attachment refs on the reply and serves the bytes over HTTP', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');

    await adapter.deliver(id, null, {
      kind: 'chat',
      content: { text: 'here is the chart' },
      files: [{ filename: 'chart.png', data: Buffer.from('png bytes') }],
    });

    const frame = (await client.next()) as { files: Array<{ filename: string; size: number; url: string }> };
    expect(frame).toMatchObject({ type: 'message', role: 'agent', text: 'here is the chart' });
    expect(frame.files).toEqual([{ filename: 'chart.png', size: 9, url: expect.stringContaining('/api/files/') }]);

    // The frame carries no bytes; the client fetches them off the same server.
    const res = await httpGet(port, frame.files[0].url);
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('png bytes');
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-length']).toBe('9');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    client.socket.close();
  });

  it('delivers a file that arrives with no caption', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');

    const messageId = await adapter.deliver(id, null, {
      kind: 'chat',
      content: { text: '' },
      files: [{ filename: 'notes.txt', data: Buffer.from('body') }],
    });

    // Text-only emptiness used to end delivery here — a bare attachment is
    // still a turn and must reach the client.
    expect(messageId).toBeTruthy();
    expect(await client.next()).toMatchObject({
      type: 'message',
      role: 'agent',
      text: '',
      files: [{ filename: 'notes.txt' }],
    });
    client.socket.close();
  });

  it('answers HEAD with the metadata and no body', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');
    await adapter.deliver(id, null, {
      kind: 'chat',
      content: { text: 'x' },
      files: [{ filename: 'a.txt', data: Buffer.from('hello') }],
    });
    const frame = (await client.next()) as { files: Array<{ url: string }> };

    const res = await httpGet(port, frame.files[0].url, 'HEAD');
    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBe('5');
    expect(res.body).toHaveLength(0);
    client.socket.close();
  });

  it('serves a non-inline type as a download', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');
    await adapter.deliver(id, null, {
      kind: 'chat',
      content: { text: 'x' },
      files: [{ filename: 'page.html', data: Buffer.from('<script>alert(1)</script>') }],
    });
    const frame = (await client.next()) as { files: Array<{ url: string }> };

    const res = await httpGet(port, frame.files[0].url);
    // Rendering agent-authored HTML in place would run it against the client
    // app's origin, so it downloads instead.
    expect(res.headers['content-disposition']).toContain('attachment');
    client.socket.close();
  });

  it('404s an unknown or traversing file path without leaking which', async () => {
    expect((await httpGet(port, '/api/files/web-out-nope/a.txt')).status).toBe(404);
    expect((await httpGet(port, '/api/files/..%2F..%2Fetc/passwd')).status).toBe(404);
    expect((await httpGet(port, '/api/files/web-out-1/..%2F..%2Fpasswd')).status).toBe(404);
    expect((await httpGet(port, '/api/files/')).status).toBe(404);
  });

  it('refuses delivery to an unknown conversation instead of swallowing it', async () => {
    // A silent `undefined` here reads as a successful send to every caller —
    // which is how approval cards were lost (tickets/007).
    await expect(adapter.deliver('c-nope', null, { kind: 'chat', content: { text: 'x' } })).rejects.toThrow(
      /no conversation/,
    );
  });

  it('serves history from the session DBs, empty before a session exists', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');

    client.socket.send(JSON.stringify({ type: 'history', conversationId: id }));

    // No session until the first message is routed, so nothing to replay —
    // the live push below is deliberately NOT retained by the adapter.
    expect(await client.next()).toMatchObject({ type: 'history', conversationId: id, turns: [], hasMore: false });
    client.socket.close();
  });

  it('refuses history for an unknown conversation', async () => {
    const { client } = await connected(port);
    client.socket.send(JSON.stringify({ type: 'history', conversationId: 'c-nope' }));

    expect(await client.next()).toMatchObject({ type: 'error', error: 'unknown conversationId' });
    client.socket.close();
  });

  it('renames a conversation and persists it to the messaging group', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');

    client.socket.send(JSON.stringify({ type: 'rename', conversationId: id, title: 'Renamed' }));

    expect(await client.next()).toMatchObject({ type: 'conversation', conversation: { id, title: 'Renamed' } });
    expect((await getMessagingGroupsByChannel('web')).find((m) => m.platform_id === id)?.name).toBe('Renamed');
    client.socket.close();
  });

  it('stops listening after teardown', async () => {
    await adapter.teardown();
    expect(adapter.isConnected()).toBe(false);
  });
});

describe('web channel conversation registry', () => {
  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await seedAgent('ag-nano', 'Nano');
  });

  afterEach(() => closeDb());

  it('rebuilds conversations from the DB across a restart', async () => {
    const firstPort = await getFreePort();
    const first = createWebAdapter({ port: firstPort, authToken: TEST_TOKEN });
    await first.setup(makeSetup());

    const { client } = await connected(firstPort);
    const id = await newConversation(client, 'ag-nano', 'Persisted');
    client.socket.close();
    await first.teardown();

    const secondPort = await getFreePort();
    const second = createWebAdapter({ port: secondPort, authToken: TEST_TOKEN });
    await second.setup(makeSetup());

    const reopened = await connected(secondPort);
    expect(reopened.hello.conversations).toEqual([
      expect.objectContaining({ id, title: 'Persisted', agentGroupId: 'ag-nano', agentName: 'Nano' }),
    ]);
    reopened.client.socket.close();
    await second.teardown();
  });
});

describe('web channel adapter auth', () => {
  beforeEach(async () => {
    await runMigrations(await initTestDb());
  });

  afterEach(() => closeDb());

  it('rejects an upgrade without the token and accepts the bearer subprotocol', async () => {
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: 'secret' });
    await adapter.setup(makeSetup());

    await expect(connect(`ws://127.0.0.1:${port}`, []).open).rejects.toThrow();
    // The query parameter is gone, not merely deprecated.
    await expect(connect(`ws://127.0.0.1:${port}/?token=secret`, []).open).rejects.toThrow();
    // Naming the plain subprotocol proves nothing without the credential.
    await expect(connect(`ws://127.0.0.1:${port}`, ['nanoclaw']).open).rejects.toThrow();

    const client = connect(`ws://127.0.0.1:${port}`, ['nanoclaw', `bearer.${bearerValue('secret')}`]);
    await client.open;
    expect(await client.next()).toMatchObject({ type: 'hello', protocol: 14 });
    // The credential-bearing subprotocol must not come back in the 101 — the
    // server selects the plain one, or the token lands in a response header.
    expect(client.socket.protocol).toBe('nanoclaw');
    client.socket.close();

    await adapter.teardown();
  });

  it('refuses an upgrade from a disallowed origin even with the right token', async () => {
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: TEST_TOKEN });
    await adapter.setup(makeSetup());

    // A page the operator happens to visit can dial a loopback WebSocket — the
    // handshake is exempt from the same-origin policy — but it cannot forge
    // `Origin`, and it is the browser that stamps it.
    const hostile = new WebSocket(`ws://127.0.0.1:${port}`, ['nanoclaw', `bearer.${bearerValue(TEST_TOKEN)}`], {
      origin: 'https://evil.example',
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        hostile.once('open', () => resolve());
        hostile.once('error', reject);
      }),
    ).rejects.toThrow();

    // A UI in development is on loopback, which the default policy allows.
    const dev = new WebSocket(`ws://127.0.0.1:${port}`, ['nanoclaw', `bearer.${bearerValue(TEST_TOKEN)}`], {
      origin: 'http://localhost:5173',
    });
    await new Promise<void>((resolve, reject) => {
      dev.once('open', () => resolve());
      dev.once('error', reject);
    });
    dev.close();

    await adapter.teardown();
  });

  it('accepts an Authorization header on the upgrade, for non-browser clients', async () => {
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: 'secret' });
    await adapter.setup(makeSetup());

    // `ws` in Node can do what a browser cannot: set the header directly.
    const withHeader = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: 'Bearer secret' },
    });
    await new Promise<void>((resolve, reject) => {
      withHeader.once('open', () => resolve());
      withHeader.once('error', reject);
    });
    // No subprotocol offered, so none selected.
    expect(withHeader.protocol).toBe('');
    withHeader.close();

    await adapter.teardown();
  });

  it('gates the file route on the bearer header, not a query parameter', async () => {
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: 'secret' });
    await adapter.setup(makeSetup());
    await seedAgent('ag-nano', 'Nano');

    const client = connect(`ws://127.0.0.1:${port}`, ['nanoclaw', `bearer.${bearerValue('secret')}`]);
    await client.open;
    await client.next(); // hello
    const id = await newConversation(client, 'ag-nano');
    await adapter.deliver(id, null, {
      kind: 'chat',
      content: { text: 'x' },
      files: [{ filename: 'a.txt', data: Buffer.from('hello') }],
    });
    const frame = (await client.next()) as { files: Array<{ url: string }> };
    const url = frame.files[0].url;

    expect((await httpGet(port, url, 'GET', {})).status).toBe(401);
    expect((await httpGet(port, `${url}?token=secret`, 'GET', {})).status).toBe(401);
    // A browser cannot set a header on an <img src>, so it fetches the bytes in
    // script and makes a blob URL of them — which is this request.
    const ok = await httpGet(port, url, 'GET', { Authorization: 'Bearer secret' });
    expect(ok.status).toBe(200);
    expect(ok.body.toString()).toBe('hello');

    client.socket.close();
    await adapter.teardown();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });
});

describe('web channel auth token resolution', () => {
  const dir = path.join(os.tmpdir(), 'nanoclaw-test-web-token');
  const tokenPath = path.join(dir, 'web-auth-token');

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('prefers what the operator configured and writes nothing', async () => {
    expect(resolveAuthToken('configured', tokenPath)).toBe('configured');
    expect(fs.existsSync(tokenPath)).toBe(false);
  });

  it('mints a token when none is configured, 0600, and reuses it after', async () => {
    const minted = resolveAuthToken(null, tokenPath);
    expect(minted.length).toBeGreaterThanOrEqual(32);
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
    // Stable across restarts, or every restart would lock the client out.
    expect(resolveAuthToken(null, tokenPath)).toBe(minted);
  });

  it('re-mints when the stored file is empty rather than opening the port', async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tokenPath, '   \n');
    const minted = resolveAuthToken(null, tokenPath);
    expect(minted.trim().length).toBeGreaterThanOrEqual(32);
  });
});

/** POST raw bytes to the upload endpoint, as a browser's fetch would. */
async function httpPost(
  port: number,
  urlPath: string,
  body: Buffer,
  extraHeaders: http.OutgoingHttpHeaders = { Authorization: `Bearer ${TEST_TOKEN}` },
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        agent: false,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, ...extraHeaders },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString();
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            /* non-JSON body — leave it empty, the status is what matters */
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('web channel client uploads', () => {
  let adapter: ChannelAdapter;
  let port: number;
  let setup: ChannelSetup;

  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await seedAgent('ag-nano', 'Nano');
    port = await getFreePort();
    adapter = createWebAdapter({ port, authToken: TEST_TOKEN });
    setup = makeSetup();
    await adapter.setup(setup);
  });

  afterEach(async () => {
    await adapter.teardown();
    await closeDb();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  /** Stage one file and return the id a `message` frame would claim. */
  async function upload(filename: string, body: string): Promise<string> {
    const res = await httpPost(port, `/api/uploads?filename=${encodeURIComponent(filename)}`, Buffer.from(body));
    expect(res.status).toBe(200);
    return res.json.uploadId as string;
  }

  it('hands the agent the bytes as a base64 attachment', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');
    const uploadId = await upload('report.pdf', 'PDFBYTES');

    client.socket.send(
      JSON.stringify({ type: 'message', conversationId: id, text: 'have a look', uploadIds: [uploadId] }),
    );
    await client.next(); // ack

    expect(setup.onInbound).toHaveBeenCalledTimes(1);
    const [, , inbound] = (setup.onInbound as ReturnType<typeof vi.fn>).mock.calls[0];
    const content = inbound.content as { text: string; attachments: Array<Record<string, unknown>> };
    expect(content.text).toBe('have a look');
    expect(content.attachments).toHaveLength(1);
    // The shape the host's own inbound pipeline consumes: base64 `data` under
    // `name`, which extractAttachmentFiles stages into the session inbox.
    expect(content.attachments[0]).toMatchObject({
      type: 'file',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      size: 8,
    });
    expect(Buffer.from(content.attachments[0].data as string, 'base64').toString()).toBe('PDFBYTES');

    client.socket.close();
  });

  it('echoes the upload back on the sender own turn, fetchable by url', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');
    const uploadId = await upload('photo.png', 'PNGBYTES');

    client.socket.send(JSON.stringify({ type: 'message', conversationId: id, text: '', uploadIds: [uploadId] }));
    await client.next(); // ack
    const frame = (await client.next()) as {
      role: string;
      files: Array<{ filename: string; size: number; url: string }>;
    };

    expect(frame.role).toBe('user');
    expect(frame.files).toHaveLength(1);
    expect(frame.files[0]).toMatchObject({ filename: 'photo.png', size: 8 });

    const fetched = await httpGet(port, frame.files[0].url);
    expect(fetched.status).toBe(200);
    expect(fetched.body.toString()).toBe('PNGBYTES');

    client.socket.close();
  });

  it('accepts a file with no caption as a turn', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');
    const uploadId = await upload('silent.txt', 'x');

    client.socket.send(JSON.stringify({ type: 'message', conversationId: id, text: '', uploadIds: [uploadId] }));

    expect((await client.next()).type).toBe('ack');
    expect(setup.onInbound).toHaveBeenCalledTimes(1);

    client.socket.close();
  });

  it('still rejects a message with neither text nor files', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');

    client.socket.send(JSON.stringify({ type: 'message', conversationId: id, text: '   ' }));

    expect(await client.next()).toMatchObject({ type: 'error', error: 'text or files required' });
    expect(setup.onInbound).not.toHaveBeenCalled();

    client.socket.close();
  });

  it('consumes an upload so a replayed frame cannot attach it twice', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');
    const uploadId = await upload('once.txt', 'data');

    const frame = JSON.stringify({ type: 'message', conversationId: id, text: 'hi', uploadIds: [uploadId] });
    client.socket.send(frame);
    await client.next();
    await client.next();
    client.socket.send(frame);
    await client.next();

    const calls = (setup.onInbound as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toHaveLength(2);
    expect((calls[0][2].content as { attachments?: unknown[] }).attachments).toHaveLength(1);
    // Second time round the staged copy is gone, so the text still lands but
    // the attachment does not reappear.
    expect((calls[1][2].content as { attachments?: unknown[] }).attachments).toBeUndefined();

    client.socket.close();
  });

  it('gives two same-millisecond messages distinct file directories', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');
    const first = await upload('same.txt', 'ONE');
    const second = await upload('same.txt', 'TWO');

    client.socket.send(JSON.stringify({ type: 'message', conversationId: id, text: 'a', uploadIds: [first] }));
    await client.next();
    const frameA = (await client.next()) as { files: Array<{ url: string }> };
    client.socket.send(JSON.stringify({ type: 'message', conversationId: id, text: 'b', uploadIds: [second] }));
    await client.next();
    const frameB = (await client.next()) as { files: Array<{ url: string }> };

    expect(frameA.files[0].url).not.toBe(frameB.files[0].url);
    expect((await httpGet(port, frameA.files[0].url)).body.toString()).toBe('ONE');
    expect((await httpGet(port, frameB.files[0].url)).body.toString()).toBe('TWO');

    client.socket.close();
  });

  it('rejects an upload with no filename and one that would traverse', async () => {
    expect((await httpPost(port, '/api/uploads', Buffer.from('x'))).status).toBe(400);
    expect(
      (await httpPost(port, `/api/uploads?filename=${encodeURIComponent('../escape.txt')}`, Buffer.from('x'))).status,
    ).toBe(400);
  });

  it('sends the message anyway when a claimed id does not resolve', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano');

    client.socket.send(
      JSON.stringify({ type: 'message', conversationId: id, text: 'still here', uploadIds: ['up-nope'] }),
    );
    await client.next();

    expect(setup.onInbound).toHaveBeenCalledTimes(1);
    const [, , inbound] = (setup.onInbound as ReturnType<typeof vi.fn>).mock.calls[0];
    expect((inbound.content as { text: string }).text).toBe('still here');
    expect((inbound.content as { attachments?: unknown }).attachments).toBeUndefined();

    client.socket.close();
  });
});

describe('web channel upload auth', () => {
  it('requires the token to upload', async () => {
    await runMigrations(await initTestDb());
    await seedAgent('ag-nano', 'Nano');
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: 'secret' });
    await adapter.setup(makeSetup());

    expect((await httpPost(port, '/api/uploads?filename=a.txt', Buffer.from('x'), {})).status).toBe(401);
    expect((await httpPost(port, '/api/uploads?filename=a.txt&token=secret', Buffer.from('x'), {})).status).toBe(401);
    const ok = await httpPost(port, '/api/uploads?filename=a.txt', Buffer.from('x'), {
      Authorization: 'Bearer secret',
    });
    expect(ok.status).toBe(200);

    await adapter.teardown();
    await closeDb();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });
});
