// Built-in ICE servers are STUN only (direct/NAT-traversal). There is no free public TURN relay that
// is reliable, so for networks that block direct connections add your own TURN in Network Settings
// (Metered / Twilio / Cloudflare / coturn). Ports 443 (TCP/TLS) get through most corporate firewalls.
const COMMON_ICE_SERVERS = [
    // AeroSync default relay (works across networks / behind firewalls, out of the box).
    { urls: ['turns:turn.129-225-96-66.sslip.io:443?transport=tcp', 'turn:129.225.96.66:3478?transport=tcp', 'turn:129.225.96.66:3478'], username: 'aerosync', credential: 'ofvS1XgCx1dSon4GsXAN' },
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] }
];

// Signaling servers tried in order. The AeroSync relay is the default; the public
// PeerJS cloud is a fallback. A custom server (Network Settings) is tried first when configured.
const DEFAULT_SIGNALING = [
    { host: 'peer.129-225-96-66.sslip.io', port: 443, path: '/', secure: true },
    { host: '0.peerjs.com', port: 443, path: '/', secure: true }
];
let signalingIndex = 0;
let signalingRetries = 0;
const MAX_SIGNALING_RETRIES = 6;

// Parse one "turn:user:pass@host:port[?transport=tcp]" (or plain stun:/turn: URL) into an RTCIceServer.
function parseIceUrl(raw) {
    raw = (raw || '').trim();
    const m = raw.match(/^(stuns?|turns?):(?:([^:@\/]+):([^@\/]+)@)?(.+)$/i);
    if (!m) return null;
    const server = { urls: `${m[1].toLowerCase()}:${m[4]}` };
    if (m[2]) { server.username = decodeURIComponent(m[2]); server.credential = decodeURIComponent(m[3]); }
    return server;
}

// Accepts: a JSON iceServers array (as given by Metered/Twilio/Cloudflare), or one turn:/stun: URL per line/comma.
function parseIceServers(raw) {
    raw = (raw || '').trim();
    if (!raw) return [];
    if (raw[0] === '[' || raw[0] === '{') {
        try {
            let j = JSON.parse(raw);
            if (j && !Array.isArray(j)) j = j.iceServers || [j];
            return j.filter(x => x && x.urls);
        } catch (e) { return []; }
    }
    return raw.split(/[\s,]+/).map(parseIceUrl).filter(Boolean);
}

// Parse "host[:port][/path]" (prefix wss:// or ws:// optional) into PeerJS server options.
function parseSignalingServer(raw) {
    raw = (raw || '').trim();
    if (!raw) return null;
    const m = raw.match(/^(?:(wss?|https?):\/\/)?([^:\/]+)(?::(\d+))?(\/.*)?$/i);
    if (!m) return null;
    const secure = !m[1] || /^(wss|https)$/i.test(m[1]);
    return { host: m[2], port: m[3] ? parseInt(m[3], 10) : (secure ? 443 : 80), path: m[4] || '/', secure };
}

function getSignalingList() {
    const list = [];
    const custom = parseSignalingServer(localStorage.getItem('aerosync_signaling'));
    if (custom) list.push(custom);
    return list.concat(DEFAULT_SIGNALING);
}

// Turn a friendly username/email into a stable PeerJS id. Idempotent for ids we already made,
// so pasting an existing "as-..." / "u-..." id still works. Both host and client run this on the
// same input, so typing the same username/email on both sides resolves to the same id.
function aeroId(raw) {
    raw = (raw || '').trim().toLowerCase();
    if (/^(as|u|s)-[a-z0-9-]+$/.test(raw)) return raw;
    const slug = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return slug ? 'u-' + slug : '';
}

let signalingStatus = 'checking'; // 'ok' | 'blocked' | 'checking'

const roleSelectionOverlay = document.getElementById('role-selection-overlay');
const clientConnectionOverlay = document.getElementById('client-connection-overlay');
const webHostOverlay = document.getElementById('web-host-overlay');
const btnRoleClient = document.getElementById('btn-role-client');
const btnRoleHost = document.getElementById('btn-role-host');
const clientBackBtn = document.getElementById('client-back-btn');
const hostBackBtn = document.getElementById('host-back-btn');
const networkBackBtn = document.getElementById('network-back-btn');

const networkSettingsOverlay = document.getElementById('network-settings-overlay');
const openNetworkSettingsBtns = document.querySelectorAll('.open-network-settings-btn');
const saveNetworkSettingsBtn = document.getElementById('save-network-settings');
const customIceServerInput = document.getElementById('custom-ice-server');
const forceRelayCheckbox = document.getElementById('force-relay-mode');
const customSignalingInput = document.getElementById('custom-signaling-server');

const sessionContainer = document.getElementById('session-container');
const recordBtn = document.getElementById('record-btn');
const connectBtn = document.getElementById('connect-btn');
const disconnectBtn = document.getElementById('disconnect-btn');
const hostIdInput = document.getElementById('host-id-input');
const clientStatusMsg = document.getElementById('client-status-msg');
const remoteVideo = document.getElementById('remote-video');
const connectedIdDisplay = document.getElementById('connected-id-display');
const hostKeyInput = document.getElementById('host-key-input');
const saveDeviceCheck = document.getElementById('save-device-check');
const deviceNameInput = document.getElementById('device-name-input');
const autoConnectCheck = document.getElementById('autoconnect-check');
const savedDevicesWrap = document.getElementById('saved-devices-wrap');
const savedDevicesEl = document.getElementById('saved-devices');
const systemsWrap = document.getElementById('systems-wrap');
const systemsList = document.getElementById('systems-list');
const systemsRefresh = document.getElementById('systems-refresh');

// ---- roster: list a user's systems (online/offline) from the relay ----
function userSlugOf(v) { const a = aeroId(v); return a.indexOf('u-') === 0 ? a.slice(2) : ''; }
// Anything already shaped like an id (u-… or as-…) is a direct code: connect straight to it, no picker, no re-slug.
function isDeviceId(v) { return /^(as|u|s)-[a-z0-9-]+$/i.test((v || '').trim()); }
function rosterBase() { const s = getSignalingList()[0]; if (!s || !s.secure) return null; return 'https://' + s.host + (s.port && s.port !== 443 ? ':' + s.port : ''); }
async function findSystems(slug) {
    const base = rosterBase(); if (!base) throw new Error('no roster');
    const r = await fetch(base + '/roster/devices?user=' + encodeURIComponent(slug), { cache: 'no-store' });
    if (!r.ok) throw new Error('http ' + r.status);
    const j = await r.json();
    return Array.isArray(j.devices) ? j.devices : [];
}
function escHtml(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function agoText(ms) {
    if (!ms) return '';
    const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (s < 90) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
}
function hideSystems() { if (systemsWrap) systemsWrap.classList.add('hidden'); if (systemsList) systemsList.innerHTML = ''; }
function renderSystems(devices, key) {
    if (!systemsList) return;
    systemsList.innerHTML = '';
    devices.forEach(d => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:9px 10px;border:1px solid #30363d;border-radius:8px;margin-bottom:6px;cursor:pointer;background:rgba(255,255,255,0.03);';
        const dot = document.createElement('span');
        dot.style.cssText = 'width:10px;height:10px;border-radius:50%;flex:0 0 auto;background:' + (d.online ? '#3fb950' : '#6e7681') + ';';
        const info = document.createElement('div');
        info.style.cssText = 'flex:1;min-width:0;';
        info.innerHTML = '<div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escHtml(d.name) + '</div>'
            + '<div style="font-size:0.72rem;color:' + (d.online ? '#3fb950' : '#8b949e') + ';">' + (d.online ? 'online' : ('offline' + (d.lastSeen ? ' · ' + agoText(d.lastSeen) : ''))) + '</div>';
        const go = document.createElement('span');
        go.textContent = d.online ? 'Connect ›' : 'Wake ›';
        go.style.cssText = 'font-size:0.8rem;color:#58a6ff;flex:0 0 auto;';
        row.appendChild(dot); row.appendChild(info); row.appendChild(go);
        row.addEventListener('click', () => {
            if (saveDeviceCheck.checked) saveDevice(d.id, key, d.name);
            lsSet(LS_LAST, d.id);
            hostIdInput.value = d.name;
            pendingLoginToken = ''; connectToHost(d.id, key, !d.online); // offline => keep auto-retrying until it comes online
        });
        systemsList.appendChild(row);
    });
    systemsWrap.classList.remove('hidden');
}

// ---- account login (portal auth) ----
function authBase() { if (typeof window !== 'undefined' && window.__AEROSYNC_AUTH_BASE) return window.__AEROSYNC_AUTH_BASE; const b = rosterBase(); return b ? b + '/auth' : null; }
let authToken = null, authUser = null, pendingLoginToken = '';
try { authToken = sessionStorage.getItem('aerosync_auth_tok'); authUser = sessionStorage.getItem('aerosync_auth_user'); } catch (e) {}
function setAuth(tok, user) {
    authToken = tok; authUser = user;
    try { if (tok) { sessionStorage.setItem('aerosync_auth_tok', tok); sessionStorage.setItem('aerosync_auth_user', user); } else { sessionStorage.removeItem('aerosync_auth_tok'); sessionStorage.removeItem('aerosync_auth_user'); } } catch (e) {}
}
async function authFetch(path, opts) {
    const base = authBase(); if (!base) throw new Error('no relay');
    opts = opts || {}; opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (authToken) opts.headers['Authorization'] = 'Bearer ' + authToken;
    const r = await fetch(base + path, opts);
    let j = {}; try { j = await r.json(); } catch (e) {}
    return { ok: r.ok, status: r.status, body: j };
}
const el = id => document.getElementById(id);
function loginStatus(msg, color) { const s = el('login-status'); if (s) { s.textContent = msg || ''; s.style.color = color || '#8b949e'; } }
async function doLogin() {
    const u = (el('login-username').value || '').trim(), p = el('login-password').value || '';
    if (!u || !p) { loginStatus('Enter username and password', '#f85149'); return; }
    loginStatus('Signing in...', '#58a6ff');
    let r; try { r = await authFetch('/login', { method: 'POST', body: JSON.stringify({ username: u, password: p }) }); } catch (e) { loginStatus('Cannot reach the server', '#f85149'); return; }
    if (!r.ok) { loginStatus(r.body.error || 'Login failed', '#f85149'); return; }
    setAuth(r.body.token, r.body.username);
    el('login-password').value = '';
    if (r.body.mustChange) { el('change-pw-box').classList.remove('hidden'); loginStatus('First login: set a new password to continue.', '#e3b341'); el('new-password').focus(); return; }
    showAccount();
}
async function doChangePw() {
    const np = el('new-password').value || '';
    if (np.length < 8) { loginStatus('Password must be at least 8 characters', '#f85149'); return; }
    loginStatus('Saving...', '#58a6ff');
    const r = await authFetch('/password', { method: 'POST', body: JSON.stringify({ newPassword: np }) });
    if (!r.ok) { loginStatus(r.body.error || 'Could not set password', '#f85149'); return; }
    el('change-pw-box').classList.add('hidden'); el('new-password').value = '';
    showAccount();
}
function logoutAccount() {
    setAuth(null, null);
    const w = el('account-systems-wrap'), lg = el('account-login');
    if (w) w.classList.add('hidden'); if (lg) lg.classList.remove('hidden');
    const cp = el('change-pw-box'); if (cp) cp.classList.add('hidden');
    loginStatus('');
}
async function showAccount() {
    loginStatus('Loading your systems...', '#58a6ff');
    let r; try { r = await authFetch('/systems'); } catch (e) { loginStatus('Cannot reach the server', '#f85149'); return; }
    if (r.status === 401) { logoutAccount(); loginStatus('Session expired - log in again', '#e3b341'); return; }
    if (r.status === 403 && r.body.mustChange) { el('change-pw-box').classList.remove('hidden'); loginStatus('Set a new password to continue.', '#e3b341'); return; }
    if (!r.ok) { loginStatus(r.body.error || 'Could not load systems', '#f85149'); return; }
    loginStatus('');
    el('account-login').classList.add('hidden');
    el('account-systems-wrap').classList.remove('hidden');
    renderAccountSystems(r.body.devices || []);
}
function renderAccountSystems(devices) {
    const list = el('account-systems'); if (!list) return;
    list.innerHTML = '';
    if (!devices.length) { list.innerHTML = '<div style="font-size:0.8rem;color:#8b949e;">No systems on your account yet.</div>'; return; }
    devices.forEach(d => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:9px 10px;border:1px solid #30363d;border-radius:8px;margin-bottom:6px;cursor:pointer;background:rgba(255,255,255,0.03);';
        row.innerHTML = '<span style="width:10px;height:10px;border-radius:50%;flex:0 0 auto;background:' + (d.online ? '#3fb950' : '#6e7681') + ';"></span>'
            + '<div style="flex:1;min-width:0;"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escHtml(d.name) + '</div>'
            + '<div style="font-size:0.72rem;color:' + (d.online ? '#3fb950' : '#8b949e') + ';">' + (d.online ? 'online' : ('offline' + (d.lastSeen ? ' \u00b7 ' + agoText(d.lastSeen) : ''))) + '</div></div>'
            + '<span style="font-size:0.8rem;color:#58a6ff;flex:0 0 auto;">' + (d.online ? 'Connect \u203a' : 'Wake \u203a') + '</span>';
        row.addEventListener('click', () => accountConnect(d));
        list.appendChild(row);
    });
}
async function accountConnect(d) {
    clientStatusText.textContent = 'Getting access for ' + d.name + '...'; clientStatusMsg.style.color = '#58a6ff';
    let r; try { r = await authFetch('/connect-token?host=' + encodeURIComponent(d.id)); } catch (e) { clientStatusText.textContent = 'Cannot reach the server'; clientStatusMsg.style.color = '#f85149'; return; }
    if (r.status === 401) { logoutAccount(); clientStatusText.textContent = 'Please log in again'; clientStatusMsg.style.color = '#e3b341'; return; }
    if (!r.ok) { clientStatusText.textContent = r.body.error || 'Could not get access'; clientStatusMsg.style.color = '#f85149'; return; }
    pendingLoginToken = r.body.token;
    hostIdInput.value = d.name;
    connectToHost(d.id, '', !d.online);
}
if (el('login-btn')) el('login-btn').addEventListener('click', doLogin);
if (el('login-password')) el('login-password').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
if (el('change-pw-btn')) el('change-pw-btn').addEventListener('click', doChangePw);
if (el('new-password')) el('new-password').addEventListener('keydown', e => { if (e.key === 'Enter') doChangePw(); });
if (el('account-logout')) el('account-logout').addEventListener('click', logoutAccount);
if (el('account-refresh')) el('account-refresh').addEventListener('click', showAccount);

