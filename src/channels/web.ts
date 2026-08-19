/**
 * Web channel adapter (v2) — native localhost WebSocket bridge.
 *
 * Stands up a localhost HTTP server whose only job is to accept WebSocket
 * upgrades from a browser client (a separate repo). Unlike the Emacs channel,
 * which polls `GET /api/messages?since=`, agent replies are pushed to every
 * connected socket the moment `deliver()` runs.
 *
 * Single-user, single-chat: one adapter instance = one messaging group with
 * `platform_id = "default"` (override with WEB_PLATFORM_ID). No threads, no
 * cold DM. Self-registers on import.
 *
 * Wire protocol (JSON text frames, protocol version 1):
 *
 *   server → client
 *     { type: 'hello',   protocol, platformId }        on connect
 *     { type: 'ack',     id, timestamp }               inbound accepted
 *     { type: 'message', id, text, timestamp }         agent reply
 *     { type: 'typing',  active, status? }             typing indicator
 *     { type: 'error',   error }                       malformed/rejected frame
 *
 *   client → server
 *     { type: 'message', text }                        user typed something
 *     { type: 'resume',  since }                       replay buffer since epoch ms
 *
 * Auth: WEB_AUTH_TOKEN, presented as `?token=` on the upgrade URL (browsers
 * cannot set headers on a WebSocket handshake) or as an Authorization header
 * for non-browser clients. Unset means no auth — acceptable only because the
 * listener is bound to 127.0.0.1.
 */
import http from 'http';

import { WebSocketServer, type WebSocket } from 'ws';

import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { registerChannelAdapter } from './channel-registry.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';

/** Replayed to clients that reconnect and send `{ type: 'resume' }`. */
const OUTBOUND_BUFFER_MAX = 200;

/** Bumped only on a breaking frame-shape change, so the client can refuse. */
const PROTOCOL_VERSION = 1;

/**
 * Single-operator localhost transport, wired manually: every line is for the
 * agent, senders are whoever can reach the local port ('strict' keeps
 * auto-create off), no thread or mention concept.
 */
const WEB_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  group: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  mentions: 'never',
};

interface BufferedMessage {
  id: string;
  text: string;
  timestamp: number;
}

interface WebAdapterOptions {
  port: number;
  authToken: string | null;
  platformId: string;
}

