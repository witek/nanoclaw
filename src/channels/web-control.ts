/**
 * Control frames for the web channel — the `ncl` surface over the WebSocket.
 *
 * The web adapter runs INSIDE the host process, so a client that already holds
 * WEB_AUTH_TOKEN can reach `dispatch()` directly: no `data/ncl.sock` round
 * trip, no agent, no approval card. That is the whole feature. Before this,
 * a UI that wanted to restart a container or pause a task had to ask the agent
 * in chat, which called `ncl` from its container, which raised an approval the
 * same operator then approved — an LLM round trip to run a command the operator
 * was already entitled to run (tickets/002).
 *
 * The frames are the existing `RequestFrame`/`ResponseFrame` shapes, so the
 * client gets the whole registry without per-action server work and cannot
 * drift from what `ncl` supports:
 *
 *   client → server  { type: 'control', id, command, args? }
 *   server → client  { type: 'control-result', id, ok: true,  data, human? }
 *                    { type: 'control-result', id, ok: false, error: { code, message } }
 *
 * `id` is required: unlike the socket server (one frame per connection, then
 * close) this socket is long-lived and multiplexed, so the correlation key is
 * the only way a client can pair a result with the request that caused it.
 * Results are unicast to the socket that asked — a control result is nobody
 * else's business, unlike the chat frames, which broadcast by design.
 *
 * The frame is named `control`, not `admin`, because the tier is decided
 * server-side: the same frame carries "export this transcript" and "grant
 * someone owner", and only the guard knows which is which.
 *
 * CALLER IDENTITY — the deliberate limitation. Every control frame dispatches
 * as `{ caller: 'host' }`, i.e. with the authority of the shell that started
 * the host. That is defensible only because of what the token already is: web
 * auth authenticates the channel, not a person (`SENDER_ID` is the constant
 * `web:default`, which holds a global owner role), and anyone holding
 * WEB_AUTH_TOKEN can already read every conversation and speak as the
 * operator. The bar is not lowered here — but the blast radius grows from
 * "read and impersonate" to "restart containers, grant roles", so the
 * single-trusted-operator-on-loopback assumption this channel is built on
 * becomes load-bearing.
 *
 * The honest fix is a third caller kind (`{ caller: 'operator', userId }`) so
 * a scoped admin resolves as a scoped admin and every action is attributed to
 * a real user id. That needs `CallerContext`, `actorFor()` and the guard
 * conformance test to change — outside this adapter — and is the first thing
 * to do here if web auth ever grows per-user tokens or leaves loopback.
 */
import { randomUUID } from 'crypto';

// Side-effect import: resource modules register their commands on load. The
// host already does this at startup (src/index.ts), but the adapter must not
// depend on import order elsewhere for its own surface to exist. ESM caches
// the module, so a second import is a no-op rather than a double-register.
import '../cli/commands/index.js';
import { dispatch } from '../cli/dispatch.js';
import type { ResponseFrame } from '../cli/frame.js';
import { summaryLine } from '../cli/help-render.js';
import { listCommands } from '../cli/registry.js';

/** One entry of `hello.capabilities` — a command this client may invoke. */
export interface ControlCapability {
  /** Registry name, e.g. `groups-restart`. Pass it back as `command`. */
  name: string;
  /** First line of the command's description — enough to label a button. */
  description: string;
  /** Registry resource (`groups`, `tasks`, …), for grouping in a UI. */
  resource?: string;
  /**
   * The command's declared access. `approval` gates AGENT callers only — a
   * control caller runs it directly (the operator is the approver) — but a UI
   * may still want to confirm before firing one.
   */
  access: 'open' | 'approval';
}

/**
 * Every command a control frame can invoke, sorted by name.
 *
 * Enumerating the registry rather than inventing coarse feature flags: the UI
 * couples to registry names, which is exactly the coupling that keeps it from
 * offering an action the host does not have. `hidden` commands are omitted for
 * the same reason `ncl help` omits them.
 */
export function controlCapabilities(): ControlCapability[] {
  return listCommands()
    .filter((c) => c.access !== 'hidden')
    .map((c) => ({
      name: c.name,
      description: summaryLine(c.description),
      ...(c.resource ? { resource: c.resource } : {}),
      access: c.access as 'open' | 'approval',
    }));
}

/** A validated control frame, ready for `dispatch()`. */
export interface ControlRequest {
  id: string;
  command: string;
  args: Record<string, unknown>;
}

/**
 * Validate one `control` frame.
 *
 * `command` accepts either the registry name (`groups-restart`) or the words
 * the operator would type (`groups restart`) — the dispatcher's own prefix
 * fallback then splits a trailing target id off, exactly as it does for
 * `ncl groups get abc123`. Whitespace is joined with dashes rather than
 * treated as a second vocabulary.
 */
export function parseControlFrame(frame: Record<string, unknown>): ControlRequest | { error: string } {
  const command = typeof frame.command === 'string' ? frame.command.trim() : '';
  if (!command) return { error: 'control frame requires a command' };

  const args = frame.args;
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return { error: 'control args must be an object' };
  }

  return {
    // A client that omits `id` gets a generated one echoed back. It cannot
    // correlate, but the result is still readable — better than dropping a
    // frame that is otherwise well-formed.
    id: typeof frame.id === 'string' && frame.id ? frame.id : randomUUID(),
    command: command.split(/\s+/).join('-'),
    args: (args as Record<string, unknown> | undefined) ?? {},
  };
}

/**
 * Run one control request. Never throws: a handler that blows up comes back as
 * a `handler-error` result, because the alternative is a client whose pending
 * request hangs forever on a socket that stayed open.
 */
export async function runControl(req: ControlRequest): Promise<ResponseFrame> {
  try {
    return await dispatch({ id: req.id, command: req.command, args: req.args }, { caller: 'host' });
  } catch (e) {
    return {
      id: req.id,
      ok: false,
      error: { code: 'handler-error', message: e instanceof Error ? e.message : String(e) },
    };
  }
}

/** Shape the response frame for the wire. */
export function controlResultFrame(res: ResponseFrame): Record<string, unknown> {
  return res.ok
    ? {
        type: 'control-result',
        id: res.id,
        ok: true,
        data: res.data,
        ...(res.human !== undefined ? { human: res.human } : {}),
      }
    : { type: 'control-result', id: res.id, ok: false, error: res.error };
}
