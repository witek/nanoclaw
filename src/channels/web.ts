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
 * Wire protocol (JSON text frames, protocol version 13):
 *
 *   server → client
 *     { type: 'hello',        protocol, agents, conversations, capabilities, onecli, approvals, host }
 *     { type: 'conversation', conversation }          created or retitled
 *     { type: 'ack',          id, conversationId, timestamp }
 *     { type: 'message',      id, conversationId, role, text, timestamp, files? }
 *     { type: 'history',      conversationId, turns, hasMore }
 *     { type: 'typing',       conversationId, active, status? }
 *     { type: 'error',        error, conversationId? }
 *
 *     { type: 'control-result',   id, ok, data?, human?, error? }
 *     { type: 'onecli-result',    id, ok, data?, error? }
 *     { type: 'approval',         approvalId, kind, title, question, options, … }
 *     { type: 'approval-result',  approvalId, ok, error? }
 *     { type: 'approval-settled', approvalId, kind, outcome, value?, userId? }
 *
 *     { type: 'usage',  conversationId, agentGroupId, provider, supported, … }
 *     { type: 'stats',  host, tokens, activity }
 *
 *   client → server
 *     { type: 'new',     agentGroupId, title? }       mint a conversation
 *     { type: 'message', conversationId, text, uploadIds? }
 *     { type: 'rename',  conversationId, title }
 *     { type: 'history', conversationId, beforeSeq?, limit? }  read the session DBs
 *     { type: 'list' }                                re-send agents + conversations
 *     { type: 'control', id, command, args? }         run an `ncl` command
 *     { type: 'onecli',  id, command, args? }         read/modify the OneCLI vault
 *     { type: 'approval-response', approvalId, value }  answer a card
 *     { type: 'usage',   conversationId }             re-read one context window
 *     { type: 'stats' }                               token spend + 24h activity
 *
 * Cards — approval holds and the agent's own questions — are the second thing
 * this socket carries that is not chat. They render from an `approval` frame,
 * answer with `approval-response`, and settle with a broadcast every client
 * sees, because the same row can also be answered from Telegram or `ncl`. The
 * open set comes back on `hello`: a card can outlive the tab it appeared in.
 * See `web-approvals.ts`.
 *
 * `usage` and `stats` are the readings `ncl` has no resource for: how full an
 * agent's context window is, what the tokens have cost, and how busy the last
 * day was. A `usage` frame broadcasts after every agent turn, because that is
 * exactly when the number changes and a client should not have to poll for it.
 * `stats` is unicast and on demand — it walks every transcript, so it is paid
 * for when a panel opens, never on a timer. See `web-usage.ts`, and note that
 * both are honestly empty for a provider that writes no transcript.
 *
 * `control` frames are the whole admin CLI over this socket — the adapter runs
 * in the host process, so it dispatches them directly instead of routing an
 * operator request through an agent and an approval card. They are answered
 * only to the socket that asked. See `web-control.ts` for the caller-identity
 * limitation that comes with it.
 *
 * `onecli` frames are the same move for the credential vault: a closed catalog
 * over the gateway's REST API, so the operator can see which agent may reach
 * which credential and attach or detach a grant without a shell or the OneCLI
 * console. It is a separate frame type from `control` because the gateway is a
 * separate service — it can be down while the host is fine, and a client has to
 * be able to tell those apart. Credential-bearing fields are blanked before
 * anything leaves the host. See `web-onecli.ts`.
 *
 * Attachments ride as `files: [{ filename, size, url }]` on `message` frames
 * (and on history turns), in BOTH directions. The bytes are never in the
 * frame — the client GETs the url off this same server with the same bearer
 * header it uses on the other `/api` routes. They are stored under `data/web-files/`; see
 * `web-files.ts` for the retention rules.
 *
 * Sending a file goes the other way round, over HTTP rather than the socket:
 *
 *   POST /api/uploads?filename=<name>   raw bytes as the body
 *     → { uploadId, filename, size }
 *
 * then name the ids on the next message frame:
 *
 *   { type: 'message', conversationId, text, uploadIds: ['up-...'] }
 *
 * The upload is staged (`web-uploads.ts`) until that frame claims it, which
 * keeps bytes off the WebSocket — `ws` buffers a whole frame before the
 * handler runs and frames are strictly ordered, so a large inline payload
 * would stall acks and typing behind it. Text may be empty when files are
 * present: a file with no caption is still a turn.
 *
 * Alongside the socket, three HTTP route families: `/api/files/` and
 * `/api/uploads` carry attachments (above), and `/api/workspace` exposes the
 * agent group's own directory — `instructions.prepend.md`, `memory/`, and
 * whatever else the agent keeps there — so the owner can read and edit the
 * files that decide how their agent behaves without a shell on the host. What
 * is writable there mirrors the container's own read-only mounts; see
 * `web-workspace.ts`. The same routes with `?scope=skills` read the skills
 * the group's container actually gets, files and all — read-only, and rooted
 * in the per-group skill store rather than the group directory.
 *
 * Auth: WEB_AUTH_TOKEN, presented as `Authorization: Bearer <token>` on every
 * `/api` route, and on the upgrade as a `bearer.<base64url token>` entry in
 * `Sec-WebSocket-Protocol` (a browser cannot set headers on a WebSocket
 * handshake, but it can name subprotocols). Never on the query string: a URL
 * leaks through history, `Referer`, and access logs.
 *
 * There is no unauthenticated mode. The loopback bind is not a boundary against
 * a browser: a WebSocket handshake is exempt from the same-origin policy, so any
 * page the operator visits can dial 127.0.0.1 and, on an open port, read every
 * conversation and speak as them. An unset WEB_AUTH_TOKEN mints a persisted one
 * (`resolveAuthToken`) rather than opening the port. The upgrade additionally
 * refuses a browser origin outside the CORS allowlist, so a leaked token is not
 * on its own enough for a hostile page.
 *
 * CORS: the socket needs none (a handshake is exempt from the same-origin
 * policy), but the `/api` routes do — a UI served from a dev server cannot
 * otherwise preflight an upload or read the `uploadId` out of the response.
 * Loopback origins are allowed on any port by default; WEB_ALLOWED_ORIGINS
 * widens or pins that. See `web-cors.ts` for why this is not access control.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';

import { WebSocketServer, type WebSocket } from 'ws';

