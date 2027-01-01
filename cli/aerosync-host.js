#!/usr/bin/env node
// AeroSync headless host CLI.
//   npm install -g github:purnappc9/remote     (or the release .tgz, see cli/README.md)
//   aerosync-host                              first run registers this PC and prints its username/ID (no Access Key)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { WebSocketServer } = require('ws');

const VERSION = require('../package.json').version;
let PKG = false; // true when running as a standalone .exe (Node's "single executable application" mode)
try { PKG = require('node:sea').isSea(); } catch (e) { PKG = false; }
const GH_REPO = 'purnappc9/remote';
// Args to relaunch this program the same way it's running now: a packaged .exe takes no
// script-path argument (it's embedded), a plain "node aerosync-host.js" needs __filename.
function selfArgs(cmd) { return PKG ? [cmd] : [__filename, cmd]; }
// Edition namespace: the npm build and the standalone .exe keep fully separate state, autostart task and
// port, so both can be installed and run on one machine without colliding, and uninstalling one leaves the
// other running.
let QUIET = false;   // set during guided setup to suppress step-by-step status chatter
const EDITION_DIR = PKG ? '.aerosync-exe' : '.aerosync';
const DEFAULT_PORT = PKG ? 47812 : 47811;
const HOME = path.join(os.homedir(), EDITION_DIR);
const CONFIG = path.join(HOME, 'host.json');
const LOGFILE = path.join(HOME, 'host.log');
const PIDFILE = path.join(HOME, 'host.pid');
const HEARTBEAT = path.join(HOME, 'host.alive'); // touched while running, so status works even for an elevated host a normal shell can't inspect
const ROOT = path.join(__dirname, '..');
const WEB_CLIENT = 'https://purnappc9.github.io/remote/';
const sea = (() => { try { return require('node:sea'); } catch (e) { return null; } })();
// Where runtime resource files live. Normally alongside the script; in a packaged .exe they're bundled
// as SEA assets (not real files), so extract them once to a temp dir — PowerShell -File and the local
// file server both need real paths on disk.
let RESDIR = __dirname;   // host.html, host.js, input-win.ps1, launch-medium.ps1
let PKGROOT = ROOT;       // peerjs.min.js
if (PKG && sea) {
    try {
        const dst = path.join(os.tmpdir(), 'aerosync-res');
        fs.mkdirSync(dst, { recursive: true });
        for (const f of ['input-win.ps1', 'launch-medium.ps1', 'overlay-win.ps1', 'host.html', 'host.js', 'peerjs.min.js']) {
            try { fs.writeFileSync(path.join(dst, f), Buffer.from(sea.getAsset(f))); } catch (e) {}
        }
        RESDIR = dst; PKGROOT = dst;
    } catch (e) {}
}
// AeroSync's own Oracle relay is the default (works across networks out of the box); public PeerJS is a fallback.
const RELAY_HOST = 'peer.129-225-96-66.sslip.io';
const DEFAULT_ICE = [
    { urls: ['turns:turn.129-225-96-66.sslip.io:443?transport=tcp', 'turn:129.225.96.66:3478?transport=tcp', 'turn:129.225.96.66:3478'], username: 'aerosync', credential: 'ofvS1XgCx1dSon4GsXAN' },
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] },
];
const DEFAULT_SIGNALING = { host: RELAY_HOST, port: 443, path: '/', secure: true };

// ---------- helpers ----------
function token(n, alphabet) {
    const b = crypto.randomBytes(n);
    return Array.from(b, x => alphabet[x % alphabet.length]).join('');
}
function newId() { return 'as-' + token(10, 'abcdefghjkmnpqrstuvwxyz23456789'); }
function newKey() { return token(10, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'); }
// 9-digit AeroSync session ID (never leading 0), shown on the host and typed by a viewer to connect.
function newSessionId() { let s = String(1 + crypto.randomBytes(1)[0] % 9); for (let i = 1; i < 9; i++) s += crypto.randomBytes(1)[0] % 10; return s; }
// Manager connect-password: salted scrypt, so the plain password is never stored or sent over the wire.
function hashPassword(pw, salt) { salt = salt || crypto.randomBytes(16).toString('hex'); return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') }; }
function verifyPassword(pw, salt, hash) {
    if (!salt || !hash) return false;
    try { const a = crypto.scryptSync(String(pw), salt, 32); const b = Buffer.from(hash, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); }
    catch (e) { return false; }
}
// A temporary guest name connects on its own (no password) until it expires. Returns the active list, pruning the stale.
function activeTempUsers(cfg) { const now = Date.now(); return (Array.isArray(cfg.tempUsers) ? cfg.tempUsers : []).filter(t => t && t.name && (!t.exp || t.exp > now)); }
// Friendly username/email -> stable peer id (same transform the web client uses).
function aeroId(raw) {
    raw = (raw || '').trim().toLowerCase();
    if (/^(as|u)-[a-z0-9-]+$/.test(raw)) return raw;
    const slug = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return slug ? 'u-' + slug : '';
}

// A username maps to a group slug; each machine gets its own peer id within that group,
// so one user can have many systems and clients can list/pick among them.
function userSlug(cfg) { const a = aeroId(cfg.username || ''); return a.indexOf('u-') === 0 ? a.slice(2) : ''; }
// Every username this device should appear under (primary + extras), as roster slugs.
function allUserSlugs(cfg) {
    const names = (Array.isArray(cfg.usernames) && cfg.usernames.length) ? cfg.usernames : (cfg.username ? [cfg.username] : []);
    const slugs = [];
    const add = n => { const a = aeroId(n); const s = a.indexOf('u-') === 0 ? a.slice(2) : ''; if (s && slugs.indexOf(s) < 0) slugs.push(s); };
    for (const n of names) add(n);
    if (PKG) {   // exe edition: make the 9-digit session ID and any active temp names connectable via the roster
        if (cfg.sessionId) add(String(cfg.sessionId));
        for (const t of activeTempUsers(cfg)) add(t.name);
    }
    return slugs;
}
// Enforced host-side on the authed channel: a correct manager password, OR a still-valid temp name, admits a viewer.
function checkAccess(cfg, access) {
    if (!(PKG && cfg.access && cfg.access.hash)) return { ok: true };   // not gated (npm edition, or no password set yet)
    access = access || {};
    if (access.password != null && verifyPassword(access.password, cfg.access.salt, cfg.access.hash)) return { ok: true };
    if (access.tempUser) { const want = aeroId(access.tempUser); if (activeTempUsers(cfg).some(t => aeroId(t.name) === want)) return { ok: true }; }
    return { ok: false, reason: 'access' };
}
function devTag(cfg) { return (cfg.uid || '').replace(/-/g, '').slice(0, 8); }
function deviceId(cfg) {
    const slug = userSlug(cfg), tag = devTag(cfg);
    return (slug && tag) ? `u-${slug}-${tag}` : cfg.id;
}

// ---- roster presence: let a client list this user's systems and see which are online ----
function rosterHost(cfg) { const s = parseSignaling(cfg.signaling) || DEFAULT_SIGNALING; return s.host; }
function rosterPost(cfg, path_, extra, cb) {
    const slugs = allUserSlugs(cfg);
    if (!slugs.length) { if (cb) cb(); return; }
    try {
        const data = JSON.stringify(Object.assign({ user: slugs[0], users: slugs, id: deviceId(cfg), uid: cfg.uid, name: cfg.name }, extra || {}));
        const req = https.request({ host: rosterHost(cfg), port: 443, path: '/roster' + path_, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, timeout: 8000 },
            r => { r.resume(); r.on('end', () => cb && cb()); });
        req.on('error', () => cb && cb());
        req.on('timeout', () => { req.destroy(); });
        req.write(data); req.end();
    } catch (e) { if (cb) cb(); }
}
let rosterTimer = null;
function startRoster(cfg) {
    if (!allUserSlugs(cfg).length) return;
    rosterPost(cfg, '/reg');
    // Re-read config each beat so `add-user`/`remove-user` take effect live (within ~20s, no restart).
    rosterTimer = setInterval(() => rosterPost(loadConfig() || cfg, '/reg'), 20000);
    if (rosterTimer.unref) rosterTimer.unref();
}

// ---- auto-update: keep the host current from npm, with no interaction ----
function semverGt(a, b) {
    const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false; }
    return false;
}
function npmCmd() { return process.platform === 'win32' ? 'npm.cmd' : 'npm'; }
function relaunch() {
    try { fs.unlinkSync(PIDFILE); } catch (e) {}
    try { spawn(process.execPath, selfArgs('start'), { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) {}
    setTimeout(() => process.exit(0), 500);
}
// .exe builds (no Node/npm on the machine) update by swapping the running exe for a fresh
// download from the GitHub Release, instead of "npm install -g". Windows allows renaming a
// program's own exe file while it's running, so: download new.exe -> rename current exe to
// .old -> move new.exe into its place -> relaunch. The .old is cleaned up on the next start.
function exeUpdateUrl(cb) {
    const req = https.get({ host: 'api.github.com', path: `/repos/${GH_REPO}/releases/latest`,
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'aerosync-host' }, timeout: 10000 }, r => {
        let d = ''; r.on('data', c => d += c);
        r.on('end', () => {
            try {
                const rel = JSON.parse(d);
                const latest = String(rel.tag_name || '').replace(/^v/, '');
                const asset = (rel.assets || []).find(a => a.name === 'aerosync-host.exe');
                cb(null, latest, asset && asset.browser_download_url);
            } catch (e) { cb(e); }
        });
    });
    req.on('error', cb); req.on('timeout', () => { req.destroy(); cb(new Error('timeout')); });
}
function downloadTo(url, dest, cb, redirects = 5) {
    https.get(url, { headers: { 'User-Agent': 'aerosync-host' } }, r => {
        if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location && redirects > 0) {
            r.resume(); return downloadTo(r.headers.location, dest, cb, redirects - 1);
        }
        if (r.statusCode !== 200) { r.resume(); return cb(new Error('HTTP ' + r.statusCode)); }
        const out = fs.createWriteStream(dest);
        r.pipe(out);
        out.on('finish', () => out.close(() => cb(null)));
        out.on('error', cb);
    }).on('error', cb);
}
function applyExeUpdate(downloadUrl, latest) {
    const cur = process.execPath;
    const tmp = cur + '.new';
    const old = cur + '.old';
    downloadTo(downloadUrl, tmp, (err) => {
        if (err) { log('auto-update download failed: ' + err.message); return; }
        try {
            try { fs.unlinkSync(old); } catch (e) {}
            fs.renameSync(cur, old);     // frees up `cur` while this process keeps running from it
            fs.renameSync(tmp, cur);
            log('auto-update installed ' + latest + ', restarting');
            relaunch();
        } catch (e) {
            log('auto-update swap failed: ' + e.message);
            try { fs.unlinkSync(tmp); } catch (e2) {}
        }
    });
}
function checkUpdate(cfg) {
    if (cfg && (cfg.autoUpdate === false || cfg.autoUpdate === 'false')) return;
    if (PKG) {
        exeUpdateUrl((err, latest, url) => {
            if (err || !latest) return;
            if (semverGt(latest, VERSION) && url) {
                log('auto-update: ' + VERSION + ' -> ' + latest + ', downloading...');
                applyExeUpdate(url, latest);
            }
        });
        return;
    }
    try {
        const req = https.get({ host: 'registry.npmjs.org', path: '/aerosync-host/latest', headers: { Accept: 'application/json' }, timeout: 10000 }, r => {
            let d = ''; r.on('data', c => d += c);
            r.on('end', () => {
                try {
                    const latest = JSON.parse(d).version;
                    if (latest && semverGt(latest, VERSION)) {
                        log('auto-update: ' + VERSION + ' -> ' + latest + ', installing...');
                        const res = spawnSync(npmCmd(), ['install', '-g', 'aerosync-host@' + latest], { stdio: 'ignore', timeout: 180000, shell: process.platform === 'win32' });
                        // Restart only if this copy really changed; npm may install to another folder, and that would loop forever.
                        let now = ''; try { now = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version; } catch (e) {}
                        if (res.status === 0 && now !== latest) log('auto-update: npm installed ' + latest + ' somewhere else; this copy is still ' + VERSION);
                        else if (res.status === 0) { log('auto-update installed ' + latest + ', restarting'); relaunch(); }
                        else log('auto-update failed (will retry later)');
                    }
                } catch (e) {}
            });
        });
        req.on('error', () => {}); req.on('timeout', () => req.destroy());
    } catch (e) {}
}
let authPubKey = null;
function fetchAuthPubKey() {
    try {
        const base = process.env.AEROSYNC_AUTH_BASE || ('https://' + RELAY_HOST + '/auth');
        const mod = base.startsWith('http://') ? require('http') : https;
        const req = mod.get(base + '/pubkey', { timeout: 10000 }, r => {
            let d = ''; r.on('data', c => d += c);
            r.on('end', () => { try { const k = JSON.parse(d).key; if (k) authPubKey = k; } catch (e) {} });
        });
        req.on('error', () => {}); req.on('timeout', () => req.destroy());
    } catch (e) {}
}
function startAutoUpdate(cfg) {
    checkUpdate(cfg);
    const t = setInterval(() => checkUpdate(loadConfig() || cfg), 6 * 3600 * 1000);
    if (t.unref) t.unref();
}
function forceUpdate() {
    if (PKG) {
        console.log('Checking for an update...');
        exeUpdateUrl((err, latest, url) => {
            if (err) { console.log('Could not check for an update: ' + err.message); return; }
            if (!latest || !url) { console.log('No release available to update from.'); return; }
            if (!semverGt(latest, VERSION)) { console.log('Already on the latest version (' + VERSION + ').'); return; }
            console.log('Updating to ' + latest + '...');
            applyExeUpdate(url, latest);
        });
        return;
    }
    console.log('Updating aerosync-host to the latest version...');
    const res = spawnSync(npmCmd(), ['install', '-g', 'aerosync-host@latest'], { stdio: 'inherit', shell: process.platform === 'win32' });
    console.log(res.status === 0 ? 'Updated. Run "aerosync-host restart" to apply.' : 'Update failed.');
}

function loadConfig() {
    try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) { return null; }
}
function saveConfig(c) {
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2));
    try { fs.chmodSync(CONFIG, 0o600); } catch (e) {}
}
function ensureConfig(opts) {
    let c = loadConfig();
    if (!c) {
        const uname = (opts.user || '').trim();
        c = { uid: crypto.randomUUID(), id: aeroId(uname) || newId(), username: uname, usernames: uname ? [uname] : [], key: '',
              name: (opts.name || uname || os.hostname()).slice(0, 40),
              turn: '', signaling: '', forceRelay: false,
              allowControl: true, fps: 15, port: DEFAULT_PORT, captureSource: 'Entire screen', browser: '' };
        if (PKG) c.sessionId = newSessionId();   // exe edition: stable numeric ID viewers type to connect
        saveConfig(c);
        c.__new = true;
    } else {
        let changed = false;
        if (c.key) { c.key = ''; changed = true; }  // Access Keys removed: username alone connects (optional: approveDevices)
        if (!c.uid) { c.uid = crypto.randomUUID(); changed = true; }                 // stable support UID (older installs)
        if (!Array.isArray(c.usernames)) { c.usernames = c.username ? [c.username] : []; changed = true; } // multi-username list
        if (PKG && !c.sessionId) { c.sessionId = newSessionId(); changed = true; }   // exe edition gained a session ID
        if (changed) saveConfig(c);
    }
    return c;
}

