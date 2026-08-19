/**
 * Web channel adapter (v2) — native localhost WebSocket bridge.
 *
 * Stands up a localhost HTTP server whose only job is to accept WebSocket
 * upgrades from a browser client (a separate repo). Unlike the Emacs channel,
 * which polls `GET /api/messages?since=`, agent replies are pushed to every
 * connected socket the moment `deliver()` runs.
 *
 * MANY CONVERSATIONS, NOT ONE. A conversation in the UI is a thread id on this
 * channel's single messaging group, and the wiring runs `session_mode:
 * 'per-thread'` — so each conversation resolves to its own session with its own
 * container and its own history, exactly like separate Slack threads. The
 * client creates one with `{ type: 'new' }`; the host creates the session
 * lazily when the first message on that thread routes.
 *
 * The adapter owns the conversation registry (id, title, timestamps) because
 * `sessions` has no title column and a UI needs a stable list to render before
 * any session exists. It persists to `data/web-conversations.json` and is the
 * only writer. Message history is NOT stored here — that lives in the session
 * DBs; the in-memory buffer exists only to let a reconnecting client redraw.
 *
 * Single-operator: one adapter instance = one messaging group with
 * `platform_id = "default"` (override with WEB_PLATFORM_ID). Self-registers on
 * import.
 *
 * Wire protocol (JSON text frames, protocol version 2):
 *
 *   server → client
 *     { type: 'hello',        protocol, platformId, conversations }
 *     { type: 'conversation', conversation }          created or retitled
 *     { type: 'ack',          id, conversationId, timestamp }
 *     { type: 'message',      id, conversationId, text, timestamp }
 *     { type: 'typing',       conversationId, active, status? }
 *     { type: 'error',        error, conversationId? }
 *
 *   client → server
 *     { type: 'new',     title? }                     mint a conversation
 *     { type: 'message', conversationId, text }
 *     { type: 'rename',  conversationId, title }
 *     { type: 'resume',  conversationId, since }      replay buffer
 *     { type: 'list' }                                re-send the registry
 *
 * Auth: WEB_AUTH_TOKEN, presented as `?token=` on the upgrade URL (browsers
 * cannot set headers on a WebSocket handshake) or as an Authorization header
 * for non-browser clients. Unset means no auth — acceptable only because the
 * listener is bound to 127.0.0.1.
 */
import fs from 'fs';
import http from 'http';
import path from 'path';

import { WebSocketServer, type WebSocket } from 'ws';

import { DATA_DIR } from '../config.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { registerChannelAdapter } from './channel-registry.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';

/** Per-conversation replay depth for reconnecting clients. */
const OUTBOUND_BUFFER_MAX = 200;

/** Bumped only on a breaking frame-shape change, so the client can refuse. */
const PROTOCOL_VERSION = 2;

/**
 * Single-operator localhost transport, wired manually: every line is for the
 * agent, senders are whoever can reach the local port ('strict' keeps
 * auto-create off), no mention concept. `per-thread` is the point of this
 * channel — a UI conversation is a thread, and each gets its own session.
 * Declaring it also makes resolveWiringDefaults stamp `threads = 1`.
 */
const WEB_DEFAULTS: ChannelDefaults = {
  dm: {
    engageMode: 'pattern',
    engagePattern: '.',
    threads: true,
    sessionMode: 'per-thread',
    unknownSenderPolicy: 'strict',
  },
  group: {
    engageMode: 'pattern',
    engagePattern: '.',
    threads: true,
    sessionMode: 'per-thread',
    unknownSenderPolicy: 'strict',
  },
  mentions: 'never',
};

/** A conversation in the UI == a thread id on this channel's messaging group. */
interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  lastActive: string;
}

interface BufferedMessage {
  id: string;
  conversationId: string;
  text: string;
  timestamp: number;
}

interface WebAdapterOptions {
  port: number;
  authToken: string | null;
  platformId: string;
  /** Where the conversation registry persists. Overridden in tests. */
  storePath?: string;
}