import { getAllAgentGroups, getAgentGroup } from '../db/agent-groups.js';
import { findSession } from '../db/sessions.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgents,
  getMessagingGroupsByChannel,
  updateMessagingGroup,
} from '../db/messaging-groups.js';
import { DATA_DIR } from '../config.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { resolveUnknownSenderPolicy, resolveWiringDefaults } from './channel-defaults.js';
import { registerChannelAdapter } from './channel-registry.js';
import {
  cardFrameForDelivery,
  lookupCard,
  openCardFrames,
  parseApprovalResponse,
  rememberCard,
  setSettleBroadcaster,
  settleQuestion,
} from './web-approvals.js';
import { controlCapabilities, controlResultFrame, parseControlFrame, runControl } from './web-control.js';
import { onecliInfo, onecliResultFrame, parseOneCLIFrame, runOneCLI } from './web-onecli.js';
import { corsHeaders, handlePreflight, parseAllowedOrigins, resolveAllowedOrigin } from './web-cors.js';
import { FILES_ROUTE, contentTypeFor, resolveStoredFile, storeOutboundFiles, type WebFileRef } from './web-files.js';
import {
  MAX_UPLOAD_BYTES,
  UPLOADS_ROUTE,
  UPLOAD_TTL_MS,
  claimUploads,
  stageUpload,
  sweepUploads,
} from './web-uploads.js';
import { readHistory } from './web-history.js';
import {
  collectActivity,
  collectTokenUsage,
  hostInfo,
  readContextWindow,
  resolveSessionProvider,
  type ContextWindow,
} from './web-usage.js';
import {
  MAX_WORKSPACE_WRITE_BYTES,
  WORKSPACE_ROUTE,
  deleteWorkspaceFile,
  listSkills,
  listWorkspace,
  parseWorkspaceScope,
  readSkillFile,
  readWorkspaceFile,
  writeWorkspaceFile,
} from './web-workspace.js';
import type { WorkspaceScope } from './web-workspace.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';

/** Default page size for a `history` request, and the cap on an asked-for one. */
const HISTORY_LIMIT_DEFAULT = 100;
const HISTORY_LIMIT_MAX = 500;

/** How long to wait before re-reading a transcript that had not moved yet.
 *  One retry, not a poll — see `lastUsageStamp`. */
const USAGE_RETRY_MS = 1500;

/** Bumped only on a breaking frame-shape change, so the client can refuse.
 *  8 dropped `?token=` auth: the credential is a header or a subprotocol now.
 *  9 added `control` frames and `hello.capabilities` — additive on the wire,
 *  but a client cannot feature-detect a frame type the server would answer
 *  with `unknown frame type`, so the version is how it knows.
 * 10 added the `/api/workspace` routes. Additive again, and this time a client
 *  COULD probe (a missing route 404s), but one version to read beats a probe
 *  per feature.
 * 11 added `?scope=skills` to those routes — the read-only view of the skills
 *  the group's container gets. Additive; an old client sends no `scope` and
 *  keeps the workspace plane it had.
 * 12 added the card frames (`approval`, `approval-response`,
 *  `approval-result`, `approval-settled`) and `hello.approvals`. Additive on
 *  the wire, but a client that ignores them now leaves real approvals
 *  unanswered where before the host dropped them — so the version is how it
 *  knows to render them.
 * 13 added `usage` / `stats` frames and `hello.host`. Additive; a client that
 *  ignores them loses nothing it had, but as with 9 it cannot feature-detect
 *  a frame type the server would otherwise reject, so the version is the
 *  signal.
 * 14 added `onecli` / `onecli-result` frames and `hello.onecli`. Additive, and
 *  as with 9 and 13 a client cannot feature-detect a frame type the server
 *  would otherwise answer with `unknown frame type` — so the version is the
 *  signal. `hello.onecli.configured` is the second half of it: an install
 *  without a gateway still speaks 14, it just has nothing to offer. */
const PROTOCOL_VERSION = 14;

/**
 * The subprotocol the server selects on a successful upgrade, and the prefix of
 * the credential-bearing one the client offers alongside it. Selecting the
 * former is what keeps the latter out of the 101 response: `ws` echoes the
 * FIRST offered protocol when no `handleProtocols` hook is given, which would
 * put the token straight into a response header.
 */
const WS_SUBPROTOCOL = 'nanoclaw';
const WS_BEARER_PREFIX = 'bearer.';

/** Parse `Sec-WebSocket-Protocol` into the list of offered subprotocols. */
function offeredProtocols(req: http.IncomingMessage): string[] {
  const raw = req.headers['sec-websocket-protocol'];
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Channel type + registry key. Every conversation is a messaging group of
 *  this type; the platform_id distinguishes them. */
const CHANNEL = 'web';

/**
 * The sender every web message carries. Fixed, not configurable: whoever can
 * reach the loopback port holds the token, and the token is the operator —
 * there is no second identity for the channel to distinguish.
 *
 * Deriving it from the conversation instead would mint a new unknown user per
 * conversation, which `strict` then drops. Making it configurable (the former
 * `WEB_USER_ID`) only ever moved the address away from the `user_roles` grant
 * that makes it work, producing the same silent drop — so the constant is the
 * whole feature. A `users` row for this id, with access to the agent groups
 * being addressed, is a setup precondition of the channel.
 */
const SENDER_ID = `${CHANNEL}:default`;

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
  /**
   * Required. There is no unauthenticated mode: the bind to 127.0.0.1 does not
   * keep a browser out — a WebSocket handshake is exempt from the same-origin
   * policy, so any page the operator visits can dial a loopback port. Without a
   * token that page could read every conversation and speak as the operator.
   * `resolveAuthToken` mints and persists one when the operator set none.
   */
  authToken: string;
  /**
   * Origins allowed to read `/api` responses in script. Empty means the
   * default loopback-only policy; `['*']` echoes whatever origin asks. Never
   * consulted for auth — see `web-cors.ts`.
   */
  allowedOrigins?: string[];
}

