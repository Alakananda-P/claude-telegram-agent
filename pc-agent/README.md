# Myra Remote PC Agent (Prototype)

Lightweight Windows agent with zero npm dependencies, free `cloudflared` Quick Tunnel, native screen/mouse/keyboard control, and snapshot-based revert.

## Quick Start (Windows)
1. Install `cloudflared` (one time):
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. Run the agent:
   ```powershell
   node pc-agent/myra-pc-agent.mjs
   ```
3. Copy the printed line (`pc connect wss://xxxx.trycloudflare.com <ID> <PIN>`) and send it to Myra in Telegram.

## Local Testing (No Tunnel)
```powershell
node pc-agent/myra-pc-agent.mjs --no-tunnel --port 19482 --id 123-456 --pin 654321
```