function parseIceUrl(raw) {
    raw = (raw || '').trim();
    const m = raw.match(/^(stuns?|turns?):(?:([^:@\/]+):([^@\/]+)@)?(.+)$/i);
    if (!m) return null;
    const s = { urls: `${m[1].toLowerCase()}:${m[4]}` };
    if (m[2]) { s.username = decodeURIComponent(m[2]); s.credential = decodeURIComponent(m[3]); }
    return s;
}
function parseIceServers(raw) {
    raw = (raw || '').trim();
    if (!raw) return [];
    if (raw[0] === '[' || raw[0] === '{') {
        try { let j = JSON.parse(raw); if (j && !Array.isArray(j)) j = j.iceServers || [j]; return j.filter(x => x && x.urls); }
        catch (e) { return []; }
    }
    return raw.split(/[\s,]+/).map(parseIceUrl).filter(Boolean);
}
function parseSignaling(raw) {
    raw = (raw || '').trim();
    if (!raw) return null;
    const m = raw.match(/^(?:(wss?|https?):\/\/)?([^:\/]+)(?::(\d+))?(\/.*)?$/i);
    if (!m) return null;
    const secure = !m[1] || /^(wss|https)$/i.test(m[1]);
    return { host: m[2], port: m[3] ? parseInt(m[3], 10) : (secure ? 443 : 80), path: m[4] || '/', secure };
}

let logReady = false;
function log(msg) {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(line);
    try {
        if (!logReady) {
            fs.mkdirSync(HOME, { recursive: true });
            try { if (fs.statSync(LOGFILE).size > 2e6) fs.renameSync(LOGFILE, LOGFILE + '.old'); } catch (e) {}
            logReady = true;
        }
        fs.appendFileSync(LOGFILE, line + '\n'); // written at once, so the reason for an exit is never lost
    } catch (e) {}
}

function findBrowser(cfg) {
    if (cfg.browser && fs.existsSync(cfg.browser)) return cfg.browser;
    const cands = [];
    if (process.platform === 'win32') {
        const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
        for (const base of pf) {
            cands.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
            cands.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
        }
    } else if (process.platform === 'darwin') {
        cands.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    } else {
        for (const b of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
            const r = spawnSync('which', [b]); if (r.status === 0) cands.push(r.stdout.toString().trim());
        }
    }
    return cands.find(p => p && fs.existsSync(p)) || null;
}

function printInfo(c) {
    console.log('');
    console.log('  AeroSync host  ' + c.name);
    console.log('  Device UID  : ' + c.uid + '   (stable id for support)');
    const unames = (Array.isArray(c.usernames) && c.usernames.length) ? c.usernames : (c.username ? [c.username] : []);
    if (unames.length) console.log('  Username(s) : ' + unames.join(', ') + '   <- others type any of these, then pick this system');
    console.log('  Device ID   : ' + deviceId(c) + (c.username ? '   (this machine)' : ''));
    if (PKG && c.sessionId) {
        console.log('  Session ID  : ' + c.sessionId + '   <- viewers type this, then the password');
        console.log('  Password    : ' + (c.access && c.access.hash ? 'set (required to connect)' : 'NOT set  ->  aerosync-host set-password'));
        const tmp = activeTempUsers(c);
        if (tmp.length) console.log('  Temp names  : ' + tmp.map(t => t.name).join(', ') + '   (password-free, time-limited)');
    }
    console.log('  Connect from: ' + WEB_CLIENT + '  (Client -> type ' + (c.username ? 'the username, then choose a system' : 'the ID') + ')');
    console.log('  TURN        : ' + (c.turn ? 'configured' : 'default relay (works across networks)'));
    console.log('');
}

// ---------- input helper ----------
function startInput(cfg, onEvent) {
    if (process.platform !== 'win32') { log('remote control: input injection is Windows-only for now; screen view still works'); return null; }
    let child = null, ready = false, dead = false;
    const run = () => {
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(RESDIR, 'input-win.ps1')],
            { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: Object.assign({}, process.env, { AEROSYNC_LOCAL_PRIORITY: cfg.localPriority === false ? 'off' : 'on' }) });
        child.stdin.on('error', () => {}); // helper went away; 'exit' restarts it
        child.stdout.on('data', d => {
            const s = String(d);
            if (s.includes('ready')) { ready = true; log('remote control ready'); }
            if (s.includes('local-active')) onEvent('local-active');
        });
        child.stderr.on('data', d => log('input: ' + String(d).trim()));
        child.on('exit', code => { ready = false; if (!dead) { log('input helper exited (' + code + '), restarting'); setTimeout(run, 2000); } });
    };
    run();
    return {
        send(msg) { if (ready && child && child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n'); },
        stop() { dead = true; try { child.kill(); } catch (e) {} }
    };
}

// ---------- device approval ----------
// Off by default. Turn on with: aerosync-host config approveDevices on
// Each connecting browser owns a private key; its fingerprint must be approved once on this PC.
const DEVICES = path.join(HOME, 'devices.json');
const APPROVE_MS = 120000;
function loadDevices() {
    let d; try { d = JSON.parse(fs.readFileSync(DEVICES, 'utf8')); } catch (e) {}
    d = d || {};
    return { approved: Array.isArray(d.approved) ? d.approved : [], pending: Array.isArray(d.pending) ? d.pending : [] };
}
function saveDevices(d) {
    fs.mkdirSync(HOME, { recursive: true });
    const tmp = DEVICES + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, DEVICES);
}
const isApproved = fp => loadDevices().approved.some(d => d.fp === fp);
function cleanName(s) { return String(s || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 40) || 'Unknown device'; }
function approveDevice(fp, name) {
    const d = loadDevices();
    d.pending = d.pending.filter(p => p.fp !== fp);
    if (!d.approved.some(a => a.fp === fp)) d.approved.push({ fp, name, added: new Date().toISOString() });
    saveDevices(d);
}
function dropPending(fp) { const d = loadDevices(); d.pending = d.pending.filter(p => p.fp !== fp); saveDevices(d); }

// Windows notification-style prompt, bottom right. It never takes keyboard focus, so typing cannot approve by accident.
// The device name is untrusted, so it goes in through the environment, never into the script text.
const PROMPT_PS = `
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System; using System.Drawing; using System.Runtime.InteropServices; using System.Windows.Forms;
public class AeroToast : Form {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int n);
  int code = 11;
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000088; return p; } }
  Control Add(Control c, string t, int x, int y, int w, int h, float k, Font f, Color fg) {
    c.Text = t; c.SetBounds((int)(x*k), (int)(y*k), (int)(w*k), (int)(h*k)); c.Font = f; c.ForeColor = fg; Controls.Add(c); return c;
  }
  Button Btn(string t, int x, float k, Font f, Color bg, Color fg, int result) {
    var b = new Button(); Add(b, t, x, 112, 164, 34, k, f, fg);
    b.BackColor = bg; b.FlatStyle = FlatStyle.Flat; b.FlatAppearance.BorderSize = 0; b.TabStop = false;
    b.Click += delegate { code = result; Close(); }; return b;
  }
  public static int Ask(string device, int ms) {
    SetProcessDPIAware(); Application.EnableVisualStyles();
    var f = new AeroToast(); float k; using (var g = Graphics.FromHwnd(IntPtr.Zero)) k = g.DpiX / 96f;
    f.Text = "AeroSync"; f.AutoScaleMode = AutoScaleMode.None; f.FormBorderStyle = FormBorderStyle.None; f.ShowInTaskbar = false;
    f.BackColor = Color.FromArgb(32, 32, 32); f.StartPosition = FormStartPosition.Manual; f.ClientSize = new Size((int)(368*k), (int)(162*k));
    var area = Screen.PrimaryScreen.WorkingArea; f.Location = new Point(area.Right - f.Width - (int)(12*k), area.Bottom - f.Height - (int)(12*k));
    var small = new Font("Segoe UI", 9f); var bold = new Font("Segoe UI Semibold", 10.5f); var grey = Color.FromArgb(200, 200, 200);
    f.Add(new Label(), "AeroSync", 16, 12, 336, 20, k, small, grey);
    f.Add(new Label { UseMnemonic = false, AutoEllipsis = true }, device + " wants to connect", 16, 36, 336, 24, k, bold, Color.White);
    f.Add(new Label(), "It will be able to see and control this PC. You only need to approve it once.", 16, 62, 336, 42, k, small, grey);
    f.Btn("Approve", 16, k, small, Color.FromArgb(0, 103, 192), Color.White, 10);
    f.Btn("Deny", 188, k, small, Color.FromArgb(62, 62, 62), Color.White, 11);
    f.HandleCreated += delegate { int v = 2; try { DwmSetWindowAttribute(f.Handle, 33, ref v, 4); } catch (Exception) {} };
    f.Shown += delegate { ShowWindow(f.Handle, 4); f.TopMost = true; };
    var t = new Timer { Interval = ms }; t.Tick += delegate { f.code = 12; f.Close(); }; t.Start();
    Application.Run(f); return f.code;
  }
}
'@
exit [AeroToast]::Ask($env:AEROSYNC_DEVICE, ${APPROVE_MS})
`;
function showPrompt(name, cb) {
    if (process.platform !== 'win32') return null; // elsewhere: aerosync-host approve
    // windowsHide would also hide the dialog itself, so hide only the console via -WindowStyle.
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
        '-EncodedCommand', Buffer.from(PROMPT_PS, 'utf16le').toString('base64')],
        { stdio: 'ignore', env: Object.assign({}, process.env, { AEROSYNC_DEVICE: name }) });
    child.on('error', e => log('approval prompt failed: ' + e.message));
    child.on('exit', c => { if (c === 10) cb('allow'); else if (c === 11) cb('denied'); else if (c !== 12 && c !== null) log('approval prompt closed (' + c + '); use: aerosync-host approve'); });
    return child;
}

