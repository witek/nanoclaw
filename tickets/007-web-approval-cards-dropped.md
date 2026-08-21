# Web channel: approval cards are delivered into a void

**Status:** fixed (2026-08-22) — see Resolution
**Created:** 2026-08-21
**Area:** `src/channels/web.ts`, `src/modules/approvals/`, `docs/web-channel.md`

## Problem

The approvals module raises a confirmation card, picks an approver, and hands it
to the delivery adapter. When that approver is reachable on the **web** channel,
the card is destroyed in transit: no frame goes out, nothing is logged, the
`pending_approvals` row stays `pending` forever, and the agent that asked is told
*"You will be notified of the result"* — a notification that can never arrive.

This is not "the web channel lacks a feature". It is a delivery path that reports
success while dropping the message, and it is on the **preferred** route:
`pickApprovalDelivery` prefers an approver reachable on the same channel the
request came from (`primitive.ts:163`), so an agent the operator is chatting with
*in the web UI* raises a card that is routed to web first, by design.

## Reproduction

Live, in `data/v2.db`, from a UI regression run on 2026-08-21:

```
approval_id: appr-1787347496011-1n60t7
     action: cli_command
 session_id: sess-1787314454648-lxulav
 created_at: 2026-08-21T21:24:56.012Z
     status: pending          channel_type: (empty)   platform_message_id: (empty)
      title: CLI: groups-restart
   question: Agent "ui-test-dummy" wants to run:
             `ncl groups-restart --message Test restart requested via UI regression check. …`
```

The `user_dms` row for `web:default` was minted at `2026-08-21T21:24:56.004Z` —
**7 ms before the approval row**. That request is what created it. So the trail is
unambiguous:

1. `ui-test-dummy` (`ag-1787314327538-fkaqwm`) ran an `access: 'approval'` command
   as an agent caller, in web conversation `c-1787314439298-6ihypc`
   (mg `9477a393-…`, channel type `web`).
2. `dispatch.ts:139` took the `hold` branch and called `requestApproval`.
3. `pickApprover` returned `web:default` (a global `owner` in `user_roles`);
   origin channel type is `web`, so the same-channel preference picked it first.
4. `ensureUserDm('web:default')` found no `openDM` on the web adapter, so the
   handle *is* the DM platform id — `platform_id = "default"`, mg
   `f2a6100c-…`, name `Web`. That row is wired
   (`messaging_group_agents` → `ag-1786727838061-xmi3e4`), so it is a real
   conversation in the adapter's mirror. Delivery had a live target.
5. `web.ts` `deliver()` dropped it.

The row is still `pending` as of this writing. The agent is still waiting.

## Why it happens — three independent breaks

**1. `deliver()` silently discards the payload.** `src/channels/web.ts:1036`:

```ts
const text = extractText(message.content);
if (!text && !message.files?.length) return undefined;
```

`extractText` reads `content.text` and nothing else. The approval payload is
`{ type: 'ask_question', questionId, title, question, options }` — no `text`, no
files. `return undefined` is indistinguishable from a successful no-op, so
`requestApproval`'s `try/catch` never fires, the row is never rolled back, and the
agent is never told delivery failed. Every other channel handles this: the Chat
SDK bridge renders it as a `Card` with `Button`s at `chat-sdk-bridge.ts:788`.

**2. Nothing can carry a click back.** Inbound frames are
`message | new | rename | history | list | control` (`web.ts:884`).
`grep -n 'onAction' src/channels/web.ts` returns nothing — the adapter holds a
`ChannelSetup` and never calls the one method that resolves an approval
(`adapter.ts:25` → `src/index.ts:127` → `dispatchResponse` →
`handleApprovalsResponse`). Even if break 1 were fixed and the card rendered, the
buttons would be dead.

**3. Nothing reaps the row.** The only expiry paths are OneCLI's (driven by
`expires_at`, `onecli-approvals.ts:203`) and the awaiting-reason hold's
(`reason-capture.ts`). A `cli_command` approval carries no `expires_at`, so a
dropped card is a permanent `pending` row, and the startup sweep does not touch it.

