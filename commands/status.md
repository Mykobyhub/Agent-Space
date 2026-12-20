---
description: Check whether the AI Agent Office write-key is reaching the relay
---

This plugin has no install-time key check (unlike the zip + `install.ps1` channel), so the first real sign that something is wrong is the relay's response to an actual event. `send_event.js` records that outcome locally, in `status.json` next to its other plugin data, and never logs the write-key itself there.

Read the file at `${CLAUDE_PLUGIN_DATA}/status.json`.

- If the file does not exist or cannot be parsed as JSON, tell the user plainly: no event has been sent yet, or this plugin isn't configured with a write-key yet. Point them to `/plugin configure hippro-office@hippro-office` to enter or fix the write-key (`userConfig` field `write_key`; a new key is created on `/manage`). `relay_url` already defaults to the public relay `https://space.hipprosys.com`, so they only need to change it if they run their own relay.
- If it exists, parse `lastResult` and `checkedAt` and explain in one or two short sentences:
  - `"ok"` - the write-key is accepted; the dashboard should be receiving events.
  - `"wrong-key"` - the relay rejected this write-key (wrong or revoked). Generate a new write-key from `/manage` and re-enter it via `/plugin configure hippro-office@hippro-office`.
  - `"read-key"` - this is a read-key, not a write-key. Swap in a write-key from `/manage`.
  - `"not-configured"` - no write-key is set in this plugin's configuration yet; point them to `/plugin configure hippro-office@hippro-office`.
  - anything else - show the raw `lastResult` value and `checkedAt` timestamp as-is; do not guess at a meaning.
- Never display or ask for the write-key's actual value - it is not stored in this file and should not be requested from the user here either.
