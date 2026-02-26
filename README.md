# Phoenix Sidecar Watchdog for OpenClaw Gateway

A production-grade, self-healing watchdog for the OpenClaw Gateway — built as a **non-conflicting sidecar** that survives OpenClaw upgrades without any manual intervention.

> Built in response to [Issue #3716](https://github.com/openclaw/openclaw/issues/3716) and [Issue #1731](https://github.com/openclaw/openclaw/issues/1731) while an official solution is pending.

---

## Why a Sidecar?

The naive approach is to replace `openclaw-gateway.service` with a custom watchdog service. The problem: every `openclaw update` or `openclaw gateway install` recreates `openclaw-gateway.service` and silently sidelines your custom service.

The sidecar pattern solves this permanently:
- `openclaw-gateway.service` stays as-is (OpenClaw owns it)
- `openclaw-watchdog.service` runs alongside it independently
- Upgrades never touch the watchdog

---

## Features

| Feature | Details |
|---|---|
| **Crash loop detection** | 5 non-zero exits in 60s → intervene |
| **Hang detection** | 3 consecutive failed HTTP probes → intervene |
| **3-deep LKG rotation** | `openclaw.json` → `.lkg.1` → `.lkg.2` → `.lkg.3` → git restore |
| **Surgical quarantine** | Moves most-recently-modified session file on crash loop |
| **Clean stop detection** | Manual stop / upgrade = no intervention (30s cooldown) |
| **Telegram alerts** | Via `openclaw message send` CLI (no raw API keys) |
| **Rate-limited alerts** | Max 1 alert per 5 minutes |
| **Self-recovering** | Watchdog itself restarts via systemd on failure |

---

## Requirements

- Linux with systemd user services
- Node.js v18+
- OpenClaw v2026.2.x+ (tested on v2026.2.25)
- `git` initialized in `~/.openclaw/` (for LKG git backstop)
- `loginctl enable-linger <user>` active (so services survive logout)

---

## Installation

**1. Copy the script:**
```bash
mkdir -p ~/.openclaw/scripts
cp sidecar-watchdog.js ~/.openclaw/scripts/
chmod +x ~/.openclaw/scripts/sidecar-watchdog.js
```

**2. Edit the alert target** in `sidecar-watchdog.js`:
```js
alertTarget: 'YOUR_USERNAME_HERE',  // your OpenClaw username/chat target
alertChannel: 'telegram',           // or discord, whatsapp, etc.
```

**3. Install the service:**
```bash
mkdir -p ~/.config/systemd/user
cp openclaw-watchdog.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now openclaw-watchdog.service
```

**4. Verify:**
```bash
systemctl --user status openclaw-watchdog.service
journalctl --user -u openclaw-watchdog.service -f
```

Expected output:
```
[Watchdog] Phoenix Sidecar Watchdog started.
[Watchdog] Monitoring: openclaw-gateway.service
[Watchdog] All monitors active. Watching...
[Watchdog] Healthy streak started.
```

---

## How It Works

### Journald Monitor
Streams `journalctl --user -u openclaw-gateway.service -f -o json` and watches for systemd control messages:

| Field | Value | Meaning |
|---|---|---|
| `JOB_TYPE=stop` + `JOB_RESULT=done` | Clean stop | Manual stop or upgrade — enter 30s cooldown |
| `JOB_TYPE=restart` | Auto-restart | systemd `Restart=` triggered — crash detected |
| `JOB_RESULT=failed` | Failure | Explicit failure — crash detected |

> **Note:** Use `USER_UNIT` field (not `_SYSTEMD_USER_UNIT`) to filter entries for your service. In systemd user units, `_SYSTEMD_USER_UNIT` is `"init.scope"` on control messages.

### HTTP Health Probe
Every 60s: `GET http://127.0.0.1:18789` with 5s timeout. Expects HTTP 200. Three consecutive failures = hang intervention.

### LKG Rotation
After 5 continuous minutes of healthy uptime:
```
lkg.3 ← lkg.2 ← lkg.1 ← current config
```
On restore attempt (corrupt config): tries lkg.1 → lkg.2 → lkg.3 → `git restore openclaw.json`.

### Intervention Sequence
1. `systemctl --user stop openclaw-gateway`
2. Validate `openclaw.json` → restore from LKG chain if invalid
3. If config was valid → quarantine newest `.jsonl` session file
4. `systemctl --user start openclaw-gateway`
5. Send Telegram alert with summary

---

## Post-Upgrade Checklist

After every `openclaw update`:
```bash
# Verify watchdog is still running
systemctl --user status openclaw-watchdog.service

# If stopped for any reason, restart
systemctl --user start openclaw-watchdog.service
```

The watchdog service file is in `~/.config/systemd/user/` — it is NOT touched by OpenClaw upgrades.

---

## License

MIT — use freely, contributions welcome.
