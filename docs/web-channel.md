# Web channel — client developer guide

The web channel is a NanoClaw channel adapter that speaks WebSocket on
localhost. It exists so a browser UI can be a first-class chat surface
alongside Telegram, Slack and the rest — same routing, same sessions, same
agents. This page is for whoever is building that UI. You do not need to know
anything else about NanoClaw to use it.

Adapter source: `src/channels/web.ts`. Protocol version: **14**.

> **New in protocol 14 — the credential vault.**
> `onecli` frames reach the OneCLI gateway that decides which agent may use
> which credential. A new agent is granted the vault's *secrets* and never its
> *app connections*, so after connecting Gmail there is a step only the
> operator can take — and until now it needed a shell or the OneCLI console.
> The catalog reads the vault and attaches or detaches grants; `hello.onecli`
> is the menu, and says whether this install has a gateway at all. See
> [OneCLI frames](#onecli-frames).
>
> **New in protocol 13 — usage, cost and health.**
> Four readings `ncl` has no resource for, so a `control` frame could never
> reach them: how full an agent's context window is, what the tokens have
> cost, how busy the last day was, and whether the host's other adapters are
> actually running. A `usage` frame is pushed after every agent turn;
> `hello.host` carries liveness; a `stats` frame serves the rest on demand.
> Everything is honestly empty for a provider that writes no transcript. See
> [Usage and stats](#usage-and-stats).
>
> **New in protocol 12 — approval cards.**
> When the host needs a human decision — an agent asked to restart a container,
> install a package, use a credential — it raises a card. Until now this
> channel dropped them, so the agent waited on an answer nobody had been asked
> for. They now arrive as `approval` frames, are answered with
> `approval-response`, and close everywhere with `approval-settled`. The open
> set comes back on `hello`. See [Cards](#cards).
>
> **New in protocol 11 — the agent's skills.**
> The workspace routes take a `scope` parameter. `scope=skills` reads the
> skills the group's container actually gets — the list, the files inside each
> one, `SKILL.md` and all — read-only. Omitting `scope` means `scope=workspace`
> and behaves exactly as protocol 10 did, so nothing needs changing to keep
> working. See [Skill files](#skill-files).
>
> **New in protocol 10 — the agent's files.**
> `/api/workspace` lists, reads, writes and deletes files in an agent group's
> own directory: `instructions.prepend.md`, `memory/`, and whatever else the
> agent keeps there. HTTP routes, not frames. See
> [Workspace files](#workspace-files).
>
> **New in protocol 9 — the client can drive the host directly.**
> A `control` frame runs any `ncl` command over the same socket, and `hello`
> now carries a `capabilities` list of what those commands are. Nothing else
> changed: every protocol-8 frame behaves exactly as it did, so a client that
> ignores either addition keeps working. See [Control frames](#control-frames).

> **Breaking change in protocol 8 — the token moved out of the URL.**
> `?token=<WEB_AUTH_TOKEN>` is no longer accepted anywhere: not on the upgrade,
> not on `/api/files/`, not on `/api/uploads`. A client that still sends it gets
> `401` at the upgrade and on every route. There is no deprecation window.
>
> A URL is the wrong place for a credential — it lands in browser history, in
> the `Referer` of any outbound request, in proxy and server access logs, and in
> the shell history of anyone who copies an example — and this token is the
> whole access control on the port.
>
> **To migrate a client:**
>
> | Was | Is now |
> |---|---|
> | `new WebSocket('ws://…/?token=T')` | `new WebSocket('ws://…', ['nanoclaw', 'bearer.' + base64url(T)])` |
> | `<img src="/api/files/…?token=T">` | `fetch('/api/files/…', { headers: { Authorization: 'Bearer ' + T } })` → `URL.createObjectURL(blob)` |
> | `POST /api/uploads?filename=f&token=T` | `POST /api/uploads?filename=f` with `Authorization: Bearer T` |
>
> Two related changes ship with it. **`WEB_AUTH_TOKEN` unset no longer means no
> auth** — the adapter generates one into `data/web-auth-token` instead of
> leaving the port open — and **the upgrade now refuses a browser `Origin`
> outside the CORS allowlist**, so a UI served from a non-loopback origin needs
> `WEB_ALLOWED_ORIGINS` for the socket as well as the `/api` routes.
>
> Nothing else about protocol 8 differs from 7 — the frame shapes are unchanged.

## The one idea you need

**A conversation in your UI is a whole messaging group in NanoClaw**, wired to
one agent. When your client creates a conversation, the adapter creates a
`messaging_groups` row plus a wiring; the host creates the session (and its
container) lazily when the first message arrives.

Two consequences that shape the UI:

- **Conversations are isolated.** NanoClaw's cross-session-context feature fans
  a message into sibling sessions *of the same messaging group*. Separate
  messaging groups never see each other, so two conversations cannot leak into
  one another — no shared memory, no "as you mentioned earlier" across tabs.
- **Each conversation picks its own agent.** The wiring chooses the agent group,
  so one conversation can talk to `Nano` and the next to `Scout`. The agent is
  fixed for the life of the conversation; to switch agents, start a new one.

## Connecting

```js
new WebSocket('ws://127.0.0.1:8767/', ['nanoclaw', `bearer.${base64url(WEB_AUTH_TOKEN)}`]);
```

The listener binds to `127.0.0.1` only. Auth is a shared token, and it never
travels in a URL. There are exactly two ways to present it:

- **A subprotocol pair, for browsers.** `new WebSocket(url, protocols)` is the
  only hook a browser gives you for sending anything extra on a handshake, and
  the protocols travel in the `Sec-WebSocket-Protocol` *header*. Offer two: the
  literal `nanoclaw`, and `bearer.<base64url of the token>`. The server checks
  the second and selects the first, so the credential is never echoed back in
  the `101` response.

  base64url (not plain base64, no `=` padding) because a subprotocol has to be
  an HTTP token — `=` and `/` are not legal in one, and the browser throws
  `SyntaxError` on an invalid value before it ever dials:

  ```js
  const base64url = (s) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(s)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  ```

- **`Authorization: Bearer <token>`**, for non-browser clients that can set
  handshake headers, and for every `/api` route including from a browser.

A bad or missing token gets `HTTP/1.1 401` at the upgrade, before any frames.
In the browser that surfaces only as a failed connection with no close reason,
so treat "connection failed immediately" as "probably the token".

**There is no unauthenticated mode.** If `WEB_AUTH_TOKEN` is unset, the adapter
generates a token on first start and keeps it in `data/web-auth-token` (mode
`0600`) — `cat` that file to get it. It is stable across restarts, and setting
`WEB_AUTH_TOKEN` later takes precedence and leaves the file unused.

The loopback bind is not a substitute. A WebSocket handshake is exempt from the
same-origin policy, so any page the operator happens to visit can dial
`127.0.0.1:8767`; on an open port it could read every conversation and speak as
them.

For the same reason the upgrade also checks `Origin`. A browser stamps it on the
handshake and a page cannot forge it, so an origin outside the allowlist below
is refused even with a valid token. A client that sends no `Origin` at all
(curl, a native app) is governed by the token alone — a page cannot suppress the
header, so this is not a way around the check.

Plain-HTTP routes exist alongside the socket. One is a pre-flight check,
useful for a health badge:

```
GET /api/health → { "ok": true, "protocol": 10, "clients": 1, "conversations": 4 }
```

The others carry attachments — see [Files](#files) and
[Sending files](#sending-files) — and expose the agent's own directory, see
[Workspace files](#workspace-files).

### Which origins the HTTP routes work from

The WebSocket is exempt from the same-origin policy, so the socket connects
from anywhere. The `/api` routes are not, and they answer CORS:

- **Loopback origins are allowed by default**, on any port and on either
  scheme — `http://localhost:5173`, `http://127.0.0.1:3000`. A UI in
  development needs no configuration.
- **Anywhere else needs `WEB_ALLOWED_ORIGINS`** — a comma-separated list of
  exact origins (`https://ui.example.com`), or `*` to echo whatever asks.
  Setting it *replaces* the loopback default rather than adding to it, so
  include your dev origin if you still want it.

A disallowed origin gets a normal response with no `Access-Control-*` header,
which the browser turns into an opaque failure: `status 0`, no readable body,
no useful console error beyond the CORS notice. If uploads fail that way while
`curl` succeeds, this is what to check first.

Two notes on what the policy is and is not:

- **It is not the access control.** The token is. No response here is
  credentialed in the CORS sense (auth rides on a header, never on a cookie or
  the query string), so `Access-Control-Allow-Credentials` is never sent and an
  allowed origin still has to know the token. Keeping the credential out of
  ambient state is also what keeps CSRF off the table. What the default buys is
  that a random page cannot read `/api/health` from the operator's browser.
- **Attachments need all of it.** Since protocol 8 the only way to authenticate
  a `/api/files/` request is the `Authorization` header, and a subresource load
  (`<img src>`, `<audio src>`) cannot carry one — so you `fetch` the bytes and
  build a blob URL, which is a scripted read and therefore CORS-governed. That
  is why those responses expose `Content-Length`, `Content-Type` and
  `Content-Disposition`.

## Protocol

All frames are JSON text. Every frame that concerns a conversation carries
`conversationId`.

### Server → client

| Frame | Payload | When |
|---|---|---|
| `hello` | `protocol`, `agents`, `conversations`, `capabilities`, `onecli`, `approvals`, `host` | Immediately on connect, and in reply to `list` |
| `conversation` | `conversation` | A conversation was created or retitled |
| `ack` | `id`, `conversationId`, `timestamp` | Your message was accepted for routing |
| `message` | `id`, `conversationId`, `role`, `text`, `timestamp`, `files?` | A turn in the conversation — `role` is `"user"` or `"agent"` |
| `history` | `conversationId`, `turns`, `hasMore` | A page of transcript, oldest-first, in reply to `history`. Turns may carry `files` |
| `control-result` | `id`, `ok`, `data`+`human?` or `error` | The result of one `control` frame — sent only to the socket that asked |
| `onecli-result` | `id`, `ok`, `data` or `error` | The result of one `onecli` frame — sent only to the socket that asked |
| `typing` | `conversationId`, `active`, `status?` | The agent is working |
| `approval` | `approvalId`, `kind`, `title`, `question`, `options`, … | A decision is wanted — see [Cards](#cards) |
| `approval-result` | `approvalId`, `ok`, `error?` | Your `approval-response` was accepted, or refused — sent only to the socket that answered |
| `approval-settled` | `approvalId`, `kind`, `outcome`, `value?`, `userId?` | That card is closed. Broadcast: it may have been answered elsewhere |
| `usage` | `conversationId`, `agentGroupId`, `provider`, `supported`, `model?`, `contextTokens?`, `maxContext?`, `usagePercent?`, … | How full that conversation's context window is. Broadcast after every agent turn, and in reply to `usage` |
| `stats` | `host`, `tokens`, `activity` | Token spend and 24h message activity, in reply to `stats` — sent only to the socket that asked |
| `error` | `error`, `conversationId?` | A frame was rejected |

### Client → server

| Frame | Payload | Notes |
|---|---|---|
| `new` | `agentGroupId`, `title?` | Creates a conversation. Title defaults to `"New conversation"` |
| `message` | `conversationId`, `text`, `uploadIds?` | `conversationId` must already exist. `uploadIds` attach files staged via `POST /api/uploads` — see [Sending files](#sending-files). `text` may be empty when `uploadIds` is not |
| `rename` | `conversationId`, `title` | Persists to the messaging group |
| `history` | `conversationId`, `beforeSeq?`, `limit?` | A page of transcript ending before `beforeSeq`. Omit `beforeSeq` for the most recent page. `limit` defaults to 100, capped at 500 |
| `list` | — | Re-sends a `hello` frame |
| `control` | `id`, `command`, `args?` | Runs an `ncl` command on the host — see [Control frames](#control-frames) |
| `onecli` | `id`, `command`, `args?` | Reads or modifies the OneCLI credential vault — see [OneCLI frames](#onecli-frames) |
| `approval-response` | `approvalId`, `value` | Answers a card. `value` is one of the `options` values it carried |
| `usage` | `conversationId` | Re-read one conversation's context window now, instead of waiting for the next turn |
| `stats` | — | Token spend + 24h activity. Walks every transcript, so ask when a panel opens, not on a timer |

### Shapes

```jsonc
// hello
{
  "type": "hello",
  "protocol": 14,
  "agents": [ { "id": "ag-1786727838061-xmi3e4", "name": "Nano" } ],
  "conversations": [
    {
      "id": "c-1787139552093-ymww7d",   // address this in every frame
      "title": "Deploy notes",
      "agentGroupId": "ag-1786727838061-xmi3e4",
      "agentName": "Nano",
      "createdAt": "2026-08-19T11:39:12.093Z"
    }
  ],
  "capabilities": [
    { "name": "groups-list", "description": "List agent groups.", "resource": "groups", "access": "open" },
    { "name": "groups-restart", "description": "Restart an agent group's containers.", "resource": "groups", "access": "approval" }
  ],
  "onecli": {                     // the credential vault — see OneCLI frames
    "configured": true,           // false = no gateway on this host; hide the panel
    "url": "http://127.0.0.1:10254",
    "commands": [
      { "name": "agents-list", "description": "Gateway agents, each annotated with the NanoClaw agent group behind it.",
        "resource": "agents", "mutates": false, "args": [] },
      { "name": "grants-attach-connection", "description": "Give an agent an app connection. …",
        "resource": "grants", "mutates": true, "args": ["agentId", "connectionId", "allow?", "ask?"] }
    ]
  },
  "approvals": [],  // cards still waiting for an answer — see Cards
  "host": {
    "assistantName": "Nano",
    "uptime": 84213,               // seconds since the host process started
    "adapters": [                  // every channel the host knows about
      { "channelType": "web",      "isLive": true,  "isRegistered": true },
      { "channelType": "telegram", "isLive": false, "isRegistered": true }
    ]
  }
}
```

`host.adapters` is the only place a client learns that a channel it is showing
conversations for is **not actually running** — `isRegistered: true` with
`isLive: false` is an adapter that is installed but failed to start. Messages
to those conversations will not be delivered anywhere.

`conversation` frames wrap a single object of that same conversation shape
under a `conversation` key.

```jsonc
// history — oldest-first, ready to prepend to your rendered list
{
  "type": "history",
  "conversationId": "c-1787139552093-ymww7d",
  "turns": [
    { "id": "web-1787139560000", "seq": 2, "role": "user",  "text": "deploy status?", "timestamp": 1787139560000 },
    { "id": "web-out-1787139571000", "seq": 3, "role": "agent", "text": "All green.", "timestamp": 1787139571000 }
  ],
  "hasMore": false   // false = you have reached the start of the conversation
}
```

## Files

Attachments travel in both directions, and in both directions the `message`
frame carries a `files` array alongside the text. The bytes are **not** in the frame — each entry points at a
URL on this same server:

```jsonc
// message, with an attachment
{
  "type": "message",
  "id": "web-out-1787139571000-k3d9a1",
  "conversationId": "c-1787139552093-ymww7d",
  "role": "agent",
  "text": "Here's the chart.",
  "timestamp": 1787139571000,
  "files": [
    {
      "filename": "chart.png",
      "size": 20481,                                  // bytes, so you can render a size without fetching
      "url": "/api/files/web-out-1787139571000-k3d9a1/chart.png"
    }
  ]
}
```

`url` is host-relative — resolve it against the same origin you opened the
socket on, and fetch it with the bearer header:

```
GET http://127.0.0.1:8767/api/files/<messageId>/<filename>
Authorization: Bearer <WEB_AUTH_TOKEN>
```

The header is the only accepted form. A browser cannot put one on an `<img src>`
or a download link, so fetch the bytes in script and render the blob:

```js
const res = await fetch(file.url, { headers: { Authorization: `Bearer ${token}` } });
img.src = URL.createObjectURL(await res.blob());   // revoke it when the node goes away
```

Without the header you get `401`; for a file that does not exist, `404`.

Notes for the client:

- **`GET` and `HEAD` are supported.** `HEAD` gives you `Content-Length` and
  `Content-Type` with no body. Range requests are not supported, so a long video
  will not seek.
- **`Content-Disposition` tells you the intent.** Images, PDFs, audio, video and
  plain text come back `inline` and are safe to render in place; everything else
  — including agent-authored HTML — comes back `attachment` and should be
  offered as a download, not embedded.
- **A URL never changes meaning, but it can stop existing.** The message id in
  the path is never reused and a stored file is never rewritten, so the response
  carries a one-year `immutable` cache header — cache freely. What can happen is
  a `404`: the store is capped at **512 MB**, and when a new file pushes it over,
  the oldest messages' attachments are deleted until it fits. Nothing expires on
  a clock, and a file is never deleted just because you fetched it; only the
  budget evicts. Handle `404` on an old attachment as "aged out", not as an
  error worth surfacing loudly.
- **Eviction takes a whole turn's attachments together**, so you never get a
  message with one working image and one broken one.
- **History carries them too.** Turns in a `history` frame have the same
  optional `files` array, rebuilt from the same store, so scrollback renders
  attachments identically to the live stream. This holds for `role: "user"`
  turns as well — a file you sent renders on scrollback exactly as it did live.
- **A file can arrive with no caption.** `text` is `""` and `files` has entries;
  render the attachment on its own rather than skipping the turn.
- **Older turns may have no `files` at all.** Either their attachments predate
  this store, or they were evicted by the budget. The turn arrives with just its
  text — there is no tombstone, so do not render a placeholder for something you
  never heard about.

## Sending files

Uploads go over HTTP, not the socket, and in two steps: stage the bytes, then
name them on a message.

**Step 1 — stage each file.** One request per file, raw bytes as the body:

```
POST http://127.0.0.1:8767/api/uploads?filename=report.pdf
Authorization: Bearer <WEB_AUTH_TOKEN>
Content-Type: application/octet-stream

<raw bytes>
```

```jsonc
// 200
{ "uploadId": "up-1787139560000-9f2c1ab3", "filename": "report.pdf", "size": 20481 }
```

Not multipart — the body is the file and nothing else. Same auth as everything
else on this server: `Authorization: Bearer`.

**Step 2 — send the message naming them:**

```jsonc
{
  "type": "message",
  "conversationId": "c-1787139552093-ymww7d",
  "text": "have a look",
  "uploadIds": ["up-1787139560000-9f2c1ab3"]
}
```

You get the usual `ack`, then a `message` frame with `role: "user"` carrying a
`files` array — the same shape and the same `/api/files/` URLs as an agent
attachment, so your own turn renders through exactly the code path that renders
the agent's.

Notes for the client:

- **Split the two steps in the UI.** Stage on file-pick so you can show upload
  progress and a removable chip, then send the ids when the user hits enter.
  That is the whole reason uploads are not inline in the frame.
- **`text` may be empty** when `uploadIds` is non-empty — a file with no caption
  is a turn. A message with neither is rejected with `text or files required`.
- **An upload id is single-use.** The bytes are consumed by the first `message`
  frame that names it. Re-sending the same frame delivers the text again but not
  the file — do not retry a send by replaying the frame verbatim.
- **Unclaimed uploads expire after an hour.** Stage close to when you send. If a
  user picks a file and wanders off, re-stage rather than reusing the old id.
- **Limits: 32 MB per file, 64 MB per message.** An oversized body gets `413`;
  a missing or unsafe `filename` gets `400`, and so does an empty body — the
  store refuses a zero-length file, and the `400` does not tell you which of
  the three it was. The per-message budget is applied
  while claiming, in the order you listed the ids — files past the line are
  dropped the same way a dead id is, not rejected.
- **A dead id does not kill the message.** If an id no longer resolves, the
  message still sends with whatever else it had — you get an `ack`, just fewer
  files than you attached. Compare the returned `files` against what you staged
  if you want to warn the user.

## Control frames

Chat is not the only thing this socket carries. A `control` frame runs an `ncl`
command — the same admin CLI an operator runs in a shell — directly on the host:

```jsonc
// client → server
{ "type": "control", "id": "r-17", "command": "groups-restart", "args": { "id": "ag-1786727838061-xmi3e4" } }

// server → client
{ "type": "control-result", "id": "r-17", "ok": true, "data": { "restarted": 1, "rebuilt": false } }
```

The point is what it removes. Without it, a UI offering "restart this agent"
had to *ask the agent in chat* to do it: an LLM round trip, into a container,
raising an approval card that the same operator then approved — to run a
command that operator was already entitled to run. The adapter lives inside the
host process, so a control frame reaches the dispatcher with no agent, no
approval and no `data/ncl.sock` hop.

**What you can call is whatever `ncl` can call.** `command` and `args` are the
CLI's own request shape, so the whole registry is reachable — `groups`,
`wirings`, `users`, `roles`, `members`, `tasks`, `sessions`, `destinations` —
and the surface cannot drift from what `ncl` supports. `command` takes either
the registry name (`groups-restart`) or the words you would type
(`"groups restart"`, or `"groups get ag-123"` with the target trailing);
whitespace is joined with dashes and a trailing id is split off exactly as the
CLI does it. `args` is the flag object, keys unprefixed and underscored
(`{ "agent_group_id": "ag-1" }` for `--agent-group-id ag-1`).

**`hello.capabilities` is the menu.** Each entry is `{ name, description,
resource?, access }` for one invokable command — enough to build a UI that
offers only actions this host actually has, rather than discovering that by
firing one and reading the error. `access: "approval"` marks a command that
gates *agent* callers behind an approval card; a control caller runs it
directly (the operator is the approver), but it is a reasonable signal for
"confirm before firing this one".

Notes for the client:

- **`id` is yours and you want it.** The chat frames need no correlation key
  because the socket is a stream; control frames are request/response over a
  multiplexed connection, and results are *not* ordered — `groups-restart
  --rebuild` can take minutes while a `groups-list` sent after it returns at
  once. Omitting `id` gets you a generated one echoed back, which is readable
  but not correlatable.
- **Results are unicast.** Unlike `message`, `typing` and `conversation`, which
  broadcast to every socket by design, a `control-result` goes only to the
  socket that sent the request. Two tabs do not see each other's admin actions.
- **A failure is a result, not a dropped frame.** Unknown command, bad args, a
  handler that throws — all come back as `{ ok: false, error: { code, message } }`
  with `code` one of `unknown-command`, `invalid-args`, `forbidden`,
  `handler-error`. A pending request never hangs. The two exceptions are
  malformed frames (no `command`, or `args` that is not an object), which get a
  plain `error` frame because there is nothing to correlate to.
- **`human` is a rendering, `data` is the contract.** When present, `human` is
  the same string `ncl` prints for that command, so a generic result view needs
  no client-side formatter. Not every command sets it; fall back to `data`.
- **`--help` works.** `{ "command": "groups-delete", "args": { "help": true } }`
  returns the command's help text without executing it — including on commands
  that would otherwise gate. It is the cheapest way to discover a command's
  flags at runtime.
- **There is no progress reporting.** A long command sends one terminal
  `control-result` and nothing before it. Drive a spinner off your own pending
  map; if the socket drops mid-command the command still completes host-side,
  but you will never see its result — re-read state (`groups-get`) rather than
  retrying a write.

### What holds this up, and what it assumes

Control frames execute with **host authority** — the same authority as the
shell that started NanoClaw. That is not a new privilege boundary, it is the
existing one made visible: web auth authenticates the channel, not a person
(every message is sent as the fixed `web:default`, which holds a global owner
role), so anyone holding `WEB_AUTH_TOKEN` could already read every conversation
and speak as the operator.

What does change is blast radius: from "read and impersonate" to "restart
containers, grant roles, delete groups". **The deployment assumption this
channel was built on — one trusted operator, on loopback, holding the token —
is now load-bearing.** Do not expose this port beyond loopback, and treat
`data/web-auth-token` as a credential of the same weight as shell access.

Two consequences worth designing around:

- **A scoped admin is not scoped here.** Per-user authority would need the
  request to carry a user id; it carries a token that maps to the owner. Until
  web auth grows per-user tokens, every control caller is the owner.
- **Nothing prompts before a destructive command.** `roles-grant`,
  `groups-delete` and anything with `--rebuild` execute on arrival. If your UI
  exposes them, put the confirmation in the UI — the host will not.

## OneCLI frames

The second non-chat thing on this socket. A `onecli` frame talks to the
**OneCLI gateway** — the credential vault and HTTPS proxy that decides which
agent may use which credential:

```jsonc
// client → server
{ "type": "onecli", "id": "v-3", "command": "agents-list" }

// server → client
{
  "type": "onecli-result", "id": "v-3", "ok": true,
  "data": [
    {
      "id": "8060f8dc-…", "identifier": "ag-1786727838061-xmi3e4",
      "accessToken": "[redacted]",
      "agentGroup": { "id": "ag-1786727838061-xmi3e4", "name": "Nano" }
    }
  ]
}
```

**What the gap is.** When NanoClaw spawns an agent group it creates one gateway
agent for it (`identifier` = the agent group id) and attaches every vault
**secret** — but never an **app connection**, deliberately: a secret is a key
for a host the agent was always meant to reach, while a connection is standing
access to somebody's Google account. So the moment an operator connects Gmail,
there is a step only they can take, and the only places to take it were a shell
(`onecli agents grants attach-connection`) or the OneCLI console on another
port. Until they do, the agent gets `401 … credentials exist in OneCLI but this
agent does not have access`.

**`hello.onecli` is the menu**, and the first thing to read is
`configured`. An install that never ran `/init-onecli` has no gateway; render
nothing rather than a panel whose every action fails. `url` points at the
OneCLI console for the things deliberately absent below. Each command entry is
`{ name, description, resource, mutates, args }`; `args` names its arguments
with `?` on the optional ones, and `mutates: true` marks the four that change
vault state — **nothing prompts before them**, so put the confirmation in your
UI.

The catalog:

| Command | Args | What |
|---|---|---|
| `health` | — | Gateway liveness and version |
| `counts` | — | Resource counts for the project |
| `agents-list` | — | Gateway agents, each annotated with `agentGroup` |
| `agents-grants` | `agentId` | One agent's attached connections and secrets |
| `secrets-list` | — | Vault secrets: names, types, host patterns |
| `apps-list` | — | Apps, config status, connections |
| `connections-list` | — | App connections with their OAuth scopes |
| `vaults-list` | — | External vault connections (1Password, …) |
| `app-permissions` | `provider`, `agentId?` | What the published policy allows for one app, per tool |
| `grants-attach-secret` | `agentId`, `secretId` | Give an agent a secret |
| `grants-detach-secret` | `agentId`, `secretId` | Take it away |
| `grants-attach-connection` | `agentId`, `connectionId`, `allow?`, `ask?` | Give an agent an app connection |
| `grants-detach-connection` | `agentId`, `connectionId` | Take it away |

`agentId` is the gateway's own uuid from `agents-list`, **not** the NanoClaw
agent group id — `agentGroup.id` on that row is how you go the other way.

Attaching a connection with neither `allow` nor `ask` grants **full access** to
every tool the app has. Naming either scopes the grant: listed tools are
allowed or held for approval, and everything unlisted is blocked. Tool ids come
from `app-permissions`:

```jsonc
{ "type": "onecli", "id": "v-9", "command": "grants-attach-connection",
  "args": { "agentId": "8060f8dc-…", "connectionId": "a73fae8d-…",
            "allow": ["search_messages", "get_message"], "ask": ["send_message"] } }
```

A grant takes effect immediately — the gateway resolves credentials per
request, so no container restart is needed.

Notes for the client:

- **Credentials never reach you.** `GET /v1/agents` returns each agent's
  gateway bearer token in plaintext; `onecli agents list` prints it and this
  does not. Known credential keys (`accessToken`, `apiKey`, `value`,
  `clientSecret`, …) come back as `"[redacted]"`, with `null` preserved as
  `null` so "has no token" stays distinguishable from "has one you may not
  see". The structure is otherwise untouched.
- **Why it is not a `control` frame.** The gateway is a separate service. It
  can be down while the host is fine, and you have to be able to tell
  "NanoClaw refused" from "the vault is unreachable" — hence
  `transport-error`, and hence a frame type of its own. Everything else about
  the contract is identical to `control`: `id`-correlated, unicast, results
  unordered, a failure is always a result and never a dropped frame.
- **The catalog is closed.** There is no argv passthrough — `command` is one of
  the advertised names (or the words you would type, `"grants attach-secret"`,
  joined with dashes). Creating secrets, configuring OAuth apps and authorizing
  connections are **not** here: they involve credential values and browser
  redirects, and belong in the console at `hello.onecli.url`.
- **Same authority caveat as control frames.** Every `onecli` frame runs with
  the host's own gateway credentials. Attaching a connection here hands an
  agent standing access to a real account, so the
  one-trusted-operator-on-loopback assumption is load-bearing here too.

## Cards

A **card** is a question the host needs a human to answer before something can
proceed. Two kinds ride the same frame:

- **`kind: "approval"`** — a privileged action is held pending an admin's
  decision. An agent asked to restart a container, install a package, wire an
  MCP server, or use a stored credential. Until it is answered the agent is
  *waiting*, not refused.
- **`kind: "question"`** — the agent's own `ask_user_question`. It wants a
  choice; whatever options it named are the buttons.

Cards are not chat. They are delivered to a conversation, but they do not
appear in `history` and they are not turns — render them as a tray, a banner,
or a pinned item, not as a bubble in the transcript.

```jsonc
// approval
{
  "type": "approval",
  "approvalId": "appr-1787347496011-1n60t7",  // answer with this
  "kind": "approval",
  "conversationId": "c-1787314439298-6ihypc", // where it was delivered
  "originConversationId": "c-1787314439298-6ihypc", // where the asking agent is talking, if anywhere here
  "agentGroupId": "ag-1787314327538-fkaqwm",
  "agentName": "Scout",
  "action": "cli_command",                    // approvals only
  "title": "CLI: groups-restart",
  "question": "Agent \"Scout\" wants to run: `ncl groups-restart …`",
  "options": [
    { "label": "Approve", "selectedLabel": "✅ Approved", "value": "approve", "style": "primary" },
    { "label": "Reject",  "selectedLabel": "❌ Rejected", "value": "reject",  "style": "danger" },
    { "label": "Reject with reason…", "value": "reject_with_reason" }
  ],
  "createdAt": "2026-08-21T21:24:56.012Z"     // cards can be old. Show the age
}
```

**`selectedLabel` is what the button becomes once it is the answer** — the
words the agent wrote for exactly that moment, which are frequently not the
words on the button ("❌ Rejected", not "Reject"). It is omitted when it would
only repeat `label`, so fall back to `label` whenever it is absent.

**Two conversation ids, because they answer different questions.**
`conversationId` is where the card was delivered — the approver's DM, which is
how every other channel does it. `originConversationId` is where the agent that
raised it is talking, and it is usually a different conversation (absent when
that agent is not on this channel at all). Which one you surface it in is a UI
decision the host deliberately does not make for you.

Answer it:

```jsonc
{ "type": "approval-response", "approvalId": "appr-…", "value": "approve" }
```

- You get an `approval-result` back. `ok: true` means the click was dispatched;
  `ok: false` with `error.code = "not-open"` means the card is gone — answered
  from another tab, from Telegram, or expired. **Show that.** A card can be
  answered from anywhere, so a stale button is normal, not an error state.
- An `approval-settled` frame broadcasts to every socket when the card actually
  closes, including when it was closed somewhere else entirely. Close it in the
  UI on that frame, not on your own `approval-result`.
- **"Reject with reason…"** needs nothing special from you. The host answers
  that click by sending a prompt into the approver's conversation and treating
  the next message there as the reason — an ordinary chat turn, typed into an
  ordinary composer. (Answer within ~5 minutes or it finalizes as a plain
  reject.)
- **Never expect the secret.** A credential approval is *about* a credential
  the operator has not seen. The card says what is being asked for and by
  whom; the value never enters the browser.

**On connect, `hello.approvals` carries the open set** — same frame shape,
without the `type`-driven arrival. A card can sit unanswered for a week in a
tab nobody had open, so build the tray from this array rather than from
scrollback.

One limit worth knowing: an approval raised *before the host last restarted*
is not in `hello.approvals`. The pending row survives the restart, but the
record of which channel its card went to does not (the row names an approver,
not an address), so the adapter cannot claim it. Such a card is still
answerable — `approvals-list` over a [control frame](#control-frames) finds it
by id, and answering it is the same `approval-response`.

## The flow

```
connect
  └─ hello { agents, conversations }        render the sidebar + agent picker

new { agentGroupId, title }
  └─ conversation { … }                     append to sidebar, select it

message { conversationId, text }
  ├─ ack { id, conversationId }                     mark the bubble as sent
  ├─ message { conversationId, role: "user" }       your own turn, echoed back
  ├─ typing { conversationId, active }              show the indicator
  └─ message { conversationId, role: "agent" }      render the reply
```

**The stream carries both sides.** Every turn — yours and the agent's — arrives
as a `message` frame tagged with `role`, so the transcript can be rendered from
the stream alone. Your own turn comes back with the same `id` the `ack` carried,
right after it; render from the echo rather than from optimistic local state and
every open tab stays in sync with what you typed in one of them. (If you do keep
an optimistic bubble, dedupe on that `id`.) Nothing is retained in the adapter —
the durable copy is the session database, which `history` serves.

Replies take as long as the agent takes — seconds to minutes. There is no
timeout in the protocol; drive the UI off `typing` and `message`.

## Things that will bite you

**`typing` never says "stopped".** The adapter only ever sends
`active: true`, because the underlying `ChannelAdapter` interface has no
stop-typing call. Clear the indicator yourself when the next `message` arrives
for that conversation (and consider a timeout as a backstop).

**Frames broadcast to every connected socket.** Two tabs open means both see
every `message`, `typing` and `conversation` frame, including ones caused by
the other tab. This is deliberate — one operator, several views — so render
from the frames rather than from local optimistic state, and your tabs stay in
sync for free.

**`seq` is the cursor, `id` is the identity.** `seq` is NanoClaw's session-wide
message counter (host writes even values, the agent odd ones), so ordering by it
reproduces true conversational order and it stays a valid cursor across
restarts. Live `message` frames carry no `seq` — the host assigns it after the
frame goes out — so page with `seq` and deduplicate with `id`.

**There is no `ack` for `new`, `rename` or `list`.** The `conversation` /
`hello` frame *is* the acknowledgement. On failure you get an `error` instead,
so key any pending-create UI off whichever arrives.

**`history` is a projection, not a database dump.** It shows what the live
stream showed: the operator's turns and the agent replies NanoClaw actually
delivered. System actions, task logs, agent-to-agent traffic, undelivered rows,
and context injected for the agent to read (cross-session echoes, the agent's
own reply mirrored back) are all excluded — they never arrived as `message`
frames either, so including them would make scrollback disagree with what you
watched happen.

**A conversation cannot be deleted.** Once it has a session, its messaging
group is referenced by a foreign key and deletion fails. There is no `delete`
frame. Design the sidebar for an ever-growing list — archive/hide client-side
rather than promising removal.

**Messages are dropped silently if the sender is unknown.** All conversations
send as `web:default` — one fixed identity, not configurable. That user must
exist and have access, or the host drops the message *after* you already got an `ack` —
the ack means "handed to the router", not "delivered to an agent". If replies
never come and the logs say `MESSAGE DROPPED — unknown sender (strict policy)`,
that is this.

## Workspace files

Every agent group has a directory of its own: `groups/<folder>/` on the host,
mounted into the container at `/workspace/agent`. It is where the agent's
behavior actually lives —

| File | What it is |
|---|---|
| `instructions.prepend.md` | Standing instructions: role, persona, house rules. Composed into the agent's project document at every container spawn |
| `memory/` | Durable facts, one Markdown concept per file. `index.md` and `system/definition.md` are injected into every fresh context |
| everything else | The agent's working files — notes, scripts, scratch directories, whatever it has accumulated |

— and the owner is expected to read and edit it. These routes are how a UI
does that. They are ordinary HTTP with the usual bearer header:

```
GET    /api/workspace/list?group=<agentGroupId>&path=<relative>[&scope=…]
GET    /api/workspace/file?group=<agentGroupId>&path=<relative>[&scope=…]
PUT    /api/workspace/file?group=<agentGroupId>&path=<relative>
DELETE /api/workspace/file?group=<agentGroupId>&path=<relative>
```

`group` is an `agentGroupId` from `hello.agents` (a conversation's
`agentGroupId` is the one its own agent uses). `path` is relative to the
workspace root, `/`-separated; empty means the root, a leading `/` is accepted
and ignored, and `..` is refused outright.

`scope` picks the plane. `workspace` (the default, and what you get by omitting
it) is the group directory described above; `skills` is the read-only view of
the group's skills — see [Skill files](#skill-files). Any other value is a
`400`, never a silent fall back to the workspace.

### Listing

```jsonc
// GET /api/workspace/list?group=ag-…&path=memory
{
  "ok": true,
  "group": "ag-1786727838061-xmi3e4",
  "folder": "nano",                    // the directory name under groups/, for display
  "path": "memory",
  "entries": [
    { "name": "system", "path": "memory/system", "type": "dir", "modified": "2026-08-21T09:12:44.000Z", "writable": true },
    { "name": "index.md", "path": "memory/index.md", "type": "file", "size": 812, "modified": "2026-08-21T10:02:19.000Z", "writable": true }
  ]
}
```

One level deep, directories first, then case-insensitive by name — the order a
tree wants to render. It is deliberately not recursive: a workspace can hold a
`node_modules/` with tens of thousands of files, and a lazily expanded tree
never pays for what nobody opened.

The listing also echoes `"scope"`. `type` is `file`, `dir`, `symlink` or
`other`. **A symlink is reported, never followed** — every group has a `.claude-shared.md` pointing at a path that only
exists inside the container — so reading or writing one is refused with `400`.

### Reading

`GET …/file` returns the raw bytes with `ETag`, `Content-Length`,
`Content-Type` and `Cache-Control: no-store`. `HEAD` gives the headers alone.
The `ETag` is a strong hash of the contents, and **you need it to save** — keep
it with whatever you loaded into the editor.

Everything comes back `Content-Disposition: attachment`, including Markdown:
the workspace holds agent-authored HTML and scripts, and none of it is safe to
render in place on your origin. Read the text and render it yourself.

### Writing

```
PUT /api/workspace/file?group=ag-…&path=instructions.prepend.md
Authorization: Bearer <token>
If-Match: "<the etag you read>"

You are Nano. …
```

```jsonc
// 200 (or 201 when the file did not exist)
{ "ok": true, "path": "instructions.prepend.md", "size": 431,
  "modified": "2026-08-21T18:41:02.000Z", "etag": "\"9f86d081…\"", "created": false }
```

**A write must carry a precondition.** The three forms:

| Header | Means | Fails with |
|---|---|---|
| `If-Match: "<etag>"` | Replace *that* version | `412` if the file changed or is gone |
| `If-Match: *` | Replace whatever is there | `412` if the file does not exist |
| `If-None-Match: *` | Create; must not exist | `412` if it already does |

A `PUT` with none of them is refused with `428 Precondition Required` rather
than clobbering. This is not ceremony: **the agent writes to this directory
too**, continuously, and it is the normal case that `memory/index.md` changed
while you had it open. A `412` means exactly that — re-read the file, reapply
your edit, save again. Do not paper over it by retrying with `If-Match: *`
unless the operator has seen both versions and chosen.

Missing parent directories are created (`memory/people/witek.md` works on a
fresh workspace). Writes land atomically through a temp file and a rename, so
an agent reading the file at that moment sees the old bytes or the new ones,
never half of each. The cap is **8 MB** per write; over it is `413`.

### What you cannot write

Four paths are read-only, and it is the same set the container itself mounts
read-only over the group directory — what the operator may edit is exactly what
the agent may edit:

| Path | Why, and what to edit instead |
|---|---|
| `CLAUDE.md` | Composed fresh at every spawn from the shared base, skill fragments and `instructions.prepend.md` — edit that |
| `.claude-fragments/` | Generated by the same composer |
| `container.json` | Materialized from the database at every spawn — `ncl groups config update`, i.e. a `control` frame |
| `plugins/` | Stamped plugin content, immutable at runtime |

They appear in listings with `writable: false` and a `reason` string; a `PUT`
or `DELETE` gets `403` carrying the same reason. Grey them out rather than
letting the operator type into a file whose contents the next spawn discards.

### Deleting

`DELETE …/file` with the same precondition rules (`If-Match` required — `428`
without it). Files only: a directory gets `400`. There is no recursive delete
and no rename; a rename is a create plus a delete, and you should think of it
that way.

### When an edit takes effect

Nothing here restarts anything, and the two files you will edit most differ:

- **`instructions.prepend.md` is read at container spawn**, composed into the
  project document. A running container keeps the instructions it started with.
  To apply them now, restart the agent — which is a `control` frame away:
  `{ "type": "control", "command": "groups-restart", "args": { "id": "ag-…", "message": "instructions updated" } }`.
- **`memory/` is read live.** `index.md` and `system/definition.md` are
  injected whenever the provider opens a fresh context (start, `/clear`,
  after compaction); anything else the agent reads on demand, so an edit is
  visible to its very next file read.

Telling the operator which of the two they just did is the single most useful
thing a workspace UI can add on top of these routes.

### Workspace errors

| Status | Cause |
|---|---|
| `400` | `invalid path` (`..`, NUL), not a directory / not a file, or a symlink in the way |
| `401` | Missing or wrong token |
| `403` | A read-only path — `error` says what to edit instead |
| `404` | Unknown group, a group with no directory yet, or no such file |
| `405` | Wrong method for the route |
| `412` | Precondition failed — the file changed, or exists when it should not |
| `413` | Write over the 8 MB cap |
| `428` | `PUT`/`DELETE` with no precondition |

### Who may do this

The same answer as [control frames](#what-holds-this-up-and-what-it-assumes),
and for the same reason: the token is the privilege. A caller holding
`WEB_AUTH_TOKEN` can read and rewrite any agent group's instructions and
memory. That is a real step up in blast radius from reading conversations —
rewriting `instructions.prepend.md` is rewriting the agent — and it rests on
the same assumption: one trusted operator, on loopback.

## Skill files

A skill is a folder of Markdown and scripts that teaches the agent one job.
Which skills a group has is **not** answerable from its container config —
`ncl groups config get` reports `"skills": "all"` for nearly every group, and
"all" is not a list. So the skills plane reads the thing the container is
actually given: the per-group skill store the host rebuilds at every spawn.

```
GET /api/workspace/list?group=<agentGroupId>&path=<relative>&scope=skills
GET /api/workspace/file?group=<agentGroupId>&path=<relative>&scope=skills
```

`path` here starts with a **skill name**, not a directory: `""` is the index of
skills, `welcome` is that skill's folder, `welcome/SKILL.md` is a file in it.

```jsonc
// GET /api/workspace/list?group=ag-…&path=&scope=skills
{
  "ok": true,
  "group": "ag-1786727838061-xmi3e4",
  "folder": "nano",
  "scope": "skills",
  "path": "",
  "entries": [
    {
      "name": "welcome", "path": "welcome", "type": "dir",
      "modified": "2026-08-14T17:17:02.000Z",
      "writable": false, "reason": "skills are read-only here: …",
      "source": "shared",
      "description": "Greet a new operator and explain what this agent can do."
    }
  ]
}
```

Two fields exist only on this index:

- **`source`** — `shared` for a skill from `container/skills/`, installed for
  every group that selects it; `group` for one stamped into this group alone
  from an agent template.
- **`description`** — the `description:` from the skill's `SKILL.md`
  frontmatter, so a list can be labelled without fetching every file. Absent
  when the skill has no `SKILL.md` or no description in it.

Below the index it is an ordinary listing: `list` walks a skill's folders one
level at a time, `file` returns bytes with an `ETag`, and the same `400`/`404`
rules apply. A path naming a skill the group does not have is a `404`; a group
that has never spawned a container has no store yet and lists as empty rather
than failing.

**The whole plane is read-only.** `PUT` and `DELETE` with `scope=skills` are
`403`, and every entry comes back `writable: false`. That is not a policy
choice layered on top — it is what the container sees too: shared skills are a
read-only mount owned by `container/skills/`, and template-stamped ones are
re-stamped from their template. A write here would be discarded by the next
spawn. To change what a group's agent knows, edit `instructions.prepend.md` and
`memory/` in the workspace scope, or change the skill in the NanoClaw checkout.

## Usage and stats

Four numbers, none of which `ncl` has a resource for — so unlike almost
everything else on this socket, they are not reachable through a
[control frame](#control-frames) and have their own frames.

### The context window

A `usage` frame says how full one conversation's context window is. It is
**pushed after every agent turn**, because that is exactly when it changes:

```jsonc
{
  "type": "usage",
  "conversationId": "c-1787139552093-ymww7d",
  "agentGroupId": "ag-1786727838061-xmi3e4",
  "provider": "claude",
  "supported": true,
  "model": "claude-opus-5",
  "contextTokens": 168000,   // fresh input + cache read + cache creation
  "outputTokens": 812,
  "cacheReadTokens": 160000,
  "cacheCreationTokens": 2000,
  "maxContext": 200000,
  "usagePercent": 84,
  "timestamp": "2026-08-24T11:04:19.221Z"   // as the transcript stamped it
}
```

**`contextTokens` is the sum, not `input_tokens`.** What the model had to read
on its last turn is the fresh input plus both halves of the cache; the input
count alone on a cached turn is a tiny number that would render as ~1%.

**`supported: false` means the reading does not exist, not that it is zero.**
The number is recovered from the provider's own transcript, and only Claude
writes one. A group on `opencode` or `codex` gets `{ "provider": "codex",
"supported": false }` with no numeric fields at all. Render that as "not
available for codex" — a 0% gauge would be a lie.

**`maxContext` and `usagePercent` can be `null`** when the model is not one the
host has a context size for. Same rule: show "unknown", not a percentage
against a guessed denominator.

**An empty frame — `{ "type": "usage", "conversationId", "supported": true }` —
means there is nothing to read yet.** A conversation that has been created but
never messaged has no session and no transcript.

You can also ask, rather than wait:

```jsonc
{ "type": "usage", "conversationId": "c-…" }
```

which answers to your socket alone. Worth doing on tab focus: the pushed frame
reflects the last turn recorded in the transcript, and the transcript and the
reply arrive through different files with no ordering between them, so a push
is occasionally one turn behind (the adapter retries once on its own).

### Spend and activity

A `stats` frame carries the rest. It is **on demand and unicast** — it walks
every transcript and every session DB, so ask for it when a panel opens, not on
a timer:

```jsonc
// → { "type": "stats" }
{
  "type": "stats",
  "host": { "assistantName": "Nano", "uptime": 84213, "adapters": [ … ] },
  "tokens": {
    "totals":  { "requests": 1841, "inputTokens": 90210, "outputTokens": 51188,
                 "cacheReadTokens": 18400000, "cacheCreationTokens": 992000 },
    "byModel": { "claude-opus-5": { "requests": 1204, … } },
    "byGroup": { "ag-1786…": { "name": "Nano", "requests": 1204, … } },
    "unsupported": [ { "agentGroupId": "ag-178…", "name": "Scout", "provider": "codex" } ]
  },
  "activity": [
    { "hour": "2026-08-23T12", "inbound": 4, "outbound": 6 },
    …                                          // 24 buckets, oldest first
  ]
}
```

**`tokens.unsupported` is the caption for the gap.** Groups listed there
contribute nothing to `totals`, `byModel` or `byGroup` — not because they were
free, but because their provider leaves no transcript to count. A spend UI that
omits them implies those agents cost nothing.

**`activity` hours are local, not UTC** (`"YYYY-MM-DDTHH"` in the host's
timezone), because they are chart labels a human reads. It counts every session
on every channel, not just this one's conversations.

## Errors

`error` frames carry a human-readable `error` string, and `conversationId` when
the failure belongs to a conversation. The exact strings:

| `error` | Cause |
|---|---|
| `invalid JSON` | The frame did not parse |
| `unknown frame type: <type>` | Unrecognized `type` |
| `unknown agentGroupId — pick one from hello.agents` | `new` with a bad agent |
| `conversation could not be created` | The messaging group write failed |
| `unknown conversationId — send { type: "new" } first` | `message` for a conversation that does not exist |
| `unknown conversationId` | `rename`, `history` or `usage` for a conversation that does not exist |
| `text or files required` | `message` with neither text nor resolvable `uploadIds` |
| `title required` | `rename` with empty/whitespace title |
| `delivery to agent failed` | The router threw; the message was not routed |
| `control frame requires a command` | `control` with no `command` string |
| `control args must be an object` | `control` whose `args` is an array or a scalar |
| `onecli frame requires a command` | `onecli` with no `command` string |
| `onecli args must be an object` | `onecli` whose `args` is an array or a scalar |
| `stats unavailable` | The `stats` collection threw — the readings are best-effort and never fail a session |

A `control` frame that parses but fails is answered with a `control-result`
carrying `ok: false` and an `error` object, not with an `error` frame:

| `error.code` | Cause |
|---|---|
| `unknown-command` | No such `ncl` command — the message suggests the closest name |
| `invalid-args` | The command rejected its flags; the message carries the usage block |
| `forbidden` | The guard denied the action |
| `handler-error` | The command ran and failed (not found, constraint, exception) |

An `onecli` frame that parses but fails is answered the same way, with an
`onecli-result` carrying `ok: false`. It uses the same codes plus one more,
because the gateway is a service that can be down on its own:

| `error.code` | Cause |
|---|---|
| `unknown-command` | Not in `hello.onecli.commands` |
| `invalid-args` | A required argument missing, or the wrong type |
| `forbidden` | The gateway answered 401/403 — the host's `ONECLI_API_KEY` is wrong or absent |
| `handler-error` | The gateway answered another 4xx/5xx; the message carries its text |
| `transport-error` | No gateway configured on this host, or it could not be reached |

The HTTP routes answer with a status code and a JSON `{ "error": ... }` body
instead of an `error` frame:

| Status | Route | Cause |
|---|---|---|
| `401` | any | Missing or wrong token — including a token sent as `?token=`, which protocol 8 ignores |
| `401` | upgrade | A browser `Origin` outside the allowlist, even with a valid token |
| `404` | `/api/files/...` | No such message id, filename, or the file was evicted |
| `400`–`428` | `/api/workspace/...` | See [Workspace errors](#workspace-errors) |
| `400` | `/api/uploads` | Missing `filename`, a filename the store refuses, or a zero-length body |
| `413` | `/api/uploads` | Body over the 32 MB per-file cap |

## Reconnecting

The adapter holds no per-connection state, so reconnecting is cheap:

1. Dial the socket again with the same subprotocol pair.
2. Take the fresh `hello` as truth for the sidebar and agent list — conversations
   may have been created or renamed while you were away.
3. For the visible conversation, send `history` with no `beforeSeq` to get the
   most recent page, and reconcile against what you already rendered by `id` —
   history reuses the same `id` the live `message` frame carried.

History is read from NanoClaw's session databases on demand, so it survives a
host restart and there is nothing to lose by disconnecting. To build scrollback,
send `history` again with `beforeSeq` set to the `seq` of the oldest turn you
hold, for as long as `hasMore` is true.

## Configuration

Set in NanoClaw's `.env`; the adapter reads them at startup.

| Variable | Default | Meaning |
|---|---|---|
| `WEB_ENABLED` | — | Must be `true` (any value other than unset/`false`) or the channel never starts |
| `WEB_CHANNEL_PORT` | `8767` | Listen port, always on `127.0.0.1` |
| `WEB_AUTH_TOKEN` | generated | Shared token, presented as a header or subprotocol — never in a URL. Unset generates one into `data/web-auth-token`; it never disables auth |
| `WEB_ALLOWED_ORIGINS` | loopback | Comma-separated origins allowed to read the `/api` routes in script; `*` echoes any. Replaces the loopback default |

The workspace routes need no configuration of their own — they read and write
`groups/<folder>/` directly, which is where NanoClaw already keeps them.

Changing any of these needs a NanoClaw restart. New agent groups appear in
`hello.agents` on the next reconnect — no restart needed.

## Checking it from the shell

```bash
curl -s http://127.0.0.1:8767/api/health

# stage a file for sending — the uploadId goes on the next message frame
curl -s --data-binary @report.pdf -H 'Authorization: Bearer <token>' \
  'http://127.0.0.1:8767/api/uploads?filename=report.pdf'

# the agent's workspace: list it, read a file, edit it back
AUTH='Authorization: Bearer <token>'
BASE='http://127.0.0.1:8767/api/workspace'
curl -s -H "$AUTH" "$BASE/list?group=<agentGroupId>&path="
curl -si -H "$AUTH" "$BASE/file?group=<agentGroupId>&path=instructions.prepend.md"   # note the ETag
curl -s -X PUT -H "$AUTH" -H 'If-Match: "<etag>"' --data-binary @instructions.md \
  "$BASE/file?group=<agentGroupId>&path=instructions.prepend.md"

# the agent's skills: which ones it has, then one of their files
curl -s -H "$AUTH" "$BASE/list?group=<agentGroupId>&path=&scope=skills"
curl -s -H "$AUTH" "$BASE/file?group=<agentGroupId>&path=welcome/SKILL.md&scope=skills"
```

For a full round trip, connect with any WebSocket client, wait for `hello`,
send `{"type":"new","agentGroupId":"<id from hello.agents>","title":"Test"}`,
then `{"type":"message","conversationId":"<id>","text":"hello"}` and wait for
the `message` frame. Working examples live in the adapter's test suite,
`src/channels/web.test.ts`.