function createWebAdapter(opts: WebAdapterOptions): ChannelAdapter {
  let server: http.Server | null = null;
  let wss: WebSocketServer | null = null;
  let setupConfig: ChannelSetup | null = null;
  /** Collects staged uploads no `message` frame ever claimed. */
  let uploadSweep: NodeJS.Timeout | null = null;
  const sockets = new Set<WebSocket>();

  /** platform_id → conversation. Mirror of the DB, rebuilt on setup. */
  const conversations = new Map<string, Conversation>();

  /** Rebuild the mirror from the DB — messaging_groups + their wiring. */
  async function loadConversations(): Promise<void> {
    conversations.clear();
    for (const mg of await getMessagingGroupsByChannel(CHANNEL)) {
      const wiring = (await getMessagingGroupAgents(mg.id))[0];
      if (!wiring) continue; // unwired row: not reachable as a conversation
      const agent = await getAgentGroup(wiring.agent_group_id);
      conversations.set(mg.platform_id, {
        id: mg.platform_id,
        title: mg.name || 'Conversation',
        agentGroupId: wiring.agent_group_id,
        agentName: agent?.name ?? wiring.agent_group_id,
        createdAt: mg.created_at,
      });
    }
  }

  async function agentList(): Promise<Array<{ id: string; name: string }>> {
    return (await getAllAgentGroups()).map((a) => ({ id: a.id, name: a.name }));
  }

  const allowedOrigins = opts.allowedOrigins ?? [];

  /**
   * Every `/api` response goes out through here so no route can forget the
   * CORS header — a missing one does not fail loudly, it fails as an opaque
   * `status 0` in the client, which is the shape this bug arrived in.
   */
  function json(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown): void {
    res
      .writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        ...corsHeaders(req, allowedOrigins),
      })
      .end(JSON.stringify(body));
  }

  /**
   * Constant-time compare, so a wrong guess cannot be narrowed a byte at a
   * time off the response latency. Length is compared first because
   * `timingSafeEqual` throws on a mismatch — that leaks the length and
   * nothing else, which is already public in any deployment that documents
   * how the token is generated.
   */
  function tokenMatches(presented: string): boolean {
    const a = Buffer.from(presented, 'utf8');
    const b = Buffer.from(opts.authToken, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** `Authorization: Bearer <token>` — the only accepted form on `/api`. */
  function bearerHeader(req: http.IncomingMessage): boolean {
    const header = req.headers['authorization'];
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    return tokenMatches(header.slice('Bearer '.length));
  }

  function authorized(req: http.IncomingMessage): boolean {
    return bearerHeader(req);
  }

  /**
   * Defense in depth on the upgrade, and the reason a leaked token is not
   * immediately game over. A WebSocket handshake is exempt from the same-origin
   * policy, so any page the operator visits can dial this port — but a browser
   * always stamps `Origin` on the handshake, and cannot forge it. An origin
   * that is present and not allowed is a page that has no business here.
   *
   * Absent `Origin` means a non-browser client (curl, a native app), which the
   * token alone governs. That is not a hole a page can climb through: it cannot
   * suppress the header.
   */
  function originAllowedForUpgrade(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || origin === '') return true;
    return resolveAllowedOrigin(origin, allowedOrigins) !== null;
  }

  /**
   * The upgrade is the one surface a browser cannot put a header on:
   * `new WebSocket(url)` takes no headers. It CAN name subprotocols, and those
   * travel in `Sec-WebSocket-Protocol` — a request header, not a URL — so that
   * is where the credential rides:
   *
   *   new WebSocket(url, [WS_SUBPROTOCOL, `bearer.${base64url(token)}`])
   *
   * base64url because a subprotocol has to be an HTTP token (`=` and `/` are
   * not token characters, and a browser throws SyntaxError on an invalid one),
   * so a raw token of arbitrary shape cannot be sent literally.
   *
   * Non-browser clients skip all of it and send the header.
   */
  function authorizedUpgrade(req: http.IncomingMessage): boolean {
    if (!originAllowedForUpgrade(req)) return false;
    if (bearerHeader(req)) return true;
    return offeredProtocols(req).some(
      (p) =>
        p.startsWith(WS_BEARER_PREFIX) &&
        tokenMatches(Buffer.from(p.slice(WS_BEARER_PREFIX.length), 'base64url').toString('utf8')),
    );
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

  async function helloFrame(): Promise<unknown> {
    return {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      agents: await agentList(),
      conversations: [...conversations.values()],
      // What this client may ask of the host, enumerated from the `ncl`
      // registry. A UI must be able to render "restart" only when it will
      // succeed; probing by attempting the action is not a substitute.
      capabilities: controlCapabilities(),
      // The credential-vault menu, and whether there is a vault at all. A
      // client hides the whole panel on `configured: false` rather than
      // rendering actions that would every one of them fail.
      onecli: onecliInfo(),
      // Cards still waiting for an answer, read from the DB on every connect.
      // A client that has been away — or is new to the tab — gets the same
      // set as one that watched them arrive.
      approvals: await openCardFrames(),
      // Host liveness, including which OTHER adapters are actually running. A
      // client rendering Telegram conversations has no other way to learn that
      // the Telegram adapter failed to start, and would show a dead channel as
      // a live one.
      host: hostInfo(),
    };
  }

  /**
   * Create the messaging group + wiring that back one conversation. Engage
   * and session settings come from the channel declaration through
   * resolveWiringDefaults, exactly like `ncl wirings create` — the adapter
   * never hand-rolls wiring policy.
   */
  async function createConversation(socket: WebSocket, agentGroupId: unknown, title: unknown): Promise<void> {
    const agent = typeof agentGroupId === 'string' ? await getAgentGroup(agentGroupId) : undefined;
    if (!agent) {
      send(socket, { type: 'error', error: 'unknown agentGroupId — pick one from hello.agents' });
      return;
    }

    const id = `c-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const name = (typeof title === 'string' && title.trim()) || 'New conversation';
    const createdAt = new Date().toISOString();

    await createMessagingGroup({
      id: randomUUID(),
      channel_type: CHANNEL,
      platform_id: id,
      instance: CHANNEL,
      name,
      is_group: 0,
      unknown_sender_policy: resolveUnknownSenderPolicy(CHANNEL, false, CHANNEL),
      created_at: createdAt,
    });

    const mg = (await getMessagingGroupsByChannel(CHANNEL)).find((m) => m.platform_id === id);
    if (!mg) {
      send(socket, { type: 'error', error: 'conversation could not be created' });
      return;
    }

    const defaults = resolveWiringDefaults(CHANNEL, false, agent.name, CHANNEL);
    await createMessagingGroupAgent({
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
   * bubbles onto our replies. Nothing is retained here: the session DBs hold
   * the durable copy of the text, which `history` serves, and attachment bytes
   * live in the file store that `files` points at.
   */
  function push(
    conversationId: string,
    role: 'user' | 'agent',
    id: string,
    text: string,
    files?: WebFileRef[],
  ): string {
    const frame: Record<string, unknown> = { type: 'message', id, conversationId, role, text, timestamp: Date.now() };
    if (files && files.length > 0) frame.files = files;
    broadcast(frame);
    return id;
  }

  // ── Usage ──

  /**
   * The transcript stamp last broadcast for a conversation, so a push that
   * would repeat itself can retry instead.
   *
   * The race this closes: the provider writes its transcript during the turn,
   * the container writes `messages_out` when the turn ends, and the host
   * delivers from there. Those are different files with no ordering between
   * them, so the reading taken the instant a reply is delivered is USUALLY the
   * turn that produced it and occasionally the one before. One retry is enough
   * in practice; a client that wants certainty asks for a `usage` frame.
   */
  const lastUsageStamp = new Map<string, string>();

  /** Resolve a conversation to its session and read the context window. */
  async function usageFrame(conversationId: string): Promise<Record<string, unknown> | null> {
    const mg = (await getMessagingGroupsByChannel(CHANNEL)).find((m) => m.platform_id === conversationId);
    if (!mg) return null;
    // threads: false, session_mode 'shared' — a conversation has one session.
    const session = await findSession(mg.id, null);
    if (!session) return null; // created but never messaged: no container yet

    const provider = await resolveSessionProvider(session.agent_group_id, session.agent_provider);
    const reading: ContextWindow | null = readContextWindow(session.agent_group_id, session.id, provider);
    if (!reading) return null;
    return { type: 'usage', conversationId, agentGroupId: session.agent_group_id, ...reading };
  }

  /**
   * Broadcast a conversation's context window, retrying once if the transcript
   * has not moved since the last push (see `lastUsageStamp`).
   *
   * Failure here is never allowed to touch delivery: the reply is the product,
   * the gauge beside it is not, so everything is caught and logged at debug.
   */
  function broadcastUsage(conversationId: string, retry = true): void {
    void usageFrame(conversationId)
      .then((frame) => {
        if (!frame) return;
        const stamp = typeof frame.timestamp === 'string' ? frame.timestamp : '';
        if (retry && stamp && lastUsageStamp.get(conversationId) === stamp) {
          setTimeout(() => broadcastUsage(conversationId, false), USAGE_RETRY_MS).unref?.();
          return;
        }
        if (stamp) lastUsageStamp.set(conversationId, stamp);
        broadcast(frame);
      })
      .catch((err) => log.debug('Web usage broadcast failed', { conversationId, err }));
  }

  /** A client asked for one conversation's reading. Unicast — it asked. */
  async function handleUsage(socket: WebSocket, conversationId: unknown): Promise<void> {
    if (typeof conversationId !== 'string' || !conversations.has(conversationId)) {
      send(socket, { type: 'error', error: 'unknown conversationId' });
      return;
    }
    const frame = await usageFrame(conversationId);
    // No reading is a legitimate answer — a conversation with no turns yet —
    // so it is a `usage` frame with nothing in it, not an error.
    send(socket, frame ?? { type: 'usage', conversationId, supported: true });
  }

  /** Token spend and 24h activity. Unicast, on demand: this walks transcripts
   *  and every session DB, which is not something to broadcast on a timer. */
  async function handleStats(socket: WebSocket): Promise<void> {
    try {
      send(socket, {
        type: 'stats',
        host: hostInfo(),
        tokens: await collectTokenUsage(),
        activity: collectActivity(),
      });
    } catch (err) {
      log.warn('Web stats failed', { err });
      send(socket, { type: 'error', error: 'stats unavailable' });
    }
  }

  /**
   * A client typed something — route it on its own messaging group.
   *
   * `uploadIds` name files already staged by `POST /api/uploads`. They are
   * claimed here (read once, then deleted), turned into the same
   * `content.attachments[].data` shape every other channel produces, and
   * echoed back on the user's own frame so the sender sees their attachment
   * in the transcript rather than an empty bubble.
   */
  async function handleClientMessage(
    socket: WebSocket,
    conversationId: unknown,
    text: string,
    uploadIds: unknown,
  ): Promise<void> {
    if (typeof conversationId !== 'string' || !conversations.has(conversationId)) {
      send(socket, { type: 'error', error: 'unknown conversationId — send { type: "new" } first' });
      return;
    }

    const claimed = Array.isArray(uploadIds) ? claimUploads(uploadIds.filter((u) => typeof u === 'string')) : [];

    // A file with no caption is a turn, exactly as it is on the way out
    // (`deliver` applies the same rule) — so emptiness alone no longer ends
    // the message; only nothing-at-all does.
    if (!text.trim() && claimed.length === 0) {
      send(socket, { type: 'error', error: 'text or files required', conversationId });
      return;
    }

    // Random suffix, not just the clock: this id names a directory in the file
    // store, and two messages within one millisecond would otherwise land
    // their attachments together. Same shape as the outbound id for that
    // reason.
    const id = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const content: Record<string, unknown> = {
      text,
      sender: 'Web',
      senderId: SENDER_ID,
    };
    if (claimed.length > 0) {
      // base64 `data` is what the host's inbound pipeline consumes:
      // `extractAttachmentFiles` (src/session-manager.ts) stages each one into
      // the session's `inbox/<messageId>/`, strips `data`, and leaves a
      // `localPath` the container formatter renders as a real /workspace path.
      content.attachments = claimed.map((file) => ({
        type: 'file',
        name: file.filename,
        mimeType: contentTypeFor(file.filename),
        size: file.size,
        data: file.data.toString('base64'),
      }));
    }

    const inbound: InboundMessage = {
      id,
      kind: 'chat',
      content,
      timestamp: new Date().toISOString(),
    };

    try {
      // The conversation id IS the platform id — one messaging group each.
      // Awaited: onInbound resolves the mailbox write, and a rejection this
      // does not wait for would escape the catch below as an unhandled
      // rejection, reporting a failed delivery to the client as a success.
      await setupConfig?.onInbound(conversationId, null, inbound);
    } catch (err) {
      log.error('Web onInbound failed', { err, conversationId });
      send(socket, { type: 'error', error: 'delivery to agent failed', conversationId });
      return;
    }

    // Keep a copy in the same store the agent's own attachments use, keyed by
    // this message id. That is what lets the echo below carry urls, and what
    // lets `web-history.ts` rebuild them on scrollback with no extra
    // bookkeeping — it already derives urls from a message id and a filename.
    const files =
      claimed.length > 0
        ? storeOutboundFiles(
            id,
            claimed.map((f) => ({ filename: f.filename, data: f.data })),
          )
        : [];

    // Ack first so the sending tab can settle its pending bubble, then echo
    // the turn to everyone (the sender included) as a normal `message`.
    send(socket, { type: 'ack', id, conversationId, timestamp: Date.now() });
    push(conversationId, 'user', id, text, files);
  }

  /**
   * Serve a page of transcript from the session DBs. Paginates backwards from
   * `beforeSeq` (omitted = the most recent page), because that is the
   * direction a scrollback UI reads and because `seq` is a durable cursor —
   * unlike the wall-clock cursor of the in-memory replay this replaced, it
   * still means something after a host restart.
   */
  async function handleHistory(
    socket: WebSocket,
    conversationId: unknown,
    beforeSeq: unknown,
    limit: unknown,
  ): Promise<void> {
    if (typeof conversationId !== 'string' || !conversations.has(conversationId)) {
      send(socket, { type: 'error', error: 'unknown conversationId' });
      return;
    }
    const capped = typeof limit === 'number' && limit > 0 ? Math.min(limit, HISTORY_LIMIT_MAX) : HISTORY_LIMIT_DEFAULT;
    const page = await readHistory(conversationId, {
      beforeSeq: typeof beforeSeq === 'number' ? beforeSeq : null,
      limit: capped,
    });
    send(socket, { type: 'history', conversationId, turns: page.turns, hasMore: page.hasMore });
  }

  async function handleRename(socket: WebSocket, conversationId: unknown, title: unknown): Promise<void> {
    const conversation = typeof conversationId === 'string' ? conversations.get(conversationId) : undefined;
    if (!conversation) {
      send(socket, { type: 'error', error: 'unknown conversationId' });
      return;
    }
    if (typeof title !== 'string' || !title.trim()) {
      send(socket, { type: 'error', error: 'title required', conversationId: conversation.id });
      return;
    }
    const mg = (await getMessagingGroupsByChannel(CHANNEL)).find((m) => m.platform_id === conversation.id);
    if (mg) await updateMessagingGroup(mg.id, { name: title.trim() });
    conversation.title = title.trim();
    broadcast({ type: 'conversation', conversation });
  }

  /**
   * Serve one stored attachment: `GET /api/files/<messageId>/<filename>`.
   *
   * Both segments are attacker-controlled in principle, so nothing is joined
   * onto a path here — `resolveStoredFile` does the validation and hands back
   * an already-realpath-checked location, or null, which is a flat 404. A
   * missing file and a malformed request are deliberately indistinguishable
   * from outside.
   */
  function serveFile(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://localhost:${opts.port}`);
    const segments = url.pathname.slice(FILES_ROUTE.length).split('/');
    let messageId: string;
    let filename: string;
    try {
      messageId = decodeURIComponent(segments[0] ?? '');
      filename = decodeURIComponent(segments[1] ?? '');
    } catch {
      messageId = '';
      filename = '';
    }

    const file = segments.length === 2 ? resolveStoredFile(messageId, filename) : null;
    if (!file) {
      json(req, res, 404, { error: 'Not found' });
      return;
    }

    // `nosniff` matters here: the content type is derived from the agent's own
    // filename extension, so without it a browser could sniff its way to
    // treating an octet-stream as something executable.
    const headers: Record<string, string> = {
      'Content-Type': file.contentType,
      'Content-Length': String(file.size),
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `${file.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
      // Immutable in the strong sense: the url embeds a message id that is
      // never reused, and the store never rewrites a file in place.
      'Cache-Control': 'private, max-age=31536000, immutable',
      // `expose` so a client fetching an attachment into a blob can still read
      // its size and disposition; a plain <img src> never needed either.
      ...corsHeaders(req, allowedOrigins, { expose: true }),
    };

    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end();
      return;
    }

    res.writeHead(200, headers);
    const stream = fs.createReadStream(file.path);
    stream.on('error', (err) => {
      log.warn('Web file stream failed', { messageId, filename, err });
      res.destroy();
    });
    stream.pipe(res);
  }

  /**
   * Read a request body with a hard ceiling, destroying the connection the
   * moment it is exceeded.
   *
   * The cap is enforced as chunks arrive rather than on `Content-Length`,
   * which a client controls and can simply understate. Rejecting mid-stream
   * also means an oversized upload stops costing memory at the limit instead
   * of after the whole body has been buffered.
   */
  function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > limit) {
          req.destroy();
          resolve(null);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(null));
    });
  }

  /**
   * Accept one client attachment: `POST /api/uploads?filename=<name>`.
   *
   * Raw bytes as the body, filename on the query string — deliberately not
   * multipart, which would mean taking on a parser dependency for a
   * single-file-per-request endpoint that gains nothing from one.
   *
   * The upload is staged, not delivered: it becomes part of a message only
   * when a later `message` frame names the returned `uploadId`. Splitting it
   * that way is what keeps the bytes off the WebSocket while leaving exactly
   * one path — the `message` frame — on which a turn is created.
   */
  async function handleUpload(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://localhost:${opts.port}`);
    const filename = url.searchParams.get('filename') ?? '';

    if (!filename) {
      json(req, res, 400, { error: 'filename query parameter required' });
      return;
    }

    const body = await readBody(req, MAX_UPLOAD_BYTES);
    if (!body) {
      json(req, res, 413, { error: `upload exceeds ${MAX_UPLOAD_BYTES} bytes` });
      return;
    }

    const staged = stageUpload(filename, body);
    if (!staged) {
      json(req, res, 400, { error: 'upload rejected' });
      return;
    }
    json(req, res, 200, staged);
  }

  /** One request header as a string, or undefined — never an array. */
  function headerValue(req: http.IncomingMessage, name: string): string | undefined {
    const raw = req.headers[name];
    if (typeof raw === 'string') return raw;
    return Array.isArray(raw) ? raw[0] : undefined;
  }

  /**
   * Route one `/api/workspace` request.
   *
   * Two paths, four methods: `list` reads a directory, `file` reads, writes or
   * deletes one file. The target is `?group=<agentGroupId>&path=<relative>`
   * rather than URL path segments — a workspace path is arbitrarily deep and
   * may hold characters that make segment decoding ambiguous, and one parsing
   * rule for every route is worth more than a prettier URL.
   */
  async function handleWorkspace(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://localhost:${opts.port}`);
    const route = url.pathname.slice(WORKSPACE_ROUTE.length);
    const group = url.searchParams.get('group') ?? '';
    const target = url.searchParams.get('path') ?? '';
    const method = req.method ?? 'GET';
    const scope = parseWorkspaceScope(url.searchParams.get('scope'));

    if (!group) {
      json(req, res, 400, { error: 'group query parameter required' });
      return;
    }
    if (scope === null) {
      json(req, res, 400, { error: 'unknown scope: expected workspace or skills' });
      return;
    }

    if (route === '/list' && (method === 'GET' || method === 'HEAD')) {
      const result = scope === 'skills' ? await listSkills(group, target) : await listWorkspace(group, target);
      if (!result.ok) {
        json(req, res, result.status, { error: result.error });
        return;
      }
      json(req, res, 200, result);
      return;
    }

    if (route !== '/file') {
      json(req, res, 404, { error: 'Not found' });
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      await serveWorkspaceFile(req, res, group, target, scope);
      return;
    }

    // The skills plane is a read plane. Refusing the method here rather than
    // per-path keeps the "what may I write" answer in one place: everything a
    // spawn re-links or re-stamps is not the operator's file to edit.
    if (scope !== 'workspace' && (method === 'PUT' || method === 'DELETE')) {
      json(req, res, 403, { error: 'the skills scope is read-only' });
      return;
    }

    if (method === 'PUT') {
      // A declared length over the cap is refused before a byte is read, which
      // is the difference between a client seeing `413` and a client seeing a
      // reset connection: `readBody` protects memory by destroying the request
      // mid-stream, and a destroyed request cannot reliably carry a response.
      // A client that lies about (or omits) the length still hits that
      // backstop — it just gets the abrupt version.
      const declared = Number(headerValue(req, 'content-length') ?? '');
      if (Number.isFinite(declared) && declared > MAX_WORKSPACE_WRITE_BYTES) {
        json(req, res, 413, { error: `write exceeds ${MAX_WORKSPACE_WRITE_BYTES} bytes` });
        return;
      }
      const body = await readBody(req, MAX_WORKSPACE_WRITE_BYTES);
      if (!body) {
        json(req, res, 413, { error: `write exceeds ${MAX_WORKSPACE_WRITE_BYTES} bytes` });
        return;
      }
      const result = await writeWorkspaceFile(group, target, body, {
        ifMatch: headerValue(req, 'if-match'),
        ifNoneMatch: headerValue(req, 'if-none-match'),
      });
      if (!result.ok) {
        json(req, res, result.status, { error: result.error });
        return;
      }
      res.setHeader('ETag', result.etag);
      json(req, res, result.created ? 201 : 200, result);
      return;
    }

    if (method === 'DELETE') {
      const result = await deleteWorkspaceFile(group, target, {
        ifMatch: headerValue(req, 'if-match'),
        ifNoneMatch: headerValue(req, 'if-none-match'),
      });
      if (!result.ok) {
        json(req, res, result.status, { error: result.error });
        return;
      }
      json(req, res, 200, result);
      return;
    }

    json(req, res, 405, { error: `method not allowed: ${method}` });
  }

  /** Stream one workspace file, with the ETag an editor saves against. */
  async function serveWorkspaceFile(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    group: string,
    target: string,
    scope: WorkspaceScope,
  ): Promise<void> {
    const file = scope === 'skills' ? await readSkillFile(group, target) : await readWorkspaceFile(group, target);
    if (!file.ok) {
      json(req, res, file.status, { error: file.error });
      return;
    }

    const headers: Record<string, string> = {
      'Content-Type': file.contentType,
      'Content-Length': String(file.size),
      ETag: file.etag,
      // Never cached: unlike an attachment, this file is mutable — the agent
      // may be rewriting it right now — and a stale copy would be saved back
      // over a newer version with a stale ETag, which the precondition would
      // then correctly reject as a puzzling 412.
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      // The workspace holds agent-authored HTML and scripts; nothing from here
      // is ever safe to render in place on the operator's origin.
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file.path))}`,
      ...corsHeaders(req, allowedOrigins, { expose: true }),
    };

    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end();
      return;
    }

    res.writeHead(200, headers);
    const stream = fs.createReadStream(file.absolutePath);
    stream.on('error', (err) => {
      log.warn('Workspace file stream failed', { group, path: file.path, err });
      res.destroy();
    });
    stream.pipe(res);
  }

  /**
   * Run one `ncl` command for the client and answer it alone.
   *
   * Dispatch is async and a command can take minutes (`groups restart
   * --rebuild`), so nothing is awaited on the frame path — the result is sent
   * whenever it lands. Frames stay ordered on the way in; results do not, which
   * is what the correlation id is for.
   */
  function handleControl(socket: WebSocket, frame: Record<string, unknown>): void {
    const parsed = parseControlFrame(frame);
    if ('error' in parsed) {
      send(socket, { type: 'error', error: parsed.error });
      return;
    }
    void runControl(parsed).then(
      (res) => send(socket, controlResultFrame(res)),
      // runControl is already total; this is the belt to its braces, so a
      // client's pending request can never hang on a silently dropped promise.
      (err: unknown) =>
        send(socket, {
          type: 'control-result',
          id: parsed.id,
          ok: false,
          error: { code: 'handler-error', message: err instanceof Error ? err.message : String(err) },
        }),
    );
  }

  /**
   * Run one OneCLI gateway operation for the client and answer it alone.
   *
   * Same shape as `handleControl` and for the same reasons — nothing awaited on
   * the frame path, results correlated by `id`, a rejected promise still
   * answered so no pending request can hang. The gateway call is bounded by its
   * own timeout, so a wedged vault costs one slow result, not a stuck client.
   */
  function handleOneCLI(socket: WebSocket, frame: Record<string, unknown>): void {
    const parsed = parseOneCLIFrame(frame);
    if ('error' in parsed) {
      send(socket, { type: 'error', error: parsed.error });
      return;
    }
    void runOneCLI(parsed).then(
      (res) => send(socket, onecliResultFrame(res)),
      (err: unknown) =>
        send(socket, {
          type: 'onecli-result',
          id: parsed.id,
          ok: false,
          error: { code: 'handler-error', message: err instanceof Error ? err.message : String(err) },
        }),
    );
  }

  /**
   * Answer a card.
   *
   * The click goes to `onAction`, which is the same door every other channel's
   * buttons use — authorization, handler dispatch, reason capture and the
   * agent notification all already live behind it, and none of them need to
   * know a browser was involved. "Reject with reason…" therefore behaves
   * exactly as it does on Telegram: the host prompts in the approver's DM and
   * captures their next message, which here is an ordinary chat turn in an
   * ordinary conversation.
   *
   * A card that is already gone gets a typed refusal rather than silence — it
   * may have been answered from another tab, from Telegram, or by the sweep,
   * and the client has to be able to say so.
   */
  async function handleApprovalResponse(socket: WebSocket, frame: Record<string, unknown>): Promise<void> {
    const parsed = parseApprovalResponse(frame);
    if ('error' in parsed) {
      send(socket, { type: 'error', error: parsed.error });
      return;
    }
    const kind = await lookupCard(parsed.approvalId);
    if (!kind) {
      send(socket, {
        type: 'approval-result',
        approvalId: parsed.approvalId,
        ok: false,
        error: {
          code: 'not-open',
          message: 'that card is no longer open — it was answered, expired, or never existed',
        },
      });
      return;
    }

    setupConfig?.onAction(parsed.approvalId, parsed.value, SENDER_ID);
    send(socket, { type: 'approval-result', approvalId: parsed.approvalId, ok: true });
    // Approvals settle from the host's own resolved event (it fires for a
    // Telegram tap too); questions have no such event, so close them here.
    if (kind === 'question') settleQuestion(parsed.approvalId, parsed.value);
    log.info('Web card answered', { approvalId: parsed.approvalId, kind, value: parsed.value });
  }

  async function handleFrame(socket: WebSocket, raw: string): Promise<void> {
    let frame: {
      type?: unknown;
      text?: unknown;
      limit?: unknown;
      title?: unknown;
      beforeSeq?: unknown;
      uploadIds?: unknown;
      conversationId?: unknown;
      agentGroupId?: unknown;
      id?: unknown;
      command?: unknown;
      args?: unknown;
      approvalId?: unknown;
      value?: unknown;
    };
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      send(socket, { type: 'error', error: 'invalid JSON' });
      return;
    }

    if (frame.type === 'message') {
      await handleClientMessage(
        socket,
        frame.conversationId,
        typeof frame.text === 'string' ? frame.text : '',
        frame.uploadIds,
      );
    } else if (frame.type === 'new') {
      await createConversation(socket, frame.agentGroupId, frame.title);
    } else if (frame.type === 'rename') {
      await handleRename(socket, frame.conversationId, frame.title);
    } else if (frame.type === 'history') {
      await handleHistory(socket, frame.conversationId, frame.beforeSeq, frame.limit);
    } else if (frame.type === 'list') {
      send(socket, await helloFrame());
    } else if (frame.type === 'control') {
      handleControl(socket, frame as Record<string, unknown>);
    } else if (frame.type === 'onecli') {
      handleOneCLI(socket, frame as Record<string, unknown>);
    } else if (frame.type === 'approval-response') {
      await handleApprovalResponse(socket, frame as Record<string, unknown>);
    } else if (frame.type === 'usage') {
      await handleUsage(socket, frame.conversationId);
    } else if (frame.type === 'stats') {
      await handleStats(socket);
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
      await loadConversations();
      // Cards resolved anywhere — another tab, Telegram, `ncl` — settle in
      // every connected client. Cleared on teardown so a stopped adapter
      // never holds a stale socket set.
      setSettleBroadcaster((frame) => broadcast(frame));
      // `handleProtocols` is load-bearing, not decoration — see WS_SUBPROTOCOL.
      // Returning false sends no `Sec-WebSocket-Protocol` at all, which is
      // valid and what a non-browser client (offering none) already gets.
      wss = new WebSocketServer({
        noServer: true,
        handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
      });

      server = http.createServer((req, res) => {
        // Preflight, before auth and before routing. The browser sends it
        // unauthenticated and against a path it has not been told exists yet,
        // so answering per-route (or behind `authorized`) would 404/401 the
        // upload the client is about to make.
        if (req.method === 'OPTIONS' && (req.url ?? '/').startsWith('/api/')) {
          handlePreflight(req, res, allowedOrigins);
          return;
        }

        // Attachments. `Authorization: Bearer` like every other `/api` route —
        // which means a browser has to fetch the bytes in script and make a
        // blob URL of them, because an <img src>/<a href> carries no header.
        if ((req.method === 'GET' || req.method === 'HEAD') && (req.url ?? '/').startsWith(FILES_ROUTE)) {
          if (!authorized(req)) {
            json(req, res, 401, { error: 'Unauthorized' });
            return;
          }
          serveFile(req, res);
          return;
        }

        // Client attachments on their way IN. Same auth as everything else on
        // this server; the bytes are staged until a `message` frame claims them.
        if (req.method === 'POST' && (req.url ?? '/').startsWith(UPLOADS_ROUTE)) {
          if (!authorized(req)) {
            json(req, res, 401, { error: 'Unauthorized' });
            return;
          }
          void handleUpload(req, res);
          return;
        }

        // The agent's own workspace: standing instructions, memory, working
        // files. Same bearer auth as the rest; the write policy lives in
        // web-workspace.ts, which mirrors the container's read-only mounts.
        if ((req.url ?? '/').startsWith(WORKSPACE_ROUTE)) {
          if (!authorized(req)) {
            json(req, res, 401, { error: 'Unauthorized' });
            return;
          }
          void handleWorkspace(req, res);
          return;
        }

        // Lets the client (and a human with curl) check the channel is up
        // before attempting an upgrade.
        if (req.method === 'GET' && (req.url ?? '/').startsWith('/api/health')) {
          json(req, res, 200, {
            ok: true,
            protocol: PROTOCOL_VERSION,
            clients: sockets.size,
            conversations: conversations.size,
          });
          return;
        }
        json(req, res, 404, { error: 'Not found' });
      });

      server.on('upgrade', (req, socket, head) => {
        if (!authorizedUpgrade(req)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss!.handleUpgrade(req, socket, head, (ws) => {
          sockets.add(ws);
          log.info('Web channel client connected', { clients: sockets.size });

          // A socket listener cannot await: a frame that fails is logged and
          // answered here rather than surfacing as an unhandled rejection.
          ws.on('message', (data) => {
            void handleFrame(ws, data.toString()).catch((err: unknown) => {
              log.error('Web frame handling failed', { err });
              send(ws, { type: 'error', error: 'frame handling failed' });
            });
          });
          ws.on('close', () => {
            sockets.delete(ws);
            log.info('Web channel client disconnected', { clients: sockets.size });
          });
          ws.on('error', (err) => log.warn('Web channel socket error', { err }));

          void helloFrame().then(
            (hello) => send(ws, hello),
            (err: unknown) => log.error('Web hello frame failed', { err }),
          );
        });
      });

      // Orphan collection. `unref` so a pending sweep never holds the process
      // open — this is housekeeping, not work anything waits on.
      uploadSweep = setInterval(() => sweepUploads(), UPLOAD_TTL_MS);
      uploadSweep.unref();

      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(opts.port, '127.0.0.1', () => {
          log.info('Web channel listening', { port: opts.port, conversations: conversations.size });
          resolve();
        });
      });
    },

    async teardown(): Promise<void> {
      setSettleBroadcaster(null);
      if (uploadSweep) {
        clearInterval(uploadSweep);
        uploadSweep = null;
      }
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
        // Throw, don't warn-and-return: a caller that hands us a conversation
        // we cannot reach has to learn that its message went nowhere. The
        // queue retries and then marks the row failed; `requestApproval`
        // rolls its row back and tells the agent.
        throw new Error(`web: no conversation ${platformId} — nothing was delivered`);
      }

      // Cards first. They carry no `text`, which is exactly how they used to
      // fall off the end of this function and be destroyed in silence.
      const content = message.content;
      if (isRecord(content) && content.type === 'ask_question') {
        const card = await cardFrameForDelivery(platformId, content);
        if (!card) {
          throw new Error(`web: unrenderable ask_question payload (id ${String(content.questionId ?? '')})`);
        }
        broadcast(card);
        rememberCard(card);
        log.info('Web card delivered', { approvalId: card.approvalId, kind: card.kind, conversationId: platformId });
        return card.approvalId;
      }

      const text = extractText(message.content);
      // A file with no caption is still a turn, so emptiness alone no longer
      // ends delivery — only a message carrying neither text nor files does.
      if (!text && !message.files?.length) {
        // Nothing renderable, and nothing this adapter understands. Silence
        // here is what tickets/007 was: an undeliverable payload reported as
        // delivered. Whatever the payload is (`card`, an edit, a reaction),
        // the caller gets told rather than the message getting dropped.
        if (isRecord(content) && typeof content.type === 'string') {
          throw new Error(`web: cannot render a '${content.type}' payload — nothing was delivered`);
        }
        return undefined;
      }

      // Random suffix, not just the clock: this id is the file store's
      // directory name, and two replies within one millisecond would otherwise
      // land their attachments in the same directory.
      const id = `web-out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // Store before broadcasting, so a client that fetches the url the instant
      // the frame lands finds the bytes already there.
      const files = message.files?.length ? storeOutboundFiles(id, message.files) : [];

      const delivered = push(platformId, 'agent', id, text, files);
      // After the turn, not before: the context reading only changes when the
      // agent speaks. Fire-and-forget — delivery does not wait on a gauge.
      broadcastUsage(platformId);
      return delivered;
    },

    async setTyping(platformId: string, _threadId: string | null, status?: string): Promise<void> {
      if (!conversations.has(platformId)) return;
      broadcast({ type: 'typing', conversationId: platformId, active: true, status });
    },
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    const c = content as { text?: unknown };
    if (typeof c.text === 'string') return c.text;
  }
  return '';
}

