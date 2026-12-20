# AI Agent Office — event plugin

This Claude Code plugin pushes **agent lifecycle/status events** (role, status, timestamps,
parent/child relationships) from your Claude Code sessions to an **AI Agent Office** relay,
so your team's public/shared dashboard reflects what your agents are actually doing — not
synthetic test data. It is the client half of the HipproOffice project: `relay/` runs the
server this plugin talks to, and `frontend/` is the dashboard that renders the events.

It hooks into `SessionStart`, `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`,
`Stop`, and `Notification`, and maps each one to a small event — who is active (manager or
subagent, with role inferred from the agent's `subagent_type`/name), what status they're in
(`working`, `thinking`, `blocked`, `idle`, `done`), and which agent is whose parent — then
POSTs that to your relay's `/events` endpoint over HTTPS.

## Privacy: what this plugin does and does not send

The plugin never reads, stores, or transmits prompt text, tool arguments, or tool output.
Only coarse, non-identifying signals leave this machine:

- an opaque per-session agent id and inferred role (e.g. `developer`, `designer`, `intern`)
- a status enum and an action category derived from the *tool name only* (e.g. `Read` →
  `reading`, `Bash` → `terminal`) — never the command, file path, or query itself
- timestamps and parent/child agent ids, so the dashboard can draw who reports to whom

Project paths are never sent in the clear either — `SessionStart` reports a per-install
salted hash of the project path (`project_id`), not the path. See `send_event.js` for the
full mapping logic if you want to verify this yourself; it is a single, readable file with
no obfuscation.

## Prerequisites

- **Node.js on your `PATH`** (check with `node -v` in a terminal). The hook runs as
  `node send_event.js`; without Node.js the hook cannot run, so no events reach the dashboard.
- Platform status: the `install.ps1` / zip path uses PowerShell and is **Windows only**. The
  marketplace channel has not been verified on macOS or Linux yet, and is not live until its
  final interactive check passes.

## Install

### Option 1 — marketplace (recommended)

The easiest way: generate a write-key on `/manage` (see "Getting a write-key" below) and use
its **copy install command** button. It gives you one line like this, which works as-is in
Windows PowerShell 5.1, PowerShell 7, bash and zsh:

```
claude plugin marketplace add Mykobyhub/Agent-Space ; claude plugin install hippro-office@hippro-office --config write_key=<your-write-key>
```

Paste it into a terminal (Windows: PowerShell; macOS/Linux: Terminal) and press Enter, then
start a new Claude Code session. That's all — `relay_url` defaults to the public relay
(`https://space.hipprosys.com`), so the write-key is the only thing you provide. Claude Code
stores `write_key` in its own credential store — never in this plugin's files or your
project's `.claude/settings.json`.

> **Heads-up:** a command containing your write-key is saved in your terminal's command
> history (e.g. PowerShell's PSReadLine history, `~/.bash_history`, `~/.zsh_history`). A
> write-key can only send status events — it cannot read anything — and you can revoke it
> any time on `/manage`. On a shared machine, use one of the options below instead, or
> revoke the key when you stop using that machine.

**Without the key in your command history** — either:

- inside a Claude Code session: `/plugin marketplace add Mykobyhub/Agent-Space`, then
  `/plugin install hippro-office@hippro-office`, and paste the write-key into the (masked)
  `write_key` field — it is the only field asked for; or
- install without `--config`, then run
  `claude plugin configure hippro-office@hippro-office --values-stdin` (Claude Code v2.1.285 or
  later) and type the key into the waiting terminal, so it never appears on the command line.
  See `claude plugin configure --help` for the exact input format.

Never paste your write-key into the Claude Code chat itself — this plugin has no command
that takes the key as an argument, by design.

**Running your own relay?** Set `relay_url` to your relay's base URL as well (e.g. add
`--config relay_url=https://your-relay.example.com`, or change it via
`/plugin configure hippro-office@hippro-office`). A value you set always wins over the default.

**Not configured yet?** If the plugin is installed without a write-key, it sends nothing and
shows a short note at the start of each session telling you how to finish setup.

**Changing the key** (e.g. after regenerating it on `/manage`): run
`/plugin configure hippro-office@hippro-office` in a Claude Code session and paste the new
key into the masked field, or use `claude plugin configure ... --values-stdin` as above.

### Option 2 — manual install (`install.ps1`)

If you have this plugin's folder directly (e.g. downloaded as a zip from your relay's
`/manage` page) rather than through a marketplace, run the installer against the target
project you want to monitor:

```powershell
.\install.ps1 -TargetPath "C:\path\to\your\project" -RelayUrl "https://your-relay.example.com"
```

It will prompt for your write-key with hidden input (or pass `-ApiKey` to skip the prompt),
verify the key against your relay unless `-SkipVerify` is given, and merge the hook
configuration into the target project's `.claude/settings.json`. Nothing is changed if any
step fails.

## Getting a write-key

Write-keys and read-keys are generated and managed from your AI Agent Office relay's
`/manage` page (e.g. `https://your-relay.example.com/manage`). A write-key is shown once at
generation and masked afterward — if you lose it, generate a new one and revoke the old one
from the same page. Only a write-key works with this plugin; a read-key (used by the public
dashboard) will be rejected if you paste it here by mistake — see "Checking your setup"
below for how to tell them apart.

## Checking your setup

Run the `/status` command inside a Claude Code session using this plugin. It reads a local,
non-secret breadcrumb of the last response your relay gave (never the write-key itself) and
tells you in plain language whether events are getting through, whether the key is wrong or
revoked, or whether you pasted a read-key instead of a write-key.

## Example usage

1. **Normal session**: install the plugin, open Claude Code in the target project, and work
   as usual. No extra steps are needed — the hooks fire automatically on tool use, subagent
   start/stop, and session stop, and your dashboard should show the "manager" character
   moving through `idle` → `working` → `thinking` states as you work.
2. **Verifying the key is good**: run `/status` right after install (or any time the
   dashboard looks stale) to confirm the relay accepted your last event, without having to
   read raw logs or re-enter the write-key anywhere.
3. **Delegating to a subagent**: use the `Task`/`Agent` tool to launch a subagent (e.g. one
   named `developer` or `designer` in `.claude/agents/`). The dashboard should show a new
   character appear, attributed to the correct role and parented to your manager character,
   and disappear/resolve when the subagent finishes.

## License

MIT — see `LICENSE`.
