# AeroSync Host CLI (no UI)

Headless host for AeroSync. It shares this PC's screen and accepts remote control from the AeroSync web client at
https://purnappc9.github.io/remote/. You register it once and it starts by itself on every Windows login.

## Install on a new PC (one time)

You need Node.js 18 or newer (https://nodejs.org) and Microsoft Edge or Google Chrome, which Windows already has.

```cmd
npm install -g aerosync-host
aerosync-host setup --name "Office PC"
```

`setup` registers the PC, prints its **Username** and **ID**, turns on autostart and starts the host hidden in the background.

On the device you connect from, open the web client, choose **Join a Session**, type the username and pick the system.
Tick **Save this device** and **Auto-connect** to connect by itself from then on.

## Your own relay server (Oracle Cloud): the most stable option behind firewalls and VPNs

1. In Oracle Console, add these ingress rules to the VCN Security List: TCP 80, TCP 443, TCP 3478, UDP 3478 and UDP 49152-65535.
2. On the VM (Ubuntu):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/purnappc9/remote/main/server/setup-oracle.sh | sudo bash
   ```
3. The script prints:
   - a `aerosync-host use-server <code>` command. Run it once on every host PC.
   - a signaling server and a TURN JSON. Paste both into the web client's **Network Settings** on the devices you connect from.

Signaling (wss) and TURN (TLS) both run on port **443**, so they get through most office firewalls. TURN also runs on 3478 UDP/TCP, which is faster when it's allowed.

## Commands

| Command | What it does |
|---|---|
| `aerosync-host` | run in this window (shows the log) |
| `aerosync-host setup` | register + autostart + start in the background |
| `aerosync-host info` | show username, UID and ID |
| `aerosync-host status` | running or not, plus the last log lines |
| `aerosync-host bg` / `stop` | start in the background / stop |
| `aerosync-host autostart on\|off` | start on Windows login |
| `aerosync-host use-server <code>` | use your Oracle relay |
| `aerosync-host set-turn "<turn url or JSON>"` | TURN only |
| `aerosync-host set-signaling <host>` | signaling only |
| `aerosync-host devices` | list the devices allowed to connect |
| `aerosync-host approve` | allow the waiting device (same as clicking Approve) |
| `aerosync-host forget <n\|all>` | remove an allowed device |
| `aerosync-host config <key> <value>` | `name`, `fps`, `port`, `captureSource`, `browser`, `allowControl`, `forceRelay`, `show`, `approveDevices` (ask before a new device can connect, off by default), `localPriority` (pause remote control while someone uses this PC, on by default) |

Config, allowed devices and log: `host.json`, `devices.json` and `host.log` in `%USERPROFILE%\.aerosync`.

## How it works

- Node serves a tiny host page on `127.0.0.1` and opens it in a hidden Edge/Chrome window that captures the whole screen
  (`--auto-select-desktop-capture-source`, so no picker appears).
- The page speaks the same protocol as the web host: PeerJS and, only if `approveDevices` is on, a signed challenge that proves which device is connecting.
- Mouse and keyboard events from a connected client go over a local WebSocket (locked to the page's origin and a per-run token)
  to a PowerShell `SendInput` helper. No native npm modules are needed.
- A watchdog restarts the capture browser and the input helper if either one stops.

## Troubleshooting

- **Capture fails with several monitors:** `aerosync-host config captureSource "Screen 1"`, then `aerosync-host stop` and `aerosync-host bg`.
- **To see the capture window:** `aerosync-host --show`.
- **Can't connect from the office:** use your Oracle relay (above), or `aerosync-host config forceRelay true` once TURN is set.
- **Remote control does nothing in admin windows:** Windows blocks input from a normal user into elevated apps. Run the host from an admin terminal if you need that.
- Remote control is Windows only for now. On macOS and Linux the screen can be viewed but not controlled.
