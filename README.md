# AeroSync

Remote screen sharing and control over the internet — **no account, no central database, no third‑party service**. One PC shares its screen (the *host*); any browser connects and controls it (the *client*). Works across different networks (office ↔ home) by relaying through a small server you own.

- **Web client:** https://purnappc9.github.io/remote/
- **Install the host:** `npm install -g aerosync-host`

---

## How it works (30 seconds)

```
  Client browser  ──signaling──►  Relay (your VM)  ◄──signaling──  Host PC
   (phone/laptop)  ◄═══ video / mouse / keyboard (TURN relay) ═══►  (aerosync-host)
```

- **Host** = `aerosync-host`, a tiny headless program on the PC you want to control. It captures the screen and injects mouse/keyboard. No window, no UI.
- **Client** = the web page. Pick a host by name, watch its screen, control it.
- **Relay** = one small server (an Oracle Always‑Free VM works) that does two jobs: **signaling** (introduces client and host) and **TURN** (relays the stream when firewalls block a direct connection). It’s shared plumbing — not tied to any user or account.
- **Identity** = a **username** you choose per device (e.g. `purna`, `office`). That’s how you connect — no random IDs. Each device also gets a stable **Device UID** for support.

There is no login system. Settings live in local files and your browser — see [Where everything is stored](#where-everything-is-stored).

---

## Quick start

### 1. Install the host (on the PC you want to control)

Needs **Node.js 18+** and Microsoft Edge or Google Chrome (already on Windows).

```bash
npm install -g aerosync-host
aerosync-host                     # guided setup: asks a username, then registers + runs hidden
```

Running `aerosync-host` on a fresh install asks for a **username** (the name you’ll type to connect) and a PC name, approves one Windows prompt, turns on autostart (starts hidden every time you sign in), and launches it — then prints a one-line “ready” summary. Prefer one command with no prompts? `aerosync-host setup purna`.

> On Windows PowerShell, if `npm` is blocked by the execution policy, use `npm.cmd` instead of `npm`.

### 2. Connect (from any device)

Open **https://purnappc9.github.io/remote/** → **Join a Session** → type the username (`purna`) → **Connect**.

That’s it on the same network. For a **different** network (mobile data, office ↔ home) you also need a relay — see below.

---

## Your own relay (for cross‑network / behind firewalls & VPN)

A direct browser‑to‑PC connection fails across NATs and strict firewalls. A **TURN relay** on port 443 gets through almost anything. Stand one up once on a free VM.

### Set up the relay (Oracle Cloud Always‑Free, Ubuntu)

1. In the Oracle console, open these **ingress ports** on the VM’s subnet: **TCP 80, 443, 3478** and **UDP 3478, 49152–65535**.
2. On the VM:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/purnappc9/remote/main/server/setup-oracle.sh | sudo bash
   ```
   It installs **coturn** (TURN) + **PeerJS** (signaling) behind **nginx**, both reachable on **443** with free Let’s Encrypt certs on `<ip>.sslip.io` (no domain needed).
3. It prints a **`use-server` code** and the client settings to use.

### Point devices at the relay

- **Host:** `aerosync-host use-server <code>`
- **Client:** web client → **Connection Troubleshooting (VPN/Firewall)** → paste the **Signaling server** and **TURN** values → Save. Both sides must use the same relay.

### One‑tap link (zero client setup)

Give any device a single link that pre‑loads the relay + username and auto‑connects:

```
https://purnappc9.github.io/remote/?join=<base64-relay-code>&u=<username>&go=1
```

Bookmark it per machine — open it, and it connects. (The link embeds the relay’s TURN credential, so treat it as semi‑private.)

---

## Who has control

- You connect in **view only**. Click **Take control** to use the mouse and keyboard, and **Release control** to go back to watching.
- The person at the PC has priority. When they use their mouse or keyboard, remote control pauses and returns 3 seconds after they stop. To turn this off on a PC: `aerosync-host config localPriority off`, then `stop` and `bg`.

---

## Mobile control

On a phone, tap **Take control**, then control the PC **by touching the screen directly**:

| Gesture | Action |
|---|---|
| **Tap** | Click there |
| **Touch + drag** | Move the cursor |
| **Two‑finger tap** | Right‑click |
| **Two‑finger drag** | Scroll |
| **⌨️ button** | Keyboard |
| **🖱️ / 👆 button** | Switch to a floating trackpad instead |

> Remote control (mouse/keyboard injection) is **Windows‑only** today. On macOS/Linux the screen can be **viewed** but not controlled.

---

## Multiple machines

Run the host on as many PCs as you like. Rules:

- **Same relay** on all of them (`use-server <code>`).
- **A unique username per PC** (`purna`, `office`, `laptop`). Two hosts with the same name collide on the signaling server — only one stays online.

Then connect to any of them by typing its name (or bookmark a one‑tap link per machine).

---

## Command reference (`aerosync-host`)

| Command | What it does |
|---|---|
| `aerosync-host` | fresh install: guided setup; afterwards: run in this window (shows the log) |
| `aerosync-host setup [name]` | register + autostart + start in background (asks for a username if none given) |
| `aerosync-host set-user <name>` | connect by a username/email instead of a random ID |
| `aerosync-host info` | show Username, UID and ID |
| `aerosync-host status` | running? + last log lines |
| `aerosync-host bg` / `stop` | start in the background / stop |
| `aerosync-host autostart on\|off` | start on Windows login |
| `aerosync-host use-server <code>` | point at your relay (signaling + TURN) |
| `aerosync-host set-turn "<turn url or JSON>"` | set TURN only |
| `aerosync-host set-signaling <host>` | set signaling only |
| `aerosync-host devices` | list the devices allowed to connect |
| `aerosync-host approve` | allow the waiting device (same as clicking Approve) |
| `aerosync-host forget <n\|all>` | remove an allowed device |
| `aerosync-host config <key> <value>` | `name`, `fps`, `port`, `captureSource`, `browser`, `allowControl`, `forceRelay`, `approveDevices`, `localPriority` |

Options: `--user "<name>"`, `--name "<device name>"`, `--port <n>`, `--show` (show the capture window for debugging).

---

## Security

**By default, anyone who knows or guesses the username can see and control that PC while the host is running.** Pick a username that is hard to guess.

To be asked before a new device can connect, turn on approval on that PC (off by default):

```bash
aerosync-host config approveDevices on
aerosync-host stop
aerosync-host bg
```

- The first time a browser connects, the PC shows a notification with **Approve / Deny**. An approved device then connects without asking.
- Each browser is recognised by a private key that never leaves it. Clearing site data, or using another browser or a private window, counts as a new device.
- No reply within 2 minutes counts as no. Three refusals in a row pause new requests for 10 minutes.
- `aerosync-host devices` lists approved devices and `aerosync-host forget <n>` removes one.

---

## Where everything is stored

Nothing lives on a server account. Everything is a local file or browser storage:

| What | Where |
|---|---|
| Host identity + relay settings (UID, id, username, TURN/signaling, fps, port) | **`~/.aerosync/host.json`** on each host PC (plus `devices.json` for approved devices, `host.log`, `host.pid`) |
| Client settings (saved relay, TURN, saved devices, auto‑connect) | the **browser’s localStorage** on the connecting device |
| Relay config (TURN credentials, certs) | **`/etc/aerosync/`** on the relay VM |
| Who’s online right now | only in the signaling server’s **memory** (transient) |

**Device UID:** every host gets a stable UUID at first run (shown in `aerosync-host info`, logged on startup). It stays fixed even if you rename the device — use it as a support/tracking id. Older installs get one assigned automatically on next run.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| **“Host ID not found”** on the client | Client and host are on different signaling servers. Set the same relay on both (client: Network Settings; host: `use-server`). |
| **“Network blocks direct connections / STUN‑TURN unreachable”** | You need a TURN relay. Set it up (above) and point both sides at it; optionally enable **Force Relay Mode**. |
| Can’t connect from the office/VPN | Use the relay (TURN on **443/TCP**) — it tunnels through strict firewalls. |
| `npm … cannot be loaded … running scripts is disabled` (PowerShell) | Use `npm.cmd` instead of `npm`. |
| Screen capture fails on multi‑monitor | `aerosync-host config captureSource "Screen 1"`, then `stop` and `bg`. |
| Want to see the capture window | `aerosync-host --show`. |
| Control does nothing in admin apps | Windows blocks input into elevated windows — run the host from an admin terminal if you need that. |

---

## Notes

- Built on WebRTC + [PeerJS](https://peerjs.com/) and [coturn](https://github.com/coturn/coturn).
- The web client needs a real browser with WebRTC (any normal phone/desktop browser). Headless/sandboxed browsers won’t work as a client.
- Running remote‑access software on a work‑managed PC may be against your employer’s policy — check first.

MIT licensed.