function createWebAdapter(opts: WebAdapterOptions): ChannelAdapter {
  let server: http.Server | null = null;
  let wss: WebSocketServer | null = null;
  let setupConfig: ChannelSetup | null = null;
  const sockets = new Set<WebSocket>();
  const storePath = opts.storePath ?? path.join(DATA_DIR, 'web-conversations.json');

  /** Conversation id → conversation. Insertion order is creation order. */
  const conversations = new Map<string, Conversation>();
  /** Conversation id → recent agent replies, for reconnect redraw only. */
  const buffers = new Map<string, BufferedMessage[]>();

  function loadConversations(): void {
    if (!fs.existsSync(storePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    } catch (err) {
      // A corrupt registry must not stop the host from booting: the sessions
      // themselves are intact in the session DBs, and the client can create
      // fresh conversations. Rebuilding by hand beats refusing to start.
      log.error('Web conversation registry unreadable — starting empty', { err, storePath });
      return;
    }
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed as Conversation[]) {
      if (entry && typeof entry.id === 'string') conversations.set(entry.id, entry);
    }
  }

  function saveConversations(): void {
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify([...conversations.values()], null, 2));
    } catch (err) {
      log.error('Web conversation registry could not be written', { err, storePath });
    }
  }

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

  function createConversation(title?: string): Conversation {
    const now = new Date().toISOString();
    const conversation: Conversation = {
      id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title: title?.trim() || 'New conversation',
      createdAt: now,
      lastActive: now,
    };
    conversations.set(conversation.id, conversation);
    saveConversations();
    broadcast({ type: 'conversation', conversation });
    return conversation;
  }

  function touch(conversationId: string): void {
    const conversation = conversations.get(conversationId);
    if (!conversation) return;
    conversation.lastActive = new Date().toISOString();
    saveConversations();
  }

  /** A client typed something — route it as an inbound on its own thread. */
  function handleClientMessage(socket: WebSocket, conversationId: unknown, text: string): void {
    if (typeof conversationId !== 'string' || !conversations.has(conversationId)) {
      send(socket, { type: 'error', error: 'unknown conversationId — send { type: "new" } first' });
      return;
    }
    if (!text.trim()) {
      send(socket, { type: 'error', error: 'text required', conversationId });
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
      // The thread id IS the conversation id — this is what splits sessions.
      setupConfig?.onInbound(opts.platformId, conversationId, inbound);
    } catch (err) {
      log.error('Web onInbound failed', { err, conversationId });
      send(socket, { type: 'error', error: 'delivery to agent failed', conversationId });
      return;
    }

    touch(conversationId);
    send(socket, { type: 'ack', id, conversationId, timestamp: Date.now() });
  }

  /** Replay buffered agent replies for one conversation after a reconnect. */
  function handleResume(socket: WebSocket, conversationId: unknown, since: unknown): void {
    if (typeof conversationId !== 'string') {
      send(socket, { type: 'error', error: 'conversationId required' });
      return;
    }
    const cutoff = typeof since === 'number' ? since : 0;
    for (const message of buffers.get(conversationId) ?? []) {
      if (message.timestamp > cutoff) send(socket, { type: 'message', ...message });
    }
  }

  function handleRename(socket: WebSocket, conversationId: unknown, title: unknown): void {
    const conversation = typeof conversationId === 'string' ? conversations.get(conversationId) : undefined;
    if (!conversation) {
      send(socket, { type: 'error', error: 'unknown conversationId' });
      return;
    }
    if (typeof title !== 'string' || !title.trim()) {
      send(socket, { type: 'error', error: 'title required', conversationId: conversation.id });
      return;
    }
    conversation.title = title.trim();
    saveConversations();
    broadcast({ type: 'conversation', conversation });
  }

  function handleFrame(socket: WebSocket, raw: string): void {
    let frame: { type?: unknown; text?: unknown; since?: unknown; title?: unknown; conversationId?: unknown };
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      send(socket, { type: 'error', error: 'invalid JSON' });
      return;
    }

    if (frame.type === 'message') {
      handleClientMessage(socket, frame.conversationId, typeof frame.text === 'string' ? frame.text : '');
    } else if (frame.type === 'new') {
      createConversation(typeof frame.title === 'string' ? frame.title : undefined);
    } else if (frame.type === 'rename') {
      handleRename(socket, frame.conversationId, frame.title);
    } else if (frame.type === 'resume') {
      handleResume(socket, frame.conversationId, frame.since);
    } else if (frame.type === 'list') {
      send(socket, {
        type: 'hello',
        protocol: PROTOCOL_VERSION,
        platformId: opts.platformId,
        conversations: [...conversations.values()],
      });
    } else {
      send(socket, { type: 'error', error: `unknown frame type: ${String(frame.type)}` });
    }
  }

  return {
    name: 'web',
    channelType: 'web',
    supportsThreads: true,
    defaults: WEB_DEFAULTS,

    async setup(config: ChannelSetup): Promise<void> {
      setupConfig = config;
      loadConversations();
      wss = new WebSocketServer({ noServer: true });

      server = http.createServer((req, res) => {
        // The only plain-HTTP route: lets the client (and a human with curl)
        // check the channel is up before attempting an upgrade.
        if (req.method === 'GET' && (req.url ?? '/').startsWith('/api/health')) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(
            JSON.stringify({
              ok: true,
              protocol: PROTOCOL_VERSION,
              clients: sockets.size,
              conversations: conversations.size,
            }),
          );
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

          send(ws, {
            type: 'hello',
            protocol: PROTOCOL_VERSION,
            platformId: opts.platformId,
            conversations: [...conversations.values()],
          });
        });
      });

      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(opts.port, '127.0.0.1', () => {
          log.info('Web channel listening', {
            port: opts.port,
            platformId: opts.platformId,
            conversations: conversations.size,
          });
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

    async deliver(platformId: string, threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
      if (platformId !== opts.platformId) {
        log.warn('Web deliver called with unknown platformId', { platformId });
        return undefined;
      }
      // A null thread id means the host addressed the channel itself rather
      // than a conversation — nothing in this UI can render that.
      if (!threadId || !conversations.has(threadId)) {
        log.warn('Web deliver called for an unknown conversation', { threadId });
        return undefined;
      }
      const text = extractText(message.content);
      if (!text) return undefined;

      const buffered: BufferedMessage = {
        id: `web-out-${Date.now()}`,
        conversationId: threadId,
        text,
        timestamp: Date.now(),
      };
      const buffer = buffers.get(threadId) ?? [];
      buffer.push(buffered);
      while (buffer.length > OUTBOUND_BUFFER_MAX) buffer.shift();
      buffers.set(threadId, buffer);

      touch(threadId);
      broadcast({ type: 'message', ...buffered });
      return buffered.id;
    },

    async setTyping(platformId: string, threadId: string | null, status?: string): Promise<void> {
      if (platformId !== opts.platformId || !threadId) return;
      broadcast({ type: 'typing', conversationId: threadId, active: true, status });
    },

    /**
     * The router fires this once when a brand-new per-thread session is
     * created, titled after the first user message — which is exactly the
     * sidebar label a chat UI wants, so the client never has to invent one.
     */
    async setThreadTitle(platformId: string, threadId: string, title: string): Promise<void> {
      if (platformId !== opts.platformId) return;
      const conversation = conversations.get(threadId);
      if (!conversation || !title.trim()) return;
      conversation.title = title.trim();
      saveConversations();
      broadcast({ type: 'conversation', conversation });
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
