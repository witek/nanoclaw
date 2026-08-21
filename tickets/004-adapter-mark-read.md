# Channel adapters: mark an inbound message as read

**Status:** proposed
**Created:** 2026-08-21
**Area:** `src/channels/adapter.ts`, `src/channels/channel-registry.ts`, `src/router.ts`, `src/channels/chat-sdk-bridge.ts`, `docs/api-details.md`

## Problem

Most messaging platforms have a read-state concept, and users read it as
presence: the ticks turn blue, the "seen" line appears, the unread badge
clears. NanoClaw never touches it. A user DMs their agent, the message is
routed, a container spawns, the agent thinks for forty seconds — and the whole
time the chat still shows the message as unread. The agent's reply is the first
and only signal that anything happened.

The typing indicator (`src/modules/typing/`) was added for exactly this gap and
covers part of it, but typing is ephemeral and platform-expiring; it says "the
bot is composing", not "your message was taken". They are different signals and
platforms render them in different places.

There is currently no seam for the second one. `ChannelAdapter`
(`src/channels/adapter.ts`) has `setTyping`, `subscribe`, `setThreadTitle`,
`openDM`, `setSuggestedPrompts` — but nothing that acts on inbound read state.

## What exists today

**The agent can react.** `mcp__nanoclaw__add_reaction({ messageId, emoji })`
targets an inbound message by its `#N` id, and the tool instructions
(`container/agent-runner/src/mcp-tools/core.instructions.md:11`) explicitly
suggest `eyes` = seen. This lands via the `reaction` operation in
`chat-sdk-bridge.ts:782` → `adapter.addReaction`.

That is a *semantic* acknowledgment authored by an LLM, and it is the wrong
instrument for this job on three counts: it costs a container wake and a model
turn before it fires, so it arrives long after the moment it is meant to mark;
it is discretionary, so it fires inconsistently; and it renders as an emoji on
the message, not as platform read state.

**One adapter already marks read, invisibly.** `origin/channels:src/channels/imessage.ts:525`
calls `space.send(sdk.spectrum.read(message))` on every inbound, best-effort,
before normalizing content. It is unconditional, adapter-internal, and unknown
to the host. A `git grep` for `markRead|readReceipt|read_receipt` across the
`channels` branch returns this single line. So the behavior exists, has proven
harmless in production, and is currently a local accident rather than a
contract.

## Goal

The host decides, at one place in the routing path, that an inbound message has
been taken — and tells the platform, on the platforms that can hear it.

## Design

### 1. One optional adapter method

```ts
/**
 * Mark an inbound message as read on the platform. Best-effort and
 * fire-and-forget: never blocks or fails routing.
 *
 * Platforms with no read-state concept omit this; callers no-op via
 * optional chaining (markRead in channel-registry.ts).
 */
markRead?(platformId: string, threadId: string | null, messageId: string): Promise<void>;
```

Optional-with-no-op is the established pattern for every platform-capability
method on this interface, and it is what keeps skill-installed adapter copies on
the `channels` branch valid across a trunk update — a stale adapter simply never
marks read, which is exactly today's behavior.

`messageId` is the platform message id carried on `InboundMessage.id`. Adapters
whose platform marks a whole *conversation* read rather than a single message
(iMessage is one) may ignore it and use `platformId`; that is a per-adapter
detail, not a second method.

Add the registry wrapper next to `setThreadTitle` (`channel-registry.ts:134`):

```ts
export async function markRead(key, platformId, threadId, messageId): Promise<void>
```

### 2. Where the router calls it

The call belongs in `routeMessage`, on the engaged path, immediately after
`deliverToAgent` succeeds (`router.ts:390`) — the same place `adapter.subscribe`
is fired for mention-sticky wirings, and for the same reason: the message is
committed to `messages_in`, so "read" is now true and durable.

Fire-and-forget with a `.catch` that logs at `warn`, mirroring the `subscribe`
call at `router.ts:410`. A read receipt is platform-side bookkeeping; a failing
one must never affect routing or the container wake.