let lastResolve = { typed: '', key: '' };
// autoIfSingle: only the one-tap (?go=1) link connects straight to a lone online system.
// The normal flow always shows the list and waits for the user to pick.
async function resolveSystems(typed, key, autoIfSingle = false) {
    const slug = userSlugOf(typed);
    if (!slug) { clientStatusText.textContent = 'Please enter a username or email'; clientStatusMsg.style.color = '#f85149'; return; }
    pendingLoginToken = ''; lastResolve = { typed, key };
    clientStatusText.textContent = 'Looking up systems for "' + typed + '"...'; clientStatusMsg.style.color = '#58a6ff';
    let devices = null;
    try { devices = await findSystems(slug); } catch (e) { devices = null; }
    if (devices === null) { // roster unreachable -> fall back to a direct connect by username
        hideSystems();
        diag('roster unreachable, connecting directly to ' + aeroId(typed));
        connectToHost(aeroId(typed), key, false);
        return;
    }
    if (!devices.length) {
        hideSystems();
        clientStatusText.textContent = 'No systems found for "' + typed + '". Is the host running?';
        clientStatusMsg.style.color = '#e3b341';
        return;
    }
    renderSystems(devices, key);
    const online = devices.filter(d => d.online);
    if (autoIfSingle && devices.length === 1 && online.length === 1) {
        clientStatusText.textContent = 'Connecting to ' + online[0].name + '...';
        if (saveDeviceCheck.checked) saveDevice(online[0].id, key, online[0].name);
        connectToHost(online[0].id, key, false);
        return;
    }
    clientStatusText.textContent = online.length ? 'Select a system to connect' : 'No systems online right now';
    clientStatusMsg.style.color = '#58a6ff';
}
const hostUnregisteredBox = document.getElementById('host-unregistered');
const hostRegisteredBox = document.getElementById('host-registered');
const hostKeyDisplay = document.getElementById('host-key-display');
const hostRegName = document.getElementById('host-reg-name');
const hostDeviceNameInput = document.getElementById('host-device-name');
const hostUsernameInput = document.getElementById('host-username');
const registerDeviceBtn = document.getElementById('register-device-btn');
const unregisterDeviceBtn = document.getElementById('unregister-device-btn');
const copyHostInfoBtn = document.getElementById('copy-host-info-btn');

const webHostIdDisplay = document.getElementById('web-host-id-display');
const useSessionIdCheck = document.getElementById('use-session-id-check');
// Which id the web host registers under: a one-time session code, or its saved username id.
function chooseHostId() {
    const reg = getHostReg();
    if ((useSessionIdCheck && useSessionIdCheck.checked) || !reg) return generateShortId();
    return reg.id;
}
const startShareBtn = document.getElementById('start-share-btn');
const hostStatusMsg = document.getElementById('host-status-msg');
const toggleControlBtn = document.getElementById('toggle-control-btn');

const signalDot = document.getElementById('signal-dot');
const clientStatusText = document.getElementById('client-status-text');
const hostSignalDot = document.getElementById('host-signal-dot');
const hostStatusText = document.getElementById('host-status-text');

let peer = null;
let dataConnection = null;
let isControlEnabled = false; // view only until "Take control" is clicked
let cmdEnabled = false, cmdRid = 0, cmdMode = 'admin'; // remote command box: host allowed it? / request counter / admin|user
let currentMode = 'none'; // 'client' | 'host'
let localStream = null;
let remoteStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let isRecording = false;
let mediaCall = null;
let isConnected = false;

function generateShortId() {
    // Lowercase + 's-' prefix so the client accepts it verbatim (ids are case-sensitive;
    // the old UPPERCASE unprefixed code got lowercased + 'u-' prepended by the client and broke).
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789'; // no ambiguous 0/o/1/l/i
    let id = '';
    for (let i = 0; i < 6; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
    return 's-' + id.substring(0, 3) + '-' + id.substring(3, 6);
}

// ---- Diagnostics: on-screen connection log (signaling, ICE candidates, ICE state) to debug firewall/VPN issues ----
const diagLines = [];
function diag(msg) {
    diagLines.push(`${new Date().toLocaleTimeString()} ${msg}`);
    if (diagLines.length > 200) diagLines.shift();
    document.querySelectorAll('.diag-log').forEach(el => { el.textContent = diagLines.join('\n'); el.scrollTop = el.scrollHeight; });
}
function watchPeerConnection(conn, label, tries = 0) {
    const pc = conn && conn.peerConnection;
    if (!pc) { if (tries < 25) setTimeout(() => watchPeerConnection(conn, label, tries + 1), 200); return; }
    const counts = { host: 0, srflx: 0, prflx: 0, relay: 0 };
    diag(`[${label}] connection started (policy: ${(pc.getConfiguration().iceTransportPolicy) || 'all'})`);
    pc.addEventListener('icecandidate', (e) => {
        if (e.candidate) { const t = e.candidate.type || 'unknown'; counts[t] = (counts[t] || 0) + 1; }
        else diag(`[${label}] candidates gathered: host=${counts.host} srflx(STUN)=${counts.srflx} relay(TURN)=${counts.relay}` + (counts.srflx + counts.relay === 0 ? '  -> NO public/relay candidates: STUN/TURN unreachable (firewall/VPN)' : ''));
    });
    pc.addEventListener('iceconnectionstatechange', () => diag(`[${label}] ICE state: ${pc.iceConnectionState}` + (pc.iceConnectionState === 'failed' ? '  -> no working network path (need TURN on port 443)' : '')));
    pc.addEventListener('icecandidateerror', (e) => diag(`[${label}] ICE server error ${e.errorCode || ''} ${e.url || ''} ${e.errorText || ''}`));
}
document.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('.copy-diag');
    if (!btn) return;
    try { await navigator.clipboard.writeText(diagLines.join('\n')); btn.textContent = 'Copied'; } catch (err) { btn.textContent = 'Select the text and copy'; }
    setTimeout(() => { btn.textContent = 'Copy log'; }, 2000);
});

// ---- Device registration: no server/accounts, credentials live in this browser's localStorage ----
const LS_HOST_REG = 'aerosync_host_reg', LS_DEVICES = 'aerosync_devices', LS_AUTO = 'aerosync_autoconnect', LS_LAST = 'aerosync_last_device';
const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v === null || v === undefined ? d : v; } catch (e) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
function randomToken(len, alphabet) {
    const a = new Uint32Array(len); crypto.getRandomValues(a);
    return Array.from(a, n => alphabet[n % alphabet.length]).join('');
}
function getHostReg() { const r = lsGet(LS_HOST_REG, null); return r && r.id && r.key ? r : null; }
function safeEqual(a, b) {
    a = String(a || ''); b = String(b || '');
    if (a.length !== b.length) return false;
    let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
}
// ---- This browser's identity: a private key that never leaves it (non-extractable, in IndexedDB) ----
// Hosts approve the key once, then recognise it by a signed challenge. No key or password to type.
const toHex = buf => Array.from(new Uint8Array(buf), x => x.toString(16).padStart(2, '0')).join('');
function keyStore(mode, fn) {
    return new Promise((resolve, reject) => {
        const open = indexedDB.open('aerosync', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('keys');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result, tx = db.transaction('keys', mode), rq = fn(tx.objectStore('keys'));
            tx.oncomplete = () => { db.close(); resolve(rq.result); };
            tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
        };
    });
}
let deviceKeyPromise = null;
function getDeviceKey() {
    if (!deviceKeyPromise) deviceKeyPromise = (async () => {
        let pair = null;
        try { pair = await keyStore('readonly', s => s.get('device')); } catch (e) {}
        if (!pair) {
            pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
            try { // add() fails if another tab saved a key first; then use that one
                await keyStore('readwrite', s => s.add(pair, 'device'));
                if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
            } catch (e) { try { pair = (await keyStore('readonly', s => s.get('device'))) || pair; } catch (e2) {} }
        }
        return { priv: pair.privateKey, pub: toHex(await crypto.subtle.exportKey('raw', pair.publicKey)) };
    })().catch(e => { deviceKeyPromise = null; throw e; });
    return deviceKeyPromise;
}
function describeDevice() {
    const ua = navigator.userAgent;
    const b = /Edg/.test(ua) ? 'Edge' : /OPR/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser';
    const o = /Android/.test(ua) ? 'Android' : /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'unknown system';
    return b + ' on ' + o;
}
const AUTH_MESSAGES = {
    denied: 'The host PC denied this device.',
    timeout: 'Nobody clicked Approve on the host PC in time. Connect again to retry.',
    busy: 'The host PC is not taking new device requests right now. Wait a little and retry.',
    update: 'This page is out of date. Refresh it and connect again.',
    login: 'This system requires login. Log in above and connect from "My systems".',
    access: 'This system needs a password, or a temporary access name.'
};
let pendingAccess = null;   // {forId, cred:{password}|{tempUser}} — credential for a password-protected (.exe) host, scoped to that host
let idRetries = 0, authFails = 0, authLockedUntil = 0, pendingClientId = null, pendingConn = null;
let keepClientStatus = false;
let autoRetry = null, autoRetryTimer = null, pendingAutoDevice = null;

function showOverlay(overlay) {
    roleSelectionOverlay.classList.add('hidden');
    clientConnectionOverlay.classList.add('hidden');
    webHostOverlay.classList.add('hidden');
    networkSettingsOverlay.classList.add('hidden');
    sessionContainer.classList.add('hidden');
    if (overlay) overlay.classList.remove('hidden');
}

btnRoleClient.addEventListener('click', () => {
    currentMode = 'client';
    showOverlay(clientConnectionOverlay);
    if (authToken) showAccount();
    initPeer();
});

btnRoleHost.addEventListener('click', () => {
    currentMode = 'host';
    showOverlay(webHostOverlay);
    const reg = getHostReg();
    if (useSessionIdCheck) useSessionIdCheck.checked = !reg; // default: username if registered, session if not
    renderHostRegistration();
    initPeer(chooseHostId());
});

if (useSessionIdCheck) useSessionIdCheck.addEventListener('change', () => {
    if (localStream) { alert('Stop sharing first, then switch ID mode.'); useSessionIdCheck.checked = !useSessionIdCheck.checked; return; }
    initPeer(chooseHostId());
});

clientBackBtn.addEventListener('click', () => {
    cancelAutoRetry();
    resetApp();
});

hostBackBtn.addEventListener('click', () => {
    resetApp();
});

networkBackBtn.addEventListener('click', () => {
    if (currentMode === 'host') {
        showOverlay(webHostOverlay);
    } else {
        showOverlay(clientConnectionOverlay);
    }
});

openNetworkSettingsBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        const savedIce = localStorage.getItem('aerosync_custom_ice');
        customIceServerInput.value = savedIce || '';
        customSignalingInput.value = localStorage.getItem('aerosync_signaling') || '';
        
        const isForced = localStorage.getItem('aerosync_force_relay') === 'true';
        forceRelayCheckbox.checked = isForced;
        
        showOverlay(networkSettingsOverlay);
    });
});

saveNetworkSettingsBtn.addEventListener('click', () => {
    const server = customIceServerInput.value.trim();
    if (server && parseIceServers(server).length) {
        localStorage.setItem('aerosync_custom_ice', server);
    } else {
        localStorage.removeItem('aerosync_custom_ice');
    }
    
    const sig = customSignalingInput.value.trim();
    if (sig && parseSignalingServer(sig)) localStorage.setItem('aerosync_signaling', sig);
    else localStorage.removeItem('aerosync_signaling');

    localStorage.setItem('aerosync_force_relay', forceRelayCheckbox.checked ? 'true' : 'false');
    
    alert('Settings saved. Restarting application...');
    location.reload();
});

