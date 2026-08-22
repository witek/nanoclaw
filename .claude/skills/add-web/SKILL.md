---
name: add-web
description: Add the web channel — a local WebSocket + HTTP endpoint that serves a browser chat client, workspace file access, and approval cards. Maintained in-tree in this install, not fetched from the channels registry.
---

# Add Web Channel

Adds the web channel: a loopback WebSocket endpoint a browser client connects to, plus HTTP routes for attachments, workspace files, and approval cards.

Unlike the registry channels, the web adapter is **maintained in this checkout**
(`src/channels/web*.ts`). There is nothing to fetch — the source is already
present and moves with the repository. This skill's job is to make sure the
adapter is registered, built, and configured.

## What you can do with this

- **Chat from a browser** — a local page talks to the assistant over a WebSocket
- **Answer approvals inline** — pending approvals render as cards you can answer from the page
- **Browse the workspace** — read a group's files, skills, and CLAUDE.md through scoped HTTP routes
- **Send and receive files** — upload attachments and fetch the ones the agent produces

Protocol reference for client developers: [docs/web-channel.md](../../../docs/web-channel.md).

## Install

### 1. Append the self-registration import

Append to `src/channels/index.ts` (skip if the line is already present):

```nc:append to:src/channels/index.ts
import './web.js';
```

### 2. Build and validate

```nc:run effect:build
pnpm run build
```
```nc:run effect:test
pnpm exec vitest run src/channels/web-registration.test.ts
```

Both must be clean before proceeding. `web-registration.test.ts` imports the
real channel barrel and asserts the registry contains `web`; it goes red if the
`import './web.js';` line is deleted or drifts, or if the barrel fails to
evaluate. The adapter's WebSocket dependency (`ws`) is a normal dependency of
this checkout and is installed with the rest of the tree.

## Enable

The adapter is gated by `WEB_ENABLED` so the port isn't opened on hosts that
don't want it. Add to `.env`:

```bash
WEB_ENABLED=true
WEB_CHANNEL_PORT=8767         # optional — change only if 8767 is taken
WEB_AUTH_TOKEN=               # optional — leave empty to auto-generate
WEB_ALLOWED_ORIGINS=          # required only for a non-loopback browser origin
WEB_USER_ID=                  # optional — the handle the browser client speaks as
```

**Authentication is not optional.** An unset `WEB_AUTH_TOKEN` does not disable
auth — the host generates a token into `data/web-auth-token` (mode `0600`,
stable across restarts). Read it with:

```bash
cat data/web-auth-token
```

The token travels as an `Authorization: Bearer` header on the HTTP routes and as
a `bearer.<base64url token>` entry in `Sec-WebSocket-Protocol` on the upgrade —
never in a URL. A browser origin outside the loopback default must be listed in
`WEB_ALLOWED_ORIGINS` for the WebSocket upgrade as well as the `/api` routes.

## Wire the channel

The web channel is single-user and single-chat per host: one messaging group,
addressed by a `platform_id` string.

### If this is your first agent group

Run `/init-first-agent`, pick **Web** as the channel, and use any short handle as
the user id — the skill creates the agent group, wires the channel, and sends a
welcome message the browser client will show.

### Otherwise — wire to an existing agent group

The host service must be running (`ncl` connects over a Unix socket):

```bash
ncl messaging-groups create --channel-type web --platform-id "default" --name "Web"
ncl wirings create --messaging-group-id <mg-id-from-above> --agent-group-id <ag-id> \
  --session-mode agent-shared
```

`agent-shared` continues a conversation started on another channel; use `shared`
for an independent web thread against the same workspace, or a new agent group
for a web-only persona.

## Restart NanoClaw

```bash
pnpm run build
source setup/lib/install-slug.sh
launchctl kickstart -k gui/$(id -u)/$(launchd_label)   # macOS
# systemctl --user restart $(systemd_unit)             # Linux
```

## Verify

```bash
curl -s -H "Authorization: Bearer $(cat data/web-auth-token)" \
  http://127.0.0.1:8767/api/history
```

Expected: a JSON body rather than `401`. `tail -f logs/nanoclaw.log` should show
`Web channel listening` at startup.

## Channel Info

- **type**: `web`
- **terminology**: One host = one chat, addressed by a `platform_id` string (`default` unless you choose otherwise). No server-side "groups".
- **how-to-find-id**: The platform id is whatever you registered. User handles are arbitrary — `WEB_USER_ID`, your OS username, or your first name (e.g. `web:<username>`).
- **supports-threads**: no
- **typical-use**: A browser tab alongside whatever other channel you use, for approval cards and workspace file access that a chat app renders poorly.
- **default-isolation**: Same agent group as the primary DM with `session-mode = agent-shared`.

### Features

- WebSocket chat with attachments and approval cards
- Scoped workspace file and skill routes
- Bearer-token auth with constant-time comparison and CORS-checked origins

Not applicable (design): multi-user channels, threads, cold DM initiation.

## Troubleshooting

### Port already in use

```
Error: listen EADDRINUSE: address already in use :::8767
```

A stale host or another app holds the port:

```bash
lsof -ti :8767 | xargs kill -9
# or set WEB_CHANNEL_PORT in .env and point the browser client at the new port
```

### Adapter not starting

```bash
grep -q '^WEB_ENABLED=true' .env && echo "enabled" || echo "not enabled"
grep -q "import './web.js'" src/channels/index.ts && echo "imported" || echo "not imported"
```

### 401 at the WebSocket upgrade

The client is sending no token, a stale one, or passing it in the URL (rejected
by design). Dial with the subprotocol form:

```js
new WebSocket(url, ['nanoclaw', 'bearer.' + base64url(token)]);
```

and fetch attachments with the bearer header into a blob URL rather than
pointing `<img src>` at a tokenized URL.

### Origin rejected

A page served from anything other than the loopback default needs its origin in
`WEB_ALLOWED_ORIGINS` — the upgrade is checked against the same allowlist as the
`/api` routes.

## Removal

See [REMOVE.md](REMOVE.md) to uninstall this channel.
