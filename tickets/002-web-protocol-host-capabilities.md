# Web protocol: user and admin capabilities that bypass agents

**Status:** proposed
**Created:** 2026-08-21
**Area:** `src/channels/web.ts`, `src/cli/frame.ts`, `src/cli/dispatch.ts`, `src/guard/`, `docs/web-channel.md`

## Problem

The web channel speaks one language: chat. Every client → server frame (`new`,
`message`, `rename`, `history`, `list`) either creates a conversation or moves a
message through it. There is no way for the operator to *act on the host*.

So a UI that wants to offer "restart this agent's container", "pause a task", or
"grant someone admin" has exactly two options today, and both are wrong:

1. **Ask the agent to do it.** The operator types a request in chat, the agent
   calls `ncl groups restart` from inside its container, which is `access:
   'approval'` for agent callers, so it raises an approval card that the same
   operator then approves. A round trip through an LLM, an approval, and a
   container — to run a command the operator is already entitled to run.
2. **Put admin actions in the adapter.** Rejected on sight: adapters are
   transport, not policy (`src/channels/adapter.ts`), they are skill-installed
   from the `channels` branch, and privilege logic there would be reimplemented
   per adapter — precisely what `src/command-gate.ts` exists to prevent.

The detour is an artifact of the transport, not the security model. The security
model already says the operator may do this directly.

## What already exists

`dispatch()` is transport-agnostic and caller-aware. Its docstring: *"Both the
socket server (host caller) and the per-session DB poller (container caller) call
dispatch()."* The agent is one transport among several, not a required hop.

```ts
// src/cli/frame.ts
export type CallerContext =
  | { caller: 'host' }
  | { caller: 'agent'; sessionId; agentGroupId; messagingGroupId };
```

Approval holds and group-scope narrowing are **agent-caller concerns**:

- `dispatch.ts:140` — `if (ctx.caller !== 'agent') { /* holds are a guard bug */ }`
- `dispatch.ts:75` — group-scope mechanics apply `if (ctx.caller === 'agent')`,
  and the comment calls it *"visibility, not policy"*

So a non-agent caller already restarts a container with no approval card. The
whole `ncl` surface — groups, wirings, users, roles, members, tasks, sessions,
destinations — is registered in `src/cli/resources/` and reachable through one
`RequestFrame`. Nothing needs to be re-plumbed per action.

The web channel also runs **inside the host process**, so it can call `dispatch()`
directly. It does not need the `data/ncl.sock` round trip.

## Goal

The operator performs host actions from the UI without a message, an agent, or an
approval — with authority resolved from `user_roles`, decided by `guard()`, and
attributed to a real user id.

## Design

### 1. A third caller kind

```ts
export type CallerContext =
  | { caller: 'host' }
  | { caller: 'operator'; userId: string }
  | { caller: 'agent'; sessionId; agentGroupId; messagingGroupId };
```

**Do not reuse `caller: 'host'` for web requests.** `host` means "reached a
chmod 0600 Unix socket" — filesystem access as the user who started the host. It
is unscoped by design because it is already the owner's shell. A bearer token
over HTTP is a weaker and more portable claim.

A distinct `operator` kind buys three things `host` cannot:

- **Scoped admins resolve correctly.** `hasAdminPrivilege(userId, agentGroupId)`
  (`src/modules/permissions/db/user-roles.js`) lets a scoped admin restart their
  own group and nothing else. `host` would hand them everything.
- **The guard stays in the loop.** `actorFor()` (`dispatch.ts:33`) gains an
  `operator` branch instead of the action being skipped as "it's the host".
- **Attribution.** Every action carries a `userId` for the log.

`actorFor()` and `GuardActor` need the matching branch; `src/guard/conformance.test.ts`
should be extended so every registered action states its operator-caller decision.

### 2. Transport: admin frames on the existing socket

Add to the wire protocol, bumping `PROTOCOL_VERSION` to **9**:

```
client → server
  { type: 'admin', id, command: 'groups-restart', args: { id: 'ag-...' } }

server → client
  { type: 'admin-result', id, ok: true,  data, human? }
  { type: 'admin-result', id, ok: false, error }
```

`command` and `args` are the existing `RequestFrame` shape, so the UI gets the
whole `ncl` registry without per-action server work, and cannot drift from what
`ncl` supports. `id` is the correlation key `RequestFrame` already documents —
required here because, unlike the socket server (one frame per connection, then
close), this socket is long-lived and multiplexed.

