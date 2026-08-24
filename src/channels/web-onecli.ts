/**
 * `onecli` frames for the web channel — the credential-vault surface over the
 * WebSocket, alongside the `ncl` surface in `web-control.ts`.
 *
 * ## Why this exists at all
 *
 * OneCLI decides what an agent can reach. `ensureAgent` creates one gateway
 * agent per agent group (identifier = the agent group id) and
 * `grantAllVaultSecrets` attaches the project's SECRETS on creation — never app
 * connections, deliberately (see `src/onecli-grants.ts`). So the moment an
 * operator connects Gmail or Calendar, there is a step only they can take:
 * attach that connection to the agent that should have it. Until they do, the
 * agent 401s with "credentials exist in OneCLI but this agent does not have
 * access", and the only places to fix it were a shell (`onecli agents grants
 * attach-connection`) or the OneCLI web UI on another port.
 *
 * That is the same gap `control` frames closed for `ncl`: the adapter runs
 * INSIDE the host process, holds `ONECLI_URL` / `ONECLI_API_KEY` already, and
 * can call the gateway directly — no agent round trip, no second console.
 *
 * ## Wire
 *
 *   client → server  { type: 'onecli', id, command, args? }
 *   server → client  { type: 'onecli-result', id, ok: true,  data }
 *                    { type: 'onecli-result', id, ok: false, error: { code, message } }
 *
 * Same `id`-correlated, unicast, never-hangs contract as `control`, and the
 * same `ResponseFrame` shape, so a client's result handling is one code path
 * for both. The frame type is separate rather than a `onecli` resource inside
 * the `ncl` registry because these are not NanoClaw's commands: they run
 * against another service's HTTP API, over a different failure mode (the
 * gateway can be down while the host is fine), and a client must be able to
 * tell "NanoClaw refused" from "the vault is unreachable".
 *
 * ## Why a closed catalog and not a passthrough
 *
 * The obvious shortcut — accept an argv and shell out to `onecli` — is wrong
 * twice. It makes the feature depend on a binary being on the service's PATH
 * (the same reason `onecli-grants.ts` uses raw fetch instead of the CLI), and
 * it turns a browser frame into arbitrary command execution on the host.
 * A closed catalog over the REST API mirrors what makes `hello.capabilities`
 * work for `ncl`: the client enumerates what exists and cannot invent an
 * operation the server did not declare.
 *
 * The catalog is small on purpose. It covers what an operator of THIS install
 * needs — read the vault, see who can reach what, attach and detach grants —
 * and nothing else. Creating secrets, configuring OAuth apps and authorizing
 * connections stay in the OneCLI console: they involve credential VALUES and
 * browser redirects, and neither belongs on this socket.
 *
 * ## Secrets never cross this boundary
 *
 * `GET /v1/agents` returns each agent's `accessToken` in plaintext — a bearer
 * credential for the gateway. `onecli agents list` prints it; this must not,
 * because the audience here is a browser tab and its console, history and any
 * logging the page does. Every response is walked and known credential-bearing
 * keys are replaced before the frame is built. Redaction is at the seam, not
 * per command, so a field added by a future gateway version is caught by key
 * name rather than by someone remembering to filter it.
 *
 * ## Authority
 *
 * The same caveat as `web-control.ts`, and for the same reason: web auth
 * authenticates the channel, not a person, so every `onecli` frame runs with
 * the host's own gateway credentials. Attaching a connection here grants an
 * agent standing access to someone's Google account. The single-trusted-
 * operator-on-loopback assumption is load-bearing.
 */
import { randomUUID } from 'crypto';

import { ONECLI_API_KEY, ONECLI_URL } from '../config.js';
import { getAllAgentGroups } from '../db/agent-groups.js';
import type { ErrorCode, ResponseFrame } from '../cli/frame.js';

/** How long to wait on the gateway before giving the client a typed failure. */
const TIMEOUT_MS = 15_000;

/**
 * Response keys whose values are credentials, blanked on the way out.
 *
 * Exact key match, not a substring: `valueSource` and `hasCredentials` are
 * metadata an operator needs to see, and a substring rule would eat them.
 */
const REDACTED_KEYS = new Set(['accessToken', 'apiKey', 'value', 'secret', 'token', 'clientSecret', 'cloudApiKey']);

const REDACTED = '[redacted]';