## Impact

- **An agent asks for confirmation and is never answered.** Not denied — hung. The
  guard did its job; the operator was never asked.
- **Silent by construction.** No error frame, no log line, no failed delivery. The
  operator has no way to learn a card existed; the only evidence is a DB row.
- **It gets worse the more the UI is used.** `access: 'approval'` is the guard's
  standard gate for agent callers, so this fires on ordinary agent work
  (`groups-restart`, self-mod `install_packages` / `add_mcp_server`, OneCLI
  credential grants) whenever the conversation lives in the web UI.
- **The read-only half already works, which makes it worse.** Protocol 9 exposes
  the `approvals` resource (`src/cli/resources/approvals.ts`,
  `{ list: 'open', get: 'open' }`), so a client can *list* the stuck card — title,
  options and all — and has no way to answer it. A rendered card with dead buttons
  is worse than the current silence, which is why the UI side
  (`/p/nanoclaw-ui/tickets/26-admin-capabilities.md`) deliberately renders nothing
  today and stays blocked on this ticket.

## Fix, in two parts

### Part 1 — stop lying (no protocol change, worth doing on its own)

`deliver()` must not swallow content it does not understand. Either render it or
throw, and `requestApproval` already handles a throw correctly: it deletes the row
and tells the agent *"could not deliver approval request to …"*. A hung agent
becomes a refused one, which is recoverable.

While here: a `pending_approvals` row whose delivery never produced a
`platform_message_id` is a card nobody can see. Worth a sweep, or at minimum a
warning.

### Part 2 — the answer path (protocol 11)

This is issue 34's **Ask 2**, restated with a reproduction attached. The shape,
kept additive the way 9 and 10 were, so a client that ignores it keeps working:

- **Outbound:** an `approval` frame carrying `approvalId`, `title`, `question`,
  the normalized `options` (`label`, `value`, `style`), the requesting agent, and
  `conversationId` where one applies. The three-button set — Approve / Reject /
  Reject with reason… — is already normalized in `primitive.ts:47`; the client
  should not re-derive it.
- **Inbound:** an `approval-response` frame (`approvalId`, `value`, and the reason
  text when the value is `reject_with_reason`) landing in
  `setupConfig.onAction(questionId, value, userId)`. Everything downstream —
  authorization, handler dispatch, reason capture, `notifyApprovalResolved` —
  already exists and needs no change.
- **Re-readable on reconnect.** A card can sit for a week in a tab left open.
  The pending set must come back on connect (`hello`, or a frame the client asks
  for), not be trusted from scrollback.
- **A settled card must fail loudly.** Approvals are multi-channel: the same row
  can be answered from Telegram, from a shell, or from another tab. Answering an
  already-resolved or expired one needs a typed error the UI can show, not a
  silent no-op. `handleApprovalsResponse` currently returns `false` for a missing
  row and the frame would go unclaimed.
- **Resolution must reach the other tabs.** Unlike `control-result`, this is not
  unicast to the asking socket: a card answered in one tab has to visibly settle
  in every other connected client.
- **Never round-trip the secret.** For `onecli_credential` the card is *about* a
  credential the operator has not seen. The card states what is being asked for
  and by whom; the value never enters the browser.

## Open questions

1. **Which conversation does a card belong to?** The card is delivered to the
   approver's DM (`platform_id = "default"`, the synthetic `Web` conversation),
   but the interesting context is the conversation the *requesting agent* is in —
   often a different one, and possibly one this operator is looking at right now.
   Delivering to the DM matches every other channel; surfacing it in the origin
   conversation is what an operator would expect. This is the one question the
   client cannot decide for itself.
2. **Does answering here need identity?** Ticket 002 §1 (the `operator` caller
   kind) is still owed. Today every web caller is `web:default` and
   `isAuthorizedApprovalClick` will pass it as an owner, so this ships without it
   — but an approval is exactly the action whose audit trail wants a person on it.
