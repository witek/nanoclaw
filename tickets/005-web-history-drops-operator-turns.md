# Web history: operator turns go missing from the transcript

**Status:** fixed (2026-08-21)
**Created:** 2026-08-21
**Area:** web channel message ingest / `history` frames

## Problem

A conversation's `history` frame comes back with agent turns but without some
of the operator turns that prompted them. The client renders answers whose
questions are not there.

This is not a client-side bug. It was reproduced against the host directly,
over a second WebSocket independent of the app, asking for the same page.

## Reproduction

Conversation `c-1787166466113-zts4y1`.

Request:

```json
{ "type": "history", "conversationId": "c-1787166466113-zts4y1", "limit": 100 }
```

Response: `18` turns, `hasMore: false`, with these `seq` values:

```
2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,19,21
```

**`seq` 18 and 20 are absent**, and `hasMore: false` says there is no
unfetched page they could be hiding in. (`seq` 1 is absent as well, but that
is normal — a freshly created conversation also starts at 2.)

The gaps are exactly where operator turns belong. The last four turns
returned are:

| seq | role | id | text |
|---|---|---|---|
| 16 | user | `web-1787266331593-v4dmyr:ag-1786727838061-xmi3e4` | "then send me the content that was injected into your context at birth" |
| 17 | agent | `web-out-1787266179326-y40ej0` | "Sent. It's mostly a loader that @-imports the real content from …" |
| 19 | agent | `web-out-1787266351350-ks93rv` | "Here's the full content injected at session start: …" |
| 21 | agent | `web-out-1787266354380-uwe48q` | "Sent as `nano-birth-context.md` — the CLAUDE.md loader with …" |

Turns 19 and 21 are plainly *answers*, but nothing in the page asked for them.
Both missing values are even, and per the projection's own documented rule
(`src/channels/web-history.ts` header: the host writes even `seq` to
`messages_in`, the container odd `seq` to `messages_out`) even means an
operator turn. So the losses are operator turns specifically, not a
general dropout.

## IDs for debugging

| | |
|---|---|
| Conversation (`platform_id`) | `c-1787166466113-zts4y1` |
| Messaging group | `b09de872-2443-4424-854b-d037876890ed` |
| Session | `sess-1787166522784-mqtji7` |
| Agent group | `ag-1786727838061-xmi3e4` |
| Missing `seq` | 18 and 20 |
| Last surviving operator turn | `seq` 16, `web-1787266331593-v4dmyr:ag-1786727838061-xmi3e4`, `2026-08-20T22:52:11.593Z` |
| Window the losses fall in | `2026-08-20T22:52:11Z` … `2026-08-20T22:52:34Z` |

One observation, offered as a starting point rather than a diagnosis: in that
session's `inbound.db`, `messages_in` ends at `seq` 16 — there are no rows at
18 or 20 to be filtered out. `MAX(seq)` is 16 for `messages_in` and 21 for
`messages_out`. So the question is likely about ingest/persistence of the
operator turn, not about the `readHistory` projection dropping a row it read.

## A second, possibly related oddity

`seq` and `timestamp` disagree in the same stretch. `seq` 17 (agent) is
stamped `1787266178661` (`22:49:38.661Z`), which is *earlier* than `seq` 16
(user, `1787266331593`, `22:52:11.593Z`) — the agent turn is ordered after a
user turn that had not happened yet when it was stamped.

This does not currently misrender, because clients order on `seq` and ignore
the timestamps for ordering. But a seq counter that disagrees with the clock,
sitting immediately next to a bug where seq values go missing, is worth
looking at in the same pass.

## Impact

Silent and unrecoverable from the client. The operator sees a transcript that
reads as if the agent volunteered things unprompted, with no indication
anything is absent — there is no gap marker, and `hasMore: false` actively
asserts the page is complete. Anything built on the transcript (export,
search, context rebuild after a reconnect) inherits the loss.

## Suggested scope

- Find why the operator turn is not persisted at `seq` 18/20; fix the ingest
  path so an accepted `message` frame is durably written before or as it is
  acknowledged.