/** Where a generated token is kept when the operator set none. */
const TOKEN_PATH = path.join(DATA_DIR, 'web-auth-token');

/**
 * The channel's auth token, in order of preference: what the operator
 * configured, then a previously generated one, then a fresh one.
 *
 * Generating is what lets the no-auth mode go away without making the channel
 * harder to turn on. The alternative — refuse to start without WEB_AUTH_TOKEN —
 * fails an install that was working, and the failure mode people reach for is
 * whatever makes the error stop. A file the operator can `cat` costs them one
 * command and leaves nothing open in the meantime.
 *
 * Written 0600, and deliberately not into `.env`: this process should not
 * rewrite the operator's config file behind their back. The value is never
 * logged — a secret in a log file is the leak this whole change is about.
 */
export function resolveAuthToken(configured: string | null, tokenPath: string = TOKEN_PATH): string {
  if (configured) return configured;
  try {
    const existing = fs.readFileSync(tokenPath, 'utf-8').trim();
    if (existing) return existing;
  } catch {
    /* not generated yet — fall through and mint one */
  }
  const minted = randomBytes(32).toString('base64url');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, minted + '\n', { mode: 0o600 });
  fs.chmodSync(tokenPath, 0o600); // an existing file keeps its old mode otherwise
  log.warn('Web channel: no WEB_AUTH_TOKEN set — generated one', { path: tokenPath });
  return minted;
}

registerChannelAdapter(CHANNEL, {
  factory: () => {
    const env = readEnvFile(['WEB_ENABLED', 'WEB_CHANNEL_PORT', 'WEB_AUTH_TOKEN', 'WEB_ALLOWED_ORIGINS']);
    const enabled = process.env.WEB_ENABLED || env.WEB_ENABLED;
    if (!enabled || enabled === 'false') return null;

    const portStr = process.env.WEB_CHANNEL_PORT || env.WEB_CHANNEL_PORT || '8767';
    const port = parseInt(portStr, 10);
    const authToken = resolveAuthToken(process.env.WEB_AUTH_TOKEN || env.WEB_AUTH_TOKEN || null);
    const allowedOrigins = parseAllowedOrigins(process.env.WEB_ALLOWED_ORIGINS || env.WEB_ALLOWED_ORIGINS);

    return createWebAdapter({ port, authToken, allowedOrigins });
  },
  defaults: WEB_DEFAULTS,
});

export { createWebAdapter };
