# Web channel — client developer guide

The web channel is a NanoClaw channel adapter that speaks WebSocket on
localhost. It exists so a browser UI can be a first-class chat surface
alongside Telegram, Slack and the rest — same routing, same sessions, same
agents. This page is for whoever is building that UI. You do not need to know
anything else about NanoClaw to use it.

Adapter source: `src/channels/web.ts`. Protocol version: **5**.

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

```
ws://127.0.0.1:8767/?token=<WEB_AUTH_TOKEN>
```

The listener binds to `127.0.0.1` only. Auth is a shared token:

- `?token=<token>` on the upgrade URL — use this from a browser, which cannot
  set headers on a WebSocket handshake.
- `Authorization: Bearer <token>` — available to non-browser clients.

A bad or missing token gets `HTTP/1.1 401` at the upgrade, before any frames.
In the browser that surfaces only as a failed connection with no close reason,
so treat "connection failed immediately" as "probably the token".

If `WEB_AUTH_TOKEN` is unset the adapter accepts everything. That is only safe
because of the loopback bind.

There is one plain-HTTP route, useful for a pre-flight check or a health badge:

```
GET /api/health → { "ok": true, "protocol": 5, "clients": 1, "conversations": 4 }
```

## Protocol

All frames are JSON text. Every frame that concerns a conversation carries
`conversationId`.

### Server → client

| Frame | Payload | When |
|---|---|---|
| `hello` | `protocol`, `agents`, `conversations` | Immediately on connect, and in reply to `list` |
| `conversation` | `conversation` | A conversation was created or retitled |
| `ack` | `id`, `conversationId`, `timestamp` | Your message was accepted for routing |
| `message` | `id`, `conversationId`, `role`, `text`, `timestamp` | A turn in the conversation — `role` is `"user"` or `"agent"` |
| `history` | `conversationId`, `turns`, `hasMore` | A page of transcript, oldest-first, in reply to `history` |
| `typing` | `conversationId`, `active`, `status?` | The agent is working |
| `error` | `error`, `conversationId?` | A frame was rejected |

### Client → server

| Frame | Payload | Notes |
|---|---|---|
| `new` | `agentGroupId`, `title?` | Creates a conversation. Title defaults to `"New conversation"` |
| `message` | `conversationId`, `text` | `conversationId` must already exist |
| `rename` | `conversationId`, `title` | Persists to the messaging group |
| `history` | `conversationId`, `beforeSeq?`, `limit?` | A page of transcript ending before `beforeSeq`. Omit `beforeSeq` for the most recent page. `limit` defaults to 100, capped at 500 |
| `list` | — | Re-sends a `hello` frame |

### Shapes

```jsonc
// hello
{
  "type": "hello",
  "protocol": 5,
  "agents": [ { "id": "ag-1786727838061-xmi3e4", "name": "Nano" } ],
  "conversations": [
    {
      "id": "c-1787139552093-ymww7d",   // address this in every frame
      "title": "Deploy notes",
      "agentGroupId": "ag-1786727838061-xmi3e4",
      "agentName": "Nano",
      "createdAt": "2026-08-19T11:39:12.093Z"
    }
  ]
}
```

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
send as `web:<WEB_USER_ID>` (default `web:default`). That user must exist and
have access, or the host drops the message *after* you already got an `ack` —
the ack means "handed to the router", not "delivered to an agent". If replies
never come and the logs say `MESSAGE DROPPED — unknown sender (strict policy)`,
that is this.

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
| `unknown conversationId` | `rename` or `history` for a conversation that does not exist |

| `text required` | `message` with empty/whitespace text |
| `title required` | `rename` with empty/whitespace title |
| `delivery to agent failed` | The router threw; the message was not routed |

## Reconnecting

The adapter holds no per-connection state, so reconnecting is cheap:

1. Dial the socket again with the token.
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
| `WEB_AUTH_TOKEN` | none | Shared token; unset disables auth |
| `WEB_USER_ID` | `default` | Handle half of the operator identity `web:<id>` |

Changing any of these needs a NanoClaw restart. New agent groups appear in
`hello.agents` on the next reconnect — no restart needed.

## Checking it from the shell

```bash
curl -s http://127.0.0.1:8767/api/health
```

For a full round trip, connect with any WebSocket client, wait for `hello`,
send `{"type":"new","agentGroupId":"<id from hello.agents>","title":"Test"}`,
then `{"type":"message","conversationId":"<id>","text":"hello"}` and wait for
the `message` frame. Working examples live in the adapter's test suite,
`src/channels/web.test.ts`.
