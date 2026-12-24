// AeroSync auth — admin-created logins that gate who may reach a host.
// Standalone service on 127.0.0.1:9101; nginx proxies https://peer.<base>/auth/ -> here.
// It never touches the roster service; it only READS the roster file for presence/ownership.
//
// Security model:
//  - Accounts are created by an admin (x-admin-key), not self-signup. Initial password is a
//    default that the user MUST change on first login. Passwords are scrypt-hashed, never stored plain.
//  - A logged-in user gets a short-lived session JWT (HS256) for portal calls (list my systems).
//  - To connect to one of their hosts, the portal issues a 60s Ed25519-signed "connect token"
//    bound to {user, host}. The HOST verifies that signature with the relay's public key before
//    streaming, so knowing a device id is no longer enough — you must be a logged-in owner.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.AEROSYNC_DIR || '/etc/aerosync';
const USERS_FILE = path.join(DIR, 'users.json');
const ROSTER_FILE = path.join(DIR, 'roster.json');          // written by roster.js; read-only here
const SECRET_FILE = path.join(DIR, 'auth-secret');          // HS256 session secret
const ED_PRIV_FILE = path.join(DIR, 'auth-ed25519.priv');   // connect-token signing key (PEM)
const ED_PUB_FILE = path.join(DIR, 'auth-ed25519.pub');     // public key (PEM), served to hosts
const ADMIN_FILE = path.join(DIR, 'admin-key');             // admin API key
const GRANTS_FILE = path.join(DIR, 'grants.json');          // admin-managed uid -> [usernames] overlay
const AUDIT_FILE = path.join(DIR, 'audit.json');            // recent login/connect events (capped)

const DEFAULT_PASSWORD = process.env.AEROSYNC_DEFAULT_PASSWORD || 'Hello@123';
const SESSION_TTL = 12 * 3600;        // seconds
const CONNECT_TTL = 60;               // seconds — a connect token is used immediately
const ONLINE_MS = 45000;

fs.mkdirSync(DIR, { recursive: true });

// ---- one-time secrets ----
function loadOrCreate(file, make, opts) {
    try { return fs.readFileSync(file, opts && opts.enc ? 'utf8' : null); } catch (e) {}
    const v = make();
    fs.writeFileSync(file, v, { mode: 0o600 });
    return v;
}
const SECRET = loadOrCreate(SECRET_FILE, () => crypto.randomBytes(32).toString('hex'), { enc: true }).toString().trim();
let edPrivPem, edPubPem;
try { edPrivPem = fs.readFileSync(ED_PRIV_FILE, 'utf8'); edPubPem = fs.readFileSync(ED_PUB_FILE, 'utf8'); }
catch (e) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    edPrivPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    edPubPem = publicKey.export({ type: 'spki', format: 'pem' });
    fs.writeFileSync(ED_PRIV_FILE, edPrivPem, { mode: 0o600 });
    fs.writeFileSync(ED_PUB_FILE, edPubPem, { mode: 0o644 });
}
const ADMIN_KEY = loadOrCreate(ADMIN_FILE, () => crypto.randomBytes(24).toString('hex'), { enc: true }).toString().trim();
const edPubB64 = crypto.createPublicKey(edPubPem).export({ type: 'spki', format: 'der' }).toString('base64');

