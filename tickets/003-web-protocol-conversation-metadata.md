# Web protocol: conversations carry no activity metadata

**Status:** proposed
**Created:** 2026-08-21
**Area:** `src/channels/web.ts`, `src/channels/web-history.ts`, `docs/web-channel.md`

## Problem

The `Conversation` shape the web channel sends in `hello` and `conversation`
frames is `id`, `title`, `agentGroupId`, `agentName`, `createdAt`
(`src/channels/web.ts:164-172`). That is everything the client gets about a
conversation until it asks for a transcript.

Notably missing: **`lastMessageAt`**. Every chat UI sorts its sidebar by
recency, not by creation date — but `createdAt` is the only timestamp on offer,
so a conversation the operator used five minutes ago sinks below one created
last week and never touched. The docs already tell clients to design for an
ever-growing list (`docs/web-channel.md:404`), which makes ordering the primary
way to keep that list usable.

The client's only workaround today is to send a `history` frame per
conversation on connect and read the last turn's timestamp — N session-DB reads
and N round trips to render a sidebar, repeated on every reconnect. That cost
is entirely an artifact of the frame shape: the host is the side that already
knows.

## What already exists

`readHistory` (`src/channels/web-history.ts`) resolves a conversation to its
one session (`session_mode: 'shared'`, `threads: false` → exactly one
`inbound.db` / `outbound.db` pair) and projects turns from `messages_in` +
`delivered`, ordered by `seq`. The last turn's timestamp is the newest row
under the same projection rules the live stream uses — so `lastMessageAt`
means exactly "the timestamp of the newest turn you would see in `history`",
with no second rule set to drift.

The adapter rebuilds its conversation mirror from the DB in
`loadConversations()` (`src/channels/web.ts:210-224`) and mutates it in place
on `new` / `rename` / delivery, so there is one obvious place to keep a
derived field fresh.

## Goal

A client can render and correctly order a complete sidebar from the `hello`
frame alone — no per-conversation `history` round trip.

## Scope

**Required:**

- `lastMessageAt` on the conversation shape — epoch ms (matching `timestamp`
  elsewhere in the protocol), or `null` for a conversation with no turns yet.
  Updated when a `message` frame is accepted and when a delivery goes out, so
  a long-lived client's ordering stays right without re-`list`ing.

**Probably worth carrying too** — decide per item, each is cheap where the
data is already at hand:

| Field | Why a UI wants it | Where it comes from |
|---|---|---|
| `lastMessagePreview` | Sidebar subtitle; avoids a `history` fetch purely to show one line | last turn's `text`, truncated host-side |
| `lastMessageRole` | Render "you:" prefix / unread affordance | last turn's `role` |
| `messageCount` | Sidebar badge, "empty conversation" states | `COUNT` under the same projection |
| `updatedAt` | Distinguish a rename from a new turn | `messaging_groups` |
| `agentBusy` / `typing` state | Restores the working indicator after a reconnect mid-turn | the adapter already tracks `typing` broadcasts |

**Out of scope:** unread counts and read markers. Those need per-client state
the host does not model today; a client can derive them from `lastMessageAt`
plus whatever it persists locally.

## Cost

Deriving these per conversation on connect is one query per session DB — the
same work the client would otherwise do over N round trips, minus the frames.
If that proves too slow for a large install, the derived values belong in the
central DB next to the messaging group rather than being recomputed; that is an
optimization, not a prerequisite.

## Protocol impact

Additive fields on an existing shape. Bump `PROTOCOL_VERSION`
(`src/channels/web.ts:126`, currently 8) so a client can tell whether it may
rely on the ordering key, and update the `hello` shape plus the sidebar note in
`docs/web-channel.md`.