/** Recursively blank credential-bearing fields. Structure is preserved — a UI
 *  still learns that an agent HAS a token, just not what it is. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACTED_KEYS.has(k) ? (v === null || v === undefined ? v : REDACTED) : redact(v);
    }
    return out;
  }
  return value;
}

interface GatewayCall {
  method: 'GET' | 'PUT' | 'DELETE';
  /** Path plus query, relative to ONECLI_URL. */
  path: string;
  body?: unknown;
}

interface OneCLICommandDef {
  name: string;
  description: string;
  /** Grouping key for a UI, mirroring `ControlCapability.resource`. */
  resource: string;
  /** True for anything that changes vault state — a UI should confirm first. */
  mutates: boolean;
  /** Argument names, `?`-suffixed when optional. Advertised on `hello.onecli`. */
  args: readonly string[];
  /** Validate args and produce the call. Throws a plain Error on invalid args. */
  build: (args: Record<string, unknown>) => GatewayCall;
  /** Optional post-processing, applied AFTER redaction. */
  decorate?: (data: unknown) => Promise<unknown>;
}

/** Read one required string argument, or throw the message the client will see. */
function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new Error(`'${key}' is required and must be a non-empty string`);
  return v.trim();
}

/** Read an optional array-of-strings argument (tool ids for a scoped grant). */
function strList(args: Record<string, unknown>, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((e) => typeof e !== 'string')) {
    throw new Error(`'${key}' must be an array of tool id strings`);
  }
  return v as string[];
}

/**
 * Annotate gateway agents with the NanoClaw agent group behind them.
 *
 * This is the whole reason the surface is worth having in NanoClaw rather than
 * pointed at the OneCLI console: the gateway knows `identifier:
 * "ag-1786727838061-xmi3e4"` and nothing else, while the operator thinks in
 * "Nano". The mapping is not a guess — `gateway-providers/onecli.ts` sets the
 * identifier to the agent group id precisely so it is reversible. An agent with
 * no match (`default`, or a group since deleted) gets `agentGroup: null`, which
 * is itself the useful reading: it is an agent nothing here owns.
 */
async function annotateAgents(data: unknown): Promise<unknown> {
  if (!Array.isArray(data)) return data;
  const groups = await getAllAgentGroups();
  const byId = new Map(groups.map((g) => [g.id, g.name]));
  return data.map((agent) => {
    if (!agent || typeof agent !== 'object') return agent;
    const identifier = (agent as { identifier?: unknown }).identifier;
    const name = typeof identifier === 'string' ? byId.get(identifier) : undefined;
    return {
      ...(agent as Record<string, unknown>),
      agentGroup: name === undefined ? null : { id: identifier, name },
    };
  });
}

/**
 * Every operation an `onecli` frame can invoke.
 *
 * Paths are the gateway's v1 API, verified against a live gateway (1.45.0).
 * Note `grants-attach-connection`: the PUT carries a body, and the union it
 * validates is `{"access":"full"}` or `{"access":"custom","allow":[…],"ask":[…]}`
 * — both arrays required in the custom arm even when empty, which is why they
 * are always sent rather than spread in conditionally.
 */