- Decide what `history` should do about a `seq` gap it cannot fill. Serving a
  page with holes while reporting `hasMore: false` is the part that makes this
  invisible; even a logged warning host-side would have surfaced it.


---

## Resolution

**No turn was ever lost.** All 18 rows are in the session DBs and all 18 came
back in the page: `messages_in` holds `seq` 2,4,…,16 (8 operator turns) and
`messages_out` holds 3,5,…,21 (10 agent turns). `seq` 1, 18 and 20 were never
allocated to anything — the projection had nothing to drop.

The real defect is that `seq` was allocated too low, so it stopped agreeing
with conversational order. `seq` is one session-wide counter split by parity
across two files. The container allocated correctly (`writeMessageOut` reads
`MAX(seq)` from *both* tables), but the host's `nextEvenSeq` read only
`messages_in`. So at 22:52:11, with the container already at `seq` 17, the host
handed the operator's turn `seq` 16 instead of 18.

That single fact explains both symptoms in the ticket:

- The "gaps" at 18/20 are just the parity values the host skipped by falling
  behind — plus, in general, every value the other side didn't use and every
  row this projection filters. `hasMore: false` was honest.
- The `seq`/timestamp disagreement at 16 vs 17 is the same event seen from the
  other side: 16 was stamped later than 17 *because* it was allocated too low.
- What the operator actually saw — an answer with no question above it — is the
  ordering error, not a missing row. Turn 16's question renders between turns
  15 and 17, which are both answers to turn 14.

### Changes

- `src/db/session-db.ts` — `nextEvenSeq` now allocates against `MAX(seq)` across
  both session tables, mirroring the container. The sibling DB is located from
  `db.name` (the two files are always siblings in the session folder), opened
  read-only, and a failed or absent sibling falls back to local-only allocation
  with a warning rather than failing the write. New `nextEvenOutboundSeq` is the
  same rule from the other file.
- `src/session-manager.ts` — `writeOutboundDirect` used
  `MAX(seq) + 2` over `messages_out` alone, which returns an *odd* value
  whenever the container wrote last (17 → 19). It now uses
  `nextEvenOutboundSeq`, so a host-injected outbound row stays out of the odd id
  space `getMessageIdBySeq` resolves for the agent's edit/react tools. This was
  a live collision risk, not just an ordering one.
- `src/channels/web-history.ts` — header now states that `seq` orders turns but
  does not count them, and why gap detection here would report noise. No
  behavior change; deliberately no gap warning, since gaps are expected and turn
  loss (if it ever occurs) has to be caught where rows are written.
- `src/db/session-db.test.ts` — regression tests for both allocators and for the
  no-sibling fallback.

### Not fixed

Sessions that already have mis-ordered rows keep them: `seq` is the durable
pagination cursor, so renumbering existing rows would invalidate every client
cursor to fix scrollback nobody is re-reading. Conversation
`c-1787166466113-zts4y1` still renders turn 16 above turn 17. New turns in that
session order correctly.

## Resolution

Fixed by `fc9313cc` "Allocate session seq against both message tables".

Verified 2026-08-21 against the running host (started 13:54:12, after the fix
commit at 13:53:25) using agent `ui-test-dummy`
(`ag-1787314327538-fkaqwm`). New conversation `c-1787314439298-6ihypc`, three
operator messages sent back to back:

```
seqs: 2,3,4,5,6,7   — no gaps, strict user/agent alternation
```

All three operator turns survive the round trip, and `seq` order agrees with
timestamp order — the skew described above did not recur.

**Two caveats.**

The overlap that produced the original bug was not truly reproduced:
`ui-test-dummy` has no API credentials, so each reply was a 401 returned in
under a second. No operator message went in while the agent was genuinely
mid-turn. Worth re-running against an agent that can do slow real work before
treating this as fully closed.

Existing damage is permanent. `c-1787166466113-zts4y1` still returns
`…,16,17,19,21`; the rows at 18 and 20 were never written and cannot be
recovered. Any transcript damaged before the fix stays damaged, silently —
which is the argument for the second scope item above (deciding what `history`
should do about a `seq` gap it cannot fill).
