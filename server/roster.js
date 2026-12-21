// AeroSync roster — tiny presence directory so a client can list a user's systems.
// Hosts POST /reg (heartbeat) and /bye (going offline); clients GET /devices?user=<slug>.
// State persists to /etc/aerosync/roster.json so offline systems still appear.
// Listens on 127.0.0.1:9100; nginx proxies https://peer.<base>/roster/ -> here.
const http = require('http');
const fs = require('fs');

const FILE = '/etc/aerosync/roster.json';
const ONLINE_MS = 45000;   // no heartbeat within this window => offline
const PURGE_MS = 1000 * 60 * 60 * 24 * 45; // forget devices unseen for 45 days

let db = {};
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { db = {}; }
let dirty = false;
function save() {
    if (!dirty) return; dirty = false;
    try { fs.writeFileSync(FILE, JSON.stringify(db)); } catch (e) {}
}
setInterval(save, 5000).unref();

function readBody(req) {
    return new Promise(resolve => {
        let d = '';
        req.on('data', c => { d += c; if (d.length > 1e5) req.destroy(); });
        req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
        req.on('error', () => resolve({}));
    });
}

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
};
const S = s => String(s == null ? '' : s);

http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    if (req.method === 'POST' && u.pathname === '/reg') {
        const b = await readBody(req);
        // A device can belong to several usernames: accept users[] (preferred) or a single user.
        const users = Array.isArray(b.users) ? b.users.map(S).filter(Boolean)
            : (b.user ? [S(b.user)] : []);
        if (b && b.id && users.length) {
            db[b.id] = {
                users: users.slice(0, 16).map(u => u.slice(0, 64)),
                id: S(b.id).slice(0, 96),
                uid: S(b.uid).slice(0, 64),
                name: (S(b.name) || S(b.id)).slice(0, 40),
                ts: Date.now(),
            };
            dirty = true;
        }
        res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, CORS));
        return res.end('{"ok":true}');
    }

    if (req.method === 'POST' && u.pathname === '/bye') {
        const b = await readBody(req);
        // Mark offline immediately without looking purge-ancient: push lastSeen just past the online window.
        if (b && b.id && db[b.id]) { db[b.id].ts = Date.now() - ONLINE_MS - 1000; dirty = true; }
        res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, CORS));
        return res.end('{"ok":true}');
    }

    if (req.method === 'GET' && u.pathname === '/devices') {
        const user = u.searchParams.get('user') || '';
        const now = Date.now();
        // opportunistic purge of long-dead entries
        for (const k in db) { if (now - db[k].ts > PURGE_MS) { delete db[k]; dirty = true; } }
        const devices = Object.values(db)
            .filter(d => Array.isArray(d.users) ? d.users.includes(user) : d.user === user)
            .map(d => ({ id: d.id, uid: d.uid, name: d.name, online: (now - d.ts) < ONLINE_MS, lastSeen: d.ts }))
            .sort((a, b) => (b.online - a.online) || (b.lastSeen - a.lastSeen));
        res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, CORS));
        return res.end(JSON.stringify({ user, devices }));
    }

    res.writeHead(404, CORS); res.end();
}).listen(9100, '127.0.0.1', () => console.log('aerosync roster on 127.0.0.1:9100'));