function initPeer(customId = null, isRetry = false) {
    if (peer) { peer.destroy(); }
    if (!isRetry) { signalingIndex = 0; signalingRetries = 0; idRetries = 0; }

    const iceServers = [...COMMON_ICE_SERVERS];
    iceServers.unshift(...parseIceServers(localStorage.getItem('aerosync_custom_ice')));

    const isForced = localStorage.getItem('aerosync_force_relay') === 'true';

    const signalingList = getSignalingList();
    const signaling = signalingList[signalingIndex % signalingList.length];

    const peerOptions = {
        debug: 1,
        host: signaling.host,
        port: signaling.port,
        path: signaling.path,
        secure: signaling.secure,
        pingInterval: 5000,
        config: {
            'iceServers': iceServers,
            'sdpSemantics': 'unified-plan',
            'iceTransportPolicy': isForced ? 'relay' : 'all',
            'iceCandidatePoolSize': 4
        }
    };

    const activePeer = customId ? new Peer(customId, peerOptions) : new Peer(peerOptions);
    peer = activePeer;
    const stillCurrent = () => peer === activePeer;

    // Signaling failed: rotate to the next server / retry with backoff instead of giving up.
    const retrySignaling = (reason) => {
        if (!stillCurrent()) return;
        if (signalingRetries >= MAX_SIGNALING_RETRIES) return false;
        signalingRetries++;
        if (signalingRetries % 3 === 0) signalingIndex++; // a short drop is not a reason to leave the main relay
        const delay = Math.min(1000 * signalingRetries, 5000);
        const msg = `Signaling unreachable (${reason}). Retrying ${signalingRetries}/${MAX_SIGNALING_RETRIES}...`;
        if (currentMode === 'client') { clientStatusText.textContent = msg; clientStatusMsg.style.color = '#e3b341'; }
        else if (currentMode === 'host') { hostStatusText.textContent = msg; hostStatusMsg.style.color = '#e3b341'; }
        setTimeout(() => { if (stillCurrent() && currentMode !== 'none') initPeer(customId, true); }, delay);
        return true;
    };

    peer.on('open', (id) => {
        diag(`signaling connected via ${signaling.host}:${signaling.port} as ${id}`);
        signalingStatus = 'ok';
        signalingRetries = 0;
        if (signalDot) signalDot.style.background = '#2ea043';
        if (hostSignalDot) hostSignalDot.style.background = '#2ea043';
        
        if (currentMode === 'client') {
            clientStatusText.textContent = 'AeroSync Ready.';
            connectBtn.disabled = false;
            if (relaySearch && relaySearch.pending) {
                relaySearch.pending = false;
                connectToHost(relaySearch.id, relaySearch.key, relaySearch.isAuto, true);
            } else if (pendingAutoDevice) {
                const d = pendingAutoDevice; pendingAutoDevice = null;
                pendingLoginToken = ''; connectToHost(d.id, d.key, true);
            }
        } else if (currentMode === 'host') {
            webHostIdDisplay.textContent = id;
            hostStatusText.textContent = 'AeroSync Ready.';
            hostStatusMsg.style.color = '#2ea043';
            startShareBtn.classList.remove('hidden');
        }
    });

    peer.on('error', (err) => {
        console.error('PeerJS error:', err);
        diag(`peer error: ${err.type} ${err.message || ''}`);

        // Host ID in use. A registered ID may still be held by our previous session for ~a minute: keep retrying it.
        if (err.type === 'unavailable-id' && currentMode === 'host') {
            const reg = getHostReg();
            if (reg && customId === reg.id) {
                if (idRetries < 12) {
                    idRetries++;
                    hostStatusText.textContent = `Reclaiming your registered ID (${idRetries}/12)...`;
                    hostStatusMsg.style.color = '#e3b341';
                    setTimeout(() => { if (stillCurrent() && currentMode === 'host') initPeer(customId, true); }, 4000);
                } else {
                    hostStatusText.textContent = 'Registered ID is in use by another session. Close other host windows and retry.';
                    hostStatusMsg.style.color = '#f85149';
                }
                return;
            }
            initPeer(generateShortId(), true);
            return;
        }

        // Client tried to reach a host that is not online / wrong ID.
        if (err.type === 'peer-unavailable') {
            // The host may be on another relay (either side can be on the backup after a network drop), so look there too.
            const relays = getSignalingList().length;
            if (currentMode === 'client' && relaySearch && relaySearch.hops < relays) {
                relaySearch.hops++;
                relaySearch.pending = true;
                // First go back to the main relay, then try the others.
                const here = signalingIndex % relays;
                signalingIndex = relaySearch.hops === 1 && here !== 0 ? 0 : (here + 1) % relays;
                signalingRetries = 0;
                clientStatusText.textContent = 'Looking for the host...';
                clientStatusMsg.style.color = '#58a6ff';
                setTimeout(() => { if (stillCurrent() && currentMode === 'client') initPeer(null, true); }, 100);
                return;
            }
            clientStatusText.textContent = 'Host ID not found. Check the ID and that the host is online.';
            clientStatusMsg.style.color = '#f85149';
            connectBtn.disabled = false;
            scheduleAutoRetry();
            return;
        }

        // Critical signaling errors: rotate servers and retry automatically.
        if (err.type === 'network' || err.type === 'socket-error' || err.type === 'socket-closed' || err.type === 'server-error') {
            signalingStatus = 'blocked';
            if (signalDot) signalDot.style.background = '#f85149';
            if (hostSignalDot) hostSignalDot.style.background = '#f85149';
            if (retrySignaling(err.type)) return;
        }

        const blockedMsg = 'Signaling server unreachable. Firewall/VPN may block it - set a custom signaling server in Network Settings.';
        if (currentMode === 'client') {
            clientStatusText.textContent = signalingStatus === 'blocked' ? blockedMsg : `Error: ${err.type}`;
            clientStatusMsg.style.color = '#f85149';
        } else if (currentMode === 'host') {
            hostStatusText.textContent = signalingStatus === 'blocked' ? blockedMsg : `Error: ${err.type}`;
            hostStatusMsg.style.color = '#f85149';
        }
    });

    peer.on('disconnected', () => {
        // Keep the same ID; retry until the signaling socket is back.
        const p = peer;
        const tryReconnect = (n) => {
            if (!p || p !== peer || p.destroyed || !p.disconnected) return;
            try { p.reconnect(); } catch (e) {}
            if (n < 10) setTimeout(() => tryReconnect(n + 1), Math.min(1000 * (n + 1), 8000));
        };
        setTimeout(() => tryReconnect(0), 500);
    });

    // Handle incoming connections (Host Mode)
    peer.on('connection', (conn) => {
        if (currentMode !== 'host') return;
        diag('incoming connection from a client');
        watchPeerConnection(conn, 'host-data');

        conn.on('data', (data) => {
            if (!data || data.type !== 'system' || data.action !== 'request-stream') return;

            // Registered hosts require the Access Key; lock out guessing.
            const reg = null; // Access Keys removed: username alone connects
            if (reg) {
                const locked = Date.now() < authLockedUntil;
                if (locked || !safeEqual(data.key, reg.key)) {
                    if (!locked && ++authFails >= 5) { authLockedUntil = Date.now() + 60000; authFails = 0; }
                    hostStatusText.textContent = 'Rejected a connection with a wrong Access Key.';
                    hostStatusMsg.style.color = '#e3b341';
                    try { conn.send({ type: 'system', action: 'auth-failed', locked }); } catch (e) {}
                    setTimeout(() => conn.close(), 400);
                    return;
                }
                authFails = 0;
            }

            if (localStream) {
                hostStatusText.textContent = 'Client connected, sending stream...';
                hostStatusMsg.style.color = '#2ea043';
                const call = peer.call(data.clientId, localStream);
                handleActiveCall(call);
            } else {
                // Not sharing yet: remember the client and call it as soon as sharing starts.
                pendingClientId = data.clientId; pendingConn = conn;
                hostStatusText.textContent = 'Client is waiting - click Start Sharing.';
                hostStatusMsg.style.color = '#58a6ff';
                try { conn.send({ type: 'system', action: 'waiting' }); } catch (e) {}
            }
        });

        conn.on('close', () => { if (pendingConn === conn) { pendingConn = null; pendingClientId = null; } });
    });

    // Handle incoming calls (Client Mode)
    peer.on('call', (call) => {
        if (currentMode !== 'client') return;
        mediaCall = call;
        call.answer();
        watchPeerConnection(call, 'client-media');

        call.on('stream', (stream) => {
            remoteStream = stream;
            remoteVideo.srcObject = remoteStream;
            showOverlay(sessionContainer);
            connectedIdDisplay.textContent = hostIdInput.value.trim();
            isConnected = true;
            clientStatusText.textContent = 'Connected successfully.';
            { const ab = document.getElementById('admin-btn'); if (ab) ab.style.display = ''; }

            if ('ontouchstart' in window || navigator.maxTouchPoints > 0) {
                document.getElementById('mobile-controls').classList.remove('hidden');
                isTouchDevice = true;
                setMobileMode('direct'); // tap-the-screen control by default on phones
            }
            setupControlListeners();
        });

        call.on('close', () => resetUI());
    });
}

// Host Mode: Start Sharing
const switchShareBtn = document.getElementById('switch-share-btn');
const stopShareBtn = document.getElementById('stop-share-btn');

function showShareControls(active) {
    startShareBtn.classList.toggle('hidden', active);
    if (switchShareBtn) switchShareBtn.classList.toggle('hidden', !active);
    if (stopShareBtn) stopShareBtn.classList.toggle('hidden', !active);
}

function stopSharing(userInitiated) {
    if (localStream) { try { localStream.getTracks().forEach(t => t.stop()); } catch (e) {} localStream = null; }
    if (mediaCall) { try { mediaCall.close(); } catch (e) {} mediaCall = null; }
    showShareControls(false);
    hostStatusText.textContent = userInitiated ? 'Screen sharing stopped. Click Start Sharing to share again.' : 'Screen sharing stopped.';
    hostStatusMsg.style.color = '#8b949e';
}

startShareBtn.addEventListener('click', async () => {
    try {
        localStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        hostStatusText.textContent = 'Sharing active. Waiting for client to connect...';
        hostStatusMsg.style.color = '#58a6ff';
        showShareControls(true);
        if (pendingClientId && peer && peer.open) {
            hostStatusText.textContent = 'Client connected, sending stream...';
            handleActiveCall(peer.call(pendingClientId, localStream));
            pendingClientId = null; pendingConn = null;
        }
        // If the user stops sharing via the browser's own "Stop sharing" bar.
        localStream.getVideoTracks()[0].onended = () => stopSharing(false);
    } catch (err) {
        console.error('Display capture error:', err);
        hostStatusText.textContent = 'Permission denied for screen share.';
        hostStatusMsg.style.color = '#f85149';
    }
});

if (stopShareBtn) stopShareBtn.addEventListener('click', () => stopSharing(true));

// Switch to a different screen/window without dropping the connection: swap the video track live.
if (switchShareBtn) switchShareBtn.addEventListener('click', async () => {
    let next;
    try { next = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }); }
    catch (err) { return; }   // user cancelled the picker — keep the current share
    const newTrack = next.getVideoTracks()[0];
    const oldStream = localStream;
    localStream = next;
    // Replace the outgoing track on the live call so the viewer sees the new screen with no reconnect.
    let replaced = false;
    try {
        const pc = mediaCall && mediaCall.peerConnection;
        const sender = pc && pc.getSenders().find(s => s.track && s.track.kind === 'video');
        if (sender) { await sender.replaceTrack(newTrack); replaced = true; }
    } catch (e) { replaced = false; }
    if (oldStream) { try { oldStream.getTracks().forEach(t => t.stop()); } catch (e) {} }
    if (!replaced && pendingClientId && peer && peer.open) {   // no live call yet — (re)place the call
        handleActiveCall(peer.call(pendingClientId, localStream));
        pendingClientId = null; pendingConn = null;
    }
    newTrack.onended = () => stopSharing(false);
    hostStatusText.textContent = 'Now sharing a different screen.';
    hostStatusMsg.style.color = '#58a6ff';
});

function handleActiveCall(call) {
    mediaCall = call;
    watchPeerConnection(call, 'host-media');
    call.on('close', () => {
        if (localStream) {
            hostStatusText.textContent = 'Client disconnected. Still sharing, waiting for new client...';
            hostStatusMsg.style.color = '#58a6ff';
        }
    });
}

// Client Mode: Connect
function cancelAutoRetry() { autoRetry = null; clearTimeout(autoRetryTimer); }
function scheduleAutoRetry() {
    clearTimeout(autoRetryTimer);
    if (!autoRetry) return;
    autoRetryTimer = setTimeout(() => {
        if (currentMode === 'client' && autoRetry && !isConnected) connectToHost(autoRetry.id, autoRetry.key, true);
    }, 8000);
}

let relaySearch = null; // the host being looked for, and how many other relays were tried
// Coming back to the page (phones drop the link in the background): return to the main relay with a fresh link.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || currentMode !== 'client' || isConnected) return;
    if (peer && peer.open && signalingIndex % getSignalingList().length === 0) return;
    if (relaySearch && relaySearch.pending) return;
    initPeer();
});

// Fill the .exe version picker from GitHub Releases (assets named aerosync-host*.exe). Stays hidden until a release has one.
(async function initExeVersions() {
    const wrap = document.getElementById('exe-version-wrap'), sel = document.getElementById('exe-version'), dl = document.getElementById('exe-download');
    if (!wrap || !sel || !dl) return;
    try {
        const r = await fetch('https://api.github.com/repos/purnappc9/remote/releases?per_page=30', { headers: { Accept: 'application/vnd.github+json' } });
        if (!r.ok) return;
        const opts = [];
        for (const rel of await r.json()) {
            const asset = (rel.assets || []).find(a => /aerosync-host.*\.exe$/i.test(a.name));
            if (asset) opts.push({ tag: rel.tag_name, url: asset.browser_download_url });
        }
        if (!opts.length) return;
        sel.innerHTML = opts.map((o, i) => '<option value="' + i + '">' + escHtml(o.tag) + (i === 0 ? ' (latest)' : '') + '</option>').join('');
        const apply = () => { dl.href = opts[sel.value | 0].url; };
        sel.addEventListener('change', apply); apply();
        wrap.style.display = 'block';
    } catch (e) { /* offline or rate-limited: leave the installer button as the only option */ }
})();

// A password-protected (.exe) host refused us: ask for the password or a temporary access name, then retry that host.
function promptAccessAndRetry() {
    const target = relaySearch && relaySearch.id;
    if (!target) return;
    const existing = document.getElementById('access-modal'); if (existing) existing.remove();
    const ov = document.createElement('div');
    ov.id = 'access-modal';
    ov.style.cssText = 'position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.6);';
    ov.innerHTML = '<div style="background:#161b22;border:1px solid #30363d;border-radius:12px;padding:20px;width:min(90vw,340px);color:#c9d1d9;box-shadow:0 10px 40px rgba(0,0,0,0.5);">'
        + '<div style="font-size:1rem;font-weight:600;margin-bottom:4px;">This system needs access</div>'
        + '<div style="font-size:0.8rem;color:#8b949e;margin-bottom:14px;">Enter the connect password, or a temporary access name.</div>'
        + '<label style="font-size:0.75rem;color:#8b949e;">Password</label>'
        + '<input id="access-pw" type="password" autocomplete="off" style="width:100%;box-sizing:border-box;margin:4px 0 12px;">'
        + '<div style="text-align:center;font-size:0.72rem;color:#6e7681;margin-bottom:8px;">— or —</div>'
        + '<label style="font-size:0.75rem;color:#8b949e;">Temporary access name</label>'
        + '<input id="access-temp" type="text" autocomplete="off" placeholder="tmp-xxxxx" style="width:100%;box-sizing:border-box;margin:4px 0 16px;">'
        + '<div style="display:flex;gap:8px;">'
        + '<button id="access-cancel" style="flex:1;padding:9px;border-radius:8px;border:1px solid #30363d;background:transparent;color:#c9d1d9;cursor:pointer;">Cancel</button>'
        + '<button id="access-go" style="flex:1;padding:9px;border-radius:8px;border:none;background:#238636;color:#fff;cursor:pointer;">Connect</button>'
        + '</div></div>';
    document.body.appendChild(ov);
    const pw = ov.querySelector('#access-pw'), temp = ov.querySelector('#access-temp');
    pw.focus();
    const close = () => ov.remove();
    const submit = () => {
        const p = pw.value, t = temp.value.trim();
        if (!p && !t) { pw.focus(); return; }
        pendingAccess = { forId: target, cred: p ? { password: p } : { tempUser: t } };
        close();
        connectToHost(target, (relaySearch && relaySearch.key) || '', false);
    };
    ov.querySelector('#access-cancel').addEventListener('click', close);
    ov.querySelector('#access-go').addEventListener('click', submit);
    pw.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    temp.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
}