// ---- users store ----
function loadUsers() { try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')) || {}; } catch (e) { return {}; } }
function saveUsers(u) { const tmp = USERS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(u, null, 2), { mode: 0o600 }); fs.renameSync(tmp, USERS_FILE); }
const slug = s => String(s == null ? '' : s).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex'); }
function setPassword(rec, pw) { rec.salt = crypto.randomBytes(16).toString('hex'); rec.hash = hashPw(pw, rec.salt); }
function checkPw(rec, pw) {
    if (!rec || !rec.salt || !rec.hash) return false;
    const a = Buffer.from(rec.hash, 'hex'), b = Buffer.from(hashPw(pw, rec.salt), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- tokens ----
const b64u = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
function sessionToken(username) {
    const body = b64u(JSON.stringify({ u: username, exp: Math.floor(Date.now() / 1000) + SESSION_TTL }));
    const sig = b64u(crypto.createHmac('sha256', SECRET).update(body).digest());
    return body + '.' + sig;
}
function readSession(tok) {
    const [body, sig] = String(tok || '').split('.');
    if (!body || !sig) return null;
    const want = b64u(crypto.createHmac('sha256', SECRET).update(body).digest());
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    let p; try { p = JSON.parse(unb64u(body).toString()); } catch (e) { return null; }
    if (!p || !p.u || !p.exp || p.exp < Date.now() / 1000) return null;
    return p;
}
// Connect token: Ed25519-signed JSON the HOST verifies. Base64url(payload).base64url(sig).
function connectToken(username, hostId) {
    const payload = b64u(JSON.stringify({ u: username, h: hostId, exp: Math.floor(Date.now() / 1000) + CONNECT_TTL }));
    const sig = b64u(crypto.sign(null, Buffer.from(payload), crypto.createPrivateKey(edPrivPem)));
    return payload + '.' + sig;
}

// ---- admin grant overlay (uid -> [usernames]); survives username/host-id changes since uid is stable ----
function loadGrants() { try { return JSON.parse(fs.readFileSync(GRANTS_FILE, 'utf8')) || {}; } catch (e) { return {}; } }
function saveGrants(g) { const tmp = GRANTS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(g, null, 2), { mode: 0o600 }); fs.renameSync(tmp, GRANTS_FILE); }
function grantedUids(username) { const g = loadGrants(), s = new Set(); for (const uid of Object.keys(g)) { if (Array.isArray(g[uid]) && g[uid].includes(username)) s.add(uid); } return s; }

// ---- roster read (presence + ownership) ----
const advUser = (d, username) => Array.isArray(d.users) ? d.users.includes(username) : d.user === username;
function rosterDevices(username) {
    let db = {}; try { db = JSON.parse(fs.readFileSync(ROSTER_FILE, 'utf8')) || {}; } catch (e) {}
    const now = Date.now(); const gUids = grantedUids(username);
    return Object.values(db)
        .filter(d => advUser(d, username) || gUids.has(d.uid))
        .map(d => { const adv = advUser(d, username), grt = gUids.has(d.uid); return { id: d.id, uid: d.uid, name: d.name, online: (now - d.ts) < ONLINE_MS, lastSeen: d.ts, src: adv && grt ? 'both' : (adv ? 'host' : 'grant') }; })
        .sort((a, b) => (b.online - a.online) || (b.lastSeen - a.lastSeen));
}
function ownsHost(username, hostId) {
    let db = {}; try { db = JSON.parse(fs.readFileSync(ROSTER_FILE, 'utf8')) || {}; } catch (e) {}
    const d = db[hostId]; if (!d) return false;
    if (advUser(d, username)) return true;
    const g = loadGrants();
    return !!(d.uid && Array.isArray(g[d.uid]) && g[d.uid].includes(username));
}
function allDevices() {   // every system the roster knows: advertised users + admin-granted users (admin view)
    let db = {}; try { db = JSON.parse(fs.readFileSync(ROSTER_FILE, 'utf8')) || {}; } catch (e) {}
    const now = Date.now(); const g = loadGrants();
    return Object.values(db)
        .map(d => ({ id: d.id, uid: d.uid, name: d.name, users: Array.isArray(d.users) ? d.users : (d.user ? [d.user] : []), granted: Array.isArray(g[d.uid]) ? g[d.uid] : [], online: (now - d.ts) < ONLINE_MS, lastSeen: d.ts }))
        .sort((a, b) => (b.online - a.online) || (b.lastSeen - a.lastSeen));
}
function deviceByHost(hostId) { let db = {}; try { db = JSON.parse(fs.readFileSync(ROSTER_FILE, 'utf8')) || {}; } catch (e) {} return db[hostId] || null; }

// ---- audit log (capped ring of recent login/connect events) ----
function loadAudit() { try { return JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf8')) || []; } catch (e) { return []; } }
function logAudit(ev) { try { const a = loadAudit(); a.push(Object.assign({ t: Date.now() }, ev)); while (a.length > 500) a.shift(); const tmp = AUDIT_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(a), { mode: 0o600 }); fs.renameSync(tmp, AUDIT_FILE); } catch (e) {} }

// ---- per-username lockout after repeated failures (in-memory) ----
const fails = new Map();
function locked(name) { const f = fails.get(name); return !!(f && f.until && Date.now() < f.until); }
function noteFail(name) { const f = fails.get(name) || { n: 0, until: 0 }; f.n++; if (f.n >= 5) { f.until = Date.now() + 15 * 60000; f.n = 0; } fails.set(name, f); }
function clearFail(name) { fails.delete(name); }

// ---- http ----
const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,x-admin-key',
};
function send(res, code, obj) { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, CORS)); res.end(JSON.stringify(obj)); }
function body(req) {
    return new Promise(resolve => {
        let d = ''; req.on('data', c => { d += c; if (d.length > 1e5) req.destroy(); });
        req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
        req.on('error', () => resolve({}));
    });
}
function bearer(req) { const h = String(req.headers['authorization'] || ''); return h.startsWith('Bearer ') ? readSession(h.slice(7)) : null; }