function createWebAdapter(opts: WebAdapterOptions): ChannelAdapter {
  let server: http.Server | null = null;
  let wss: WebSocketServer | null = null;
  let setupConfig: ChannelSetup | null = null;
  const outboundBuffer: BufferedMessage[] = [];
  const sockets = new Set<WebSocket>();

  function authorized(req: http.IncomingMessage): boolean {
    if (!opts.authToken) return true;
    if (req.headers['authorization'] === `Bearer ${opts.authToken}`) return true;
    const url = new URL(req.url ?? '/', `http://localhost:${opts.port}`);
    return url.searchParams.get('token') === opts.authToken;
  }

  function send(socket: WebSocket, frame: unknown): void {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify(frame));
  }

  function broadcast(frame: unknown): void {
    const payload = JSON.stringify(frame);
    for (const socket of sockets) {
      if (socket.readyState === socket.OPEN) socket.send(payload);
    }
  }

  /** A client typed something — hand it to the router as an inbound message. */
  function handleClientMessage(socket: WebSocket, text: string): void {
    if (!text.trim()) {
      send(socket, { type: 'error', error: 'text required' });
      return;
    }

    const id = `web-${Date.now()}`;
    const inbound: InboundMessage = {
      id,
      kind: 'chat',
      content: {
        text,
        sender: 'Web',
        senderId: `web:${opts.platformId}`,
      },
      timestamp: new Date().toISOString(),
    };

    try {
      setupConfig?.onInbound(opts.platformId, null, inbound);
    } catch (err) {
      log.error('Web onInbound failed', { err });
      send(socket, { type: 'error', error: 'delivery to agent failed' });
      return;
    }

    send(socket, { type: 'ack', id, timestamp: Date.now() });
  }

  /** Replay buffered agent replies to a client that just reconnected. */
  function handleResume(socket: WebSocket, since: unknown): void {
    const cutoff = typeof since === 'number' ? since : 0;
    for (const message of outboundBuffer) {
      if (message.timestamp > cutoff) send(socket, { type: 'message', ...message });
    }
  }

  function handleFrame(socket: WebSocket, raw: string): void {
    let frame: { type?: unknown; text?: unknown; since?: unknown };
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      send(socket, { type: 'error', error: 'invalid JSON' });
      return;
    }

    if (frame.type === 'message') {
      handleClientMessage(socket, typeof frame.text === 'string' ? frame.text : '');
    } else if (frame.type === 'resume') {
      handleResume(socket, frame.since);
    } else {
      send(socket, { type: 'error', error: `unknown frame type: ${String(frame.type)}` });
    }
  }

  return {
    name: 'web',
    channelType: 'web',
    supportsThreads: false,
    defaults: WEB_DEFAULTS,

    async setup(config: ChannelSetup): Promise<void> {
      setupConfig = config;
      wss = new WebSocketServer({ noServer: true });

      server = http.createServer((req, res) => {
        // The only plain-HTTP route: lets the client (and a human with curl)
        // check the channel is up before attempting an upgrade.
        if (req.method === 'GET' && (req.url ?? '/').startsWith('/api/health')) {
          res
            .writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
            .end(JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION, clients: sockets.size }));
          return;
        }
        res
          .writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ error: 'Not found' }));
      });

      server.on('upgrade', (req, socket, head) => {
        if (!authorized(req)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss!.handleUpgrade(req, socket, head, (ws) => {
          sockets.add(ws);
          log.info('Web channel client connected', { clients: sockets.size });

          ws.on('message', (data) => handleFrame(ws, data.toString()));
          ws.on('close', () => {
            sockets.delete(ws);
            log.info('Web channel client disconnected', { clients: sockets.size });
          });
          ws.on('error', (err) => log.warn('Web channel socket error', { err }));

          send(ws, { type: 'hello', protocol: PROTOCOL_VERSION, platformId: opts.platformId });
        });
      });

      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(opts.port, '127.0.0.1', () => {
          log.info('Web channel listening', { port: opts.port, platformId: opts.platformId });
          resolve();
        });
      });

      // Stamp a human-readable name on the messaging_groups row on first boot.
      config.onMetadata(opts.platformId, 'Web', false);
    },

    async teardown(): Promise<void> {
      for (const socket of sockets) socket.close();
      sockets.clear();
      wss?.close();
      wss = null;
      if (!server) return;
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
      log.info('Web channel stopped');
    },

    isConnected(): boolean {
      return server?.listening ?? false;
    },

    async deliver(platformId: string, _threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
      if (platformId !== opts.platformId) {
        log.warn('Web deliver called with unknown platformId', { platformId });
        return undefined;
      }
      const text = extractText(message.content);
      if (!text) return undefined;

      const buffered: BufferedMessage = { id: `web-out-${Date.now()}`, text, timestamp: Date.now() };
      outboundBuffer.push(buffered);
      while (outboundBuffer.length > OUTBOUND_BUFFER_MAX) outboundBuffer.shift();

      broadcast({ type: 'message', ...buffered });
      return buffered.id;
    },

    async setTyping(platformId: string, _threadId: string | null, status?: string): Promise<void> {
      if (platformId !== opts.platformId) return;
      broadcast({ type: 'typing', active: true, status });
    },
  };
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    const c = content as { text?: unknown };
    if (typeof c.text === 'string') return c.text;
  }
  return '';
}

registerChannelAdapter('web', {
  factory: () => {
    const env = readEnvFile(['WEB_ENABLED', 'WEB_CHANNEL_PORT', 'WEB_AUTH_TOKEN', 'WEB_PLATFORM_ID']);
    const enabled = process.env.WEB_ENABLED || env.WEB_ENABLED;
    if (!enabled || enabled === 'false') return null;

    const portStr = process.env.WEB_CHANNEL_PORT || env.WEB_CHANNEL_PORT || '8767';
    const port = parseInt(portStr, 10);
    const authToken = process.env.WEB_AUTH_TOKEN || env.WEB_AUTH_TOKEN || null;
    const platformId = process.env.WEB_PLATFORM_ID || env.WEB_PLATFORM_ID || 'default';

    return createWebAdapter({ port, authToken, platformId });
  },
  defaults: WEB_DEFAULTS,
});

export { createWebAdapter };
