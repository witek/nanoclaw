/**
 * Web channel adapter (v2) — native localhost WebSocket bridge.
 *
 * Stands up a localhost HTTP server whose only job is to accept WebSocket
 * upgrades from a browser client (a separate repo). Unlike the Emacs channel,
 * which polls `GET /api/messages?since=`, agent replies are pushed to every
 * connected socket the moment `deliver()` runs.
 *
 * ONE CONVERSATION == ONE MESSAGING GROUP. Creating a conversation in the UI
 * creates a `messaging_groups` row (channel_type 'web', platform_id = the
 * conversation id) plus a wiring to the agent the client picked. That is what
 * buys real isolation: cross-session-context fans echoes only between sessions
 * of the SAME messaging group, so separate conversations never see each
 * other's messages — which per-thread sessions on one shared messaging group
 * could not give us (see ECHO_SIBLING_SURFACE, cross-session-context/config.ts).
 * It is also what lets each conversation target a DIFFERENT agent group: the
 * wiring, not the channel, chooses the agent.
 *
 * The central DB is therefore the conversation registry — `messaging_groups`
 * already stores the title (`name`) and the wiring already stores the agent.
 * The adapter keeps an in-memory mirror of that for fast frame handling and
 * holds no other state: transcripts are read from the session DBs on demand
 * (`web-history.ts`), so history survives a host restart and cannot drift from
 * the authoritative record.
 *
 * Self-registers on import.
 *
 * Wire protocol (JSON text frames, protocol version 5):
 *
 *   server → client
 *     { type: 'hello',        protocol, agents, conversations }
 *     { type: 'conversation', conversation }          created or retitled
 *     { type: 'ack',          id, conversationId, timestamp }
 *     { type: 'message',      id, conversationId, role, text, timestamp }
 *     { type: 'history',      conversationId, turns, hasMore }
 *     { type: 'typing',       conversationId, active, status? }
 *     { type: 'error',        error, conversationId? }
 *
 *   client → server
 *     { type: 'new',     agentGroupId, title? }       mint a conversation
 *     { type: 'message', conversationId, text }
 *     { type: 'rename',  conversationId, title }
 *     { type: 'history', conversationId, beforeSeq?, limit? }  read the session DBs
 *     { type: 'list' }                                re-send agents + conversations
 *
 * Auth: WEB_AUTH_TOKEN, presented as `?token=` on the upgrade URL (browsers
 * cannot set headers on a WebSocket handshake) or as an Authorization header
 * for non-browser clients. Unset means no auth — acceptable only because the
 * listener is bound to 127.0.0.1.
 */
import { randomUUID } from 'crypto';
import http from 'http';

import { WebSocketServer, type WebSocket } from 'ws';

import { getAllAgentGroups, getAgentGroup } from '../db/agent-groups.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgents,
  getMessagingGroupsByChannel,
  updateMessagingGroup,
} from '../db/messaging-groups.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { resolveUnknownSenderPolicy, resolveWiringDefaults } from './channel-defaults.js';
import { registerChannelAdapter } from './channel-registry.js';
import { readHistory } from './web-history.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';

/** Default page size for a `history` request, and the cap on an asked-for one. */
const HISTORY_LIMIT_DEFAULT = 100;
const HISTORY_LIMIT_MAX = 500;

/** Bumped only on a breaking frame-shape change, so the client can refuse. */
const PROTOCOL_VERSION = 5;

/** Channel type + registry key. Every conversation is a messaging group of
 *  this type; the platform_id distinguishes them. */
const CHANNEL = 'web';

/**
 * Single-operator localhost transport, wired manually: every line is for the
 * agent, senders are whoever can reach the local port ('strict' keeps
 * auto-create off), no threads and no mention concept — a conversation is a
 * whole messaging group, so there is nothing left for a thread id to split.
 */
const WEB_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  group: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  mentions: 'never',
};

/** A conversation in the UI == a messaging group wired to one agent group. */
interface Conversation {
  /** platform_id of the messaging group — the id the client addresses. */
  id: string;
  title: string;
  agentGroupId: string;
  agentName: string;
  createdAt: string;
}

interface WebAdapterOptions {
  port: number;
  authToken: string | null;
  /**
   * Handle half of the operator's user id (`web:<userId>`). Every conversation
   * carries the SAME sender — whoever can reach the loopback port is the one
   * operator. Deriving it from the conversation instead would mint a new
   * unknown user per conversation, which `strict` then drops.
   */
  userId: string;
}