// One request at a time; repeated refusals pause new prompts so a stranger cannot spam the screen.
let request = null, refusals = 0, quietUntil = 0;
function requestApproval(fp, rawName, reply) {
    if (isApproved(fp)) return reply({ ok: true });
    const name = cleanName(rawName);
    if (request && request.fp === fp) { request.replies.push(reply); return reply({ pending: true }); }
    if (request || Date.now() < quietUntil) { log('ignored a request from an unapproved device (' + name + ')'); return reply({ ok: false, reason: 'busy' }); }
    const r = request = { fp, replies: [reply] };
    const finish = result => {
        if (request !== r) return;
        request = null;
        clearInterval(r.poll); clearTimeout(r.timer);
        if (r.child) { try { r.child.kill(); } catch (e) {} }
        if (result === 'allow') { approveDevice(fp, name); refusals = 0; log('device approved: ' + name); }
        else {
            dropPending(fp);
            quietUntil = Date.now() + (++refusals >= 3 ? 600000 : 10000);
            log('device not approved (' + result + '): ' + name);
        }
        r.replies.forEach(x => x(result === 'allow' ? { ok: true } : { ok: false, reason: result }));
    };
    const d = loadDevices();
    d.pending = [{ fp, name, at: new Date().toISOString() }];
    saveDevices(d);
    log('new device wants to connect: ' + name + ' | click Approve, or run: aerosync-host approve');
    reply({ pending: true });
    r.child = showPrompt(name, finish);
    r.poll = setInterval(() => { if (isApproved(fp)) finish('allow'); }, 1000); // approved from the command line
    r.timer = setTimeout(() => finish('timeout'), APPROVE_MS);
}

function listDevices() {
    const d = loadDevices();
    if (!d.approved.length) console.log('No approved devices yet. Connect from a device and click Approve on this PC.');
    d.approved.forEach((a, i) => console.log(`  ${i + 1}. ${a.name}   added ${String(a.added).slice(0, 16).replace('T', ' ')} UTC`));
    d.pending.filter(p => Date.now() - Date.parse(p.at) < APPROVE_MS).forEach(p => console.log(`  waiting: ${p.name}   (allow it: aerosync-host approve)`));
}
function approveWaiting() { // only one request can wait at a time
    const p = loadDevices().pending.find(x => Date.now() - Date.parse(x.at) < APPROVE_MS);
    if (!p) { console.log('No device is waiting. Try connecting again, then: aerosync-host approve'); process.exitCode = 1; return; }
    approveDevice(p.fp, p.name);
    console.log('Approved: ' + p.name);
}
function forgetDevice(which) {
    const d = loadDevices();
    if (which === 'all') { d.approved = []; saveDevices(d); console.log('All devices removed. Each one needs approval again.'); return; }
    const i = /^\d+$/.test(which || '') ? parseInt(which, 10) - 1 : -1;
    if (!d.approved[i]) { console.log('Usage: aerosync-host forget <number from "aerosync-host devices" | all>'); process.exitCode = 1; return; }
    const [gone] = d.approved.splice(i, 1);
    saveDevices(d);
    console.log('Removed: ' + gone.name + '. It is disconnected within a few seconds.');
}

// ---------- main host ----------
// AeroSync's own processes on this PC (Windows): hosts, and capture browsers using our private profile.
// Returns null if they can't be listed.
function ownProcesses() {
    if (process.platform !== 'win32') return null;
    const PROFILE_RE = new RegExp('[\\\\/]' + EDITION_DIR.replace(/\./g, '\\.') + '[\\\\/]browser-profile', 'i');  // only this edition's capture profile
    const HOST_RE = PKG ? /aerosync-host\.exe"?(\s+start\b.*|\s+--.*)?\s*$/i : /aerosync-host\.js"?(\s+start\b.*|\s+--.*)?\s*$/i;  // only this edition's host
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='node.exe' or Name='aerosync-host.exe' or Name='msedge.exe' or Name='chrome.exe'\" | " +
        "Where-Object { $_.CommandLine } | ForEach-Object { [string]$_.ProcessId + '|' + $_.CreationDate.ToFileTimeUtc() + '|' + $_.Name + '|' + $_.CommandLine }";
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    if (r.status !== 0) return null;
    const hosts = [], browsers = [];
    for (const line of String(r.stdout).split(/\r?\n/)) {
        const m = line.match(/^(\d+)\|(\d+)\|([^|]+)\|(.*)$/);
        if (!m) continue;
        const p = { pid: +m[1], born: BigInt(m[2]) }, name = m[3].toLowerCase(), cmd = m[4];
        if (name === 'msedge.exe' || name === 'chrome.exe') { if (PROFILE_RE.test(cmd) && !/--type=/.test(cmd)) browsers.push(p); }
        // Only running hosts of THIS edition ("start", or no command), not short-lived ones like "status".
        else if (HOST_RE.test(cmd)) hosts.push(p);
    }
    return { hosts, browsers };
}
const killTree = pid => spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
// Close AeroSync copies left over from a crash or an update. Of two hosts starting together, the newer one stays.
function killLeftovers({ browsersOnly = false, keep = 0 } = {}) {
    const own = ownProcesses();
    if (!own) return 0;
    const me = own.hosts.find(h => h.pid === process.pid);
    const old = browsersOnly ? [] : own.hosts.filter(h => h.pid !== process.pid && h.pid !== keep && (!me || h.born < me.born));
    old.concat(own.browsers).forEach(p => killTree(p.pid));
    if (old.length + own.browsers.length) log(`closed leftover AeroSync processes (${old.length} host, ${own.browsers.length} browser)`);
    return old.length;
}
function livePid() {
    let pid; try { pid = parseInt(fs.readFileSync(PIDFILE, 'utf8'), 10); } catch (e) { return 0; }
    if (!pid) return 0;
    let exists = false;
    try { process.kill(pid, 0); exists = true; } catch (e) { exists = e.code === 'EPERM'; } // EPERM = it exists but is higher-privilege than us
    if (!exists) return 0;
    // Confirm it's really our host, not a recycled pid. Normal host: its command line matches. Elevated host:
    // a normal shell can't read that command line, so fall back to a fresh heartbeat file.
    const own = ownProcesses();
    if (own && own.hosts.some(h => h.pid === pid)) return pid;
    let fresh = false; try { fresh = Date.now() - parseInt(fs.readFileSync(HEARTBEAT, 'utf8'), 10) < 30000; } catch (e) {}
    if (fresh) return pid;
    return own ? 0 : pid; // WMI worked and nothing matched -> stale; WMI failed -> trust the pid
}