function connectToHost(hostId, key, isAuto = false, isRelayHop = false) {
    clearTimeout(autoRetryTimer);
    if (!isRelayHop) relaySearch = { id: hostId, key, isAuto, hops: 0, pending: false };
    autoRetry = isAuto ? { id: hostId, key } : null;
    hostIdInput.value = hostId;
    hostKeyInput.value = key || '';

    if (!peer || peer.disconnected || !peer.open) {
        clientStatusText.textContent = 'Not connected to signaling yet. Retrying...';
        clientStatusMsg.style.color = '#e3b341';
        if (peer && peer.disconnected) { try { peer.reconnect(); } catch (e) {} }
        if (isAuto) scheduleAutoRetry();
        return;
    }

    clientStatusText.textContent = 'Connecting...';
    clientStatusMsg.style.color = '#58a6ff';
    connectBtn.disabled = true;

    if (dataConnection) { try { dataConnection.close(); } catch (e) {} }
    const conn = peer.connect(hostId, { reliable: true });
    dataConnection = conn;
    diag(`connecting to ${hostId}...`);
    watchPeerConnection(conn, 'client-data');

    // Connection watchdog
    const connectionTimeout = setTimeout(() => {
        if (dataConnection === conn && !conn.open) {
            clientStatusText.textContent = 'Could not reach host. Network blocks direct connections: add a TURN server in Network Settings on BOTH devices (see help there), or check the ID.';
            clientStatusMsg.style.color = '#e3b341';
            connectBtn.disabled = false;
            scheduleAutoRetry();
        }
    }, 20000);

    conn.on('open', () => {
        clearTimeout(connectionTimeout);
        clientStatusText.textContent = 'Requesting stream...';
        setTimeout(async () => {
            let pubKey; // hosts before 1.1.4 ignore it
            try { pubKey = (await getDeviceKey()).pub; } catch (e) { diag('device key unavailable: ' + e.message); }
            if (conn.open) {
                const access = (pendingAccess && pendingAccess.forId === hostId) ? pendingAccess.cred : undefined;
                conn.send({ type: 'system', action: 'request-stream', clientId: peer.id, key: key || '', pubKey, deviceName: describeDevice(), loginToken: pendingLoginToken, access });
            }
        }, 500);
    });

    conn.on('data', async (data) => {
        if (!data || data.type !== 'system') return;
        if (data.action === 'challenge') {
            try {
                const { priv } = await getDeviceKey();
                const msg = new TextEncoder().encode(`aerosync-auth-v1|${conn.peer}|${peer.id}|${String(data.nonce)}`);
                const sig = toHex(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, msg));
                if (conn.open) conn.send({ type: 'system', action: 'challenge-response', sig });
            } catch (e) { diag('could not sign challenge: ' + e.message); }
        } else if (data.action === 'capture-paused') {
            showSessionNote('That PC\'s screen is not available, probably because it is locked. The picture returns after someone unlocks it.', 3600000);
        } else if (data.action === 'capture-resumed') {
            showSessionNote('The picture is back.', 2500);
            remoteVideo.play().catch(() => {});
        } else if (data.action === 'admin-result') {
            const ab = document.getElementById('admin-btn');
            if (ab) { ab.disabled = false; ab.textContent = '🛡️ Request admin'; }
            if (data.state === 'already-admin') showSessionNote('This host already runs as administrator — admin apps are controllable.', 4000);
            else if (data.state === 'prompting') showSessionNote('A Windows permission prompt is showing on the host. Once someone there approves it, reconnect for admin control.', 8000);
            else if (data.state === 'disabled') showSessionNote('This host has admin requests turned off.', 4000);
            else if (data.state === 'unsupported') showSessionNote('Admin mode is Windows-only; this host can\'t elevate.', 4000);
            else showSessionNote(data.msg || 'Admin request could not be completed.', 4000);
        } else if (data.action === 'caps') {
            cmdEnabled = !!data.remoteCommands;  // no visible button; the hidden shortcut only works when this is true
        } else if (data.action === 'command-result') {
            renderCmdResult(data);
        } else if (data.action === 'devices-result') {
            const cb = pendingDevices[data.rid];
            if (cb) { delete pendingDevices[data.rid]; cb(data); }
        } else if (data.action === 'clipboard-data') {
            const hostText = data.text || '';
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(hostText)
                    .then(() => showSessionNote('Host clipboard copied to this device', 2000))
                    .catch(() => clipboardBox('out', hostText));   // async write blocked outside a gesture → manual copy
            } else { clipboardBox('out', hostText); }
        } else if (data.action === 'file-begin') {
            incomingFiles[data.rid] = { chunks: [], name: data.name || 'download' };
        } else if (data.action === 'file-chunk') {
            const f = incomingFiles[data.rid];
            if (f) { const bin = atob(data.data || ''); const arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i); f.chunks.push(arr); }
        } else if (data.action === 'file-end') {
            const f = incomingFiles[data.rid]; delete incomingFiles[data.rid];
            if (!data.ok) { showSessionNote('Download failed: ' + (data.msg || ''), 4000); }
            else if (f) {
                const blob = new Blob(f.chunks);
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a'); a.href = url; a.download = data.name || f.name || 'download';
                document.body.appendChild(a); a.click(); a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 10000);
                showSessionNote('Downloaded ' + (data.name || f.name || 'file'), 2500);
            }
        } else if (data.action === 'file-result') {
            showSessionNote(data.ok ? ('File sent — ' + (data.msg || 'saved on host')) : ('Upload failed: ' + (data.msg || '')), 4000);
        } else if (data.action === 'control-paused') {
            if (isControlEnabled) showSessionNote('Someone is using that PC. Your control is paused until they stop for 3 seconds.', 2500);
        } else if (data.action === 'approval-pending') {
            clientStatusText.textContent = 'Waiting for approval: click Approve on the host PC. You only do this once.';
            clientStatusMsg.style.color = '#e3b341';
        } else if (data.action === 'auth-failed') {
            cancelAutoRetry();
            keepClientStatus = true;
            clientStatusText.textContent = AUTH_MESSAGES[data.reason] || (data.locked ? 'Too many wrong keys. Wait a minute and retry.' : 'Wrong Access Key for this host.');
            clientStatusMsg.style.color = '#f85149';
            connectBtn.disabled = false;
            if (data.reason === 'access') { pendingAccess = null; promptAccessAndRetry(); }
        } else if (data.action === 'waiting') {
            clientStatusText.textContent = data.reason === 'no-screen'
                ? 'Connected, but that PC\'s screen is not available, probably because it is locked. The picture appears after someone unlocks it.'
                : 'Host is online - waiting for the host to click Start Sharing...';
            clientStatusMsg.style.color = '#58a6ff';
        }
    });

    conn.on('close', () => { if (dataConnection === conn) resetUI(); });
}

connectBtn.addEventListener('click', () => {
    const typed = hostIdInput.value.trim();
    const key = hostKeyInput.value.trim();
    if (!typed) {
        clientStatusText.textContent = 'Please enter a username or email';
        clientStatusMsg.style.color = '#f85149';
        return;
    }
    // New manual connect: drop the previous target first, or its auto-retry / relay-hop keeps
    // pulling back to the old host and the newly typed username never takes over.
    cancelAutoRetry(); relaySearch = null; pendingAccess = null;
    if (dataConnection && !dataConnection.open) { try { dataConnection.close(); } catch (e) {} dataConnection = null; }
    // A full device id connects straight through; a username opens the systems picker.
    if (isDeviceId(typed)) {
        const hostId = aeroId(typed);
        if (saveDeviceCheck.checked) saveDevice(hostId, key, deviceNameInput.value.trim() || typed);
        connectToHost(hostId, key, false);
        return;
    }
    resolveSystems(typed, key);
});

if (systemsRefresh) systemsRefresh.addEventListener('click', () => {
    if (lastResolve.typed) resolveSystems(lastResolve.typed, lastResolve.key);
});

// Saved devices list
function saveDevice(id, key, name) {
    const list = lsGet(LS_DEVICES, []);
    const dev = { id, key, name: (name || id).slice(0, 40) };
    const i = list.findIndex(d => d.id === id);
    if (i >= 0) list[i] = dev; else list.push(dev);
    lsSet(LS_DEVICES, list);
    lsSet(LS_LAST, id);
    renderSavedDevices();
}

function renderSavedDevices() {
    const list = lsGet(LS_DEVICES, []);
    savedDevicesEl.textContent = '';
    savedDevicesWrap.classList.toggle('hidden', list.length === 0);
    list.forEach(dev => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex; align-items:center; gap:8px; padding:6px 0; border-bottom:1px solid rgba(255,255,255,0.08);';
        const label = document.createElement('span');
        label.style.cssText = 'flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#c9d1d9;';
        label.textContent = dev.name;
        label.title = dev.id;
        const go = document.createElement('button');
        go.textContent = 'Connect';
        go.className = 'menu-btn';
        go.style.cssText = 'width:auto; padding:4px 10px;';
        go.addEventListener('click', () => { pendingLoginToken = ''; lsSet(LS_LAST, dev.id); connectToHost(dev.id, dev.key, false); });
        const del = document.createElement('button');
        del.textContent = '\u2715';
        del.title = 'Remove';
        del.className = 'menu-btn';
        del.style.cssText = 'width:auto; padding:4px 8px;';
        del.addEventListener('click', () => {
            lsSet(LS_DEVICES, lsGet(LS_DEVICES, []).filter(d => d.id !== dev.id));
            if (lsGet(LS_LAST, null) === dev.id) localStorage.removeItem(LS_LAST);
            renderSavedDevices();
        });
        row.append(label, go, del);
        savedDevicesEl.appendChild(row);
    });
}

autoConnectCheck.addEventListener('change', () => lsSet(LS_AUTO, autoConnectCheck.checked));

// Host Mode: register / unregister this device
function renderHostRegistration() {
    const reg = getHostReg();
    hostUnregisteredBox.classList.toggle('hidden', !!reg);
    hostRegisteredBox.classList.toggle('hidden', !reg);
    if (reg) { hostKeyDisplay.textContent = reg.key; hostRegName.textContent = `${reg.name} (${reg.id})`; }
}

