/**
 * Tests for the v2 web channel adapter.
 *
 * Exercises the WebSocket surface (hello / new / message / ack / resume /
 * rename / auth), the per-conversation thread-id split that gives each UI
 * conversation its own session, and the ChannelAdapter lifecycle.
 */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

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

/** Isolated registry file per test — the adapter is its only writer. */
function tempStorePath(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'web-channel-')), 'web-conversations.json');
}

/** Open a client, swallow the hello frame, and hand back its conversations. */
async function connected(port: number): Promise<{
  client: ReturnType<typeof connect>;
  conversations: Array<{ id: string; title: string }>;
}> {
  const client = connect(`ws://127.0.0.1:${port}`);
  await client.open;
  const hello = await client.next();
  return { client, conversations: hello.conversations as Array<{ id: string; title: string }> };
}

/** Create a conversation and return its id. */
async function newConversation(client: ReturnType<typeof connect>, title?: string): Promise<string> {
  client.socket.send(JSON.stringify({ type: 'new', ...(title ? { title } : {}) }));
  const frame = await client.next();
  return (frame.conversation as { id: string }).id;
}

describe('web channel adapter', () => {
  let adapter: ChannelAdapter;
  let port: number;
  let setup: ChannelSetup;
  let storePath: string;

  beforeEach(async () => {
    port = await getFreePort();
    storePath = tempStorePath();
    adapter = createWebAdapter({ port, authToken: null, platformId: 'default', storePath });
    setup = makeSetup();
    await adapter.setup(setup);
  });

  afterEach(async () => {
    await adapter.teardown();
  });

  it('declares per-thread sessions so each conversation gets its own', () => {
    expect(adapter.supportsThreads).toBe(true);
    expect(adapter.defaults?.dm.sessionMode).toBe('per-thread');
    expect(adapter.defaults?.dm.threads).toBe(true);
  });

  it('greets a new client with an empty conversation list', async () => {
    const { client, conversations } = await connected(port);
    expect(conversations).toEqual([]);
    client.socket.close();
  });

  it('creates a conversation on request', async () => {
    const { client } = await connected(port);
    client.socket.send(JSON.stringify({ type: 'new', title: 'Deploy notes' }));

    const frame = await client.next();
    expect(frame).toMatchObject({ type: 'conversation', conversation: { title: 'Deploy notes' } });
    client.socket.close();
  });

  it('routes each conversation as its own thread id', async () => {
    const { client } = await connected(port);
    const first = await newConversation(client);
    const second = await newConversation(client);

    client.socket.send(JSON.stringify({ type: 'message', conversationId: first, text: 'one' }));
    await client.next(); // ack
    client.socket.send(JSON.stringify({ type: 'message', conversationId: second, text: 'two' }));
    await client.next(); // ack

    const calls = (setup.onInbound as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][1]).toBe(first);
    expect(calls[1][1]).toBe(second);
    expect(first).not.toBe(second);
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
    const id = await newConversation(client);

    client.socket.send(JSON.stringify({ type: 'message', conversationId: id, text: '   ' }));

    expect(await client.next()).toMatchObject({ type: 'error' });
    expect(setup.onInbound).not.toHaveBeenCalled();
    client.socket.close();
  });

  it('pushes a delivered reply tagged with its conversation', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client);

    const messageId = await adapter.deliver('default', id, { kind: 'chat', content: { text: 'agent reply' } });

    expect(messageId).toBeTruthy();
    expect(await client.next()).toMatchObject({ type: 'message', conversationId: id, text: 'agent reply' });
    client.socket.close();
  });

  it('ignores delivery to an unknown conversation', async () => {
    expect(await adapter.deliver('default', 'c-nope', { kind: 'chat', content: { text: 'x' } })).toBeUndefined();
    expect(await adapter.deliver('default', null, { kind: 'chat', content: { text: 'x' } })).toBeUndefined();
  });

  it('replays only the requested conversation', async () => {
    const { client } = await connected(port);
    const kept = await newConversation(client);
    const other = await newConversation(client);

    await adapter.deliver('default', kept, { kind: 'chat', content: { text: 'in kept' } });
    await adapter.deliver('default', other, { kind: 'chat', content: { text: 'in other' } });
    await client.next(); // live push for kept
    await client.next(); // live push for other

    client.socket.send(JSON.stringify({ type: 'resume', conversationId: kept, since: 0 }));

    const replayed = await client.next();
    expect(replayed).toMatchObject({ type: 'message', conversationId: kept, text: 'in kept' });
    client.socket.close();
  });

  it('adopts the router-supplied thread title', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client);

    await adapter.setThreadTitle!('default', id, 'Ship the web channel');

    expect(await client.next()).toMatchObject({
      type: 'conversation',
      conversation: { id, title: 'Ship the web channel' },
    });
    client.socket.close();
  });

  it('renames a conversation on request', async () => {
    const { client } = await connected(port);
    const id = await newConversation(client);

    client.socket.send(JSON.stringify({ type: 'rename', conversationId: id, title: 'Renamed' }));

    expect(await client.next()).toMatchObject({ type: 'conversation', conversation: { id, title: 'Renamed' } });
    client.socket.close();
  });

  it('stops listening after teardown', async () => {
    await adapter.teardown();
    expect(adapter.isConnected()).toBe(false);
  });
});

describe('web channel conversation registry', () => {
  it('survives a restart so the UI keeps its sidebar', async () => {
    const storePath = tempStorePath();
    const firstPort = await getFreePort();
    const first = createWebAdapter({ port: firstPort, authToken: null, platformId: 'default', storePath });
    await first.setup(makeSetup());

    const { client } = await connected(firstPort);
    const id = await newConversation(client, 'Persisted');
    client.socket.close();
    await first.teardown();

    const secondPort = await getFreePort();
    const second = createWebAdapter({ port: secondPort, authToken: null, platformId: 'default', storePath });
    await second.setup(makeSetup());

    const reopened = await connected(secondPort);
    expect(reopened.conversations).toEqual([expect.objectContaining({ id, title: 'Persisted' })]);
    reopened.client.socket.close();
    await second.teardown();
  });

  it('starts empty rather than refusing to boot on a corrupt registry', async () => {
    const storePath = tempStorePath();
    fs.writeFileSync(storePath, '{ not json');
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: null, platformId: 'default', storePath });

    await adapter.setup(makeSetup());

    expect(adapter.isConnected()).toBe(true);
    const { client, conversations } = await connected(port);
    expect(conversations).toEqual([]);
    client.socket.close();
    await adapter.teardown();
  });
});

describe('web channel adapter auth', () => {
  it('rejects an upgrade without the token and accepts one with it', async () => {
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: 'secret', platformId: 'default', storePath: tempStorePath() });
    await adapter.setup(makeSetup());

    await expect(connect(`ws://127.0.0.1:${port}`).open).rejects.toThrow();

    const client = connect(`ws://127.0.0.1:${port}/?token=secret`);
    await client.open;
    expect(await client.next()).toMatchObject({ type: 'hello', protocol: 2 });
    client.socket.close();

    await adapter.teardown();
  });
});