function start(opts) {
    if (PKG) { try { fs.unlinkSync(process.execPath + '.old'); } catch (e) {} } // leftover from a previous self-update
    const cfg = ensureConfig(opts);
    // Single-instance guard: one host per machine, so a system can't register itself twice.
    const live = livePid();
    if (live && live !== process.pid) {
        console.log(`AeroSync host already running (pid ${live}) on this machine - one host per system. Run "aerosync-host stop" to replace it.`);
        return;
    }
    killLeftovers();
    if (opts.show !== undefined) cfg.show = opts.show;
    printInfo(cfg);
    fs.writeFileSync(PIDFILE, String(process.pid));
    const touch = () => { try { fs.writeFileSync(HEARTBEAT, String(Date.now())); } catch (e) {} };
    touch();
    const heartbeat = setInterval(touch, 10000); if (heartbeat.unref) heartbeat.unref();
    log(`device uid ${cfg.uid} | id ${deviceId(cfg)}${cfg.username ? ' | user ' + cfg.username : ''}`);
    startRoster(cfg);
    startAutoUpdate(cfg);
    if (cfg.requireLogin) { fetchAuthPubKey(); const pk = setInterval(fetchAuthPubKey, 3600000); if (pk.unref) pk.unref(); }

    const pageToken = crypto.randomBytes(16).toString('hex');
    const port = opts.port || cfg.port || DEFAULT_PORT;
    const origin = `http://127.0.0.1:${port}`;
    const files = {
        '/': ['host.html', 'text/html'], '/host.js': ['host.js', 'application/javascript'],
    };
    let lastBridge = 0, browser = null, stopping = false;
    const input = cfg.allowControl === false ? null : startInput(cfg, ev => {
        if (ev === 'local-active') wss.clients.forEach(c => { if (c.readyState === 1) c.send(JSON.stringify({ kind: 'control-paused' })); });
    });

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, origin);
        const okToken = u.searchParams.get('t') === pageToken;
        if (u.pathname === '/peerjs.min.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            return fs.createReadStream(path.join(PKGROOT, 'peerjs.min.js')).pipe(res);
        }
        if (files[u.pathname]) {
            res.writeHead(200, { 'Content-Type': files[u.pathname][1], 'Cache-Control': 'no-store' });
            return fs.createReadStream(path.join(RESDIR, files[u.pathname][0])).pipe(res);
        }
        if (u.pathname === '/config.json' && okToken) {
            const sigs = [parseSignaling(cfg.signaling), DEFAULT_SIGNALING].filter(Boolean);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify({ id: deviceId(cfg), key: '', fps: cfg.fps, allowControl: cfg.allowControl !== false, approveDevices: cfg.approveDevices === true,
                requireAccess: PKG && !!(cfg.access && cfg.access.hash),   // exe edition: viewer must send a password or temp name (validated host-side)
                forceRelay: !!cfg.forceRelay, requireLogin: cfg.requireLogin === true, authPubKey,
                allowAdminRequests: cfg.allowAdminRequests !== false && process.platform === 'win32',
                allowRemoteCommands: cfg.allowRemoteCommands !== false,
                signaling: sigs, iceServers: parseIceServers(cfg.turn).concat(DEFAULT_ICE) }));
        }
        res.writeHead(404); res.end();
    });

    // Local bridge: only our own page (same origin + per-run token) may talk to the host process.
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, sock, head) => {
        const u = new URL(req.url, origin);
        if (u.pathname !== '/bridge' || u.searchParams.get('t') !== pageToken || req.headers.origin !== origin) { sock.destroy(); return; }
        wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws));
    });
    wss.on('connection', ws => {
        lastBridge = Date.now();
        ws.on('message', raw => {
            lastBridge = Date.now();
            let m; try { m = JSON.parse(raw); } catch (e) { return; }
            if (m.kind === 'input') {
                if (process.env.AEROSYNC_DEBUG) log('input ' + m.type + ' ' + JSON.stringify(m.action));
                if (input) input.send({ type: m.type, action: m.action });
            }
            else if (m.kind === 'log') log('host: ' + m.msg);
            else if (m.kind === 'auth-check' && /^[0-9a-f]{64}$/.test(m.fp))
                requestApproval(m.fp, m.name, r => { if (ws.readyState === 1) ws.send(JSON.stringify(Object.assign({ kind: 'auth-result', rid: m.rid }, r))); });
            else if (m.kind === 'access-check') {
                // Validate the viewer's connect credential (manager password or temp name) against the current config.
                const r = checkAccess(loadConfig() || cfg, m.access);
                if (!r.ok) log('refused a connection: wrong password / no valid temporary access');
                if (ws.readyState === 1) ws.send(JSON.stringify({ kind: 'access-result', rid: m.rid, ok: r.ok, reason: r.reason }));
            }
            else if (m.kind === 'status' && m.state === 'capture-failed')
                log('hint: screen capture blocked. Try: aerosync-host config captureSource "Screen 1"  (multi-monitor) or run with --show');
            else if (m.kind === 'command' && m.action === 'lock') {
                // Win+L equivalent. No elevation needed - any logged-in user can lock their own session.
                log('host: locking workstation (remote request)');
                if (process.platform === 'win32') { try { spawnSync('rundll32.exe', ['user32.dll,LockWorkStation'], { stdio: 'ignore' }); } catch (e) {} }
                else if (process.platform === 'darwin') { try { spawnSync('pmset', ['displaysleepnow'], { stdio: 'ignore' }); } catch (e) {} }
                else log('lock not supported on this OS yet');
            }
            else if (m.kind === 'command' && m.action === 'request-admin') {
                // Elevation BROKER: a connected operator asks for admin. The host grants it LOCALLY —
                // via the host's own Windows UAC consent (or, if already elevated, immediately). The
                // admin password is entered at the host and never crosses the connection. Every request
                // is logged. A host can refuse with: aerosync-host config allowAdminRequests off.
                handleAdminRequest(ws);
            }
            else if (m.kind === 'command' && m.action === 'run-command') {
                // Remote command: run it on the host and return the output. It runs at the host's
                // integrity level, so if the host is elevated (setup default / elevate) it runs as
                // administrator with NO UAC prompt — an already-elevated process doesn't re-prompt.
                // Gated by allowRemoteCommands and logged inside handleRunCommand.
                handleRunCommand(ws, m.cmd, m.rid, m.vrid, m.mode);
            }
            else if (m.kind === 'session') {
                // The capture page tells us when an authenticated viewer is (or is no longer) connected.
                keepAwake(!!m.active);
            }
            else if (m.kind === 'clipboard') {
                handleClipboard(ws, m);
            }
            else if (m.kind === 'file') {
                handleFile(ws, m);
            }
            else if (m.kind === 'annot') {
                handleAnnot(m);
            }
            else if (m.kind === 'devices') {
                if (m.op === 'set-display') {
                    // Switch which monitor is captured: update the source and relaunch the capture browser.
                    const src = String(m.path || 'Entire screen').slice(0, 40);
                    cfg.captureSource = src; try { const c = loadConfig() || cfg; c.captureSource = src; saveConfig(c); } catch (e) {}
                    log('switching capture source to ' + src);
                    try { if (browser) browser.kill(); } catch (e) {}   // onGone relaunches with the new source
                    if (ws.readyState === 1) ws.send(JSON.stringify({ kind: 'devices-result', rid: m.rid, vrid: m.vrid, op: 'set-display', ok: true, items: [], msg: 'Switching to ' + src + '…', cur: src }));
                } else handleDevices(ws, m);
            }
        });
        const ping = setInterval(() => { try { ws.ping(); lastBridge = Date.now(); } catch (e) {} }, 15000);
        // Keep the page's view of approved devices fresh, so "forget" disconnects a live session.
        const sync = setInterval(() => { try { ws.send(JSON.stringify({ kind: 'approved-list', fps: loadDevices().approved.map(d => d.fp) })); } catch (e) {} }, 3000);
        ws.on('close', () => { clearInterval(ping); clearInterval(sync); keepAwake(false); stopOverlay(); });
    });

    // Launch the capture browser DE-ELEVATED so Chromium will run (it refuses to capture while elevated).
    // Borrows the shell's token via cli/launch-medium.ps1. Returns the new browser pid, or 0 on failure.
    function launchMedium(exe, args) {
        const quote = a => /[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a;
        const cmd = '"' + exe + '" ' + args.map(quote).join(' ');
        const b64 = Buffer.from(exe + '||' + cmd, 'utf8').toString('base64');
        const launcher = path.join(RESDIR, 'launch-medium.ps1');
        const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, '-B64', b64], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
        const out = String((r.stdout || '') + (r.stderr || ''));
        const m = out.match(/PID=(\d+)/);
        if (m) return parseInt(m[1], 10);
        const e = out.match(/ERR=(\S.*)/);
        log('could not start capture browser at normal rights: ' + (e ? e[1].trim() : 'unknown'));
        return 0;
    }

    function launchBrowser() {
        if (stopping) return;
        const exe = findBrowser(cfg);
        if (!exe) { log('ERROR: Edge or Chrome not found. Install one, or: aerosync-host config browser "C:\\path\\to\\msedge.exe"'); process.exit(1); }
        const profile = path.join(HOME, isElevated() ? 'browser-profile-elevated' : 'browser-profile');
        const args = [
            `--app=${origin}/?t=${pageToken}`, `--user-data-dir=${profile}`,
            '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
            `--auto-select-desktop-capture-source=${cfg.captureSource || 'Entire screen'}`,
            '--use-fake-ui-for-media-stream', '--enable-usermedia-screen-capturing', '--allow-http-screen-capture',
            '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
            '--disable-features=CalculateNativeWinOcclusion,msEdgeWelcomePage', '--autoplay-policy=no-user-gesture-required'
        ];
        if (!cfg.show) args.push('--window-position=-32000,-32000', '--window-size=320,200');
        log(`starting capture browser: ${path.basename(exe)}`);
        const began = Date.now();
        lastBridge = Date.now();
        const onGone = () => {
            if (stopping) return;
            browser = null;
            log('capture browser exited, restarting in 3s');
            if (Date.now() - began < 10000) killLeftovers({ browsersOnly: true });
            setTimeout(launchBrowser, 3000);
        };
        if (isElevated()) {
            const pid = launchMedium(exe, args);           // normal-rights browser, tracked by pid (not a child of this process)
            if (!pid) { if (!stopping) setTimeout(launchBrowser, 3000); return; }
            browser = { pid, kill: () => { try { killTree(pid); } catch (e) {} } };
            const watch = setInterval(() => {
                if (stopping || !browser || browser.pid !== pid) { clearInterval(watch); return; }
                let alive = false; try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
                if (!alive) { clearInterval(watch); onGone(); }
            }, 3000);
            if (watch.unref) watch.unref();
            return;
        }
        browser = spawn(exe, args, { stdio: 'ignore', windowsHide: !cfg.show });
        browser.on('exit', () => onGone());
    }

    // Watchdog: if the page stops talking for 90s, restart the browser.
    setInterval(() => {
        if (browser && Date.now() - lastBridge > 90000) { log('host page not responding, restarting browser'); try { browser.kill(); } catch (e) {} }
    }, 15000);

    // Apply `set-user` live: if the primary username (and thus the device/peer id) changed in the
    // config file, sync it into memory and relaunch the capture page so it re-registers its PeerJS
    // peer under the new id. (add-user changes only extra names, not the primary id, so it won't fire.)
    let servingId = deviceId(cfg);
    const idWatch = setInterval(() => {
        if (stopping) return;
        const fresh = loadConfig(); if (!fresh) return;
        const newId = deviceId(fresh);
        if (newId !== servingId) {
            log(`primary username changed — re-registering as ${newId} (was ${servingId}); no restart needed`);
            cfg.username = fresh.username; cfg.usernames = fresh.usernames; cfg.id = fresh.id;
            servingId = newId;
            try { browser && browser.kill(); } catch (e) {}   // relaunch reloads /config and makes a new peer
        }
    }, 5000);
    if (idWatch.unref) idWatch.unref();

    let portTries = 0;
    server.on('error', e => {
        // After an auto-update the old process still holds the port for a moment, so wait for it.
        if (e.code === 'EADDRINUSE' && ++portTries <= 20) { setTimeout(() => server.listen(port, '127.0.0.1'), 500); return; }
        if (e.code === 'EADDRINUSE') log(`ERROR: port ${port} in use. Another host running? Try: aerosync-host stop   or   aerosync-host --port 47900`);
        else log('server error: ' + e.message);
        process.exit(1);
    });
    server.once('listening', () => { log(`local bridge on ${origin}`); launchBrowser(); });
    server.listen(port, '127.0.0.1');

    const shutdown = () => {
        stopping = true;
        log('stopping');
        try { browser && browser.kill(); } catch (e) {}
        input && input.stop();
        try { fs.unlinkSync(PIDFILE); } catch (e) {}
        setTimeout(() => process.exit(0), 300);
    };
    process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}