3. **Should `approvals` gain a write operation** in the resource registry, so
   answering rides the existing `control` frame instead of a new frame pair? It
   costs no protocol bump. Against: a control frame is unicast request/response
   and the pending set has to be pushed and settled across clients regardless, so
   half the work is a frame anyway.
4. **What does the operator see for a card raised while they were away?** Related
   to 1: a week-old pending approval and a five-second-old one need different
   treatment, and only the host knows `created_at`.

## Notes

Delivery reaches the web adapter through
`createChannelDeliveryAdapter` (`channel-registry.ts:111`), which JSON-parses the
content and calls `adapter.deliver(platformId, threadId, { kind, content, files })`
— the `kind` is `chat-sdk` here, and `web.ts` ignores `kind` entirely. Any other
non-text `chat-sdk` payload (`type: 'card'`, edits, reactions) is dropped by the
same line for the same reason; approvals are just the case where the drop hangs
something.

## Resolution (2026-08-22)

Fixed inside the web adapter only. Approvals already work on Telegram; the host
side of that path — approver picking, authorization, handler dispatch, the
reject-with-reason capture, `notifyApprovalResolved` — is correct and was left
untouched. What was missing is that this adapter never knocked on the same
door. `src/channels/web-approvals.ts` (new) + `src/channels/web.ts`.

**Break 1 — `deliver()` no longer swallows.** An `ask_question` payload renders
as an `approval` frame and returns the card id, so the caller gets a real
platform message id instead of `undefined`. Anything else it cannot render — a
`card` payload, an edit, a reaction — throws, and so does delivery to a
conversation the adapter does not know (previously a `log.warn` and a silent
`undefined`). A throw is what `requestApproval` already handles correctly: it
drops the row and tells the agent the card could not be delivered. A hung agent
became a refused one.

**Break 2 — the click has a way back.** `approval-response` → the adapter's
`setupConfig.onAction`, which is the same call the Chat SDK bridge makes on a
Telegram tap. Everything downstream is unchanged and needed no changes.
Answering a card that is already gone gets `approval-result { ok: false, code:
"not-open" }` rather than silence, and `approval-settled` broadcasts to every
socket when a card closes — driven by the host's own approval-resolved event,
so a card answered from Telegram closes in the browser too.

The agent's own `ask_user_question` cards were dropped by the identical line
and are covered by the same frame (`kind: "question"`).

Protocol 12, additive. Docs: [docs/web-channel.md](../docs/web-channel.md#cards).
Tests: `src/channels/web-approvals.test.ts`.

### Open questions, as answered

1. **Which conversation does a card belong to?** Both ids travel — the frame
   carries `conversationId` (where it was delivered, the approver's DM, as on
   every other channel) and `originConversationId` (where the requesting agent
   is talking, when that is a web conversation). The client decides which to
   surface it in; that is a UI decision the host cannot make better.
2. **Identity** — unresolved, as expected. Every answer is `web:default`, which
   `isAuthorizedApprovalClick` passes as an owner. Ticket 002 §1 still owed.
3. **A new frame pair, not an `approvals` write verb** — the pending set has to
   be pushed and settled across clients regardless, so half of it was a frame
   either way.
4. **Age** — the frame carries `createdAt`; the client renders the difference.

### What is still open

- **A card raised before the host last restarted is not in `hello.approvals`.**
  The `pending_approvals` row records an approver, not a delivery address, so
  the adapter cannot tell which of the open rows were its own; it remembers the
  ones it delivered in memory, and that memory dies with the process. The row
  survives and is still answerable by id (`approvals-list` over a control frame
  finds it), but it will not reappear in the tray on its own. The fix is
  host-side: `requestApproval` should stamp `channel_type` / `platform_id` /
  `platform_message_id` on the row it creates. `pending_questions` already
  carries `channel_type`, which is why agent questions do survive a restart.
- **No sweep for undeliverable cards.** A `cli_command` approval still carries
  no `expires_at`, so a row whose delivery failed on some *other* channel can
  still linger. On this channel the failure is now loud and the row is rolled
  back at the source.
