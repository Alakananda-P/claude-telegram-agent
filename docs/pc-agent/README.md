# Myra Remote PC Agent (Prototype)

Lightweight Windows agent with zero npm dependencies, free `cloudflared` Quick Tunnel, native screen/mouse/keyboard control, and snapshot-based revert.

## Quick Start (Windows)
1. Install Node.js 22+ and `cloudflared` (one time):
   ```powershell
   winget install OpenJS.NodeJS.LTS
   winget install Cloudflare.cloudflared
   ```
2. Run the agent (as your normal logged-in user, not as a service):
   ```powershell
   node myra-pc-agent.mjs
   ```
3. Send the printed line to Myra in Telegram exactly as shown:
   ```
   /pc connect wss://xxxx.trycloudflare.com <ID> <TOKEN>
   ```
   The bot connects itself and deletes that message, so the token never reaches the AI. Use `/pc` for status, recent file changes and Disconnect.

Every start makes a new URL and a new long random token. Stop the agent (Ctrl+C) when you are done.

## Safety
- Direct: screenshot, mouse, typing (always literal text), normal file list/read, a short allowlist of plain read-only commands (`dir`, `tasklist`, `ipconfig`, `Get-Process` …).
- Approve button in Telegram: every other command (`start`, programs, scripts, pipes), file writes/deletes, reverts asked by Myra, system shortcuts (Alt+F4, Ctrl+Esc, Win keys), and paths that may hold secrets (`.ssh`, `.aws`, `*key*`, `*token*`, browser data).
- Revert: every write/delete is snapshotted in `%LOCALAPPDATA%\MyraRemoteAgent\snapshots`. Tap ↩️ Revert in Telegram. If the file changed after Myra's action you get a separate ⚠️ Force revert button.
- Mouse/keyboard actions and command side effects cannot be reverted.
- 5 wrong tokens from one address lock it out for 10 minutes. The terminal logs every action Myra takes.

## Local Testing (No Tunnel)
```powershell
node myra-pc-agent.mjs --no-tunnel --port 19482 --id 123-456 --pin testtoken-long-enough
```