// ---------- autostart ----------
function startupFile() {
    return path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'AeroSyncHost.vbs');
}
function autostart(on) {
    if (process.platform !== 'win32') { console.log('autostart is Windows-only for now. On Linux/macOS add "aerosync-host" to your login items.'); return; }
    const f = startupFile();
    if (!on) { try { fs.unlinkSync(f); } catch (e) {} console.log('Autostart removed.'); return; }
    if (taskExists()) { console.log('This PC already starts AeroSync as administrator at sign-in (elevated mode). Leaving that in place; to change it: aerosync-host unelevate'); return; }
    const cmd = PKG ? `""${process.execPath}"" start` : `""${process.execPath}"" ""${__filename}"" start`;
    fs.writeFileSync(f, `CreateObject("WScript.Shell").Run "${cmd}", 0, False\r\n`);
    if (QUIET) return;
    console.log('Autostart on: the host starts hidden every time you sign in to Windows.');
    console.log('Start it now in the background with:  aerosync-host bg');
}
// After an interactive setup, close the terminal window the user opened. Kills only the parent
// shell PID (not its whole tree), so the detached background host keeps running; waits a few
// seconds first so the "ready" summary is readable. Win32 + real terminal only (never in scripts).
function closeTerminalSoon() {
    if (process.platform !== 'win32' || !isInteractive() || !process.ppid) return;
    try { spawn('cmd.exe', ['/c', `ping -n 6 127.0.0.1 >nul & taskkill /PID ${process.ppid} /F >nul 2>&1`], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) {}
}
function background() {
    const live = livePid();
    if (live) { console.log(`AeroSync host already running (pid ${live}). Use "aerosync-host status" or "aerosync-host stop".`); return; }
    const opts = { detached: true, stdio: 'ignore', windowsHide: true };
    if (process.platform === 'win32' && taskExists()) spawnSync('schtasks', ['/Run', '/TN', TASK_NAME], { windowsHide: true });
    else if (process.platform === 'win32' && fs.existsSync(startupFile())) spawn('wscript.exe', [startupFile()], opts).unref();
    else spawn(process.execPath, selfArgs('start'), opts).unref();
    if (!QUIET) console.log('Host started in the background. Log: ' + LOGFILE);
}
// Stop the running host and start a fresh one — one command instead of "stop" then "bg" (e.g. after update).
function restart() {
    const pid = livePid();
    if (!pid) { console.log('No host was running — starting one.'); background(); return; }
    // Elevated host (scheduled task): one admin prompt to stop, then the task relaunches it elevated.
    if (process.platform === 'win32' && !isElevated() && taskExists()) {
        console.log('This host runs as administrator; a permission prompt will appear to restart it.');
        const r = runAdminStep('stop', () => { killAllHosts(); try { fs.unlinkSync(PIDFILE); } catch (e) {} });
        if (!(r && r.startsWith('ok'))) { console.log('Could not stop the running host.'); return; }
        spawnSync('schtasks', ['/Run', '/TN', TASK_NAME], { windowsHide: true });
        console.log('Host restarted.');
        return;
    }
    // Normal host: kill it, clear its pid, then relaunch in the background.
    try { if (process.platform === 'win32') killTree(pid); else process.kill(pid, 'SIGTERM'); } catch (e) {}
    killLeftovers();
    try { const cur = parseInt(fs.readFileSync(PIDFILE, 'utf8'), 10); if (cur === pid) { fs.unlinkSync(PIDFILE); try { fs.unlinkSync(HEARTBEAT); } catch (e) {} } } catch (e) {}
    console.log('Stopped — relaunching…');
    setTimeout(() => background(), 1000);
}
function stop() {
    const pid = livePid();
    if (!pid) { const k = killLeftovers(); if (!QUIET) console.log(k ? 'Host stopped.' : 'No running host found.'); try { fs.unlinkSync(PIDFILE); } catch (e) {} return; }
    // The host runs as administrator (elevated mode): a normal shell can't kill it, so ask for admin once.
    if (process.platform === 'win32' && !isElevated() && taskExists()) {
        console.log('This host runs as administrator; a permission prompt will appear to stop it.');
        const r = runAdminStep('stop', () => { killAllHosts(); try { fs.unlinkSync(PIDFILE); } catch (e) {} });
        if (r && r.startsWith('ok')) console.log('Host stopped.');
        return;
    }
    let finished = false; // rosterPost's callback and the 3s fallback can both fire - only act once
    const done = () => {
        if (finished) return;
        finished = true;
        try {
            if (process.platform === 'win32') killTree(pid);
            else process.kill(pid, 'SIGTERM');
            console.log('Host stopped.');
        } catch (e) { console.log('Host was not running.'); }
        // Only remove the PID file if it still points at the pid we just stopped - a new
        // background() instance (e.g. from "setup") may have already written its own pid here,
        // and deleting it would wrongly make a running host look "Not running".
        try {
            const current = parseInt(fs.readFileSync(PIDFILE, 'utf8'), 10);
            if (current === pid) { fs.unlinkSync(PIDFILE); try { fs.unlinkSync(HEARTBEAT); } catch (e) {} }
        } catch (e) {}
        process.exit(0);
    };
    // Tell the roster we're going offline right away (best-effort), then kill.
    const cfg = loadConfig();
    if (cfg && allUserSlugs(cfg).length) { rosterPost(cfg, '/bye', null, done); setTimeout(done, 3000); }
    else done();
}
function status() {
    const pid = livePid();
    console.log(pid ? `Running (pid ${pid})` : 'Not running');
    if (process.platform === 'win32') console.log('Mode: ' + (taskExists() ? 'administrator (elevated autostart)' : 'standard'));
    try { const lines = fs.readFileSync(LOGFILE, 'utf8').trim().split('\n'); console.log(lines.slice(-12).join('\n')); } catch (e) {}
}

// ---------- run as admin (opt-in) ----------
// "Elevated" mode lets AeroSync control apps that are themselves running as administrator
// (a normal-rights program can't send clicks/keys into an admin window - Windows UIPI).
// It does NOT show the Windows lock screen or UAC prompts yet - those live on a separate
// "secure desktop" the capture browser cannot see; that needs the native-service rewrite.
// How it works: a scheduled task runs the host at logon with highest privileges, so after
// ONE approval at setup there are no more prompts. Reversible with: aerosync-host unelevate.
const TASK_NAME = PKG ? 'AeroSyncHostExe' : 'AeroSyncHost';
function taskVbs() { return path.join(HOME, 'AeroSyncHost-task.vbs'); }
function resultFile() { return path.join(HOME, 'elevate-result.txt'); }
let _elev = null;
function isElevated() {
    if (_elev !== null) return _elev;
    if (process.platform !== 'win32') return (_elev = false);
    try { _elev = spawnSync('net', ['session'], { windowsHide: true, stdio: 'ignore' }).status === 0; }
    catch (e) { _elev = false; }
    return _elev;
}
function taskExists() {
    if (process.platform !== 'win32') return false;
    try { return spawnSync('schtasks', ['/Query', '/TN', TASK_NAME], { windowsHide: true, stdio: 'ignore' }).status === 0; }
    catch (e) { return false; }
}
// Kill every AeroSync host + its capture browser on this PC except this process. Needs admin to
// stop an elevated host, which is why stop/unelevate self-elevate.
function killAllHosts() {
    const own = ownProcesses();
    if (!own) return;
    own.hosts.filter(h => h.pid !== process.pid).forEach(p => killTree(p.pid));
    own.browsers.forEach(p => killTree(p.pid));
}
// Relaunch this same command as administrator - triggers one Windows UAC prompt.
function relaunchAsAdmin(subcommand) {
    const inner = PKG ? `${subcommand} --do` : `""${__filename}"" ${subcommand} --do`;
    // -Verb RunAs shows the UAC prompt. (No -WindowStyle Hidden: combining it with RunAs makes
    // Start-Process fail. A brief console flash during this once-per-machine step is fine.)
    const ps = `try { Start-Process -FilePath '${process.execPath}' -ArgumentList '${inner}' -Verb RunAs -ErrorAction Stop } catch { exit 1 }`;
    // NOT windowsHide: a hidden-desktop process can't display the UAC consent dialog (it throws
    // InvalidOperationException). A visible console briefly appears while Windows shows the prompt.
    const r = spawnSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Minimized', '-Command', ps], { windowsHide: false, stdio: 'ignore' });
    return r.status === 0;
}
function writeResult(s) { try { fs.writeFileSync(resultFile(), s); } catch (e) {} }

function elevateApply() {
    try {
        // Launcher the scheduled task runs: start the host hidden, in elevated mode.
        const cmd = PKG ? `""${process.execPath}"" start --elevated`
                        : `""${process.execPath}"" ""${__filename}"" start --elevated`;
        fs.writeFileSync(taskVbs(), `CreateObject("WScript.Shell").Run "${cmd}", 0, False\r\n`);
        // Register-ScheduledTask avoids schtasks /TR quoting pain; structured args, no cmd parsing.
        const reg = [
            "$ErrorActionPreference='Stop'",
            `$a=New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '"${taskVbs()}"'`,
            "$t=New-ScheduledTaskTrigger -AtLogOn -User \"$env:USERNAME\"",
            "$p=New-ScheduledTaskPrincipal -UserId \"$env:USERDOMAIN\\$env:USERNAME\" -LogonType Interactive -RunLevel Highest",
            "$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew",
            `Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null`
        ].join('; ');
        const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', reg], { windowsHide: true, encoding: 'utf8' });
        if (r.status !== 0) throw new Error('scheduled task not created: ' + ((r.stderr || '').trim().split('\n')[0] || 'unknown'));
        try { fs.unlinkSync(startupFile()); } catch (e) {}   // drop the non-elevated autostart so it can't double-launch
        killAllHosts();                                      // stop the current (maybe non-elevated) host
        spawnSync('schtasks', ['/Run', '/TN', TASK_NAME], { windowsHide: true });  // start elevated now
        writeResult('ok');
    } catch (e) { writeResult('error: ' + e.message); }
}
function unelevateApply() {
    try {
        spawnSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { windowsHide: true });
        try { fs.unlinkSync(taskVbs()); } catch (e) {}
        killAllHosts();
        autostart(true);   // restore the normal logon autostart (prints to the elevated console, not ours)
        writeResult('ok');
    } catch (e) { writeResult('error: ' + e.message); }
}
// Elevation broker: handle a connected operator's admin request. Consent/credential stays on the host.
function handleAdminRequest(ws) {
    const cfg = loadConfig() || {};
    const reply = (ok, state, msg) => { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'admin-result', ok, state, msg })); } catch (e) {} };
    if (process.platform !== 'win32') { log('host: admin elevation requested — admin mode is Windows-only for now'); return reply(false, 'unsupported', 'Admin mode is Windows-only'); }
    if (cfg.allowAdminRequests === false) { log('host: admin elevation requested — but it is turned off on this host (config allowAdminRequests off)'); return reply(false, 'disabled', 'Admin requests are turned off on this host'); }
    if (isElevated()) { log('host: admin elevation requested — already running as administrator'); return reply(true, 'already-admin', 'Host already runs as administrator; admin apps are controllable'); }
    log('host: admin elevation requested by a connected operator — showing the local Windows permission prompt (password stays on this PC)');
    try {
        // Fire the elevate flow DETACHED. Windows shows its UAC consent ON THE HOST; the local person
        // approves there. Nothing admin crosses the wire. On approval the host restarts elevated.
        const args = PKG ? ['elevate'] : [__filename, 'elevate'];
        const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
        reply(true, 'prompting', 'A Windows permission prompt is showing on the host. After it is approved, reconnect for admin control.');
    } catch (e) { log('host: could not start elevation: ' + e.message); reply(false, 'error', e.message); }
}
// Remote command channel: a connected, authenticated operator sends a command; the host runs it and
// returns the output. The command inherits the host's rights — if the host is elevated (setup default
// or `aerosync-host elevate`), it runs as administrator with no UAC prompt, because an already-elevated
// process doesn't re-trigger UAC. Every command is logged. A host can refuse with:
//   aerosync-host config allowRemoteCommands off
// Persistent working directory for the remote console, so `cd` sticks across commands. In-memory; resets on restart.
let cmdCwd = null;
const CWD_MARK = '__AEROCWD__';
function psEscape(s) { return String(s).replace(/'/g, "''"); }           // for a single-quoted PowerShell literal
function parseCwd(out) {                                                  // pull the trailing __AEROCWD__<path> line out
    const lines = String(out).split(/\r?\n/);
    let cwd = null;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].indexOf(CWD_MARK) === 0) { cwd = lines[i].slice(CWD_MARK.length).trim(); lines.splice(i, 1); break; }
    }
    return { text: lines.join('\n').replace(/\s+$/, ''), cwd };
}
// Run a program DE-ELEVATED as the logged-in user (token-borrow via launch-medium.ps1). Returns its pid, or 0.
function launchDeElevated(exe, args) {
    const quote = a => /[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a;
    const cmdline = '"' + exe + '" ' + args.map(quote).join(' ');
    const b64 = Buffer.from(exe + '||' + cmdline, 'utf8').toString('base64');
    const launcher = path.join(RESDIR, 'launch-medium.ps1');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher, '-B64', b64], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const m = String((r.stdout || '') + (r.stderr || '')).match(/PID=(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
}
// File transfer. upload-* writes a file the operator sent into the host's Downloads; download streams a
// host file back to the operator in base64 chunks. Gated (like clipboard) by the authed + allowControl path.
const fileUploads = new Map();  // host-side rid -> { stream, path, bytes }
function sanitizeName(n) { return String(n || 'file').replace(/[\\/:*?"<>|\r\n]/g, '_').replace(/^\.+/, '').slice(0, 180) || 'file'; }
function handleFile(ws, m) {
    const send = o => { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (e) {} };
    const downloads = path.join(os.homedir(), 'Downloads');
    if (m.op === 'upload-begin') {
        try { fs.mkdirSync(downloads, { recursive: true }); const dest = path.join(downloads, sanitizeName(m.name)); fileUploads.set(m.rid, { stream: fs.createWriteStream(dest), path: dest, bytes: 0 }); }
        catch (e) { send({ kind: 'file-result', rid: m.rid, vrid: m.vrid, ok: false, msg: 'cannot write: ' + e.message }); }
    } else if (m.op === 'upload-chunk') {
        const u = fileUploads.get(m.rid); if (!u) return;
        try { const buf = Buffer.from(m.data || '', 'base64'); u.stream.write(buf); u.bytes += buf.length; } catch (e) {}
    } else if (m.op === 'upload-end') {
        const u = fileUploads.get(m.rid); if (!u) return send({ kind: 'file-result', rid: m.rid, vrid: m.vrid, ok: false, msg: 'no upload in progress' });
        fileUploads.delete(m.rid);
        u.stream.end(() => { log('host: received file -> ' + u.path + ' (' + u.bytes + ' bytes)'); send({ kind: 'file-result', rid: m.rid, vrid: m.vrid, ok: true, msg: 'Saved to ' + u.path, path: u.path, name: path.basename(u.path) }); });
    } else if (m.op === 'download') {
        let p = String(m.path || '').trim();
        if (p && !path.isAbsolute(p)) p = path.join(downloads, p);  // a bare name means the host Downloads folder
        fs.stat(p, (err, st) => {
            if (err || !st.isFile()) return send({ kind: 'file-end', rid: m.rid, vrid: m.vrid, ok: false, msg: 'not found: ' + p });
            if (st.size > 200 * 1024 * 1024) return send({ kind: 'file-end', rid: m.rid, vrid: m.vrid, ok: false, msg: 'file too large (>200 MB)' });
            send({ kind: 'file-begin', rid: m.rid, vrid: m.vrid, name: path.basename(p), size: st.size });
            const rs = fs.createReadStream(p, { highWaterMark: 48 * 1024 });
            rs.on('data', d => send({ kind: 'file-chunk', rid: m.rid, vrid: m.vrid, data: d.toString('base64') }));
            rs.on('end', () => { log('host: sent file -> ' + p); send({ kind: 'file-end', rid: m.rid, vrid: m.vrid, ok: true, name: path.basename(p) }); });
            rs.on('error', e => send({ kind: 'file-end', rid: m.rid, vrid: m.vrid, ok: false, msg: e.message }));
        });
    }
}
// Clipboard sync (Windows). 'set' writes the operator's text to the host clipboard; 'get' reads the host
// clipboard and sends it back to the operator.
// ---------- connected devices (Windows) ----------
// Read-only enumeration of the host's drives, plugged-in peripherals and LAN neighbours, plus folder
// listing for the file browser. Returns a normalized item list; drives are browsed/transferred via 'file'.
function devicesPS(op, p) {
    if (op === 'list') {
        const dir = String(p || (process.env.USERPROFILE || 'C:\\')).replace(/'/g, "''");
        return `$ErrorActionPreference='SilentlyContinue'; $p='${dir}'; $items=@()
Get-ChildItem -LiteralPath $p -Force | Sort-Object @{e={!$_.PSIsContainer}}, Name | ForEach-Object {
  $items += [pscustomobject]@{ name=$_.Name; dir=[bool]$_.PSIsContainer; size=$(if($_.PSIsContainer){0}else{[int64]$_.Length}); path=$_.FullName } }
[pscustomobject]@{ op='list'; path=$p; items=$items } | ConvertTo-Json -Depth 4 -Compress`;
    }
    if (op === 'drives') {
        return `$ErrorActionPreference='SilentlyContinue'; $t=@{2='Removable / USB';3='Local disk';4='Network';5='CD / DVD'}; $items=@()
Get-CimInstance Win32_LogicalDisk | ForEach-Object {
  $items += [pscustomobject]@{ name=$_.DeviceID; label=$_.VolumeName; kind=$t[[int]$_.DriveType]; free=[int64]$_.FreeSpace; total=[int64]$_.Size; path=($_.DeviceID+'\\') } }
[pscustomobject]@{ op='drives'; items=$items } | ConvertTo-Json -Depth 4 -Compress`;
    }
    if (op === 'peripherals') {
        return `$ErrorActionPreference='SilentlyContinue'; $c='Camera','Image','Mouse','Keyboard','USB','Printer','DiskDrive','Media','AudioEndpoint','Monitor','Bluetooth'; $items=@()
Get-PnpDevice -PresentOnly | Where-Object { $c -contains $_.Class } | Sort-Object Class, FriendlyName | ForEach-Object {
  $items += [pscustomobject]@{ name=$_.FriendlyName; kind=$_.Class; status=$_.Status } }
[pscustomobject]@{ op='peripherals'; items=$items } | ConvertTo-Json -Depth 4 -Compress`;
    }
    if (op === 'displays') {
        return `Add-Type -AssemblyName System.Windows.Forms; $items=@(); $i=0
foreach($s in [System.Windows.Forms.Screen]::AllScreens){ $i++
  $items += [pscustomobject]@{ name=('Screen '+$i); res=([string]$s.Bounds.Width+'x'+$s.Bounds.Height); primary=[bool]$s.Primary } }
[pscustomobject]@{ op='displays'; items=$items } | ConvertTo-Json -Depth 4 -Compress`;
    }
    if (op === 'lan') {
        return `$ErrorActionPreference='SilentlyContinue'; $items=@()
Get-NetNeighbor -AddressFamily IPv4 | Where-Object { $_.State -in 'Reachable','Stale','Permanent' -and $_.LinkLayerAddress -and $_.IPAddress -notlike '169.254*' -and $_.IPAddress -notlike '224.*' -and $_.IPAddress -notlike '239.*' -and $_.IPAddress -ne '255.255.255.255' } | Sort-Object IPAddress -Unique | ForEach-Object {
  $n=$null; try { $n=[System.Net.Dns]::GetHostEntry($_.IPAddress).HostName } catch {}
  $items += [pscustomobject]@{ name=$(if($n){$n}else{[string]$_.IPAddress}); ip=[string]$_.IPAddress; mac=[string]$_.LinkLayerAddress; kind='LAN host' } }
[pscustomobject]@{ op='lan'; items=$items } | ConvertTo-Json -Depth 4 -Compress`;
    }
    return null;
}
function handleDevices(ws, m) {
    const cur = (() => { try { return (loadConfig() || {}).captureSource || 'Entire screen'; } catch (e) { return 'Entire screen'; } })();
    const reply = (ok, items, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify({ kind: 'devices-result', rid: m.rid, vrid: m.vrid, op: m.op, ok: ok, items: items || [], msg: msg || '', cur: cur })); };
    if (process.platform !== 'win32') return reply(false, [], 'Device listing is available on Windows hosts only.');
    const ps = devicesPS(m.op, m.path);
    if (!ps) return reply(false, [], 'Unknown device request.');
    let out = '';
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { windowsHide: true });
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', () => {});
    child.on('error', () => reply(false, [], 'Could not query devices on the host.'));
    child.on('close', () => {
        try { let arr = JSON.parse(out).items; if (arr && !Array.isArray(arr)) arr = [arr]; reply(true, arr || [], ''); }
        catch (e) { reply(false, [], m.op === 'list' ? 'Cannot open that folder.' : 'No data returned.'); }
    });
    setTimeout(() => { try { child.kill(); } catch (e) {} }, 25000);
}

// ---------- annotation overlay (Windows) ----------
// A transparent, click-through, always-on-top window (overlay-win.ps1) paints the operator's
// annotations on the host's real screen. Fed one JSON command per line on stdin.
let overlayProc = null, overlayIdle = null;
function overlayAlive() { return overlayProc && overlayProc.exitCode === null && !overlayProc.killed; }
function startOverlay() {
    if (process.platform !== 'win32' || overlayAlive()) return overlayProc;
    try {
        overlayProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(RESDIR, 'overlay-win.ps1')],
            { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
        overlayProc.on('error', () => { overlayProc = null; });
        overlayProc.on('exit', () => { overlayProc = null; });
    } catch (e) { overlayProc = null; }
    return overlayProc;
}
function stopOverlay() {
    if (overlayIdle) { clearTimeout(overlayIdle); overlayIdle = null; }
    if (!overlayProc) return;
    try { overlayProc.stdin.write('{"op":"quit"}\n'); } catch (e) {}
    const p = overlayProc; overlayProc = null;
    setTimeout(() => { try { p.kill(); } catch (e) {} }, 300);
}
function handleAnnot(m) {
    if (process.platform !== 'win32') return;   // native overlay is Windows-only for now
    if (m.op === 'quit') { stopOverlay(); return; }
    const p = startOverlay();
    if (!p || !p.stdin || !p.stdin.writable) return;
    try { p.stdin.write(JSON.stringify({ op: m.op, shape: m.shape, pt: m.pt, pts: m.pts, color: m.color, ttl: m.ttl }) + '\n'); } catch (e) {}
    if (overlayIdle) clearTimeout(overlayIdle);
    overlayIdle = setTimeout(stopOverlay, 60000);   // retire the overlay a minute after the last annotation
}

function handleClipboard(ws, m) {
    if (process.platform !== 'win32') return;
    const psRun = (ps, onOut) => {
        const enc = Buffer.from(ps, 'utf16le').toString('base64');
        try {
            const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true });
            if (onOut) { let out = ''; child.stdout.on('data', d => { if (out.length < 512 * 1024) out += String(d); }); child.on('close', () => onOut(out)); child.on('error', () => onOut('')); }
        } catch (e) { if (onOut) onOut(''); }
    };
    if (m.op === 'set') {
        const b64 = Buffer.from(String(m.text == null ? '' : m.text), 'utf8').toString('base64');
        psRun("$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "')); Set-Clipboard -Value $t");
        log('host: clipboard set from operator (' + String(m.text || '').length + ' chars)');
    } else if (m.op === 'get') {
        psRun("[Console]::OutputEncoding=[Text.Encoding]::UTF8; $c=Get-Clipboard -Raw; if($c){[Console]::Out.Write($c)}", (out) => {
            try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'clipboard-data', rid: m.rid, vrid: m.vrid, text: out })); } catch (e) {}
        });
    }
}
function handleRunCommand(ws, cmd, rid, vrid, mode) {
    const cfg = loadConfig() || {};
    const reply = (ok, out, code, cwd) => { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'command-result', rid, vrid, ok, out, code, cwd: cwd || cmdCwd })); } catch (e) {} };
    cmd = String(cmd == null ? '' : cmd).trim();
    if (!cmd) return reply(false, 'Empty command.', -1);
    if (cfg.allowRemoteCommands === false) { log('host: remote command refused (turned off): ' + cmd.slice(0, 200)); return reply(false, 'Remote commands are turned off on this host (config allowRemoteCommands off).', -1); }

    // POSIX: just track cwd via a marker.
    if (process.platform !== 'win32') {
        if (!cmdCwd) cmdCwd = process.env.HOME || process.cwd();
        const sh = 'cd ' + JSON.stringify(cmdCwd) + ' 2>/dev/null\n' + cmd + '\n__rc=$?\nprintf "%s%s\\n" "' + CWD_MARK + '" "$(pwd)"\nexit $__rc';
        let child; try { child = spawn('/bin/sh', ['-c', sh], {}); } catch (e) { return reply(false, 'Could not start: ' + e.message, -1); }
        let out = '', bytes = 0, done = false; const CAP = 64 * 1024;
        const grab = d => { if (bytes >= CAP) return; const s = String(d); out += s; bytes += s.length; if (bytes >= CAP) out += '\n...[truncated]'; };
        child.stdout.on('data', grab); child.stderr.on('data', grab);
        const finish = (ok, code) => { if (done) return; done = true; clearTimeout(timer); const p = parseCwd(out); if (p.cwd) cmdCwd = p.cwd; reply(ok, p.text || (ok ? '(no output)' : 'failed'), code, cmdCwd); };
        const timer = setTimeout(() => { try { child.kill(); } catch (e) {} out += '\n...[timed out]'; finish(false, -1); }, 120000);
        child.on('close', code => finish(code === 0, code)); child.on('error', e => { out += 'error: ' + e.message; finish(false, -1); });
        return;
    }

    // Windows
    if (!cmdCwd) cmdCwd = process.env.USERPROFILE || process.env.SystemRoot || 'C:\\';
    const admin = isElevated();
    const asUser = (mode === 'user') && admin;                           // only meaningful to de-elevate when the host is admin
    const runningAs = (asUser || !admin) ? 'user' : 'admin';
    log('host: remote command [' + runningAs + '] in ' + cmdCwd + ': ' + cmd.slice(0, 1000));

    // PowerShell body: cd into the tracked dir, run the command, then print the (possibly changed) dir on a marker line.
    const body = "$ProgressPreference='SilentlyContinue'\n"
        + "try { Set-Location -LiteralPath '" + psEscape(cmdCwd) + "' } catch {}\n"
        + "try { " + cmd + " } catch { Write-Output $_.Exception.Message }\n"
        + "Write-Output ('" + CWD_MARK + "' + (Get-Location).Path)";

    if (asUser) {
        // De-elevate: run as the logged-in user, redirect all streams to a temp file, drop a .done sentinel.
        const tmp = path.join(os.tmpdir(), 'aero-cmd-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.txt');
        const doneFile = tmp + '.done';
        const psFull = "& {\n" + body + "\n} *> '" + psEscape(tmp) + "'\nSet-Content -LiteralPath '" + psEscape(doneFile) + "' -Value 'ok'";
        const enc = Buffer.from(psFull, 'utf16le').toString('base64');
        const pid = launchDeElevated('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc]);
        if (!pid) return reply(false, 'Could not run as the logged-in user (nobody signed in, or de-elevation failed). Switch to Admin mode.', -1);
        const t0 = Date.now();
        const poll = setInterval(() => {
            let ready = false; try { ready = fs.existsSync(doneFile); } catch (e) {}
            if (!ready && Date.now() - t0 < 120000) return;
            clearInterval(poll);
            let out = ''; try { out = fs.readFileSync(tmp, 'utf8'); } catch (e) {}
            if (!ready) out += '\n...[timed out after 120s]';
            try { fs.unlinkSync(tmp); } catch (e) {}
            try { fs.unlinkSync(doneFile); } catch (e) {}
            const p = parseCwd(out); if (p.cwd) cmdCwd = p.cwd;
            log('host: remote command [user] done');
            reply(!!ready, p.text || (ready ? '(no output)' : 'failed'), ready ? 0 : -1, cmdCwd);
        }, 400);
        return;
    }

    // Admin mode (or host not elevated): run directly in the host process.
    const enc = Buffer.from(body, 'utf16le').toString('base64');         // EncodedCommand: no shell-quoting pitfalls
    let child; try { child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true }); } catch (e) { return reply(false, 'Could not start: ' + e.message, -1); }
    let out = '', bytes = 0, done = false; const CAP = 64 * 1024;
    const grab = d => { if (bytes >= CAP) return; const s = String(d); out += s; bytes += s.length; if (bytes >= CAP) out += '\n...[output truncated at 64 KB]'; };
    child.stdout.on('data', grab);
    child.stderr.on('data', grab);
    const finish = (ok, code) => { if (done) return; done = true; clearTimeout(timer); const p = parseCwd(out); if (p.cwd) cmdCwd = p.cwd; log('host: remote command exit ' + code); reply(ok, p.text || (ok ? '(no output)' : 'failed'), code, cmdCwd); };
    const timer = setTimeout(() => { try { child.kill(); } catch (e) {} out += '\n...[timed out after 120s]'; finish(false, -1); }, 120000);
    child.on('close', code => finish(code === 0, code));
    child.on('error', e => { out += (out ? '\n' : '') + 'error: ' + e.message; finish(false, -1); });
}
// Keep-awake: while an authenticated session is connected, hold the display + system execution state so
// the screensaver and idle power-down never fire — the usual trigger for an idle auto-lock. Released when
// the last viewer disconnects or the bridge drops. This does NOT defeat a policy-forced inactivity lock or
// a manual Win+L (that needs the credential-provider path). Turn off with: config keepAwake off
let awakeProc = null;
function keepAwake(on) {
    if (process.platform !== 'win32') return;
    const cfg = loadConfig() || {};
    if (cfg.keepAwake === false) on = false;
    if (on && !awakeProc) {
        // ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED = 0x80000003, refreshed every 30s.
        const ps = "Add-Type -Name P -Namespace W -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint e);'; while($true){ [W.P]::SetThreadExecutionState(0x80000003); Start-Sleep -Seconds 30 }";
        try {
            const enc = Buffer.from(ps, 'utf16le').toString('base64');
            awakeProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, stdio: 'ignore' });
            awakeProc.on('exit', () => { awakeProc = null; });
            log('keep-awake on — screen stays on while connected (prevents idle auto-lock)');
        } catch (e) { log('keep-awake failed: ' + e.message); awakeProc = null; }
    } else if (!on && awakeProc) {
        try { awakeProc.kill(); } catch (e) {}
        awakeProc = null;
        log('keep-awake off');
    }
}
// Run the admin step: if we already hold admin, do it directly (no prompt); otherwise relaunch elevated
// and wait for the elevated copy to drop its result file.
function runAdminStep(name, apply) {
    if (process.platform !== 'win32') { console.log('Running as admin is Windows-only for now.'); return; }
    if (isElevated()) { apply(); const r = (() => { try { return fs.readFileSync(resultFile(), 'utf8'); } catch (e) { return 'ok'; } })(); try { fs.unlinkSync(resultFile()); } catch (e) {} if (r.startsWith('error')) { console.log(name + ' failed: ' + r.slice(7)); process.exitCode = 1; } return r; }
    try { fs.unlinkSync(resultFile()); } catch (e) {}
    console.log('A Windows permission prompt will appear - click Yes to continue.');
    if (!relaunchAsAdmin(name)) { console.log('Could not request administrator rights. Right-click PowerShell -> Run as administrator, then run: aerosync-host ' + name); process.exitCode = 1; return; }
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
        try { const r = fs.readFileSync(resultFile(), 'utf8'); fs.unlinkSync(resultFile()); return r; } catch (e) {}
        spawnSync(process.platform === 'win32' ? 'cmd' : 'sleep', process.platform === 'win32' ? ['/c', 'timeout', '/t', '1', '/nobreak', '>nul'] : ['0.5'], { windowsHide: true });
    }
    console.log('Timed out waiting for the permission prompt. If you clicked Yes, check: aerosync-host status');
    return 'timeout';
}
function elevate() {
    const r = runAdminStep('elevate', elevateApply);
    if (r && r.startsWith('ok') && !QUIET) {
        console.log('Done. AeroSync now runs as administrator at every sign-in, so it can control apps that run as admin.');
        console.log('Note: it still cannot show the Windows lock screen or UAC prompts - that is a separate, bigger change.');
        console.log('To undo: aerosync-host unelevate');
    }
}
function unelevate() {
    const r = runAdminStep('unelevate', unelevateApply);
    if (r && r.startsWith('ok')) {
        background();  // bring the host back in normal (non-admin) mode now
        console.log('Reverted to normal mode. AeroSync no longer runs as administrator.');
    }
}