const COMMANDS: readonly OneCLICommandDef[] = [
  {
    name: 'health',
    description: 'Gateway liveness and version.',
    resource: 'gateway',
    mutates: false,
    args: [],
    build: () => ({ method: 'GET', path: '/v1/health' }),
  },
  {
    name: 'counts',
    description: "The project's resource counts.",
    resource: 'gateway',
    mutates: false,
    args: [],
    build: () => ({ method: 'GET', path: '/v1/counts' }),
  },
  {
    name: 'agents-list',
    description: 'Gateway agents, each annotated with the NanoClaw agent group behind it.',
    resource: 'agents',
    mutates: false,
    args: [],
    build: () => ({ method: 'GET', path: '/v1/agents' }),
    decorate: annotateAgents,
  },
  {
    name: 'agents-grants',
    description: "One agent's attached connections and secrets.",
    resource: 'agents',
    mutates: false,
    args: ['agentId'],
    build: (a) => ({ method: 'GET', path: `/v1/agents/${encodeURIComponent(str(a, 'agentId'))}/grants` }),
  },
  {
    name: 'secrets-list',
    description: 'Vault secrets — names, types and host patterns, never values.',
    resource: 'secrets',
    mutates: false,
    args: [],
    build: () => ({ method: 'GET', path: '/v1/secrets' }),
  },
  {
    name: 'apps-list',
    description: 'Apps, their config status and their connections.',
    resource: 'apps',
    mutates: false,
    args: [],
    build: () => ({ method: 'GET', path: '/v1/apps' }),
  },
  {
    name: 'connections-list',
    description: 'App connections with their OAuth scopes and status.',
    resource: 'connections',
    mutates: false,
    args: [],
    build: () => ({ method: 'GET', path: '/v1/connections' }),
  },
  {
    name: 'vaults-list',
    description: 'External vault connections (1Password, …).',
    resource: 'gateway',
    mutates: false,
    args: [],
    build: () => ({ method: 'GET', path: '/v1/vaults' }),
  },
  {
    name: 'app-permissions',
    description:
      "What the published policy allows for one app, per tool. Read-only; the tool ids feed a scoped grant's 'allow'/'ask'.",
    resource: 'apps',
    mutates: false,
    args: ['provider', 'agentId?'],
    build: (a) => {
      const q = new URLSearchParams({ provider: str(a, 'provider') });
      const agentId = a.agentId;
      if (typeof agentId === 'string' && agentId.trim()) q.set('agentId', agentId.trim());
      return { method: 'GET', path: `/v1/policy/effective-app-permissions?${q.toString()}` };
    },
  },
  {
    name: 'grants-attach-secret',
    description: 'Give an agent a vault secret.',
    resource: 'grants',
    mutates: true,
    args: ['agentId', 'secretId'],
    build: (a) => ({
      method: 'PUT',
      path: `/v1/agents/${encodeURIComponent(str(a, 'agentId'))}/grants/secrets/${encodeURIComponent(str(a, 'secretId'))}`,
    }),
  },
  {
    name: 'grants-detach-secret',
    description: 'Take a vault secret away from an agent.',
    resource: 'grants',
    mutates: true,
    args: ['agentId', 'secretId'],
    build: (a) => ({
      method: 'DELETE',
      path: `/v1/agents/${encodeURIComponent(str(a, 'agentId'))}/grants/secrets/${encodeURIComponent(str(a, 'secretId'))}`,
    }),
  },
  {
    name: 'grants-attach-connection',
    description:
      "Give an agent an app connection. Omit 'allow'/'ask' for full access; naming either scopes the grant per tool and blocks the rest.",
    resource: 'grants',
    mutates: true,
    args: ['agentId', 'connectionId', 'allow?', 'ask?'],
    build: (a) => {
      const agentId = str(a, 'agentId');
      const connectionId = str(a, 'connectionId');
      const allow = strList(a, 'allow');
      const ask = strList(a, 'ask');
      const body =
        allow === undefined && ask === undefined
          ? { access: 'full' }
          : { access: 'custom', allow: allow ?? [], ask: ask ?? [] };
      return {
        method: 'PUT',
        path: `/v1/agents/${encodeURIComponent(agentId)}/grants/connections/${encodeURIComponent(connectionId)}`,
        body,
      };
    },
  },
  {
    name: 'grants-detach-connection',
    description: 'Take an app connection away from an agent.',
    resource: 'grants',
    mutates: true,
    args: ['agentId', 'connectionId'],
    build: (a) => ({
      method: 'DELETE',
      path: `/v1/agents/${encodeURIComponent(str(a, 'agentId'))}/grants/connections/${encodeURIComponent(str(a, 'connectionId'))}`,
    }),
  },
];

const BY_NAME = new Map(COMMANDS.map((c) => [c.name, c]));

/** One entry of `hello.onecli.commands` — an operation this client may invoke. */
export interface OneCLICapability {
  name: string;
  description: string;
  resource: string;
  mutates: boolean;
  args: string[];
}

/** The catalog, sorted by name — the menu, exactly as `controlCapabilities()` is. */
export function onecliCapabilities(): OneCLICapability[] {
  return [...COMMANDS]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => ({
      name: c.name,
      description: c.description,
      resource: c.resource,
      mutates: c.mutates,
      args: [...c.args],
    }));
}

/**
 * The `hello.onecli` block.
 *
 * `configured: false` is a real state, not an error: an install that never ran
 * `/init-onecli` has no `ONECLI_URL`, and a client must be able to hide the
 * whole panel rather than render it and have every call fail. The url is
 * included because an operator who wants the console (to create a secret, to
 * authorize an OAuth app — the things deliberately absent from the catalog)
 * otherwise has nowhere to learn where it lives.
 */
export function onecliInfo(): { configured: boolean; url: string | null; commands: OneCLICapability[] } {
  return {
    configured: Boolean(ONECLI_URL),
    url: ONECLI_URL || null,
    commands: onecliCapabilities(),
  };
}

/** A validated `onecli` frame. */
export interface OneCLIRequest {
  id: string;
  command: string;
  args: Record<string, unknown>;
}