registerDeviceBtn.addEventListener('click', () => {
    if (localStream) { alert('Stop sharing first, then register.'); return; }
    const uname = hostUsernameInput ? hostUsernameInput.value.trim() : '';
    const unameId = aeroId(uname);
    const id = unameId || ('as-' + randomToken(10, 'abcdefghjkmnpqrstuvwxyz23456789'));
    const reg = {
        uid: (crypto.randomUUID ? crypto.randomUUID() : randomToken(32, 'abcdef0123456789')),
        id,
        key: randomToken(10, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'),
        name: (hostDeviceNameInput.value.trim() || uname || 'My device').slice(0, 40),
        username: uname
    };
    lsSet(LS_HOST_REG, reg);
    if (useSessionIdCheck) useSessionIdCheck.checked = false; // just registered -> use the username id
    renderHostRegistration();
    initPeer(reg.id);
});

unregisterDeviceBtn.addEventListener('click', () => {
    if (localStream) { alert('Stop sharing first, then unregister.'); return; }
    if (!confirm('Unregister this device? Saved copies on other devices will stop working.')) return;
    localStorage.removeItem(LS_HOST_REG);
    if (useSessionIdCheck) useSessionIdCheck.checked = true; // no username now -> session id
    renderHostRegistration();
    initPeer(generateShortId());
});

copyHostInfoBtn.addEventListener('click', async () => {
    const reg = getHostReg(); if (!reg) return;
    try { await navigator.clipboard.writeText(`ID: ${reg.id}\nAccess Key: ${reg.key}`); copyHostInfoBtn.textContent = 'Copied'; }
    catch (e) { copyHostInfoBtn.textContent = 'Copy failed - select the key manually'; }
    setTimeout(() => { copyHostInfoBtn.textContent = 'Copy ID + Key'; }, 2000);
});

disconnectBtn.addEventListener('click', () => { cancelAutoRetry(); resetUI(); });

// ---- Lock button: locks the remote Windows session (Win+L equivalent). No elevation needed -
// LockWorkStation is callable by the logged-in user's own process. Routed as a 'command' message
// so host.js/aerosync-host.js can tell it apart from ordinary mouse/keyboard input.
const lockBtn = document.getElementById('lock-btn');
const adminBtn = document.getElementById('admin-btn');
if (adminBtn) adminBtn.addEventListener('click', () => { // works in view only too; host approves locally
    if (isConnected && dataConnection && dataConnection.open) {
        dataConnection.send({ type: 'command', action: 'request-admin' });
        adminBtn.disabled = true; adminBtn.textContent = '🛡️ Requesting…';
        showSessionNote('Asked the host for admin. Watch for a Windows permission prompt on the host — approve it there (no password is sent).', 7000);
    }
    adminBtn.blur();
});
if (lockBtn) lockBtn.addEventListener('click', () => { // works in view only too
    if (isConnected && dataConnection && dataConnection.open) dataConnection.send({ type: 'command', action: 'lock' });
});

// Clipboard sync buttons (work in view-only too).
const clipToHost = document.getElementById('clip-to-host');
const clipFromHost = document.getElementById('clip-from-host');
let clipRid = 0;
const incomingFiles = {}; let fileRid = 0;
// Fallback clipboard box. Browsers block navigator.clipboard when it isn't inside a user gesture
// (pulling the host clipboard happens in an async network callback, so writeText throws) and some
// browsers can't readText at all — this textarea covers both: copy-out (readonly) and paste-in (editable).
function clipboardBox(mode, text) {
    const old = document.getElementById('clip-box'); if (old) old.remove();
    const out = mode === 'out';
    const ov = document.createElement('div');
    ov.id = 'clip-box';
    ov.style.cssText = 'position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.6);';
    ov.innerHTML = '<div style="background:#161b22;border:1px solid #30363d;border-radius:12px;padding:16px;width:min(92vw,440px);color:#c9d1d9;">'
        + '<div style="font-size:0.9rem;font-weight:600;margin-bottom:8px;">' + (out ? 'Host clipboard — copy it here' : 'Paste text to send to the host') + '</div>'
        + '<textarea id="clip-box-text" ' + (out ? 'readonly' : 'placeholder="Paste here (Ctrl+V), then Send"') + ' style="width:100%;height:130px;box-sizing:border-box;background:#0d1117;color:#c9d1d9;border:1px solid #30363d;border-radius:8px;padding:8px;font-family:monospace;font-size:0.8rem;"></textarea>'
        + '<div style="display:flex;gap:8px;margin-top:10px;">'
        + '<button id="clip-box-go" style="flex:1;padding:9px;border-radius:8px;border:none;background:#238636;color:#fff;cursor:pointer;">' + (out ? 'Copy' : 'Send to host') + '</button>'
        + '<button id="clip-box-close" style="flex:1;padding:9px;border-radius:8px;border:1px solid #30363d;background:transparent;color:#c9d1d9;cursor:pointer;">Close</button>'
        + '</div></div>';
    document.body.appendChild(ov);
    const ta = ov.querySelector('#clip-box-text');
    if (out) { ta.value = text || ''; ta.focus(); ta.select(); } else ta.focus();
    ov.querySelector('#clip-box-close').addEventListener('click', () => ov.remove());
    ov.querySelector('#clip-box-go').addEventListener('click', () => {
        if (out) {
            ta.focus(); ta.select();
            let ok = false; try { ok = document.execCommand('copy'); } catch (e) {}
            if (ok) { showSessionNote('Copied', 1500); ov.remove(); }
            else if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(ta.value).then(() => { showSessionNote('Copied', 1500); ov.remove(); }).catch(() => showSessionNote('Press Ctrl+C to copy', 2500));
            else showSessionNote('Press Ctrl+C to copy', 2500);
        } else {
            if (dataConnection && dataConnection.open) { dataConnection.send({ type: 'clipboard', action: 'set', text: ta.value }); showSessionNote('Sent clipboard to host', 2000); }
            ov.remove();
        }
    });
}
if (clipToHost) clipToHost.addEventListener('click', () => {
    if (!isConnected || !dataConnection || !dataConnection.open) return;
    if (!navigator.clipboard || !navigator.clipboard.readText) { clipboardBox('in'); return; }
    navigator.clipboard.readText()
        .then(t => { dataConnection.send({ type: 'clipboard', action: 'set', text: t }); showSessionNote('Sent clipboard to host', 2000); })
        .catch(() => clipboardBox('in'));   // permission denied / not focused → let the user paste manually
});
if (clipFromHost) clipFromHost.addEventListener('click', () => {
    if (!isConnected || !dataConnection || !dataConnection.open) return;
    dataConnection.send({ type: 'clipboard', action: 'get', rid: ++clipRid });
});

// File transfer buttons.
const fileToHostBtn = document.getElementById('file-to-host');
const fileUploadInput = document.getElementById('file-upload-input');
const fileFromHostBtn = document.getElementById('file-from-host');
if (fileToHostBtn && fileUploadInput) {
    fileToHostBtn.addEventListener('click', () => { if (isConnected) fileUploadInput.click(); });
    fileUploadInput.addEventListener('change', async () => {
        const f = fileUploadInput.files && fileUploadInput.files[0];
        if (!f || !isConnected || !dataConnection || !dataConnection.open) return;
        const rid = ++fileRid;
        dataConnection.send({ type: 'file', action: 'upload-begin', name: f.name, rid });
        showSessionNote('Sending "' + f.name + '" to host…', 2500);
        try {
            const buf = new Uint8Array(await f.arrayBuffer());
            const CHUNK = 48 * 1024;
            let n = 0;
            for (let i = 0; i < buf.length; i += CHUNK) {
                const slice = buf.subarray(i, i + CHUNK);
                let bin = ''; for (let j = 0; j < slice.length; j++) bin += String.fromCharCode(slice[j]);
                dataConnection.send({ type: 'file', action: 'upload-chunk', rid, data: btoa(bin) });
                if ((++n % 32) === 0) await new Promise(r => setTimeout(r, 5));  // let the channel flush
            }
            dataConnection.send({ type: 'file', action: 'upload-end', rid });
        } catch (e) { showSessionNote('Could not read file: ' + e.message, 4000); }
        fileUploadInput.value = '';
    });
}
function downloadHostFile(p) {
    if (!p || !isConnected || !dataConnection || !dataConnection.open) return;
    const rid = ++fileRid;
    incomingFiles[rid] = { chunks: [], name: '' };
    dataConnection.send({ type: 'file', action: 'download', path: p, rid });
    showSessionNote('Requesting file from host…', 2500);
}
if (fileFromHostBtn) fileFromHostBtn.addEventListener('click', () => {
    if (!isConnected || !dataConnection || !dataConnection.open) return;
    const p = window.prompt("Download from host — enter the full file path, or just a file name in the host's Downloads folder:");
    if (p) downloadHostFile(p);
});

// ---------- Devices panel: browse the host's drives, peripherals and LAN ----------
let devRid = 0; const pendingDevices = {};
function devReq(op, path) {
    return new Promise(resolve => {
        if (!dataConnection || !dataConnection.open) return resolve({ ok: false, items: [], msg: 'Not connected' });
        const rid = ++devRid; pendingDevices[rid] = resolve;
        dataConnection.send({ type: 'devices', op, path, rid });
        setTimeout(() => { if (pendingDevices[rid]) { delete pendingDevices[rid]; resolve({ ok: false, items: [], msg: 'Timed out' }); } }, 27000);
    });
}
function fmtBytes(n) { n = Number(n) || 0; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return (i ? n.toFixed(1) : n) + ' ' + u[i]; }
function openDevices() {
    if (!isConnected) return;
    const old = document.getElementById('dev-modal'); if (old) old.remove();
    const ov = document.createElement('div');
    ov.id = 'dev-modal';
    ov.style.cssText = 'position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.6);';
    ov.innerHTML = '<div style="background:#161b22;border:1px solid #30363d;border-radius:12px;width:min(94vw,640px);max-height:86vh;display:flex;flex-direction:column;color:#c9d1d9;box-shadow:0 12px 48px rgba(0,0,0,0.6);">'
        + '<div style="display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid #30363d;">'
        + '<strong style="flex:1;">Host devices</strong>'
        + '<button class="dev-tab secondary-btn" data-tab="displays" style="padding:4px 10px;">Screens</button>'
        + '<button class="dev-tab secondary-btn" data-tab="drives" style="padding:4px 10px;">Storage</button>'
        + '<button class="dev-tab secondary-btn" data-tab="peripherals" style="padding:4px 10px;">Peripherals</button>'
        + '<button class="dev-tab secondary-btn" data-tab="lan" style="padding:4px 10px;">Network</button>'
        + '<button id="dev-close" class="secondary-btn" style="padding:4px 10px;">✕</button></div>'
        + '<div id="dev-body" style="padding:12px 14px;overflow:auto;min-height:220px;"></div></div>';
    document.body.appendChild(ov);
    ov.querySelector('#dev-close').addEventListener('click', () => ov.remove());
    ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });
    const body = ov.querySelector('#dev-body');
    let curPath = '';
    const setTabs = active => ov.querySelectorAll('.dev-tab').forEach(b => b.style.background = b.getAttribute('data-tab') === active ? '#1f6feb' : '');
    const loading = () => { body.innerHTML = '<div style="color:#8b949e;padding:20px;text-align:center;">Loading…</div>'; };
    const rowsHTML = (items, render) => items.length ? items.map(render).join('') : '<div style="color:#8b949e;padding:16px;">Nothing found.</div>';

    async function showDrives() {
        setTabs('drives'); curPath = ''; loading();
        const r = await devReq('drives');
        if (!r.ok) { body.innerHTML = '<div style="color:#f85149;padding:16px;">' + escHtml(r.msg || 'Could not read drives.') + '</div>'; return; }
        body.innerHTML = '<div style="font-size:0.8rem;color:#8b949e;margin-bottom:8px;">Click a drive to browse it.</div>'
            + rowsHTML(r.items, d => '<div class="dev-row" data-path="' + escHtml(d.path) + '" style="display:flex;gap:10px;align-items:center;padding:9px;border:1px solid #30363d;border-radius:8px;margin-bottom:6px;cursor:pointer;">'
                + '<span style="font-size:1.1rem;">💾</span><div style="flex:1;"><div>' + escHtml(d.name) + (d.label ? ' — ' + escHtml(d.label) : '') + '</div>'
                + '<div style="font-size:0.72rem;color:#8b949e;">' + escHtml(d.kind || '') + (d.total ? ' · ' + fmtBytes(d.free) + ' free of ' + fmtBytes(d.total) : '') + '</div></div></div>');
        body.querySelectorAll('.dev-row').forEach(el => el.addEventListener('click', () => browse(el.getAttribute('data-path'))));
    }
    async function browse(path) {
        curPath = path; loading();
        const r = await devReq('list', path);
        if (!r.ok) { body.innerHTML = '<div style="color:#f85149;padding:12px;">' + escHtml(r.msg || 'Cannot open that folder.') + '</div>' + backBar(path); body.querySelectorAll('[data-act]').forEach(wireNav); return; }
        const up = path.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '') || path.slice(0, 3);
        body.innerHTML = backBar(path)
            + '<div class="dev-row" data-act="up" data-path="' + escHtml(up) + '" style="padding:8px 9px;border:1px solid #30363d;border-radius:8px;margin-bottom:6px;cursor:pointer;color:#8b949e;">⬆ Up one folder</div>'
            + rowsHTML(r.items, it => '<div class="dev-row" data-act="' + (it.dir ? 'dir' : 'file') + '" data-path="' + escHtml(it.path) + '" style="display:flex;gap:10px;align-items:center;padding:8px 9px;border:1px solid #30363d;border-radius:8px;margin-bottom:5px;cursor:pointer;">'
                + '<span>' + (it.dir ? '📁' : '📄') + '</span><div style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escHtml(it.name) + '</div>'
                + (it.dir ? '' : '<span style="font-size:0.72rem;color:#8b949e;">' + fmtBytes(it.size) + ' · ⬇</span>') + '</div>');
        body.querySelectorAll('[data-act]').forEach(wireNav);
    }
    function backBar(path) { return '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;"><button data-act="drives" class="secondary-btn" style="padding:3px 9px;">◀ Drives</button><span style="font-size:0.76rem;color:#8b949e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escHtml(path) + '</span></div>'; }
    function wireNav(el) {
        const act = el.getAttribute('data-act'), p = el.getAttribute('data-path');
        el.addEventListener('click', () => {
            if (act === 'drives') showDrives();
            else if (act === 'dir' || act === 'up') browse(p);
            else if (act === 'file') { downloadHostFile(p); showSessionNote('Downloading ' + p.split(/[\\/]/).pop(), 2500); }
        });
    }
    async function showList(op, icon, sub) {
        setTabs(op); loading();
        const r = await devReq(op);
        if (!r.ok) { body.innerHTML = '<div style="color:#f85149;padding:16px;">' + escHtml(r.msg || 'Could not read.') + '</div>'; return; }
        body.innerHTML = (sub ? '<div style="font-size:0.8rem;color:#8b949e;margin-bottom:8px;">' + sub + '</div>' : '')
            + rowsHTML(r.items, it => '<div style="display:flex;gap:10px;align-items:center;padding:8px 9px;border:1px solid #30363d;border-radius:8px;margin-bottom:5px;">'
                + '<span>' + icon(it) + '</span><div style="flex:1;"><div>' + escHtml(it.name || '(unnamed)') + '</div>'
                + '<div style="font-size:0.72rem;color:#8b949e;">' + escHtml([it.kind, it.status, it.ip, it.mac].filter(Boolean).join(' · ')) + '</div></div></div>');
    }
    const pIcon = it => ({ Camera: '📷', Mouse: '🖱️', Keyboard: '⌨️', Printer: '🖨️', USB: '🔌', DiskDrive: '💽', AudioEndpoint: '🔊', Media: '🎵', Monitor: '🖥️', Bluetooth: '📶', Image: '📷' }[it.kind] || '🔧');
    async function showScreens() {
        setTabs('displays'); loading();
        const r = await devReq('displays');
        if (!r.ok) { body.innerHTML = '<div style="color:#f85149;padding:16px;">' + escHtml(r.msg || 'Could not read displays.') + '</div>'; return; }
        const cur = r.cur || 'Entire screen';
        const opts = [{ name: 'Entire screen', res: 'primary / default' }].concat(r.items || []);
        body.innerHTML = '<div style="font-size:0.8rem;color:#8b949e;margin-bottom:8px;">Pick which monitor the host shares. Switching reconnects the view for a moment.</div>'
            + opts.map(d => { const active = d.name === cur; return '<div class="dev-screen" data-src="' + escHtml(d.name) + '" style="display:flex;gap:10px;align-items:center;padding:10px;border:1px solid ' + (active ? '#1f6feb' : '#30363d') + ';border-radius:8px;margin-bottom:6px;cursor:pointer;">'
                + '<span style="font-size:1.1rem;">🖥️</span><div style="flex:1;"><div>' + escHtml(d.name) + (d.primary ? ' (primary)' : '') + (active ? ' — now sharing' : '') + '</div>'
                + '<div style="font-size:0.72rem;color:#8b949e;">' + escHtml(d.res || '') + '</div></div>' + (active ? '<span style="color:#1f6feb;">●</span>' : '') + '</div>'; }).join('');
        body.querySelectorAll('.dev-screen').forEach(el => el.addEventListener('click', async () => {
            const src = el.getAttribute('data-src');
            await devReq('set-display', src);
            showSessionNote('Switching to ' + src + ' — the view will reconnect shortly.', 4000);
            ov.remove();
        }));
    }
    ov.querySelectorAll('.dev-tab').forEach(b => b.addEventListener('click', () => {
        const t = b.getAttribute('data-tab');
        if (t === 'displays') showScreens();
        else if (t === 'drives') showDrives();
        else if (t === 'peripherals') showList('peripherals', pIcon, 'Devices plugged into the host (listing only).');
        else showList('lan', () => '🌐', 'Other devices seen on the host’s local network.');
    }));
    showScreens();
}
const devicesBtn = document.getElementById('devices-btn');
if (devicesBtn) devicesBtn.addEventListener('click', openDevices);