// ---------- CLI ----------
function help() {
    console.log(`aerosync-host ${VERSION} - headless AeroSync host

  aerosync-host                 start the host in this window (first run registers this PC)
  aerosync-host setup <name>    one-shot install: username + admin mode (one UAC) + autostart + run
                                (add --no-admin to skip admin and set up in normal mode)
  aerosync-host info            show username, UID and ID
  aerosync-host bg              start in the background
  aerosync-host restart         stop and start again (after an update)
  aerosync-host stop            stop the background host
  aerosync-host status          running? + last log lines
  aerosync-host update          update now to the latest version (auto-updates on its own too)
  aerosync-host autostart on|off
  aerosync-host elevate         run as administrator at sign-in (one approval) - controls admin apps
  aerosync-host unelevate       undo elevate; back to normal mode
  aerosync-host set-turn "<turn:user:pass@host:443?transport=tcp | JSON iceServers>"
  aerosync-host set-signaling "<host[:port][/path]>"
  aerosync-host use-server <code>  use your own Oracle relay (see server/setup-oracle.sh)
  aerosync-host config <key> <value>   name, fps, port, captureSource, browser, allowControl, forceRelay, autoUpdate,
                                       localPriority (off = don't pause remote control while someone uses this PC)
                                       requireLogin (on = only people logged in to the portal can connect)
                                       approveDevices (on = ask on this PC before a new device can connect; default off)
                                       allowAdminRequests (off = refuse operators' "Request admin"; default on, Windows only)
                                       allowRemoteCommands (off = refuse operators' remote commands; default on)
                                       keepAwake (off = let the PC sleep/lock normally while connected; default on, Windows only)
  aerosync-host set-user <name> set the primary username/email (changes the device ID)
  aerosync-host add-user <name> also appear under another username (live, no restart)
  aerosync-host remove-user <name>  stop appearing under a username
  aerosync-host users           list this system's usernames
  aerosync-host set-password [pw]   (.exe edition) require a password to connect; omit pw to type it hidden
  aerosync-host clear-password      (.exe edition) stop requiring a connect password
  aerosync-host temp-user [mins]    (.exe edition) make a one-off guest name (no password), default 60 min
  aerosync-host temp-users          (.exe edition) list active temporary names
  aerosync-host revoke-temp <name|all>  (.exe edition) cancel a temporary name
  aerosync-host devices         list the devices allowed to connect
  aerosync-host approve         allow the waiting device (same as clicking Approve)
  aerosync-host forget <n|all>  remove an allowed device

  Options: --name "<device name>"  --port <n>  --show (show the capture window for debugging)
  Connect from ${WEB_CLIENT}`);
}