// basic rate limit on login per IP
const hits = new Map();
function tooMany(ip) {
    const now = Date.now(), w = hits.get(ip) || [];
    const recent = w.filter(t => now - t < 60000);
    recent.push(now); hits.set(ip, recent);
    return recent.length > 10;
}

const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname.replace(/^\/auth/, '') || '/';
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    // public: the host fetches this once to verify connect tokens
    if (req.method === 'GET' && p === '/pubkey') return send(res, 200, { alg: 'ed25519', key: edPubB64 });

    if (req.method === 'POST' && p === '/login') {
        const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        if (tooMany(ip)) return send(res, 429, { error: 'too many attempts, wait a minute' });
        const b = await body(req);
        const users = loadUsers(); const name = slug(b.username); const rec = users[name];
        if (locked(name)) return send(res, 429, { error: 'too many failed attempts; try again in a few minutes' });
        if (!rec || !checkPw(rec, b.password)) { noteFail(name); logAudit({ ev: 'login', user: name, ip, ok: false }); return send(res, 401, { error: 'wrong username or password' }); }
        clearFail(name); logAudit({ ev: 'login', user: name, ip, ok: true });
        return send(res, 200, { token: sessionToken(name), username: name, mustChange: !!rec.mustChange });
    }

    if (req.method === 'POST' && p === '/password') {
        const s = bearer(req); if (!s) return send(res, 401, { error: 'not logged in' });
        const b = await body(req);
        const np = String(b.newPassword || '');
        if (np.length < 8) return send(res, 400, { error: 'password must be at least 8 characters' });
        if (np === DEFAULT_PASSWORD) return send(res, 400, { error: 'choose a password different from the default' });
        const users = loadUsers(); const rec = users[s.u]; if (!rec) return send(res, 401, { error: 'unknown user' });
        setPassword(rec, np); rec.mustChange = false; saveUsers(users);
        return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/systems') {
        const s = bearer(req); if (!s) return send(res, 401, { error: 'not logged in' });
        const users = loadUsers(); const rec = users[s.u];
        if (rec && rec.mustChange) return send(res, 403, { error: 'must change password first', mustChange: true });
        return send(res, 200, { username: s.u, devices: rosterDevices(s.u) });
    }

    if (req.method === 'GET' && p === '/connect-token') {
        const s = bearer(req); if (!s) return send(res, 401, { error: 'not logged in' });
        const users = loadUsers(); const rec = users[s.u];
        if (rec && rec.mustChange) return send(res, 403, { error: 'must change password first', mustChange: true });
        const host = String(u.searchParams.get('host') || '');
        if (!host || !ownsHost(s.u, host)) return send(res, 403, { error: 'that system is not on your account' });
        const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        const dev = deviceByHost(host);
        logAudit({ ev: 'connect', user: s.u, host, uid: dev && dev.uid, name: dev && dev.name, ip });
        return send(res, 200, { token: connectToken(s.u, host), expiresIn: CONNECT_TTL });
    }

    // ---- admin (x-admin-key) ----
    const isAdmin = () => {
        const k = String(req.headers['x-admin-key'] || '');
        return k.length === ADMIN_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ADMIN_KEY));
    };
    if (p === '/admin/systems') {
        if (!isAdmin()) return send(res, 401, { error: 'admin key required' });
        if (req.method === 'GET') return send(res, 200, { systems: allDevices() });
    }
    if (p === '/admin/audit') {
        if (!isAdmin()) return send(res, 401, { error: 'admin key required' });
        if (req.method === 'GET') { const lim = Math.min(500, Math.max(1, Number(u.searchParams.get('limit')) || 200)); return send(res, 200, { events: loadAudit().slice(-lim).reverse() }); }
    }
    if (p === '/admin/grants') {
        if (!isAdmin()) return send(res, 401, { error: 'admin key required' });
        if (req.method === 'GET') return send(res, 200, { grants: loadGrants() });
    }
    if (p === '/admin/grant') {
        if (!isAdmin()) return send(res, 401, { error: 'admin key required' });
        const b = await body(req); const name = slug(b.username); const uid = String(b.uid || '').trim();
        if (!name || !uid) return send(res, 400, { error: 'username and uid required' });
        const g = loadGrants(); const list = Array.isArray(g[uid]) ? g[uid] : [];
        if (req.method === 'POST') {
            if (!list.includes(name)) list.push(name);
            g[uid] = list; saveGrants(g);
            return send(res, 200, { ok: true, uid, users: list });
        }
        if (req.method === 'DELETE') {
            g[uid] = list.filter(n => n !== name);
            if (!g[uid].length) delete g[uid];
            saveGrants(g);
            return send(res, 200, { ok: true, uid, users: g[uid] || [] });
        }
    }
    if (p.startsWith('/admin/users')) {
        if (!isAdmin()) return send(res, 401, { error: 'admin key required' });
        const users = loadUsers();
        if (req.method === 'GET') return send(res, 200, { users: Object.keys(users).map(n => ({ username: n, mustChange: !!users[n].mustChange, created: users[n].created, devices: rosterDevices(n) })) });
        if (req.method === 'POST') {
            const b = await body(req); const name = slug(b.username);
            if (!name) return send(res, 400, { error: 'username required' });
            const rec = users[name] || { created: new Date().toISOString() };
            setPassword(rec, b.password || DEFAULT_PASSWORD);
            rec.mustChange = true;                 // force change on first login, even on reset
            users[name] = rec; saveUsers(users);
            return send(res, 200, { ok: true, username: name, defaultPassword: b.password || DEFAULT_PASSWORD });
        }
        if (req.method === 'DELETE') {
            const b = await body(req); const name = slug(b.username);
            if (users[name]) { delete users[name]; saveUsers(users); return send(res, 200, { ok: true }); }
            return send(res, 404, { error: 'no such user' });
        }
    }

    send(res, 404, { error: 'not found' });
});
server.listen(process.env.AUTH_PORT ? Number(process.env.AUTH_PORT) : 9101, '127.0.0.1',
    () => console.log('aerosync auth on 127.0.0.1:' + (process.env.AUTH_PORT || 9101)));