// ---- Remote command box: send a command for the host to run. It runs at the host's rights, so if the
// host is elevated (setup default) it runs as administrator with no UAC prompt. Shown only when the host
// reports it allows remote commands (the 'caps' message). Works in view-only too.
const cmdPanel = document.getElementById('cmd-panel');
const cmdInput = document.getElementById('cmd-input');
const cmdRun = document.getElementById('cmd-run');
const cmdOutput = document.getElementById('cmd-output');
const cmdClear = document.getElementById('cmd-clear');
const cmdClose = document.getElementById('cmd-close');
const cmdHelp = document.getElementById('cmd-help');
const cmdModeBtn = document.getElementById('cmd-mode');
const cmdCwdEl = document.getElementById('cmd-cwd');
function showCmdHelp() {
    appendCmd([
        'Commands run on the host as its account — admin (no UAC) if the host is elevated.',
        'Examples:',
        '  whoami /groups     account + elevation (look for "High Mandatory Level")',
        '  systeminfo         OS, uptime, memory',
        '  tasklist           running processes',
        '  ipconfig /all      network configuration',
        '  Get-Service        Windows services',
        '  start notepad      launch an app on the host',
        'Toggle box: Option+Shift+C (Mac) / Ctrl+Shift+` (Windows).  Clear = wipe output.  ✕ = close.',
        ''
    ].join('\n'));
    if (cmdInput) cmdInput.focus();
}
function appendCmd(text) { if (cmdOutput) { cmdOutput.textContent += text; cmdOutput.scrollTop = cmdOutput.scrollHeight; } }
function renderCmdResult(data) {
    if (cmdRun) cmdRun.disabled = false;
    if (data.cwd && cmdCwdEl) cmdCwdEl.textContent = data.cwd;
    const tag = data.ok ? '' : '[exit ' + (data.code != null ? data.code : '?') + '] ';
    appendCmd(tag + (data.out || '') + '\n');
}
function sendCmd() {
    const v = (cmdInput && cmdInput.value || '').trim();
    if (!v || !isConnected || !dataConnection || !dataConnection.open) return;
    if (v === 'help' || v === '?') { appendCmd('$ ' + v + '\n'); showCmdHelp(); if (cmdInput) cmdInput.value = ''; return; }
    appendCmd('$ ' + v + '\n');
    dataConnection.send({ type: 'command', action: 'run-command', cmd: v, rid: ++cmdRid, mode: cmdMode });
    if (cmdInput) cmdInput.value = '';
    if (cmdRun) cmdRun.disabled = true;
}
// Hidden by design — there is NO visible button. The command box reveals only via a shortcut the
// operator knows, and only when the host allows remote commands. Two triggers, both layout-independent
// (checked on e.code): Ctrl/Cmd+Shift+` (Windows) and Option(Alt)+Shift+C (Mac). Capture phase +
// stopImmediatePropagation so the combo is never forwarded to the host as keystrokes.
window.addEventListener('keydown', (e) => {
    const backtick = (e.ctrlKey || e.metaKey) && e.shiftKey && (e.code === 'Backquote' || e.key === '`' || e.key === '~');
    const optC = e.altKey && e.shiftKey && e.code === 'KeyC';   // Mac: Option+Shift+C
    if (backtick || optC) {
        if (!cmdEnabled || !isConnected) return;   // silently do nothing unless the host allows it
        e.preventDefault(); e.stopImmediatePropagation();
        if (cmdPanel) cmdPanel.classList.toggle('hidden');
        if (cmdInput && cmdPanel && !cmdPanel.classList.contains('hidden')) cmdInput.focus();
    }
}, true);
if (cmdRun) cmdRun.addEventListener('click', sendCmd);
if (cmdInput) cmdInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendCmd(); } });
if (cmdClear) cmdClear.addEventListener('click', () => { if (cmdOutput) cmdOutput.textContent = ''; if (cmdInput) cmdInput.focus(); });
if (cmdClose) cmdClose.addEventListener('click', () => { if (cmdPanel) cmdPanel.classList.add('hidden'); });
if (cmdHelp) cmdHelp.addEventListener('click', showCmdHelp);
if (cmdModeBtn) cmdModeBtn.addEventListener('click', () => {
    cmdMode = cmdMode === 'admin' ? 'user' : 'admin';
    cmdModeBtn.textContent = cmdMode === 'admin' ? 'Admin' : 'User';
    cmdModeBtn.title = cmdMode === 'admin'
        ? 'Running as administrator — click to run as the logged-in user'
        : 'Running as the logged-in user — click to run as administrator';
});
// Mobile reveal: phones have no key chord, so long-press (~0.7s) the top bar toggles the console.
// On the top bar (not the video) so it never clashes with touch control. Still gated on the host allowing it.
(function () {
    const bar = document.querySelector('.top-bar');
    if (!bar) return;
    let t = null;
    const cancel = () => { if (t) { clearTimeout(t); t = null; } };
    bar.addEventListener('touchstart', () => {
        cancel();
        t = setTimeout(() => {
            t = null;
            if (!cmdEnabled || !isConnected) return;
            if (cmdPanel) cmdPanel.classList.toggle('hidden');
            if (cmdInput && cmdPanel && !cmdPanel.classList.contains('hidden')) cmdInput.focus();
        }, 700);
    }, { passive: true });
    bar.addEventListener('touchend', cancel);
    bar.addEventListener('touchmove', cancel, { passive: true });
    bar.addEventListener('touchcancel', cancel);
})();

// ---- Fullscreen + Keyboard Lock: lets Alt+Tab, Alt+F4, the Windows key, etc. reach the remote
// system instead of being caught by the local browser/OS. Keyboard Lock only works in Chromium
// browsers (Edge/Chrome) and only while the page is fullscreen; elsewhere it's skipped silently -
// fullscreen alone still helps (removes the local browser chrome / tab-switch temptation).
// True OS-level combos (Ctrl+Alt+Del, Win+L) can never be captured by any browser; see the
// dedicated Lock / Ctrl+Alt+Del buttons for those.
const fullscreenBtn = document.getElementById('fullscreen-btn');
const videoWrapperEl = document.getElementById('video-wrapper');
let keyboardLocked = false;
let pseudoFull = false;   // CSS fallback used where the Fullscreen API isn't available (e.g. iOS Safari on a div)

// Pseudo-fullscreen: make the video fill the viewport via CSS. Works on every mobile browser, including
// iOS where element.requestFullscreen() silently fails. Adds its own floating Exit button, since the
// top-bar button gets covered.
function applyPseudoFull(on) {
    pseudoFull = on;
    if (!videoWrapperEl) return;
    videoWrapperEl.classList.toggle('pseudo-fullscreen', on);
    let ex = document.getElementById('pseudo-full-exit');
    if (on && !ex) {
        ex = document.createElement('button');
        ex.id = 'pseudo-full-exit';
        ex.textContent = '⛶ Exit';
        ex.style.cssText = 'position:absolute;top:10px;right:10px;z-index:10000;padding:9px 14px;border-radius:8px;border:1px solid rgba(255,255,255,0.35);background:rgba(0,0,0,0.6);color:#fff;font-size:0.9rem;';
        ex.addEventListener('click', (e) => { e.stopPropagation(); exitFullscreenControl(); });
        videoWrapperEl.appendChild(ex);
    } else if (!on && ex) { ex.remove(); }
}

async function enterFullscreenControl() {
    let real = false;
    try {
        if (videoWrapperEl.requestFullscreen && document.fullscreenEnabled) { await videoWrapperEl.requestFullscreen(); real = true; }
        else if (videoWrapperEl.webkitRequestFullscreen) { videoWrapperEl.webkitRequestFullscreen(); real = !!document.webkitFullscreenElement; }
    } catch (e) { diag('fullscreen request failed: ' + (e && e.message)); real = false; }
    if (!real && !document.fullscreenElement) applyPseudoFull(true);   // mobile / iOS fallback
    if (navigator.keyboard && navigator.keyboard.lock) {
        try { await navigator.keyboard.lock(); keyboardLocked = true; }
        catch (e) { diag('keyboard lock unavailable: ' + (e && e.message)); }
    }
    updateFullscreenBtn();
}

function exitFullscreenControl() {
    if (keyboardLocked && navigator.keyboard && navigator.keyboard.unlock) {
        try { navigator.keyboard.unlock(); } catch (e) {}
        keyboardLocked = false;
    }
    if (document.fullscreenElement) { try { document.exitFullscreen(); } catch (e) {} }
    if (pseudoFull) applyPseudoFull(false);
    updateFullscreenBtn();
}

function updateFullscreenBtn() {
    if (!fullscreenBtn) return;
    const isFull = !!document.fullscreenElement || pseudoFull;
    fullscreenBtn.textContent = isFull ? '⛶ Exit Fullscreen' : '⛶ Fullscreen';
}

if (fullscreenBtn) {
    fullscreenBtn.addEventListener('click', () => {
        if (document.fullscreenElement || pseudoFull) exitFullscreenControl();
        else enterFullscreenControl();
    });
}

document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && keyboardLocked) {
        // Exited fullscreen some other way (e.g. OS-level override) - release the lock too.
        if (navigator.keyboard && navigator.keyboard.unlock) { try { navigator.keyboard.unlock(); } catch (e) {} }
        keyboardLocked = false;
    }
    updateFullscreenBtn();
});

function resetUI() {
    if (dataConnection) { dataConnection.close(); dataConnection = null; }
    if (mediaCall) { mediaCall.close(); mediaCall = null; }
    if (isRecording) stopRecording();
    
    remoteVideo.srcObject = null;
    remoteStream = null;
    isConnected = false;
    { const ab = document.getElementById('admin-btn'); if (ab) { ab.style.display = 'none'; ab.disabled = false; ab.textContent = '🛡️ Request admin'; } }
    { cmdEnabled = false; cmdMode = 'admin';
      const cp = document.getElementById('cmd-panel'); if (cp) cp.classList.add('hidden');
      const co = document.getElementById('cmd-output'); if (co) co.textContent = '';
      const cr = document.getElementById('cmd-run'); if (cr) cr.disabled = false;
      const cm = document.getElementById('cmd-mode'); if (cm) cm.textContent = 'Admin';
      const cw = document.getElementById('cmd-cwd'); if (cw) cw.textContent = ''; }

    if (currentMode === 'client') {
        showOverlay(clientConnectionOverlay);
        connectBtn.disabled = false;
        if (keepClientStatus) { keepClientStatus = false; }
        else { clientStatusText.textContent = 'Disconnected.'; clientStatusMsg.style.color = '#8b949e'; }
        removeControlListeners();
        setControlMode(false);
    }
}

function resetApp() {
    resetUI();
    if (peer) { peer.destroy(); peer = null; }
    if (localStream) {
        localStream.getTracks().forEach(t => t.stop());
        localStream = null;
    }
    currentMode = 'none';
    showOverlay(roleSelectionOverlay);
    
    // reset Host UI specifically
    webHostIdDisplay.textContent = 'Generating...';
    startShareBtn.classList.add('hidden');
    hostStatusText.textContent = 'Initializing...';
    hostStatusMsg.style.color = '#8b949e';
}

// Registered once: adding it per connection made the button toggle twice after a reconnect.
if (toggleControlBtn) toggleControlBtn.addEventListener('click', () => { setControlMode(!isControlEnabled); toggleControlBtn.blur(); });
let sessionNoteTimer = null;
function showSessionNote(text, ms) {
    const el = document.getElementById('session-note');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(sessionNoteTimer);
    sessionNoteTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function setControlMode(enabled) {
    if (!enabled && isControlEnabled) releaseHeldInput();
    isControlEnabled = enabled;
    if (enabled) {
        document.body.classList.remove('controls-disabled');
        if (toggleControlBtn) {
            toggleControlBtn.textContent = '🖱️ Release control';
            toggleControlBtn.classList.add('active');
        }
    } else {
        document.body.classList.add('controls-disabled');
        if (toggleControlBtn) {
            toggleControlBtn.textContent = '🖱️ Take control';
            toggleControlBtn.classList.remove('active');
        }
    }
}

// Keys still down when control is released would stay stuck on the remote PC, so let go of them first.
const heldInputKeys = new Set();
function releaseHeldInput() {
    heldInputKeys.forEach(key => sendControl('keyboard', { type: 'up', key }));
    heldInputKeys.clear();
}

// OS Control Logic
function sendControl(type, actionData) {
    if (isConnected && isControlEnabled && dataConnection && dataConnection.open) {
        dataConnection.send({
            type: type,
            action: actionData
        });
    }
}

// --- MOUSE CONTROLS ---
const videoRect = () => remoteVideo.getBoundingClientRect();

function getRelativeCoordinates(e) {
    const rect = videoRect();
    // Calculate aspect ratio letterboxing/pillarboxing
    const videoRatio = remoteVideo.videoWidth / remoteVideo.videoHeight;
    const containerRatio = rect.width / rect.height;
    
    let drawWidth = rect.width;
    let drawHeight = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (videoRatio > containerRatio) {
        // Letterboxed (bars top and bottom)
        drawHeight = rect.width / videoRatio;
        offsetY = (rect.height - drawHeight) / 2;
    } else {
        // Pillarboxed (bars sides)
        drawWidth = rect.height * videoRatio;
        offsetX = (rect.width - drawWidth) / 2;
    }

    const rawX = e.clientX - rect.left - offsetX;
    const rawY = e.clientY - rect.top - offsetY;

    // Relative percentage
    const x = Math.max(0, Math.min(1, rawX / drawWidth));
    const y = Math.max(0, Math.min(1, rawY / drawHeight));

    return { x, y };
}

function handleMouseMove(e) {
    if (!isConnected || !isControlEnabled) return;
    const { x, y } = getRelativeCoordinates(e);
    sendControl('mouse', { type: 'move', x, y });
}

function handleMouseDown(e) {
    if (!isConnected) return;
    const { x, y } = getRelativeCoordinates(e);
    const button = e.button === 0 ? 'left' : e.button === 2 ? 'right' : 'middle';
    sendControl('mouse', { type: 'down', button, x, y });
}

function handleMouseUp(e) {
    if (!isConnected) return;
    const { x, y } = getRelativeCoordinates(e);
    const button = e.button === 0 ? 'left' : e.button === 2 ? 'right' : 'middle';
    sendControl('mouse', { type: 'up', button, x, y });
}

function handleWheel(e) {
    if (!isConnected || !isControlEnabled) return;
    e.preventDefault();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;        // delta in lines -> approx px
    else if (e.deltaMode === 2) dy *= 100;  // delta in pages
    dy = Math.max(-600, Math.min(600, Math.round(dy)));
    if (dy) sendControl('mouse', { type: 'wheel', dy });
}

function handleContextMenu(e) {
    e.preventDefault(); // Prevent browser context menu on video
}

// --- KEYBOARD CONTROLS ---
// Don't forward keystrokes to the host while the user is typing in a local text field (e.g. the
// command box) — let those keys reach the input instead.
function typingLocally() {
    const a = document.activeElement;
    return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable);
}
function handleKeyDown(e) {
    if (!isConnected) return;
    if (!isControlEnabled || typingLocally()) return;
    e.preventDefault();
    heldInputKeys.add(e.key);
    sendControl('keyboard', { type: 'down', key: e.key });
}