function parseArgs(argv) {
    const opts = {}; const pos = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--name') opts.name = argv[++i];
        else if (a === '--user') opts.user = argv[++i];
        else if (a === '--pw' || a === '--password') opts.pw = argv[++i];
        else if (a === '--port') opts.port = parseInt(argv[++i], 10);
        else if (a === '--show') opts.show = true;
        else if (a === '--elevated') opts.elevated = true;
        else if (a === '--do') opts.do = true;
        else if (a === '--no-key') opts.noKey = true;
        else if (a === '--no-admin') opts.noAdmin = true;
        else if (a === '-h' || a === '--help') pos.unshift('help');
        else if (a === '-v' || a === '--version') pos.unshift('version');
        else pos.push(a);
    }
    return { opts, pos };
}

// Read a visible line of input (for the guided setup).
function promptLine(q, def) {
    return new Promise(resolve => {
        const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
        rl.question(q, ans => { rl.close(); resolve(((ans || '').trim()) || def || ''); });
    });
}
function isInteractive() { return !!(process.stdin.isTTY && process.stdout.isTTY); }
// Compact "you're live" summary — the one thing a user needs after setup, instead of the full info dump.
function printReady(c) {
    const unames = (Array.isArray(c.usernames) && c.usernames.length) ? c.usernames : (c.username ? [c.username] : []);
    console.log('');
    console.log('  \u2713 AeroSync is running on this PC.');
    if (unames.length) console.log('    Connect: open ' + WEB_CLIENT + ' , type "' + unames[0] + '", then pick this PC.');
    if (PKG && c.sessionId) console.log('    or Session ID ' + c.sessionId + (c.access && c.access.hash ? ' + your password' : '  (set one: aerosync-host set-password)'));
    console.log('');
}
// Read a line without echoing it (for passwords typed interactively).
function promptHidden(q) {
    return new Promise(resolve => {
        const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
        rl._writeToOutput = () => {};           // mute the echo of what's typed
        process.stdout.write(q);                // direct write bypasses the mute so the prompt still shows
        rl.question('', ans => { rl.close(); process.stdout.write('\n'); resolve(ans); });
    });
}