**Fire once per message, not once per wiring.** Fanout means one inbound can
engage several agent groups. Use a `markedRead` boolean in the same style as the
existing `subscribed` flag (`router.ts:363`).

### 3. What must NOT be marked read

The gates the router already computes decide this, and the default is silence:

- **Access/scope refusals.** When `accessOk` or `scopeOk` is false, the sender is
  untrusted. Marking read tells them the bot is live and listening — the same
  information disclosure the `decline_notify` / `strict` policies exist to
  control. Never mark.
- **Structural drops** (no agent wired, channel denied by owner, `router.ts:291-326`).
  Nothing took the message; saying "read" would be a lie.
- **Accumulate-only messages** (`ignored_message_policy === 'accumulate'`).
  Stored as silent context; no agent has engaged. Open question below.

Only the engaged, gate-passing branch marks read.

## The Chat SDK problem

Most channels here are not native adapters — they are Chat SDK bridges, and
**the Chat SDK has no read-marking API**. `node_modules/chat/dist` exposes
`addReaction`, but nothing matching `markRead|markAsRead|readReceipt|sendRead`.

So this ticket splits cleanly by adapter kind:

- **Native adapters** can implement it now: iMessage/Photon already does
  (`spectrum.read`), and WhatsApp (Baileys `readMessages`), Signal, and DeltaChat
  each have a direct path in their underlying client.
- **Chat SDK bridge channels** (Discord, Slack, Telegram, Teams, Linear, GitHub,
  Webex, gChat, Matrix, Mattermost) cannot, until the SDK adds it upstream. The
  bridge simply omits `markRead` and the no-op path covers them.

This is worth stating plainly before anyone starts: shipping the seam lights up a
minority of channels. The seam is still worth having — it is small, it makes the
iMessage behavior legible and testable instead of accidental, and it means the
day the SDK grows the API the bridge is a ten-line change.

## Scope

**In:** the optional `markRead` method; the registry wrapper; the single router
call site with its gating and once-per-message flag; implementations for native
adapters whose clients support it; `docs/api-details.md`.

**Out:** receiving read receipts *from* the platform (no `ChannelSetup` callback
exists for inbound status, and surfacing it to the agent would need a new
`messages_in` kind — that is a separate, larger ticket); any change to the
`delivered` table, whose `status` stays `'delivered' | 'failed'`; changing or
removing `add_reaction`; a per-wiring or per-group opt-out setting.

## Open questions

1. **Accumulate.** Is a message stored as silent context "read"? Argument for:
   the host did take it and will show it to the agent. Argument against: no
   agent engaged, and on a busy group this marks read every message in the
   channel — plausibly the most visible behavior change in the whole ticket.
   Default to not marking, and revisit if it feels wrong in use.
2. **Timing.** After `deliverToAgent` (proposed) is honest but late — behind
   messaging-group resolution and a session-DB write. Marking earlier, right
   after the interceptor check (`router.ts:221`), would be snappier but would
   mark messages that are then dropped, including those from untrusted senders.
   The proposed placement is the conservative one; if the latency is visible in
   practice the earlier point is available, but not for the ungated cases.
3. **Should this be a module rather than core?** `src/modules/typing/` is the
   precedent for exactly this class of signaling, and its own header calls it
   "for signaling (not really core)". Read-marking has the same shape and the
   same one-call-site-in-the-router integration. Deciding this before writing
   the code is cheaper than moving it after.
4. **Is a platform read receipt from a bot honest?** It reports that an
   automated system ingested the message, which most users will read as "a
   response is coming". On the engaged path that is true. It is another reason
   to keep the gated cases silent rather than to widen them later.

## Notes

Worth confirming whether the unconditional iMessage `spectrum.read` call should
be brought under the new gating or left as-is. It currently marks read on
messages the router will drop, including from untrusted senders — which is the
exact behavior this ticket declines to adopt. Changing it is a behavior change
to a shipped channel, so it should be a deliberate line in the PR rather than a
silent consequence of the refactor.
