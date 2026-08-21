# Question cards reach the client without the question

**Status:** fixed (adapter-local)
**Created:** 2026-08-22
**Area:** `src/channels/web-approvals.ts`, `src/delivery.ts`, `db` (`pending_questions`)

## Problem

A `kind: "question"` card — the agent's own `ask_user_question` — arrives on the web
channel with `question: ""`. The agent asked something; the operator is shown a
title and a row of buttons, and never sees what they are answering.

The text is not lost in the client. It is dropped by the host, one layer before
the frame is built, and it was present in the payload the whole time.

## Reproduction

Live, 2026-08-22, agent `ui-test-dummy` in web conversation
`c-1787314439298-6ihypc`. The call the agent made, quoted back by the agent itself:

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

What the operator sees in the card: **UI Test**, and two buttons. Nothing else.

The row behind it, in `data/v2.db`:

```
question_id: msg-1787352307672-2rrm02
      title: UI Test
options_json: [{"label":"Yes, looks good",…},{"label":"No, it's broken",…}]
```

There is no question in the row, because there is nowhere for it to go.

## Why it happens

**1. `pending_questions` has no `question` column.** `src/delivery.ts:424` persists
`title` and `options` from an `ask_question` payload and nothing else — while the
payload it is reading (`AskQuestionPayload`, `src/channels/ask-question.ts:48`)
declares `question: string` as a required field.

**2. `frameFromQuestion` therefore hardcodes it away.**
`src/channels/web-approvals.ts`, in the question branch:

```ts
title: row.title,
question: '',
```

**3. And the row wins over the payload that still has the text.**
`cardFrameForDelivery` prefers the DB row — correctly, it is the richer source for
everything else — and only falls back to `content` when no row exists. So the one
delivery path that *does* carry the question (no interactive module installed, no
row written) is the path that renders it; the normal path does not.

The approval branch has no such gap: `pending_approvals` carries a `question`
column and `frameFromApproval` passes it straight through. This is only questions.

## What the fix probably is

Either would do, and the first is the honest one:

- **Give `pending_questions` a `question` column**, write it in `delivery.ts`, read
  it in `frameFromQuestion`. It also fixes the card for any other channel that
  later reads the row instead of the payload, and it survives a host restart —
  which matters here, because question rows are exactly the cards that *do* come
  back in `hello.approvals` after a restart.
- **Or merge the payload into the row-built frame** in `cardFrameForDelivery`:
  `question: row.question ?? (typeof content.question === 'string' ? content.question : '')`.
  One line, but it only works on live delivery. A question card re-offered from
  `openCardFrames()` after a restart has no payload to merge and stays blank.

## Impact on the web UI

`/p/nanoclaw-ui` renders `question` as markdown when it is non-empty and shows
nothing when it is not — there is no client-side workaround, because the text is
not on the wire. Until this is fixed, an `ask_user_question` card in the web UI is
a title and some buttons, and the operator has to go and read the transcript to
find out what they are being asked. Approval cards are unaffected.

## Resolution (2026-08-22)

Fixed inside the web adapter only — the second option above. `cardFrameForDelivery`
merges the live payload's `question` into the row-built frame, and
`frameFromQuestion` takes it as a parameter (default `''`).

`pending_questions` was deliberately **not** given a `question` column: schema,
migrations, `delivery.ts` and `types.ts` are shared with every other channel and
stay untouched for a web-only bug.

Residual, documented in the code: a question card re-offered from
`openCardFrames()` after a host restart has no payload to merge and still renders
title + buttons only. Closing that needs the row to carry the body.