const { opts, pos } = parseArgs(process.argv.slice(2));
let cmd = pos[0] || 'start';
// Fresh install, typed `aerosync-host` in a real terminal with nothing configured yet -> guide them
// through setup instead of silently starting an identity-less host. The autostart task runs
// `start` non-interactively, so it is unaffected.
if (!pos[0] && isInteractive() && !livePid()) {
    const c0 = loadConfig();
    if (!(c0 && (c0.username || (Array.isArray(c0.usernames) && c0.usernames.length)))) cmd = 'setup';
}
switch (cmd) {
    case 'start': start(opts); break;
    case 'setup': {
        const c = ensureConfig(opts);
        let setupUser = (opts.user || pos.slice(1).join(' ')).trim();   // one-step: aerosync-host setup <username>
        // Bring the host online with as little on screen as possible, then print one compact summary.
        const finishSetup = () => {
            if (setupUser) { const nid = aeroId(setupUser); if (nid) { c.username = setupUser; c.id = nid; c.usernames = [setupUser]; delete c.__new; saveConfig(c); } }
            if (opts.name && c.name !== opts.name) { c.name = opts.name.slice(0, 40); delete c.__new; saveConfig(c); }
            if (PKG && opts.pw && String(opts.pw).trim().length >= 4) { c.access = hashPassword(String(opts.pw).trim()); delete c.__new; saveConfig(c); }
            QUIET = true;   // suppress the step-by-step autostart/background/elevate chatter
            if (process.platform === 'win32' && !opts.noAdmin) {
                console.log('  One Windows permission prompt will appear - click Yes.');
                elevate();   // one UAC, registers the elevated autostart, starts elevated
            } else {
                autostart(true); stop(); background();
            }
            QUIET = false;
            printReady(c);
            if (PKG && !(c.access && c.access.hash)) console.log('  Tip: set a connect password so only you can connect -> aerosync-host set-password\n');
            closeTerminalSoon();   // interactive terminal: close the window a few seconds after setup
        };
        // First run with no username and a real terminal -> ask, instead of dumping syntax.
        if (!setupUser && !c.username && isInteractive()) {
            (async () => {
                console.log('\nAeroSync host setup\n');
                while (!aeroId(setupUser)) setupUser = await promptLine('  Username others type to reach this PC: ');
                if (!opts.name) { const dn = await promptLine('  A name for this PC [' + (c.name || os.hostname()) + ']: ', c.name || os.hostname()); if (dn) c.name = dn.slice(0, 40); }
                finishSetup();
            })();
        } else {
            finishSetup();
        }
        break;
    }
    case 'info': printInfo(ensureConfig(opts)); break;
    case 'bg': case 'background': ensureConfig(opts); background(); break;
    case 'restart': ensureConfig(opts); restart(); break;
    case 'stop': if (opts.do) { killAllHosts(); try { fs.unlinkSync(PIDFILE); } catch (e) {} writeResult('ok'); } else stop(); break;
    case 'status': status(); break;
    case 'update': forceUpdate(); break;
    case 'devices': listDevices(); break;
    case 'approve': approveWaiting(); break;
    case 'forget': forgetDevice(pos[1]); break;
    case 'autostart': autostart(pos[1] !== 'off'); break;
    case 'elevate': if (opts.do) elevateApply(); else elevate(); break;
    case 'unelevate': if (opts.do) unelevateApply(); else unelevate(); break;
    case 'set-turn': { const c = ensureConfig(opts); const v = pos.slice(1).join(' ');
        if (v && !parseIceServers(v).length) { console.log('Could not parse that TURN value.'); process.exit(1); }
        c.turn = v; delete c.__new; saveConfig(c); console.log(v ? `TURN saved (${parseIceServers(v).length} server(s)). Restart: aerosync-host restart` : 'TURN cleared.'); break; }
    case 'use-server': { const c = ensureConfig(opts); let sig = pos[1], ice = pos.slice(2).join(' ');
        if (sig && !ice) { try { const j = JSON.parse(Buffer.from(sig, 'base64').toString('utf8')); sig = j.s; ice = JSON.stringify(j.i); } catch (e) {} }
        if (!parseSignaling(sig) || !parseIceServers(ice).length) { console.log('Usage: aerosync-host use-server <code printed by server/setup-oracle.sh>'); process.exit(1); }
        c.signaling = sig; c.turn = ice; delete c.__new; saveConfig(c);
        console.log('Server saved: signaling ' + sig + ', TURN ' + parseIceServers(ice).length + ' entry. Restarting host...');
        stop(); background(); break; }
    case 'set-signaling': { const c = ensureConfig(opts); const v = pos[1] || '';
        if (v && !parseSignaling(v)) { console.log('Could not parse that signaling server.'); process.exit(1); }
        c.signaling = v; delete c.__new; saveConfig(c); console.log('Signaling saved.'); break; }
    case 'config': { const c = ensureConfig(opts); const k = pos[1]; let v = pos.slice(2).join(' ');
        const allowed = ['name', 'fps', 'port', 'captureSource', 'browser', 'allowControl', 'forceRelay', 'show', 'approveDevices', 'localPriority', 'requireLogin', 'allowAdminRequests', 'allowRemoteCommands', 'keepAwake'];
        if (!allowed.includes(k)) { console.log('Keys: ' + allowed.join(', ')); process.exit(1); }
        if (['fps', 'port'].includes(k)) v = parseInt(v, 10);
        if (['allowControl', 'forceRelay', 'show', 'approveDevices', 'localPriority', 'requireLogin', 'allowAdminRequests', 'allowRemoteCommands', 'keepAwake'].includes(k)) v = /^(1|true|on|yes)$/i.test(v);
        c[k] = v; delete c.__new; saveConfig(c); console.log(`${k} = ${JSON.stringify(v)}`); break; }
    case 'no-key':
    case 'new-key': console.log('Access Keys are no longer used - the username alone connects. To ask before new devices: aerosync-host config approveDevices on'); break;
    case 'set-user': { const c = ensureConfig(opts); const nu = pos.slice(1).join(' ').trim(); const nid = aeroId(nu);
        if (!nid) { console.log('Usage: aerosync-host set-user <username-or-email>'); process.exit(1); }
        const extras = (Array.isArray(c.usernames) ? c.usernames : []).filter(u => aeroId(u) !== nid);
        c.username = nu; c.id = nid; c.usernames = [nu].concat(extras); delete c.__new; saveConfig(c); printInfo(c);
        console.log('Primary username is now: ' + nu + '   Restart: aerosync-host restart'); break; }
    case 'add-user': { const c = ensureConfig(opts); const nu = pos.slice(1).join(' ').trim(); const nid = aeroId(nu);
        if (!nid) { console.log('Usage: aerosync-host add-user <username-or-email>'); process.exit(1); }
        if (!Array.isArray(c.usernames)) c.usernames = c.username ? [c.username] : [];
        if (c.usernames.some(u => aeroId(u) === nid)) { console.log('Already added: ' + nu); break; }
        c.usernames.push(nu); delete c.__new; saveConfig(c);
        console.log('Added "' + nu + '". This system now also shows up when someone types that name.');
        console.log(livePid() ? '  (applies within ~20s - no restart needed)' : '  (start the host to go online: aerosync-host bg)');
        break; }
    case 'remove-user': { const c = ensureConfig(opts); const nu = pos.slice(1).join(' ').trim(); const nid = aeroId(nu);
        if (!nid) { console.log('Usage: aerosync-host remove-user <username>'); process.exit(1); }
        if (!Array.isArray(c.usernames)) c.usernames = c.username ? [c.username] : [];
        const before = c.usernames.length;
        c.usernames = c.usernames.filter(u => aeroId(u) !== nid);
        if (c.usernames.length === before) { console.log('Not found: ' + nu); break; }
        const wasPrimary = aeroId(c.username) === nid;
        if (wasPrimary) { c.username = c.usernames[0] || ''; if (c.username) c.id = aeroId(c.username); }
        saveConfig(c);
        console.log('Removed "' + nu + '".' + (wasPrimary ? '  Primary changed -> restart: aerosync-host restart' : '  (applies within ~20s)'));
        break; }
    case 'users': { const c = ensureConfig(opts); const list = (Array.isArray(c.usernames) && c.usernames.length) ? c.usernames : (c.username ? [c.username] : []);
        console.log(list.length ? ('Usernames for this system:\n  ' + list.map((u, i) => u + (i === 0 ? '   (primary)' : '')).join('\n  ')) : 'No usernames set. Add one: aerosync-host set-user <name>');
        break; }
    case 'set-password': {
        const c = ensureConfig(opts);
        if (!PKG) { console.log('Connect passwords apply to the installed .exe edition only.'); break; }
        const apply = pw => {
            pw = (pw || '').trim();
            if (pw.length < 4) { console.log('Password must be at least 4 characters.'); process.exit(1); }
            c.access = hashPassword(pw); delete c.__new; saveConfig(c);
            console.log('Connect password set. Viewers now need Session ID ' + c.sessionId + ' + this password (or a temporary name).');
            console.log(livePid() ? '  (applies immediately - no restart needed)' : '  (start the host to go online: aerosync-host bg)');
        };
        const inline = (opts.pw || pos.slice(1).join(' ')).trim();
        if (inline) apply(inline); else promptHidden('New connect password: ').then(apply);
        break; }
    case 'clear-password': { const c = ensureConfig(opts);
        if (c.access) { delete c.access; saveConfig(c); console.log('Connect password removed - the exe host no longer requires one.'); }
        else console.log('No connect password was set.'); break; }
    case 'temp-user': {
        const c = ensureConfig(opts);
        if (!PKG) { console.log('Temporary access names apply to the installed .exe edition only.'); break; }
        const mins = Math.max(1, Math.min(1440, parseInt(pos[1], 10) || 60));
        c.tempUsers = activeTempUsers(c);   // prune expired first
        const name = 'tmp-' + token(5, 'abcdefghjkmnpqrstuvwxyz23456789');
        c.tempUsers.push({ name, exp: Date.now() + mins * 60000 }); delete c.__new; saveConfig(c);
        console.log('Temporary access name: ' + name);
        console.log('  Valid ' + mins + ' min. A viewer types just this name - no password, no Session ID.');
        console.log(livePid() ? '  (active within ~20s)' : '  (start the host to go online: aerosync-host bg)');
        break; }
    case 'temp-users': { const c = ensureConfig(opts); const list = activeTempUsers(c); const now = Date.now();
        console.log(list.length ? ('Active temporary names:\n  ' + list.map(t => t.name + '   expires in ' + Math.round((t.exp - now) / 60000) + ' min').join('\n  ')) : 'No active temporary names. Create one: aerosync-host temp-user [minutes]');
        break; }
    case 'revoke-temp': { const c = ensureConfig(opts); const arg = (pos[1] || '').trim();
        if (!arg) { console.log('Usage: aerosync-host revoke-temp <name|all>'); break; }
        if (arg === 'all') { c.tempUsers = []; saveConfig(c); console.log('All temporary names revoked.'); break; }
        const want = aeroId(arg), before = activeTempUsers(c).length;
        c.tempUsers = activeTempUsers(c).filter(t => aeroId(t.name) !== want); saveConfig(c);
        console.log(c.tempUsers.length < before ? 'Revoked.' : 'Not found (or already expired).'); break; }
    case 'version': console.log(VERSION); break;
    default: help();
}