`ResponseFrame.human` gives the UI the same server-rendered string `ncl` prints,
so a generic result view needs no client-side formatter.

An `/api/admin` POST route is a reasonable alternative for a UI that would rather
not multiplex, and costs little extra: same frame in the body, same dispatch call.
Prefer the socket frame as primary so results and chat share ordering and one
auth surface.

### 3. Capability discovery

The `hello` frame currently carries `protocol`, `agents`, `conversations`. Add:

```
{ type: 'hello', protocol, agents, conversations, capabilities }
```

`capabilities` = the commands this operator may actually invoke, derived from
`listCommands()` filtered through the caller's roles. A UI must be able to render
"restart" only when it will succeed; probing by attempting the action is not an
acceptable substitute. This is also what keeps a scoped admin's UI honest.

### 4. Two tiers, not one

The ticket title says *user and admin* deliberately:

- **User capabilities** — things any authenticated web user may do to their own
  material: delete a conversation, export a transcript, cancel an in-flight turn,
  read their own tasks. No role required beyond authentication.
- **Admin capabilities** — `user_roles`-gated: restart, rebuild, wirings, roles,
  members, container config.

Both travel over the same `admin` frame; the tier is decided server-side by the
guard, never by the client. Naming the frame `admin` is therefore slightly wrong
— `control` is the better name if we are willing to spend the churn.

## Identity: the one real gap

Web auth today authenticates **the channel, not a person**:

- `WEB_AUTH_TOKEN` — one shared secret (bearer header on `/api`, `bearer.<b64url>`
  subprotocol on upgrade, since protocol 8 / ticket 001)
- `WEB_USER_ID` (default `'default'`) — every message is stamped
  `senderId: web:<userId>`, and the docstring is explicit: *"Every conversation
  carries the SAME sender — whoever can reach the loopback port is the one
  operator."*

For a single-operator UI this is coherent, and it already works end to end:
`web:default` exists in `users` and holds a global `owner` role, so
`hasAdminPrivilege('web:default', ...)` returns true today. **Phase 1 needs no
new auth work.**

But note what the model implies: **the token is the privilege**. Anyone holding
`WEB_AUTH_TOKEN` is the owner. That is already true for reading every
conversation (ticket 001), so admin frames do not lower the bar — but they do
raise the blast radius from "read and impersonate" to "restart containers, grant
roles". Two consequences:

- Multi-user support (distinct per-user tokens or a real session layer mapping to
  distinct `web:<handle>` ids) is **out of scope here and a hard prerequisite for
  exposing this beyond loopback.** Until then the deployment assumption is one
  trusted operator on the local machine, and that assumption should be stated in
  `docs/web-channel.md` next to the capability list.
- The highest-blast-radius actions deserve a second factor even for an owner.
  Candidates: `roles grant`, `users update`, anything with `--rebuild`, and
  `groups delete`. Simplest workable form is a typed confirmation echoed back in
  the frame; a step-up re-auth is the stronger option if we ever leave loopback.

## Scope

**In:** the `operator` caller kind; `actorFor()` + guard conformance; `admin`
frames and their dispatch path; `capabilities` on `hello`; protocol bump to 9;
docs.

**Out:** multi-user web auth; remote (non-loopback) exposure; a new admin UI;
any new host capability that is not already an `ncl` command.

## Open questions

1. `admin` vs `control` as the frame name — pick before the protocol bump, since
   changing it later costs another bump.
2. Should `capabilities` enumerate commands, or coarse feature flags? Enumerating
   couples the UI to registry names but avoids inventing a second vocabulary.
3. Do long-running commands (`--rebuild` can take minutes) need progress frames,
   or is a pending spinner plus a terminal `admin-result` enough? A rebuild that
   outlives the socket needs an answer either way.
4. `ncl` commands with `access: 'approval'` — for an operator caller these should
   simply execute (the human *is* the approver), but that must be an explicit
   per-action decision in the guard, not an implicit consequence of not being an
   agent.

## Notes

Two stray rows exist in `users`: `web:c-1787139178467-zetsns` and
`web:c-1787139178475-89ofh3` — residue of the per-conversation user id the
`web.ts` docstring describes as a rejected design. Harmless, but they should be
cleaned up before anything starts enumerating web users.