/**
 * Validate one `onecli` frame.
 *
 * `command` accepts the catalog name (`grants-attach-connection`) or the words
 * an operator would type (`"grants attach-connection"`), joined with dashes —
 * the same leniency `parseControlFrame` gives, so a client that already
 * normalizes one frame type does not need a second rule.
 */
export function parseOneCLIFrame(frame: Record<string, unknown>): OneCLIRequest | { error: string } {
  const command = typeof frame.command === 'string' ? frame.command.trim() : '';
  if (!command) return { error: 'onecli frame requires a command' };

  const args = frame.args;
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return { error: 'onecli args must be an object' };
  }

  return {
    id: typeof frame.id === 'string' && frame.id ? frame.id : randomUUID(),
    command: command.split(/\s+/).join('-'),
    args: (args as Record<string, unknown> | undefined) ?? {},
  };
}

/** Pull the most useful message out of whatever the gateway returned. */
function gatewayMessage(status: number, payload: unknown, fallback: string): string {
  const err = (payload as { error?: unknown } | null)?.error;
  if (typeof err === 'string') return err;
  const nested = (err as { message?: unknown } | undefined)?.message;
  if (typeof nested === 'string') return nested;
  const top = (payload as { message?: unknown } | null)?.message;
  if (typeof top === 'string') return top;
  return `${status} ${fallback}`;
}

/** Overrides for tests; production passes nothing and reads config + global fetch. */
export interface OneCLIDeps {
  fetchImpl?: typeof fetch;
  url?: string;
  apiKey?: string;
}

/**
 * Run one request against the gateway. Never throws — a client's pending
 * request must never hang on a socket that stayed open, which is the same
 * contract `runControl` keeps.
 */
export async function runOneCLI(req: OneCLIRequest, deps: OneCLIDeps = {}): Promise<ResponseFrame> {
  const fail = (code: ErrorCode, message: string): ResponseFrame => ({
    id: req.id,
    ok: false,
    error: { code, message },
  });

  const def = BY_NAME.get(req.command);
  if (!def) {
    return fail('unknown-command', `unknown onecli command: ${req.command} — see hello.onecli.commands`);
  }

  const url = deps.url ?? ONECLI_URL;
  if (!url) {
    return fail('transport-error', 'OneCLI is not configured on this host (ONECLI_URL is unset) — run /init-onecli');
  }

  let call: GatewayCall;
  try {
    call = def.build(req.args);
    // eslint-disable-next-line no-catch-all/no-catch-all -- every build() throw is an argument complaint for the client
  } catch (e) {
    return fail('invalid-args', e instanceof Error ? e.message : String(e));
  }

  const apiKey = deps.apiKey ?? ONECLI_API_KEY;
  const doFetch = deps.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await doFetch(`${url}${call.path}`, {
      method: call.method,
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreachable gateway is a result, not a crash
  } catch (e) {
    return fail(
      'transport-error',
      `OneCLI gateway unreachable at ${url}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  // DELETE answers with an empty body; anything else is JSON. A body that is
  // neither comes back as text rather than being swallowed — a gateway serving
  // an HTML error page should be visible, not reported as `null`.
  const text = await res.text();
  let payload: unknown = null;
  if (text.trim()) {
    try {
      payload = JSON.parse(text) as unknown;
      // eslint-disable-next-line no-catch-all/no-catch-all -- a non-JSON body is shown as text, never swallowed
    } catch {
      payload = text;
    }
  }

  if (!res.ok) {
    const code: ErrorCode = res.status === 401 || res.status === 403 ? 'forbidden' : 'handler-error';
    return fail(code, `OneCLI ${call.method} ${call.path}: ${gatewayMessage(res.status, payload, res.statusText)}`);
  }

  // Redact BEFORE decorating: a decorator adds NanoClaw's own fields and must
  // never be handed a plaintext credential it could copy into them.
  let data = redact(payload);
  if (def.decorate) {
    try {
      data = await def.decorate(data);
      // eslint-disable-next-line no-catch-all/no-catch-all -- annotation is a nicety; the vault reading is the point
    } catch {
      // Fall through with the undecorated data.
    }
  }
  return { id: req.id, ok: true, data };
}

/** Shape the response frame for the wire. */
export function onecliResultFrame(res: ResponseFrame): Record<string, unknown> {
  return res.ok
    ? { type: 'onecli-result', id: res.id, ok: true, data: res.data }
    : { type: 'onecli-result', id: res.id, ok: false, error: res.error };
}
