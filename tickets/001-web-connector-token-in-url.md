# Web connector: remove the auth token from the URL

**Status:** done — implemented, protocol 8, no deprecation window
**Created:** 2026-08-20
**Area:** `src/channels/web.ts`, `src/channels/web-files.ts`, `src/channels/web-uploads.ts`, `docs/web-channel.md`

## Problem

The web channel accepts `WEB_AUTH_TOKEN` as a URL query parameter (`?token=<token>`)
on the WebSocket upgrade and on every `/api` route:

- `src/channels/web.ts:212` — `url.searchParams.get('token') === opts.authToken`
- `docs/web-channel.md:31` — `ws://127.0.0.1:8767/?token=<WEB_AUTH_TOKEN>`
- `docs/web-channel.md:180` — `GET /api/files/<messageId>/<filename>?token=<...>`
- `docs/web-channel.md:226` — `POST /api/uploads?filename=...&token=<...>`

Secrets in URLs leak in ways headers do not: browser history, `Referer` on any
outbound navigation or subresource, server/proxy access logs, shell history when
users copy the curl examples out of the docs, and anything that screenshots or
shares a URL. The token is the *only* access control on this listener
(`docs/web-channel.md:77`), so a leak is full access to the session history and
the ability to send messages as the user.

The current design exists because a browser cannot set an `Authorization` header
on `new WebSocket(...)` — the query param is the documented workaround
(`src/channels/web.ts:617-619`).

## Goal

No auth token ever appears in a URL — neither on the upgrade nor on any `/api`
route — while browser clients still work.

## Analysis — is it fixable?

Yes, and smaller than it looks. The premise behind `?token=` ("browsers cannot
set headers") is only true for **two** of the three surfaces:

| Surface | Can a browser send `Authorization`? |
|---|---|
| `POST /api/uploads` | **Yes** — it is a `fetch()`; the header is already preflight-allowed (`web-cors.ts` lists `authorization` in the allowed request headers). |
| `GET /api/files/...` | Yes *if* the client fetches the bytes and makes a `blob:` URL. No if it is consumed as a bare `<img src>` / `<a href>`. |
| WebSocket upgrade | **No.** `new WebSocket(url)` takes no headers. This is the only surface with a genuine constraint. |

So uploads need no mechanism at all — just drop the query branch. Files need a
client-side change (fetch + `URL.createObjectURL`) which `web-cors.ts` already
anticipates ("a client that fetches an attachment to make a blob URL out of it
is doing a scripted read"). Only the upgrade needs a new mechanism.

### Rejected: cookies

`web-cors.ts:19-25` states the current design deliberately: auth is "never a
cookie ... so no response here is credentialed in the CORS sense, and an allowed
origin still has to know the token". A cookie would undo that, and on loopback it
is worse than usual:

- Cookies are scoped by **host, not port**. A cookie for `127.0.0.1:8767` is sent
  to every other `127.0.0.1:<port>` server on the machine — any local dev server
  would receive the token.
- It reintroduces CSRF. Today an attacker page cannot forge a request because it
  cannot know the token; with ambient cookie auth, `POST /api/uploads` with a
  safelisted content type is reachable cross-origin without a preflight.

### Chosen: `Sec-WebSocket-Protocol` for the upgrade, header everywhere else

The client offers two subprotocols and the server selects the non-secret one:

```js
new WebSocket('ws://127.0.0.1:8767/', ['nanoclaw', `bearer.${token}`])
```

```ts
wss = new WebSocketServer({
  noServer: true,
  handleProtocols: (protocols) => (protocols.has('nanoclaw') ? 'nanoclaw' : false),
});
```

The token rides in a request header, never a URL. `handleProtocols` is
load-bearing: `ws` echoes the *first* offered protocol when the hook is absent
(`node_modules/ws/lib/websocket-server.js:404`), which would put the token in the
101 response header. Returning `false` sends no `Sec-WebSocket-Protocol` at all,
which is valid and what non-browser clients (offering nothing, using
`Authorization: Bearer`) already get.

This is the same shape Kubernetes and Jupyter use for browser WebSocket auth.

## Scope of work

Host, ~40 lines:

- `src/channels/web.ts:208-213` — drop the `searchParams.get('token')` branch from
  `authorized()`; keep `Authorization: Bearer`. Switch the comparison to
  `crypto.timingSafeEqual` over equal-length buffers while touching it.
- `src/channels/web.ts:654-660` — add a separate `authorizedUpgrade(req)` that
  accepts either the header or a `bearer.<token>` entry in
  `Sec-WebSocket-Protocol`; add `handleProtocols` to the `WebSocketServer` at
  line 605.
- `src/channels/web.ts:67, 617-619` — the two header comments that document the
  query-param rationale.
- Tests: `web.test.ts:483, 498, 519, 736`; `web-cors.test.ts:187, 210`.
- `docs/web-channel.md` — lines 31-42, 177-183, 226-238, 371, 400, 414, plus a
  short "fetch + blob URL" note for attachments in a browser.
- Bump `PROTOCOL_VERSION` to 8 (`web.ts:112`) — the client repo must change.

Not in scope: `src/channels/emacs.ts` already header-only (`emacs.ts:48-55`); no
query-param auth there.

## Migration

The browser client lives in a separate repo, so this is a coordinated change.
Suggested: land the new mechanism accepting `?token=` as well, with a
`log.warn('web channel: token in URL is deprecated')` on each hit; ship the
client change; delete the branch in the following release. If the only client is
in-house, skip the window and cut straight to 8.

## Acceptance

- No code path reads a credential out of `url.searchParams`.
- The token never appears in a response header either (verify the 101 has no
  `Sec-WebSocket-Protocol: bearer.*`).
- A browser client can connect, fetch attachments, and upload with no token in
  any URL.
- `grep -n 'token=' docs/web-channel.md` returns nothing.
