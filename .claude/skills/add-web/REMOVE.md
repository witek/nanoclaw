# Remove the Web Channel

Disables and unwires the web channel. The adapter source lives in this
checkout and is not deleted — removal turns it off and takes it out of the
channel barrel.

## 1. Unwire and drop the messaging group

The host service must be running:

```bash
ncl messaging-groups list
ncl wirings list
ncl wirings delete --id <wiring-id>
ncl messaging-groups delete --id <messaging-group-id>
```

Delete the wiring first — a messaging group with a live wiring is still routed.

## 2. Disable the adapter

Set `WEB_ENABLED=false` in `.env`, or remove the web block entirely:

```bash
WEB_ENABLED=false
```

That alone closes the port. Continue only if you also want the channel out of
the barrel.

## 3. Remove the self-registration import

Delete this line from `src/channels/index.ts`:

```ts
import './web.js';
```

`src/channels/web-registration.test.ts` goes red once the import is gone — that
is the expected result of removal, not a failure. Delete that test alongside the
import if you are removing the channel permanently.

## 4. Rebuild and restart

```bash
pnpm run build
source setup/lib/install-slug.sh
launchctl kickstart -k gui/$(id -u)/$(launchd_label)   # macOS
# systemctl --user restart $(systemd_unit)             # Linux
```

## 5. Verify it is gone

```bash
curl -s -m 2 http://127.0.0.1:8767/api/history || echo "port closed"
grep "Web channel listening" logs/nanoclaw.log | tail -1
```

The curl should fail to connect, and no new `Web channel listening` line should
appear after the restart.

## Leftover state

- `data/web-auth-token` — the generated bearer token. Safe to delete; it is
  regenerated if you re-enable the channel.
- `WEB_UPLOADS_DIR` / `WEB_FILES_DIR` contents — anything uploaded through the
  browser client. Delete only if you don't want the history.