function createWebAdapter(opts: WebAdapterOptions): ChannelAdapter {
  let server: http.Server | null = null;
  let wss: WebSocketServer | null = null;
  let setupConfig: ChannelSetup | null = null;
  const sockets = new Set<WebSocket>();

  /** platform_id → conversation. Mirror of the DB, rebuilt on setup. */
  const conversations = new Map<string, Conversation>();

  /** Rebuild the mirror from the DB — messaging_groups + their wiring. */
  function loadConversations(): void {
    conversations.clear();
    for (const mg of getMessagingGroupsByChannel(CHANNEL)) {
      const wiring = getMessagingGroupAgents(mg.id)[0];
      if (!wiring) continue; // unwired row: not reachable as a conversation
      const agent = getAgentGroup(wiring.agent_group_id);
      conversations.set(mg.platform_id, {
        id: mg.platform_id,
        title: mg.name || 'Conversation',
        agentGroupId: wiring.agent_group_id,
        agentName: agent?.name ?? wiring.agent_group_id,
        createdAt: mg.created_at,
      });
    }
  }

  function agentList(): Array<{ id: string; name: string }> {
    return getAllAgentGroups().map((a) => ({ id: a.id, name: a.name }));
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

  function helloFrame(): unknown {
    return {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      agents: agentList(),
      conversations: [...conversations.values()],
    };
  }

  /**
   * Create the messaging group + wiring that back one conversation. Engage
   * and session settings come from the channel declaration through
   * resolveWiringDefaults, exactly like `ncl wirings create` — the adapter
   * never hand-rolls wiring policy.
   */
  function createConversation(socket: WebSocket, agentGroupId: unknown, title: unknown): void {
    const agent = typeof agentGroupId === 'string' ? getAgentGroup(agentGroupId) : undefined;
    if (!agent) {
      send(socket, { type: 'error', error: 'unknown agentGroupId — pick one from hello.agents' });
      return;
    }

    const id = `c-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const name = (typeof title === 'string' && title.trim()) || 'New conversation';
    const createdAt = new Date().toISOString();

    createMessagingGroup({
      id: randomUUID(),
      channel_type: CHANNEL,
      platform_id: id,
      instance: CHANNEL,
      name,
      is_group: 0,
      unknown_sender_policy: resolveUnknownSenderPolicy(CHANNEL, false, CHANNEL),
      created_at: createdAt,
    });

    const mg = getMessagingGroupsByChannel(CHANNEL).find((m) => m.platform_id === id);
    if (!mg) {
      send(socket, { type: 'error', error: 'conversation could not be created' });
      return;
    }

    const defaults = resolveWiringDefaults(CHANNEL, false, agent.name, CHANNEL);
    createMessagingGroupAgent({
      id: randomUUID(),
      messaging_group_id: mg.id,
      agent_group_id: agent.id,
      engage_mode: defaults.engage_mode,
      engage_pattern: defaults.engage_pattern,
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: defaults.session_mode,
      threads: defaults.threads,
      priority: 0,
      created_at: createdAt,
    });

    const conversation: Conversation = {
      id,
      title: name,
      agentGroupId: agent.id,
      agentName: agent.name,
      createdAt,
    };
    conversations.set(id, conversation);
    log.info('Web conversation created', { conversationId: id, agent: agent.name });
    broadcast({ type: 'conversation', conversation });
  }

  /**
   * Push one turn to every socket. Both directions go through here, so a
   * `message` frame is the single record of what was said — the client renders
   * the transcript from the stream instead of stitching its own outbound
   * bubbles onto our replies. Nothing is retained: the session DBs already
   * hold the durable copy, which `history` serves.
   */
  function push(conversationId: string, role: 'user' | 'agent', id: string, text: string): string {
    broadcast({ type: 'message', id, conversationId, role, text, timestamp: Date.now() });
    return id;
  }

  /** A client typed something — route it on its own messaging group. */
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
        senderId: `web:${opts.userId}`,
      },
      timestamp: new Date().toISOString(),
    };

    try {
      // The conversation id IS the platform id — one messaging group each.
      setupConfig?.onInbound(conversationId, null, inbound);
    } catch (err) {
      log.error('Web onInbound failed', { err, conversationId });
      send(socket, { type: 'error', error: 'delivery to agent failed', conversationId });
      return;
    }

    // Ack first so the sending tab can settle its pending bubble, then echo
    // the turn to everyone (the sender included) as a normal `message`.
    send(socket, { type: 'ack', id, conversationId, timestamp: Date.now() });
    push(conversationId, 'user', id, text);
  }

  /**
   * Serve a page of transcript from the session DBs. Paginates backwards from
   * `beforeSeq` (omitted = the most recent page), because that is the
   * direction a scrollback UI reads and because `seq` is a durable cursor —
   * unlike the wall-clock cursor of the in-memory replay this replaced, it
   * still means something after a host restart.
   */
  function handleHistory(socket: WebSocket, conversationId: unknown, beforeSeq: unknown, limit: unknown): void {
    if (typeof conversationId !== 'string' || !conversations.has(conversationId)) {
      send(socket, { type: 'error', error: 'unknown conversationId' });
      return;
    }
    const capped = typeof limit === 'number' && limit > 0 ? Math.min(limit, HISTORY_LIMIT_MAX) : HISTORY_LIMIT_DEFAULT;
    const page = readHistory(conversationId, {
      beforeSeq: typeof beforeSeq === 'number' ? beforeSeq : null,
      limit: capped,
    });
    send(socket, { type: 'history', conversationId, turns: page.turns, hasMore: page.hasMore });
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
    const mg = getMessagingGroupsByChannel(CHANNEL).find((m) => m.platform_id === conversation.id);
    if (mg) updateMessagingGroup(mg.id, { name: title.trim() });
    conversation.title = title.trim();
    broadcast({ type: 'conversation', conversation });
  }

  function handleFrame(socket: WebSocket, raw: string): void {
    let frame: {
      type?: unknown;
      text?: unknown;
      limit?: unknown;
      title?: unknown;
      beforeSeq?: unknown;
      conversationId?: unknown;
      agentGroupId?: unknown;
    };
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      send(socket, { type: 'error', error: 'invalid JSON' });
      return;
    }

    if (frame.type === 'message') {
      handleClientMessage(socket, frame.conversationId, typeof frame.text === 'string' ? frame.text : '');
    } else if (frame.type === 'new') {
      createConversation(socket, frame.agentGroupId, frame.title);
    } else if (frame.type === 'rename') {
      handleRename(socket, frame.conversationId, frame.title);
    } else if (frame.type === 'history') {
      handleHistory(socket, frame.conversationId, frame.beforeSeq, frame.limit);
    } else if (frame.type === 'list') {
      send(socket, helloFrame());
    } else {
      send(socket, { type: 'error', error: `unknown frame type: ${String(frame.type)}` });
    }
  }

  return {
    name: CHANNEL,
    channelType: CHANNEL,
    supportsThreads: false,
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

          send(ws, helloFrame());
        });
      });

      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(opts.port, '127.0.0.1', () => {
          log.info('Web channel listening', { port: opts.port, conversations: conversations.size });
          resolve();
        });
      });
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
      if (!conversations.has(platformId)) {
        log.warn('Web deliver called for an unknown conversation', { platformId });
        return undefined;
      }
      const text = extractText(message.content);
      if (!text) return undefined;

      return push(platformId, 'agent', `web-out-${Date.now()}`, text);
    },

    async setTyping(platformId: string, _threadId: string | null, status?: string): Promise<void> {
      if (!conversations.has(platformId)) return;
      broadcast({ type: 'typing', conversationId: platformId, active: true, status });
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

registerChannelAdapter(CHANNEL, {
  factory: () => {
    const env = readEnvFile(['WEB_ENABLED', 'WEB_CHANNEL_PORT', 'WEB_AUTH_TOKEN', 'WEB_USER_ID']);
    const enabled = process.env.WEB_ENABLED || env.WEB_ENABLED;
    if (!enabled || enabled === 'false') return null;

    const portStr = process.env.WEB_CHANNEL_PORT || env.WEB_CHANNEL_PORT || '8767';
    const port = parseInt(portStr, 10);
    const authToken = process.env.WEB_AUTH_TOKEN || env.WEB_AUTH_TOKEN || null;
    const userId = process.env.WEB_USER_ID || env.WEB_USER_ID || 'default';

    return createWebAdapter({ port, authToken, userId });
  },
  defaults: WEB_DEFAULTS,
});

export { createWebAdapter };
