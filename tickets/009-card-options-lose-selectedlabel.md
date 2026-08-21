# Card options reach the web client without `selectedLabel`

**Status:** fixed
**Created:** 2026-08-22
**Area:** `src/channels/web-approvals.ts`

## Problem

`NormalizedOption` carries `selectedLabel` — what a button becomes once it is
the answer ("✓ Confirmed good" for a button that read "Yes, looks good"). Every
producer sets it, `normalizeOption` defaults it to the label, and
`pending_questions.options_json` stores it.

`toOptions` then drops it on the way to the web frame
(`src/channels/web-approvals.ts:88`):

```ts
function toOptions(options: NormalizedOption[]): WebCardOption[] {
  return options.map((o) => ({ label: o.label, value: o.value, ...(o.style ? { style: o.style } : {}) }));
}
```

`WebCardOption` (line 53) has no `selectedLabel` field, so the value is not on
the wire at all. Every other channel that renders these cards can show the
selected form; web cannot.

## Why it matters

It is the only text written for exactly this moment. A card that has been
answered is no longer a question, and the option that was picked is what the
card should say — in the words the agent chose for it, which are frequently not
the words on the button ("Reported broken", not "No, it's broken").

The web UI shows the answer on the card for a moment before it disappears
(`/p/nanoclaw-ui`, `nu.cards/Chosen`), and today has to fall back to `label`.

## Fix

Add the field and pass it through — the data is already in hand at both call
sites:

```ts
export interface WebCardOption {
  label: string;
  selectedLabel?: string;
  value: string;
  style?: OptionStyle;
}

function toOptions(options: NormalizedOption[]): WebCardOption[] {
  return options.map((o) => ({
    label: o.label,
    ...(o.selectedLabel && o.selectedLabel !== o.label ? { selectedLabel: o.selectedLabel } : {}),
    value: o.value,
    ...(o.style ? { style: o.style } : {}),
  }));
}
```

Additive, so a client that ignores it keeps working. `/p/nanoclaw-ui` already
reads `selectedLabel` and falls back to `label` when it is absent, so this
needs no client change to take effect.

Worth documenting in `docs/web-channel.md` alongside the `options` shape in the
Cards section, which currently shows `label` / `value` / `style` only.

## Resolution (2026-08-22)

Done as written, adapter-local: `WebCardOption` grows an optional
`selectedLabel`, and `toOptions` passes it through, omitting it when it would
only repeat `label`. Nothing outside `src/channels/web-approvals.ts` moved.

`docs/web-channel.md` now shows the field in the card example and says what it
is for. `src/channels/web-approvals.test.ts` covers both directions — the
approval card carries the distinct selected forms, and the question card whose
options say nothing new keeps them off the wire.
