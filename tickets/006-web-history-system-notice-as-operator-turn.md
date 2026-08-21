# Web history: host-injected system notices render as operator turns

**Status:** fixed (2026-08-21)
**Created:** 2026-08-21
**Area:** web channel `history` projection (`src/channels/web-history.ts`)

## Problem

`history` returns turns with `role: "user"` that the operator never typed.
Host-injected notices — the `sys-…` rows NanoClaw writes into a session's
`inbound.db` to tell the agent something happened — are picked up by the
operator-turn half of the projection and served as operator turns.

The client has no way to tell: the frame says `role: "user"`, with a plausible
id and timestamp, so the UI renders it in the operator's ink. In the reported
case the operator sees themselves saying

> Agent "ui-test-dummy" created. You can now message it with send_message({ to: "ui-test-dummy", ... }).

which is a message the *host* wrote *to the agent*.

This is history-only. The live stream never showed the row — it is inbound,
so it never went through `deliverMessage`/`adapter.deliver()` — which is
exactly the disagreement the projection exists to prevent. It appears on
reload or on scrollback.

## Reproduction

Conversation `c-1787314198761-s4j4ky` (session `sess-1787314313026-8x873f`,
agent group `ag-1786727838061-xmi3e4`).

`messages_in`:

| id | seq | kind | platform_id | channel_type |
|---|---|---|---|---|
| `web-1787314313017-aoruqi:ag-1786727838061-xmi3e4` | 2 | chat | `c-1787314198761-s4j4ky` | `web` |
| `sys-1787314327553-sut9ja` | 4 | chat | `ag-1786727838061-xmi3e4` | `agent` |

Row `sys-…`'s content:

```json
{"text":"Agent \"ui-test-dummy\" created. You can now message it with send_message({ to: \"ui-test-dummy\", ... }).","sender":"system","senderId":"system"}
```

The operator-turn query in `readHistory` is

```sql
SELECT id, seq, timestamp, content FROM messages_in WHERE kind = 'chat' ORDER BY seq
```

filtered afterwards only on `content.echo` / `content.self` being absent and
on the text being non-empty. The `sys-…` row is `kind = 'chat'`, carries
neither `echo` nor `self`, and has text — so it passes all three gates and is
emitted with `role: 'user'`.

## Why the filter misses it

The module header states the rule correctly:

> **Operator turns** are `messages_in` rows this adapter minted.

The code does not implement that. It takes *every* `chat` row in the inbound
DB and subtracts two known context shapes, so anything else the host writes
into `messages_in` as `kind: 'chat'` is silently promoted to an operator turn.
`echo`/`self` is a denylist where the header describes an allowlist.

The rows this adapter mints are identifiable without guesswork:
`channel_type = 'web'` and `platform_id = <conversationId>`, plus the
`web-…:<agentGroupId>` id shape. The `sys-…` row matches none of them — its
`channel_type` is `agent` and its `platform_id` is the agent group id.

## Impact

- The transcript attributes host machinery to the operator. Anything read off
  the transcript later (export, search, context rebuild after a reconnect)
  inherits the misattribution.
- It is a projection leak in the same class the header warns about: history
  shows something the live stream never showed.
- Every notice of this shape leaks, not just agent-creation ones — any
  host-written `kind: 'chat'` inbound row without `echo`/`self` will do.

## Suggested scope

- Turn the denylist into the allowlist the header already describes: select
  operator turns on `channel_type = 'web' AND platform_id = :conversationId`
  (keeping the existing `echo`/`self` filter for cross-session context rows
  that do carry the web coordinates).
- Decide whether host-injected notices should be visible in a web transcript
  at all. If they should, they need their own role rather than `user` — the
  protocol currently has only `user` and `agent`, so this would be a protocol
  change (`docs/web-channel.md`), not just a projection change.
- Existing sessions need no migration: the rows stay, the projection simply
  stops emitting them.

## IDs for debugging

| | |
|---|---|
| Conversation (`platform_id`) | `c-1787314198761-s4j4ky` |
| Messaging group | `31d872f7-ec3d-456a-97ca-972ddffbad3e` |
| Session | `sess-1787314313026-8x873f` |
| Agent group | `ag-1786727838061-xmi3e4` |
| Offending row | `sys-1787314327553-sut9ja`, `seq` 4 |


---

## Resolution

The projection now implements the allowlist its header describes. Operator
turns are selected on the address the router stamps on every message this
adapter routes — `channel_type = 'web' AND platform_id = :conversationId` —
instead of `kind = 'chat'` minus the `echo`/`self` shapes. The `sys-…` rows
carry `channel_type = 'agent'` and the agent group id as `platform_id`, so
they no longer match. The `echo`/`self` filter stays, for cross-session
context rows that *do* carry this conversation's address.

**Host-injected notices stay invisible in a web transcript.** They were never
on the live stream (inbound rows never reach `adapter.deliver()`), and the
projection exists to keep history and the live stream in agreement. Showing
them would need a third role in the protocol; the protocol keeps `user` and
`agent`, and `docs/web-channel.md` is unchanged.

### Changes

- `src/channels/web-history.ts` — operator-turn query gains
  `AND channel_type = 'web' AND platform_id = ?`, bound to the conversation
  id. Header bullet rewritten to state the allowlist and why a denylist over
  `kind = 'chat'` promotes host-written rows to operator turns.
- `src/channels/web-history.test.ts` — `seedSession` now stamps the web
  address on inbound rows (that address is what marks a row as adapter-minted)
  and accepts a per-row override; new regression test seeds the reported
  `sys-…` notice alongside a typed turn and asserts only the typed one is
  emitted. Verified red before the fix, green after.

No migration: existing rows stay, the projection simply stops emitting them.
Conversation `c-1787314198761-s4j4ky` now returns `seq` 2 without `seq` 4.
