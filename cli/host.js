// AeroSync headless host page. Runs inside a hidden Edge/Chrome window started by aerosync-host.js.
// It captures the screen, answers AeroSync web clients (same protocol as the web host),
// and forwards control messages to the Node process over a local WebSocket.
(function () {
    const token = new URLSearchParams(location.search).get('t') || '';
    const statusEl = document.getElementById('s');
    let ws = null, cfg = null, peer = null, stream = null;
    let authFails = 0, lockedUntil = 0, idRetries = 0, sigIndex = 0, sigRetries = 0;
    const calls = new Set();

    function log(msg) {
        statusEl.textContent = msg;
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'log', msg }));
    }
    function status(state, extra) {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(Object.assign({ kind: 'status', state }, extra || {})));
    }
    function safeEqual(a, b) {
        a = String(a || ''); b = String(b || '');
        if (a.length !== b.length) return false;
        let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
        return d === 0;
    }

    function connectBridge() {
        ws = new WebSocket(`ws://${location.host}/bridge?t=${encodeURIComponent(token)}`);
        ws.onopen = () => { log('bridge connected'); if (!cfg) loadConfig(); };
        ws.onclose = () => setTimeout(connectBridge, 2000);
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
            log(`screen capture started ${s.width || '?'}x${s.height || '?'}`);
            stream.getVideoTracks()[0].onended = () => {
                log('screen capture ended, restarting');
                setTimeout(() => startCapture().then(() => { calls.forEach(c => { try { c.close(); } catch (e) {} }); }), 1000);
            };
        } catch (e) {
            log('screen capture failed: ' + e.name + ' ' + e.message);
            status('capture-failed', { error: e.name });
            setTimeout(startCapture, 5000);
        }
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

        p.on('connection', conn => {
            log('client connecting');
            conn.on('data', data => {
                if (!data) return;
                if (data.type === 'system' && data.action === 'request-stream') {
                    const locked = Date.now() < lockedUntil;
                    if (false) { // Access Keys removed: username alone connects
                        if (!locked && ++authFails >= 5) { lockedUntil = Date.now() + 60000; authFails = 0; }
                        log('rejected a wrong access key');
                        try { conn.send({ type: 'system', action: 'auth-failed', locked }); } catch (e) {}
                        setTimeout(() => conn.close(), 400);
                        return;
                    }
                    authFails = 0;
                    conn.__authed = true;
                    if (!stream) { try { conn.send({ type: 'system', action: 'waiting' }); } catch (e) {} return; }
                    const call = p.call(data.clientId, stream);
                    calls.add(call);
                    call.on('close', () => { calls.delete(call); log('client disconnected'); });
                    log('client connected, streaming');
                    status('streaming');
                    return;
                }
                // Control messages: only from an authenticated connection, only if control is allowed.
                if (conn.__authed && cfg.allowControl !== false && data.action) {
                    if (data.type === 'mouse' || data.type === 'keyboard') {
                        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'input', type: data.type, action: data.action }));
                    } else if (data.type === 'command') {
                        // One-shot OS commands (e.g. lock) - distinct from the input stream.
                        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ kind: 'command', action: data.action }));
                    }
                }
            });
        });
    }

    connectBridge();
})();