function handleKeyUp(e) {
    if (!isConnected || !isControlEnabled || typingLocally()) return;
    e.preventDefault();
    heldInputKeys.delete(e.key);
    sendControl('keyboard', { type: 'up', key: e.key });
}

// --- MOBILE TOUCH CONTROLS ---
const mobileControls = document.getElementById('mobile-controls');
const hiddenKeyboardInput = document.getElementById('hidden-keyboard-input');
const keyboardBtn = document.getElementById('mobile-keyboard-btn');
const leftClickBtn = document.getElementById('mobile-left-click');
const rightClickBtn = document.getElementById('mobile-right-click');
const virtualTrackpad = document.getElementById('virtual-trackpad');
const trackpadPanel = document.getElementById('trackpad-panel');
const dragHandle = document.getElementById('drag-handle');
const resizeHandle = document.getElementById('resize-handle');
const hideTrackpadBtn = document.getElementById('hide-trackpad-btn');
const showTrackpadBtn = document.getElementById('show-trackpad-btn');

let isTouchDevice = false;
let lastTouch = null;
const modeBtn = document.getElementById('mobile-mode-btn');

// ---- Direct touch mode: tap the remote screen to click there, drag to move the cursor,
//      two-finger tap = right click, two-finger drag = scroll. Natural on phones. ----
let touchMode = 'direct'; // 'direct' | 'trackpad'
let dtStart = null, dtMoved = false, dtTwo = false, dtScrollY = 0;

// ---------- Annotation: draw on the host's screen to guide them ----------
// The viewer draws on a canvas over the video; each shape is sent (normalized 0..1 to the shared
// screen) over the data channel. A native host paints them on its real screen; everyone also sees
// them echoed in the video. Shapes auto-fade; the laser is a transient dot.
const annotBtn = document.getElementById('annot-btn');
const annotCanvas = document.getElementById('annot-canvas');
const annotBar = document.getElementById('annot-bar');
const annotColorInput = document.getElementById('annot-color');
const ANNOT_TTL = 6000;         // ms a drawn shape stays before fading
let annotOn = false, annotTool = 'laser', annotColor = '#ff3b30';
let annotShapes = [];           // {shape,color,pts:[{x,y}],born} in normalized coords
let annotDrawing = null;        // in-progress shape
let annotRAF = 0, lastLaserSend = 0;

