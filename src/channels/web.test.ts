/**
 * Tests for the v2 web channel adapter.
 *
 * Exercises the WebSocket surface (hello / message / ack / resume / auth) and
 * the ChannelAdapter lifecycle (setup / teardown / isConnected / deliver).
 */
import http from 'http';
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

describe('web channel adapter', () => {
  let adapter: ChannelAdapter;
  let port: number;
  let setup: ChannelSetup;

  beforeEach(async () => {
    port = await getFreePort();
    adapter = createWebAdapter({ port, authToken: null, platformId: 'default' });
    setup = makeSetup();
    await adapter.setup(setup);
  });

  afterEach(async () => {
    await adapter.teardown();
  });

  it('reports connected once listening and stamps the group name', () => {
    expect(adapter.isConnected()).toBe(true);
    expect(setup.onMetadata).toHaveBeenCalledWith('default', 'Web', false);
  });

  it('greets a new client with a hello frame', async () => {
    const client = connect(`ws://127.0.0.1:${port}`);
    await client.open;
    expect(await client.next()).toMatchObject({ type: 'hello', protocol: 1, platformId: 'default' });
    client.socket.close();
  });

  it('routes a client message to onInbound and acks it', async () => {
    const client = connect(`ws://127.0.0.1:${port}`);
    await client.open;
    await client.next(); // hello

    client.socket.send(JSON.stringify({ type: 'message', text: 'hello agent' }));
    const ack = await client.next();

    expect(ack).toMatchObject({ type: 'ack' });
    expect(setup.onInbound).toHaveBeenCalledWith(
      'default',
      null,
      expect.objectContaining({
        kind: 'chat',
        content: expect.objectContaining({ text: 'hello agent', senderId: 'web:default' }),
      }),
    );
    client.socket.close();
  });

  it('rejects an empty message instead of waking the agent', async () => {
    const client = connect(`ws://127.0.0.1:${port}`);
    await client.open;
    await client.next(); // hello

    client.socket.send(JSON.stringify({ type: 'message', text: '   ' }));

    expect(await client.next()).toMatchObject({ type: 'error' });
    expect(setup.onInbound).not.toHaveBeenCalled();
    client.socket.close();
  });

  it('pushes delivered agent replies to connected clients', async () => {
    const client = connect(`ws://127.0.0.1:${port}`);
    await client.open;
    await client.next(); // hello

    const id = await adapter.deliver('default', null, { kind: 'chat', content: { text: 'agent reply' } });

    expect(id).toBeTruthy();
    expect(await client.next()).toMatchObject({ type: 'message', text: 'agent reply' });
    client.socket.close();
  });

  it('replays buffered replies to a reconnecting client', async () => {
    await adapter.deliver('default', null, { kind: 'chat', content: { text: 'missed while away' } });

    const client = connect(`ws://127.0.0.1:${port}`);
    await client.open;
    await client.next(); // hello

    client.socket.send(JSON.stringify({ type: 'resume', since: 0 }));

    expect(await client.next()).toMatchObject({ type: 'message', text: 'missed while away' });
    client.socket.close();
  });

  it('ignores delivery to an unknown platformId', async () => {
    expect(await adapter.deliver('somewhere-else', null, { kind: 'chat', content: { text: 'x' } })).toBeUndefined();
  });

  it('stops listening after teardown', async () => {
    await adapter.teardown();
    expect(adapter.isConnected()).toBe(false);
  });
});

describe('web channel adapter auth', () => {
  it('rejects an upgrade without the token and accepts one with it', async () => {
    const port = await getFreePort();
    const adapter = createWebAdapter({ port, authToken: 'secret', platformId: 'default' });
    await adapter.setup(makeSetup());

    await expect(connect(`ws://127.0.0.1:${port}`).open).rejects.toThrow();

    const client = connect(`ws://127.0.0.1:${port}/?token=secret`);
    await client.open;
    expect(await client.next()).toMatchObject({ type: 'hello' });
    client.socket.close();

    await adapter.teardown();
  });
});
