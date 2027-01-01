// AeroSync headless host page. Runs inside a hidden Edge/Chrome window started by aerosync-host.js.
// It captures the screen, answers AeroSync web clients (same protocol as the web host),
// and forwards control messages to the Node process over a local WebSocket.
(function () {
    const token = new URLSearchParams(location.search).get('t') || '';
    const statusEl = document.getElementById('s');
    let ws = null, cfg = null, peer = null, stream = null;
    let idRetries = 0, sigIndex = 0, sigRetries = 0, nextRid = 0;
    const calls = new Set();
    const waitingAuth = new Map();  // rid -> callback(result) while the Node process decides
    const waitingAccess = new Map();  // rid -> callback(result) while the Node process validates a connect credential
    const authedConns = new Set();  // approved, currently connected clients
    const waitingForScreen = new Set(); // viewers that connected while the screen could not be captured
    let captureFailed = false;
    let sessionActive = false;
    let nextCmdId = 0;
    const pendingCmd = new Map();  // host-assigned command id -> the viewer connection that asked, so results go back only to it
    // Tell the Node host when an authenticated viewer is (or is no longer) connected, so it can hold
    // keep-awake only while someone is actually using the machine.
    function sessionSync() {
        const active = authedConns.size > 0;
        if (active === sessionActive) return;
        sessionActive = active;
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'session', active }));
    }

    function log(msg) {
        statusEl.textContent = msg;
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'log', msg }));
    }
    function status(state, extra) {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(Object.assign({ kind: 'status', state }, extra || {})));
    }

    // ---- device approval: a client proves it owns its key, then the Node process checks the approved list ----
    const hex = buf => Array.from(new Uint8Array(buf), x => x.toString(16).padStart(2, '0')).join('');
    const unhex = s => new Uint8Array((String(s).match(/../g) || []).map(h => parseInt(h, 16)));
    async function verifyDevice(pubHex, sigHex, message) {
        if (!/^04[0-9a-f]{128}$/.test(pubHex) || !/^[0-9a-f]{128}$/.test(sigHex)) return null;
        const raw = unhex(pubHex);
        const key = await crypto.subtle.importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unhex(sigHex), new TextEncoder().encode(message));
        return ok ? hex(await crypto.subtle.digest('SHA-256', raw)) : null;
    }
    // ---- login gate (opt-in): the viewer must present a connect-token the relay signed for this host ----
    function b64urlBytes(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
    async function verifyLogin(token, expectedHost) {
        try {
            const [payloadB64, sigB64] = String(token || '').split('.');
            if (!payloadB64 || !sigB64 || !cfg.authPubKey) return false;
            const der = Uint8Array.from(atob(cfg.authPubKey), c => c.charCodeAt(0));
            const key = await crypto.subtle.importKey('spki', der, { name: 'Ed25519' }, false, ['verify']);
            const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, b64urlBytes(sigB64), new TextEncoder().encode(payloadB64));
            if (!ok) return false;
            const claim = JSON.parse(new TextDecoder().decode(b64urlBytes(payloadB64)));
            return !!claim && claim.h === expectedHost && claim.exp > Date.now() / 1000;  // right host, not expired
        } catch (e) { log('login check error: ' + e.message); return false; }
    }
    function askNode(fp, name, cb) {
        if (!ws || ws.readyState !== 1) return cb({ ok: false, reason: 'busy' });
        const rid = ++nextRid;
        waitingAuth.set(rid, cb);
        ws.send(JSON.stringify({ kind: 'auth-check', rid, fp, name }));
    }
    function askAccess(access, cb) {
        if (!ws || ws.readyState !== 1) return cb({ ok: false });
        const rid = ++nextRid;
        waitingAccess.set(rid, cb);
        ws.send(JSON.stringify({ kind: 'access-check', rid, access: access || {} }));
    }
    function onNodeMessage(ev) {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.kind === 'auth-result') {
            const cb = waitingAuth.get(m.rid);
            if (!cb) return;
            if (!m.pending) waitingAuth.delete(m.rid);
            cb(m);
        } else if (m.kind === 'access-result') {
            const cb = waitingAccess.get(m.rid);
            if (!cb) return;
            waitingAccess.delete(m.rid);
            cb(m);
        } else if (m.kind === 'control-paused') {
            authedConns.forEach(c => { try { c.send({ type: 'system', action: 'control-paused' }); } catch (e) {} });
        } else if (m.kind === 'approved-list' && cfg && cfg.approveDevices) {
            authedConns.forEach(c => { if (!m.fps.includes(c.__fp)) { log('access removed, disconnecting device'); dropClient(c); } });
        } else if (m.kind === 'admin-result') {
            authedConns.forEach(c => { try { c.send({ type: 'system', action: 'admin-result', ok: !!m.ok, state: m.state || '', msg: m.msg || '' }); } catch (e) {} });
        } else if (m.kind === 'command-result') {
            const conn = pendingCmd.get(m.rid);
            if (conn) { pendingCmd.delete(m.rid); try { conn.send({ type: 'system', action: 'command-result', rid: m.vrid, ok: !!m.ok, out: m.out || '', code: m.code, cwd: m.cwd }); } catch (e) {} }
        } else if (m.kind === 'clipboard-data') {
            const conn = pendingCmd.get(m.rid);
            if (conn) { pendingCmd.delete(m.rid); try { conn.send({ type: 'system', action: 'clipboard-data', rid: m.vrid, text: m.text || '' }); } catch (e) {} }
        } else if (m.kind === 'devices-result') {
            const conn = pendingCmd.get(m.rid);
            if (conn) { pendingCmd.delete(m.rid); try { conn.send({ type: 'system', action: 'devices-result', rid: m.vrid, op: m.op, ok: !!m.ok, items: m.items || [], msg: m.msg || '' }); } catch (e) {} }
        } else if (m.kind === 'file-begin' || m.kind === 'file-chunk') {
            const conn = pendingCmd.get(m.rid);  // keep the mapping until the transfer ends
            if (conn) { try { conn.send({ type: 'system', action: m.kind, rid: m.vrid, name: m.name, size: m.size, data: m.data }); } catch (e) {} }
        } else if (m.kind === 'file-end' || m.kind === 'file-result') {
            const conn = pendingCmd.get(m.rid);
            if (conn) { pendingCmd.delete(m.rid); if (conn.__fmap) delete conn.__fmap[m.vrid]; try { conn.send({ type: 'system', action: m.kind, rid: m.vrid, ok: !!m.ok, msg: m.msg || '', name: m.name, path: m.path }); } catch (e) {} }
        }
    }
    function dropClient(conn) {
        conn.__authed = false;
        authedConns.delete(conn);
        sessionSync();
        if (conn.__call) { try { conn.__call.close(); } catch (e) {} }
        try { conn.close(); } catch (e) {}
    }
    function refuse(conn, reason) {
        try { conn.send({ type: 'system', action: 'auth-failed', reason }); } catch (e) {}
        setTimeout(() => { try { conn.close(); } catch (e) {} }, 400);
    }

    function connectBridge() {
        ws = new WebSocket(`ws://${location.host}/bridge?t=${encodeURIComponent(token)}`);
        ws.onopen = () => { log('bridge connected'); sessionActive = false; sessionSync(); if (!cfg) loadConfig(); };
        ws.onmessage = onNodeMessage;
        ws.onclose = () => {
            waitingAuth.forEach(cb => cb({ ok: false, reason: 'busy' }));
            waitingAuth.clear();
            waitingAccess.forEach(cb => cb({ ok: false, reason: 'busy' }));
            waitingAccess.clear();
            setTimeout(connectBridge, 2000);
        };
    }

    async function loadConfig() {
        const r = await fetch(`/config.json?t=${encodeURIComponent(token)}`);
        cfg = await r.json();
        await startCapture();
        startPeer();
    }

    async function startCapture() {
        try {
            stream = await navigator.mediaDevices.getDisplayMedia({
                video: { displaySurface: 'monitor', frameRate: { ideal: cfg.fps || 15, max: 30 } },
                audio: false,
                selfBrowserSurface: 'exclude',
                monitorTypeSurfaces: 'include'
            });
            const s = stream.getVideoTracks()[0].getSettings();
            captureFailed = false;
            log(`screen capture started ${s.width || '?'}x${s.height || '?'}`);
            const track = stream.getVideoTracks()[0];
            track.onended = () => { // e.g. the PC was locked
                log('screen capture ended, restarting');
                notifyClients('capture-paused');
                setTimeout(startCapture, 1000);
            };
            // Connected viewers keep their connection; just give them the new picture.
            calls.forEach(c => {
                const sender = c.peerConnection && c.peerConnection.getSenders().find(x => x.track && x.track.kind === 'video');
                (sender ? sender.replaceTrack(track) : Promise.reject()).catch(() => { try { c.close(); } catch (e) {} });
            });
            notifyClients('capture-resumed');
            const queued = Array.from(waitingForScreen);
            waitingForScreen.clear();
            queued.forEach(start => start());
        } catch (e) {
            // While the PC is locked this fails every time, so log it once, not on every try.
            if (!captureFailed) {
                log('screen capture failed: ' + e.name + ' ' + e.message + ' (normal while the PC is locked; retrying)');
                status('capture-failed', { error: e.name });
            }
            captureFailed = true;
            setTimeout(startCapture, 2000);
        }
    }
    const captureLive = () => !!stream && stream.getVideoTracks()[0].readyState === 'live';
    function notifyClients(action) {
        authedConns.forEach(c => { try { c.send({ type: 'system', action }); } catch (e) {} });
    }

    function startPeer() {
        if (peer) { try { peer.destroy(); } catch (e) {} }
        const sigs = cfg.signaling && cfg.signaling.length ? cfg.signaling : [{ host: '0.peerjs.com', port: 443, path: '/', secure: true }];
        const sig = sigs[sigIndex % sigs.length];
        const p = new Peer(cfg.id, {
            host: sig.host, port: sig.port, path: sig.path, secure: sig.secure, pingInterval: 5000, debug: 1,
            config: { iceServers: cfg.iceServers, sdpSemantics: 'unified-plan', iceTransportPolicy: cfg.forceRelay ? 'relay' : 'all', iceCandidatePoolSize: 4 }
        });
        peer = p;
        const current = () => peer === p;

        p.on('open', id => {
            sigRetries = 0; idRetries = 0;
            log(`online as ${id} via ${sig.host}`);
            status('online', { id });
        });

        p.on('disconnected', () => {
            status('reconnecting');
            const retry = n => {
                if (!current() || p.destroyed || !p.disconnected) return;
                try { p.reconnect(); } catch (e) {}
                if (n < 10) setTimeout(() => retry(n + 1), Math.min(1000 * (n + 1), 8000));
                else startPeer();
            };
            setTimeout(() => retry(0), 500);
        });

        p.on('error', err => {
            log('peer error: ' + err.type);
            if (!current()) return;
            if (err.type === 'unavailable-id') {
                idRetries++;
                // First few tries: usually our own previous registration still lingering after a
                // restart, so reclaim it quickly. Persistent busy = another device is using this
                // username; back off and surface it instead of flapping forever.
                const quick = idRetries <= 4;
                status('id-busy', { tries: idRetries, otherDevice: !quick });
                if (idRetries === 5) log('username is in use by another device - stop that host or pick a different username');
                setTimeout(() => { if (current()) startPeer(); }, quick ? 3000 : 30000);
                return;
            }
            if (['network', 'socket-error', 'socket-closed', 'server-error'].includes(err.type)) {
                sigRetries++; sigIndex++;
                status('signaling-down');
                setTimeout(() => { if (current()) startPeer(); }, Math.min(1000 * sigRetries, 15000));
            }
        });

        // Admit a viewer once any required login check has passed: stream directly, or (if approveDevices is on) run the device-approval challenge.
        function admit(conn, data) {
            if (!cfg.approveDevices) { conn.__authed = true; authedConns.add(conn); sessionSync(); startStream(conn); return; }
            if (conn.__authed || conn.__pub) return;
            if (typeof data.pubKey !== 'string') { log('refused a web client without a device key'); return refuse(conn, 'update'); }
            conn.__pub = data.pubKey;
            conn.__name = String(data.deviceName || '');
            conn.__nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
            try { conn.send({ type: 'system', action: 'challenge', nonce: conn.__nonce }); } catch (e) {}
        }
        // exe edition: require a valid credential (manager password or temp name) before admitting. Validated by the Node host.
        function proceed(conn, data) {
            if (cfg.requireAccess && !conn.__accessOk) {
                askAccess(data.access, r => {
                    if (!conn.open) return;
                    if (!r || !r.ok) { log('refused a connection: wrong password / no valid temporary access'); return refuse(conn, 'access'); }
                    conn.__accessOk = true; admit(conn, data);
                });
                return;
            }
            admit(conn, data);
        }
        function startStream(conn) {
            if (!captureLive()) { // never hand out a dead picture; start when the screen is back
                log('client waiting for the screen');
                try { conn.send({ type: 'system', action: 'waiting', reason: 'no-screen' }); } catch (e) {}
                waitingForScreen.add(() => { if (conn.open && conn.__authed && current()) startStream(conn); });
                return;
            }
            const call = p.call(conn.peer, stream);
            conn.__call = call;
            calls.add(call);
            call.on('close', () => { calls.delete(call); log('client disconnected'); });
            log('client connected, streaming');
            status('streaming');
            try { conn.send({ type: 'system', action: 'caps', remoteCommands: cfg.allowRemoteCommands !== false }); } catch (e) {}
        }

        p.on('connection', conn => {
            log('client connecting');
            conn.on('close', () => { conn.__authed = false; authedConns.delete(conn); sessionSync(); });
            conn.on('data', data => {
                if (!data) return;
                if (data.type === 'system' && data.action === 'request-stream') {
                    if (cfg.requireLogin && !conn.__loginOk) {
                        verifyLogin(data.loginToken, p.id).then(ok => {
                            if (!ok) { log('refused a connection without a valid login'); return refuse(conn, 'login'); }
                            conn.__loginOk = true; proceed(conn, data);
                        });
                        return;
                    }
                    proceed(conn, data);
                    return;
                }
                if (data.type === 'system' && data.action === 'challenge-response') {
                    // Step 2: check the signature (bound to this host, this client and this nonce), then the approved list.
                    const nonce = conn.__nonce;
                    conn.__nonce = null; // single use
                    if (!nonce) return;
                    verifyDevice(conn.__pub, String(data.sig || ''), `aerosync-auth-v1|${p.id}|${conn.peer}|${nonce}`).catch(() => null).then(fp => {
                        if (!fp) { log('refused a device with a bad signature'); return refuse(conn, 'denied'); }
                        askNode(fp, conn.__name, r => {
                            if (!conn.open) return;
                            if (r.pending) { try { conn.send({ type: 'system', action: 'approval-pending' }); } catch (e) {} return; }
                            if (!r.ok) return refuse(conn, r.reason || 'denied');
                            conn.__fp = fp; conn.__authed = true; authedConns.add(conn); sessionSync();
                            startStream(conn);
                        });
                    });
                    return;
                }
                // Control messages: only from an authenticated connection, only if control is allowed.
                if (conn.__authed && cfg.allowControl !== false && data.action) {
                    if (data.type === 'mouse' || data.type === 'keyboard') {
                        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'input', type: data.type, action: data.action }));
                    } else if (data.type === 'command') {
                        // One-shot OS commands (lock, request-admin, run-command) - distinct from the input stream.
                        const fwd = { kind: 'command', action: data.action, cmd: data.cmd, rid: data.rid };
                        if (data.action === 'run-command') { const hrid = ++nextCmdId; pendingCmd.set(hrid, conn); fwd.rid = hrid; fwd.vrid = data.rid; fwd.mode = data.mode; }
                        if (ws && ws.readyState === 1) ws.send(JSON.stringify(fwd));
                    } else if (data.type === 'clipboard') {
                        // Clipboard sync. 'set' pushes the operator's clipboard to the host; 'get' pulls the host's back.
                        if (!ws || ws.readyState !== 1) return;
                        if (data.action === 'get') { const hrid = ++nextCmdId; pendingCmd.set(hrid, conn); ws.send(JSON.stringify({ kind: 'clipboard', op: 'get', rid: hrid, vrid: data.rid })); }
                        else if (data.action === 'set') ws.send(JSON.stringify({ kind: 'clipboard', op: 'set', text: data.text }));
                    } else if (data.type === 'file') {
                        // File transfer. upload-begin/chunk/end push a file to the host; download pulls one back.
                        // One host-side id per transfer, mapped to this viewer so chunks/results route back only here.
                        if (!ws || ws.readyState !== 1) return;
                        conn.__fmap = conn.__fmap || {};
                        if (data.action === 'upload-begin' || data.action === 'download') {
                            const hrid = ++nextCmdId; pendingCmd.set(hrid, conn); conn.__fmap[data.rid] = hrid;
                            ws.send(JSON.stringify({ kind: 'file', op: data.action, name: data.name, path: data.path, rid: hrid, vrid: data.rid }));
                        } else if (data.action === 'upload-chunk' || data.action === 'upload-end') {
                            const hrid = conn.__fmap[data.rid];
                            if (hrid) ws.send(JSON.stringify({ kind: 'file', op: data.action, data: data.data, rid: hrid, vrid: data.rid }));
                        }
                    } else if (data.type === 'devices') {
                        // Enumerate the host's drives, plugged-in peripherals and LAN, or list a folder for the file browser.
                        if (!ws || ws.readyState !== 1) return;
                        const hrid = ++nextCmdId; pendingCmd.set(hrid, conn);
                        ws.send(JSON.stringify({ kind: 'devices', op: data.op, path: data.path, rid: hrid, vrid: data.rid }));
                    }
                }
                // Annotation overlay: the operator draws on the host's real screen to guide the person there.
                if (conn.__authed && cfg.allowControl !== false && data.type === 'annot') {
                    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'annot', op: data.op, shape: data.shape, pt: data.pt, pts: data.pts, color: data.color, ttl: data.ttl }));
                }
            });
        });
    }

    connectBridge();
})();
