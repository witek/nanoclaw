# A question card loses its question when it is rebuilt from the database

**Status:** closed — mitigated, residual accepted
**Created:** 2026-08-22
**Area:** `src/channels/web-approvals.ts`, `src/delivery.ts`, `db` (`pending_questions`)

## Problem

A `kind: "question"` card — the agent's own `ask_user_question` — renders correctly
when it is delivered, and blank the next time it is offered. `hello.approvals`
rebuilds it from the `pending_questions` row, that row has no `question` column,
and `frameFromQuestion` fills the field with `''`. The operator reloads the page
and the card they were looking at becomes a title and a row of buttons.

So the card is fine while the socket that received it stays up, and loses its
question on every reconnect, every reload, and in every other tab.

## Reproduction

Live, 2026-08-22, agent `ui-test-dummy`, web conversation `c-1787314439298-6ihypc`:

```
mcp__nanoclaw__ask_user_question({
  title: "UI Test",
  question: "Can you see this question card render correctly?",
  options: [
    { label: "Yes, looks good", selectedLabel: "✓ Confirmed good", value: "good" },
    { label: "No, it's broken", selectedLabel: "✗ Reported broken", value: "broken" }
  ]
})
```

- On the tab it arrived in: title, question and both buttons, all correct.
- On a tab opened a minute later: **UI Test**, two buttons, no question.

The row behind it in `data/v2.db` — the whole of what the second tab gets:

```
question_id: msg-1787352307672-2rrm02
      title: UI Test
options_json: [{"label":"Yes, looks good",…},{"label":"No, it's broken",…}]
```

## Why it happens

**`pending_questions` has no `question` column.** `src/delivery.ts:424` persists
`title` and `options` and nothing else, while the payload it reads
(`AskQuestionPayload`, `src/channels/ask-question.ts:48`) declares `question` as a
required field.

**Delivery survives it by accident.** `deliverMessage` writes that row *after*
calling the adapter, so at delivery time `cardFrameForDelivery` finds no row and
falls through to its payload fallback — which does carry the question. That is
the only reason a question card is ever complete on this channel.

**`openCardFrames()` has no payload to fall back to.** It reads
`pending_questions` directly (`frameFromQuestion`), which hardcodes:

```ts
title: row.title,
question: '',
```

and that is the frame every reconnecting client gets. Question rows are exactly
the cards that *do* survive a host restart — the doc says so — so this is the
path that matters most for a card left waiting.

Approvals have no such gap: `pending_approvals` carries a `question` column and
`frameFromApproval` passes it straight through.

## Fix

Give `pending_questions` a `question` column, write it in `delivery.ts`, read it
in `frameFromQuestion`. It also removes the accidental dependence on row-write
ordering, which is currently load-bearing and unstated.

## Impact on the web UI

`/p/nanoclaw-ui` renders `question` as markdown when it is non-empty and shows
nothing when it is not — there is no client-side workaround, because on that path
the text is not on the wire. The card names the conversation the asking agent is
talking in and links to it, so the operator can go and read what was actually
asked; that is a mitigation, not a fix.

## Resolution (2026-08-22)

Closed without the column. The live-delivery path was fixed in 15dbb733:
`cardFrameForDelivery` merges the payload's `question` into the row-built
frame, so the card is complete on the socket it arrives on.

The residual stands and is real: `openCardFrames()` has no payload to merge, so
a question card rebuilt on reconnect, reload, or in a second tab still renders
as a title and buttons. It is documented in the code at the head of
`frameFromQuestion`.

The fix described above — a `question` column on `pending_questions`, written
in `delivery.ts`, read in `frameFromQuestion` — remains the correct one and is
deliberately not taken. Schema, migrations, `delivery.ts` and `types.ts` are
shared with every channel, and a web-only bug does not move them. Reopen this
if another channel starts reading the row instead of the payload, or if the
reconnect path becomes the one that matters.

Mitigation in the meantime: the card names the conversation the asking agent is
in and links to it, so the operator can read what was actually asked.
