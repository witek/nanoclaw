/**
 * Tests for the v2 web channel adapter.
 *
 * Exercises the WebSocket surface (hello / new / message / ack / history /
 * rename / auth), the one-messaging-group-per-conversation model that keeps
 * conversations isolated and lets each pick its own agent, and the
 * ChannelAdapter lifecycle. Runs against a real in-memory central DB — the
 * conversation registry IS the DB, so mocking it would test nothing.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, initTestDb } from '../db/connection.js';
import { getMessagingGroupAgents, getMessagingGroupsByChannel } from '../db/messaging-groups.js';
import { runMigrations } from '../db/migrations/index.js';
import { createWebAdapter } from './web.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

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
function connect(url: string): {
  socket: WebSocket;
  open: Promise<void>;
  next(): Promise<Record<string, unknown>>;
} {
  const socket = new WebSocket(url);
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
function seedAgent(id: string, name: string): void {
  createAgentGroup({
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
    runMigrations(initTestDb());
    seedAgent('ag-nano', 'Nano');
    seedAgent('ag-scout', 'Scout');
    port = await getFreePort();
    adapter = createWebAdapter({ port, authToken: null, userId: 'default' });
    setup = makeSetup();
    await adapter.setup(setup);
  });

  afterEach(async () => {
    await adapter.teardown();
    closeDb();
  });

  it('offers the available agents and no conversations yet', async () => {
    const { client, hello } = await connected(port);
    expect(hello).toMatchObject({ type: 'hello', protocol: 5, conversations: [] });
    expect(hello.agents).toEqual(
      expect.arrayContaining([
        { id: 'ag-nano', name: 'Nano' },
        { id: 'ag-scout', name: 'Scout' },
      ]),
    );
    client.socket.close();
  });

  it('backs each conversation with its own messaging group and wiring', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client, 'ag-nano', 'Deploy notes');

    const mg = getMessagingGroupsByChannel('web').find((m) => m.platform_id === id);
    expect(mg).toMatchObject({ channel_type: 'web', name: 'Deploy notes', is_group: 0 });
    expect(getMessagingGroupAgents(mg!.id)[0]).toMatchObject({
      agent_group_id: 'ag-nano',
      engage_mode: 'pattern',
    });
    client.socket.close();
  });

  it('wires different conversations to different agents', async () => {
    const { client } = await connected(port);
    const toNano = await newConversation(client, 'ag-nano', 'Ask Nano');
    const toScout = await newConversation(client, 'ag-scout', 'Ask Scout');

    const wiringFor = (platformId: string) => {
      const mg = getMessagingGroupsByChannel('web').find((m) => m.platform_id === platformId)!;
      return getMessagingGroupAgents(mg.id)[0].agent_group_id;
    };
    expect(wiringFor(toNano)).toBe('ag-nano');
    expect(wiringFor(toScout)).toBe('ag-scout');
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
    expect(getMessagingGroupsByChannel('web')).toEqual([]);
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

  it('ignores delivery to an unknown conversation', async () => {
    expect(await adapter.deliver('c-nope', null, { kind: 'chat', content: { text: 'x' } })).toBeUndefined();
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
    expect(getMessagingGroupsByChannel('web').find((m) => m.platform_id === id)?.name).toBe('Renamed');
    client.socket.close();
  });

  it('stops listening after teardown', async () => {
    await adapter.teardown();
    expect(adapter.isConnected()).toBe(false);
  });
});

describe('web channel conversation registry', () => {
  beforeEach(() => {
    runMigrations(initTestDb());
    seedAgent('ag-nano', 'Nano');
  });

  afterEach(() => closeDb());

  it('rebuilds conversations from the DB across a restart', async () => {
    const firstPort = await getFreePort();
    const first = createWebAdapter({ port: firstPort, authToken: null, userId: 'default' });
    await first.setup(makeSetup());

    const { client } = await connected(firstPort);
    const id = await newConversation(client, 'ag-nano', 'Persisted');
    client.socket.close();
    await first.teardown();

    const secondPort = await getFreePort();
    const second = createWebAdapter({ port: secondPort, authToken: null, userId: 'default' });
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
  beforeEach(() => {
    runMigrations(initTestDb());
  });

  afterEach(() => closeDb());

  it('rejects an upgrade without the token and accepts one with it', async () => {
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: 'secret', userId: 'default' });
    await adapter.setup(makeSetup());

    await expect(connect(`ws://127.0.0.1:${port}`).open).rejects.toThrow();

    const client = connect(`ws://127.0.0.1:${port}/?token=secret`);
    await client.open;
    expect(await client.next()).toMatchObject({ type: 'hello', protocol: 5 });
    client.socket.close();

    await adapter.teardown();
  });
});