function annotSend(msg) { if (dataConnection && dataConnection.open) { try { dataConnection.send(Object.assign({ type: 'annot' }, msg)); } catch (e) {} } }
function videoContentBox(w, h) {
    const vr = (remoteVideo.videoWidth || 16) / (remoteVideo.videoHeight || 9), cr = w / h;
    let dw = w, dh = h, ox = 0, oy = 0;
    if (vr > cr) { dh = w / vr; oy = (h - dh) / 2; } else { dw = h * vr; ox = (w - dw) / 2; }
    return { ox, oy, dw, dh };
}
function annotResize() {
    const r = annotCanvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    annotCanvas.width = Math.round(r.width * dpr); annotCanvas.height = Math.round(r.height * dpr);
    const ctx = annotCanvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
function drawShape(ctx, box, s, alpha) {
    const P = p => ({ x: box.ox + p.x * box.dw, y: box.oy + p.y * box.dh });
    ctx.save(); ctx.globalAlpha = alpha; ctx.strokeStyle = s.color; ctx.fillStyle = s.color; ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    const pts = s.pts.map(P);
    if (s.shape === 'pen') { ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.stroke(); }
    else if (s.shape === 'rect' && pts.length > 1) { ctx.strokeRect(Math.min(pts[0].x, pts[1].x), Math.min(pts[0].y, pts[1].y), Math.abs(pts[1].x - pts[0].x), Math.abs(pts[1].y - pts[0].y)); }
    else if (s.shape === 'ellipse' && pts.length > 1) { ctx.beginPath(); ctx.ellipse((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2, Math.abs(pts[1].x - pts[0].x) / 2, Math.abs(pts[1].y - pts[0].y) / 2, 0, 0, 2 * Math.PI); ctx.stroke(); }
    else if (s.shape === 'arrow' && pts.length > 1) {
        const a = pts[0], b = pts[1], ang = Math.atan2(b.y - a.y, b.x - a.x), h = 14;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(b.x - h * Math.cos(ang - 0.4), b.y - h * Math.sin(ang - 0.4));
        ctx.lineTo(b.x - h * Math.cos(ang + 0.4), b.y - h * Math.sin(ang + 0.4)); ctx.closePath(); ctx.fill();
    } else if (s.shape === 'laser' && pts.length) { ctx.globalAlpha = alpha; ctx.beginPath(); ctx.arc(pts[0].x, pts[0].y, 9, 0, 2 * Math.PI); ctx.fill(); }
    ctx.restore();
}
function annotRender() {
    annotRAF = 0;
    if (!annotOn) return;
    const ctx = annotCanvas.getContext('2d'), r = annotCanvas.getBoundingClientRect();
    const box = videoContentBox(r.width, r.height), now = Date.now();
    ctx.clearRect(0, 0, r.width, r.height);
    annotShapes = annotShapes.filter(s => s.shape === 'laser' ? (now - s.born < 1200) : (now - s.born < ANNOT_TTL + 600));
    for (const s of annotShapes) {
        const age = now - s.born, life = s.shape === 'laser' ? 1200 : ANNOT_TTL;
        drawShape(ctx, box, s, age < life ? 1 : Math.max(0, 1 - (age - life) / 600));
    }
    if (annotDrawing) drawShape(ctx, box, annotDrawing, 1);
    if (annotShapes.length || annotDrawing) scheduleAnnot();
}
function scheduleAnnot() { if (!annotRAF) annotRAF = requestAnimationFrame(annotRender); }

function setAnnot(on) {
    annotOn = on;
    annotCanvas.classList.toggle('hidden', !on);
    annotBar.classList.toggle('hidden', !on);
    if (annotBtn) annotBtn.classList.toggle('active', on);
    if (on) { annotResize(); scheduleAnnot(); } else { annotShapes = []; annotDrawing = null; annotSend({ op: 'clear' }); }
}
if (annotBtn) annotBtn.addEventListener('click', () => { if (isConnected) setAnnot(!annotOn); });
if (annotColorInput) annotColorInput.addEventListener('input', () => { annotColor = annotColorInput.value; });
document.querySelectorAll('.annot-tool').forEach(b => b.addEventListener('click', () => {
    annotTool = b.getAttribute('data-tool');
    document.querySelectorAll('.annot-tool').forEach(x => x.classList.toggle('active', x === b));
}));
const annotClearBtn = document.getElementById('annot-clear');
if (annotClearBtn) annotClearBtn.addEventListener('click', () => { annotShapes = []; annotDrawing = null; annotSend({ op: 'clear' }); scheduleAnnot(); });
const annotDoneBtn = document.getElementById('annot-done');
if (annotDoneBtn) annotDoneBtn.addEventListener('click', () => setAnnot(false));
window.addEventListener('resize', () => { if (annotOn) { annotResize(); scheduleAnnot(); } });

if (annotCanvas) {
    annotCanvas.addEventListener('pointerdown', e => {
        if (!annotOn) return;
        annotCanvas.setPointerCapture(e.pointerId);
        const p = pointToVideo(e.clientX, e.clientY);
        if (annotTool === 'laser') { annotShapes.push({ shape: 'laser', color: annotColor, pts: [p], born: Date.now() }); annotSend({ op: 'laser', pt: p, color: annotColor }); scheduleAnnot(); return; }
        annotDrawing = { shape: annotTool, color: annotColor, pts: annotTool === 'pen' ? [p] : [p, p], born: Date.now() };
        scheduleAnnot();
    });
    annotCanvas.addEventListener('pointermove', e => {
        if (!annotOn) return;
        const p = pointToVideo(e.clientX, e.clientY);
        if (annotTool === 'laser' && (e.buttons || e.pressure)) {
            annotShapes.push({ shape: 'laser', color: annotColor, pts: [p], born: Date.now() });
            const t = Date.now(); if (t - lastLaserSend > 40) { annotSend({ op: 'laser', pt: p, color: annotColor }); lastLaserSend = t; }
            scheduleAnnot(); return;
        }
        if (!annotDrawing) return;
        if (annotTool === 'pen') annotDrawing.pts.push(p); else annotDrawing.pts[1] = p;
        scheduleAnnot();
    });
    const finishStroke = () => {
        if (!annotDrawing) return;
        const s = annotDrawing; annotDrawing = null; s.born = Date.now();
        annotShapes.push(s);
        annotSend({ op: 'draw', shape: s.shape, pts: s.pts, color: s.color, ttl: ANNOT_TTL });
        scheduleAnnot();
    };
    annotCanvas.addEventListener('pointerup', finishStroke);
    annotCanvas.addEventListener('pointercancel', () => { annotDrawing = null; });
}

function pointToVideo(clientX, clientY) {
    const rect = videoRect();
    const vr = remoteVideo.videoWidth / remoteVideo.videoHeight;
    const cr = rect.width / rect.height;
    let dw = rect.width, dh = rect.height, ox = 0, oy = 0;
    if (vr > cr) { dh = rect.width / vr; oy = (rect.height - dh) / 2; }
    else { dw = rect.height * vr; ox = (rect.width - dw) / 2; }
    return {
        x: Math.max(0, Math.min(1, (clientX - rect.left - ox) / dw)),
        y: Math.max(0, Math.min(1, (clientY - rect.top - oy) / dh))
    };
}
function dtTouchStart(e) {
    if (!isConnected || !isControlEnabled) return;
    if (e.touches.length === 1) {
        dtTwo = false; dtMoved = false;
        const t = e.touches[0], p = pointToVideo(t.clientX, t.clientY);
        dtStart = { x: p.x, y: p.y, t: Date.now(), cx: t.clientX, cy: t.clientY };
        sendControl('mouse', { type: 'move', x: p.x, y: p.y });
    } else if (e.touches.length === 2) {
        dtTwo = true;
        dtScrollY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
    }
    e.preventDefault();
}
function dtTouchMove(e) {
    if (!isConnected || !isControlEnabled) return;
    if (dtTwo && e.touches.length === 2) {
        const my = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const dy = my - dtScrollY; dtScrollY = my;
        if (Math.abs(dy) > 1) sendControl('mouse', { type: 'wheel', dy: Math.round(dy * 8) });
    } else if (e.touches.length === 1) {
        const t = e.touches[0], p = pointToVideo(t.clientX, t.clientY);
        if (dtStart && (Math.abs(t.clientX - dtStart.cx) > 6 || Math.abs(t.clientY - dtStart.cy) > 6)) dtMoved = true;
        sendControl('mouse', { type: 'move', x: p.x, y: p.y });
    }
    e.preventDefault();
}
function dtTouchEnd(e) {
    if (!isConnected || !isControlEnabled) return;
    if (dtTwo) {
        dtTwo = false;
        if (!dtMoved && dtStart) {
            sendControl('mouse', { type: 'move', x: dtStart.x, y: dtStart.y });
            sendControl('mouse', { type: 'click', button: 'right', x: dtStart.x, y: dtStart.y });
        }
        return;
    }
    if (dtStart && !dtMoved && (Date.now() - dtStart.t) < 350) {
        sendControl('mouse', { type: 'move', x: dtStart.x, y: dtStart.y });
        sendControl('mouse', { type: 'click', button: 'left', x: dtStart.x, y: dtStart.y });
    }
    dtStart = null; dtMoved = false;
}
function setMobileMode(mode) {
    touchMode = mode;
    if (mode === 'direct') {
        toggleTrackpadVisibility(false);
        if (showTrackpadBtn) showTrackpadBtn.classList.add('hidden');
        remoteVideo.addEventListener('touchstart', dtTouchStart, { passive: false });
        remoteVideo.addEventListener('touchmove', dtTouchMove, { passive: false });
        remoteVideo.addEventListener('touchend', dtTouchEnd, { passive: false });
        if (modeBtn) modeBtn.textContent = '🖱️';
    } else {
        remoteVideo.removeEventListener('touchstart', dtTouchStart);
        remoteVideo.removeEventListener('touchmove', dtTouchMove);
        remoteVideo.removeEventListener('touchend', dtTouchEnd);
        toggleTrackpadVisibility(true);
        if (modeBtn) modeBtn.textContent = '👆';
    }
}
if (modeBtn) modeBtn.addEventListener('click', () => setMobileMode(touchMode === 'direct' ? 'trackpad' : 'direct'));

function toggleTrackpadVisibility(show) {
    if (show) {
        trackpadPanel.classList.remove('hidden');
        showTrackpadBtn.classList.add('hidden');
    } else {
        trackpadPanel.classList.add('hidden');
        showTrackpadBtn.classList.remove('hidden');
    }
}


// Drag and Resize State
let isDraggingPanel = false;
let panelDragStart = { x: 0, y: 0 };
let panelStartPos = { left: 0, top: 0 };

let isResizingPanel = false;
let panelResizeStart = { x: 0, y: 0 };
let panelStartSize = { w: 0, h: 0 };

function handleTrackpadTouchStart(e) {
    if (!isConnected) return;
    e.preventDefault();
    isTouchDevice = true;
    lastTouch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    virtualTrackpad.style.background = 'rgba(255,255,255,0.1)';
}

function handleTrackpadTouchMove(e) {
    if (!isConnected || !lastTouch) return;
    e.preventDefault(); // Prevent scrolling
    
    const touch = e.touches[0];
    const dx = touch.clientX - lastTouch.x;
    const dy = touch.clientY - lastTouch.y;
    
    lastTouch = { x: touch.clientX, y: touch.clientY };
    
    // Send relative movement
    sendControl('mouse', { type: 'move-relative', dx, dy });
}

function handleTrackpadTouchEnd(e) {
    lastTouch = null;
    virtualTrackpad.style.background = 'rgba(255,255,255,0.05)';
}

// Panel Dragging Logic
function startPanelDrag(e) {
    if (e.target.id === 'hide-trackpad-btn') return; 
    
    isDraggingPanel = true;
    const touch = e.touches[0];
    panelDragStart = { x: touch.clientX, y: touch.clientY };
    const rect = trackpadPanel.getBoundingClientRect();
    panelStartPos = { left: rect.left, top: rect.top };
    
    // Switch from right/bottom to absolute left/top for free dragging
    trackpadPanel.style.right = 'auto';
    trackpadPanel.style.bottom = 'auto';
    trackpadPanel.style.left = `${panelStartPos.left}px`;
    trackpadPanel.style.top = `${panelStartPos.top}px`;
    e.preventDefault();
}

// Panel Resizing Logic
function startPanelResize(e) {
    isResizingPanel = true;
    const touch = e.touches[0];
    panelResizeStart = { x: touch.clientX, y: touch.clientY };
    const rect = trackpadPanel.getBoundingClientRect();
    panelStartSize = { w: rect.width, h: rect.height };
    e.preventDefault();
}

// Global Touch Move for Dragging/Resizing
function handlePanelInteractionsMove(e) {
    if (isDraggingPanel) {
        const touch = e.touches[0];
        const dx = touch.clientX - panelDragStart.x;
        const dy = touch.clientY - panelDragStart.y;
        trackpadPanel.style.left = `${panelStartPos.left + dx}px`;
        trackpadPanel.style.top = `${panelStartPos.top + dy}px`;
        e.preventDefault();
    } else if (isResizingPanel) {
        const touch = e.touches[0];
        const dx = touch.clientX - panelResizeStart.x;
        const dy = touch.clientY - panelResizeStart.y;
        
        // Minimum size of 120x120
        const newW = Math.max(120, panelStartSize.w + dx); 
        const newH = Math.max(120, panelStartSize.h + dy); 
        
        trackpadPanel.style.width = `${newW}px`;
        trackpadPanel.style.height = `${newH}px`;
        e.preventDefault();
    }
}

function handlePanelInteractionsEnd(e) {
    isDraggingPanel = false;
    isResizingPanel = false;
}

// Global touch start just to show controls if they were hidden
function handleGlobalTouch(e) {
    if (!isTouchDevice) {
        isTouchDevice = true;
        mobileControls.classList.remove('hidden');
    }
}

// Mobile Overlay Button Logic
function triggerMobileLeftClick() {
    sendControl('mouse', { type: 'click', button: 'left' });
}

function triggerMobileRightClick() {
    sendControl('mouse', { type: 'click', button: 'right' });
}

function toggleMobileKeyboard() {
    hiddenKeyboardInput.focus();
    hiddenKeyboardInput.click();
}

// Sticky modifiers from the Windows-keys bar: tapping Ctrl/Alt/Win/Shift there "sticks" it, so the next
// key tap (from the bar OR the device keyboard) is sent with those modifiers held — e.g. stick Ctrl, type c = Ctrl+C.
const stuckMods = new Set();
function clearStuckMods() {
    stuckMods.clear();
    document.querySelectorAll('#winkeys-bar [data-mod]').forEach(b => b.classList.remove('mod-on'));
}
// Send one key tap (down then up) to the host, wrapped in any stuck modifiers.
function sendKeyTap(key) {
    const mods = Array.from(stuckMods);
    mods.forEach(m => sendControl('keyboard', { type: 'down', key: m }));
    sendControl('keyboard', { type: 'down', key });
    setTimeout(() => {
        sendControl('keyboard', { type: 'up', key });
        mods.forEach(m => sendControl('keyboard', { type: 'up', key: m }));
    }, 20);
    if (mods.length) clearStuckMods();
}

// Mobile text entry: drive it off beforeinput's inputType, not the box's value. Virtual keyboards don't
// fire a reliable Backspace/Delete keydown, and the old code sent "the last character still in the box"
// on every change — so a Backspace re-sent whatever letter was now last (the random wrong letters). inputType
// tells us exactly what happened: insert text, delete back/forward, or newline.
hiddenKeyboardInput.addEventListener('beforeinput', (e) => {
    if (!isConnected) return;
    const it = e.inputType || '';
    if (it === 'deleteContentBackward') sendKeyTap('Backspace');
    else if (it === 'deleteContentForward') sendKeyTap('Delete');
    else if (it === 'insertLineBreak' || it === 'insertParagraph') sendKeyTap('Enter');
    else if (it.indexOf('insert') === 0) {
        const data = e.data || '';
        for (const ch of data) sendKeyTap(ch);
    }
    if (hiddenKeyboardInput.value.length > 40) hiddenKeyboardInput.value = '';  // keep the buffer from growing
});

// Non-text keys (arrows, Tab, Esc, Home/End, function keys) don't fire beforeinput — handle them here.
// Backspace/Delete/Enter/text are owned by beforeinput above, so they're excluded to avoid double-send.
const MOBILE_NAV_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'Escape', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'];
hiddenKeyboardInput.addEventListener('keydown', (e) => {
    if (!isConnected) return;
    if (MOBILE_NAV_KEYS.indexOf(e.key) !== -1) { e.preventDefault(); sendKeyTap(e.key); }
});

// Windows-keys bar: ⊞ toggles it. Modifier buttons stick (highlight); other keys send immediately,
// carrying any stuck modifiers (so you can stick Ctrl, then type c on the device keyboard for Ctrl+C).
const winkeysBtn = document.getElementById('mobile-winkeys-btn');
const winkeysBar = document.getElementById('winkeys-bar');
if (winkeysBtn && winkeysBar) {
    winkeysBtn.addEventListener('click', () => winkeysBar.classList.toggle('hidden'));
    winkeysBar.querySelectorAll('button').forEach(b => {
        b.addEventListener('click', () => {
            if (!isConnected) return;
            const mod = b.getAttribute('data-mod');
            const key = b.getAttribute('data-k');
            if (mod) {
                if (stuckMods.has(mod)) { stuckMods.delete(mod); b.classList.remove('mod-on'); }
                else { stuckMods.add(mod); b.classList.add('mod-on'); }
            } else if (key) { sendKeyTap(key); }
        });
    });
}


// --- SESSION RECORDING ---
function startRecording() {
    if (!remoteStream) return;
    recordedChunks = [];
    isRecording = true;
    recordBtn.textContent = '⏹️ Stop';
    recordBtn.classList.add('recording-active');

    const options = { mimeType: 'video/webm; codecs=vp8' };
    mediaRecorder = new MediaRecorder(remoteStream, options);

    mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
            recordedChunks.push(event.data);
        }
    };

    mediaRecorder.onstop = () => {
        const blob = new Blob(recordedChunks, { type: 'video/webm' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        document.body.appendChild(a);
        a.style = 'display: none';
        a.href = url;
        const date = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        a.download = `AeroSync-Session-${date}.webm`;
        a.click();
        window.URL.revokeObjectURL(url);
    };

    mediaRecorder.start();
}

function stopRecording() {
    isRecording = false;
    recordBtn.textContent = '🔴 Record';
    recordBtn.classList.remove('recording-active');
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
    }
}

recordBtn.addEventListener('click', () => {
    if (isRecording) {
        stopRecording();
    } else {
        startRecording();
    }
});

function setupControlListeners() {
    remoteVideo.addEventListener('mousemove', handleMouseMove);
    remoteVideo.addEventListener('mousedown', handleMouseDown);
    remoteVideo.addEventListener('mouseup', handleMouseUp);
    remoteVideo.addEventListener('wheel', handleWheel, { passive: false });
    remoteVideo.addEventListener('contextmenu', handleContextMenu);
    
    // Global touch fallback to show UI
    window.addEventListener('touchstart', handleGlobalTouch, { passive: true });
    
    // Specific Virtual Trackpad events
    virtualTrackpad.addEventListener('touchstart', handleTrackpadTouchStart, { passive: false });
    virtualTrackpad.addEventListener('touchmove', handleTrackpadTouchMove, { passive: false });
    virtualTrackpad.addEventListener('touchend', handleTrackpadTouchEnd);
    virtualTrackpad.addEventListener('touchcancel', handleTrackpadTouchEnd);
    
    // Panel Drag and Resize events
    dragHandle.addEventListener('touchstart', startPanelDrag, { passive: false });
    resizeHandle.addEventListener('touchstart', startPanelResize, { passive: false });
    window.addEventListener('touchmove', handlePanelInteractionsMove, { passive: false });
    window.addEventListener('touchend', handlePanelInteractionsEnd);
    window.addEventListener('touchcancel', handlePanelInteractionsEnd);
    
    // Mobile Buttons
    leftClickBtn.addEventListener('click', triggerMobileLeftClick);
    rightClickBtn.addEventListener('click', triggerMobileRightClick);
    keyboardBtn.addEventListener('click', toggleMobileKeyboard);
    
    hideTrackpadBtn.addEventListener('touchstart', (e) => {
        e.stopPropagation();
        toggleTrackpadVisibility(false);
    }, { passive: true });
    
    showTrackpadBtn.addEventListener('touchstart', (e) => {
        e.stopPropagation();
        toggleTrackpadVisibility(true);
    }, { passive: true });

    setControlMode(false); // connect as view only
    showSessionNote('View only. Click "Take control" to use the mouse and keyboard.', 6000);

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
}

function removeControlListeners() {
    remoteVideo.removeEventListener('mousemove', handleMouseMove);
    remoteVideo.removeEventListener('mousedown', handleMouseDown);
    remoteVideo.removeEventListener('mouseup', handleMouseUp);
    remoteVideo.removeEventListener('contextmenu', handleContextMenu);
    
    window.removeEventListener('touchstart', handleGlobalTouch);
    remoteVideo.removeEventListener('touchstart', dtTouchStart);
    remoteVideo.removeEventListener('touchmove', dtTouchMove);
    remoteVideo.removeEventListener('touchend', dtTouchEnd);

    virtualTrackpad.removeEventListener('touchstart', handleTrackpadTouchStart);
    virtualTrackpad.removeEventListener('touchmove', handleTrackpadTouchMove);
    virtualTrackpad.removeEventListener('touchend', handleTrackpadTouchEnd);
    virtualTrackpad.removeEventListener('touchcancel', handleTrackpadTouchEnd);
    
    dragHandle.removeEventListener('touchstart', startPanelDrag);
    resizeHandle.removeEventListener('touchstart', startPanelResize);
    window.removeEventListener('touchmove', handlePanelInteractionsMove);
    window.removeEventListener('touchend', handlePanelInteractionsEnd);
    window.removeEventListener('touchcancel', handlePanelInteractionsEnd);
    
    leftClickBtn.removeEventListener('click', triggerMobileLeftClick);
    rightClickBtn.removeEventListener('click', triggerMobileRightClick);
    keyboardBtn.removeEventListener('click', toggleMobileKeyboard);
    hideTrackpadBtn.removeEventListener('touchstart', () => toggleTrackpadVisibility(false));
    showTrackpadBtn.removeEventListener('touchstart', () => toggleTrackpadVisibility(true));
    
    window.removeEventListener('keydown', handleKeyDown);
    window.removeEventListener('keyup', handleKeyUp);
}

// Startup: restore saved devices; optionally jump straight into client mode and auto-connect.
renderSavedDevices();
autoConnectCheck.checked = lsGet(LS_AUTO, false) === true;
(function autoStart() {
    if (!autoConnectCheck.checked) return;
    const list = lsGet(LS_DEVICES, []);
    const dev = list.find(d => d.id === lsGet(LS_LAST, null)) || list[list.length - 1];
    if (!dev) return;
    pendingAutoDevice = dev;
    btnRoleClient.click();
})();

// ---- One-tap deep link: ?join=<url-safe base64 {s,i}>&u=<username>[&k=<key>][&go=1] ----
// Pre-loads the relay (signaling + TURN) and the host username so a new device needs no manual setup.
(function () {
    try {
        const q = new URLSearchParams(location.search);
        const code = q.get('join');
        if (code) {
            const b = code.replace(/-/g, '+').replace(/_/g, '/');
            const j = JSON.parse(decodeURIComponent(escape(atob(b))));
            if (j && j.s) localStorage.setItem('aerosync_signaling', j.s);
            if (j && j.i) localStorage.setItem('aerosync_custom_ice', JSON.stringify(j.i));
        }
        const u = q.get('u');
        if (u) {
            currentMode = 'client';
            showOverlay(clientConnectionOverlay);
            initPeer();
            hostIdInput.value = u;
            if (hostKeyInput && q.get('k')) hostKeyInput.value = q.get('k');
            if (q.get('go') === '1') {
                const go = (n) => {
                    if (peer && peer.open) resolveSystems(u, q.get('k') || '', true);
                    else if (n < 60) setTimeout(() => go(n + 1), 250);
                };
                go(0);
            }
        }
    } catch (e) { console.warn('deeplink parse failed', e); }
})();
