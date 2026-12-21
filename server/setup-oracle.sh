#!/usr/bin/env bash
# AeroSync relay server for an Oracle Cloud (Always Free) VM - Ubuntu 22.04/24.04.
# Installs:  PeerJS signaling (wss)  +  coturn TURN relay, both reachable on port 443 (gets through office firewalls/VPN).
# Uses free <ip>.sslip.io hostnames with Let's Encrypt certificates, so no domain purchase is needed.
#
#   curl -fsSL https://raw.githubusercontent.com/purnappc9/remote/main/server/setup-oracle.sh | sudo bash
#
# BEFORE running: in Oracle Console -> Networking -> VCN -> Security List (or NSG) add Ingress rules:
#   TCP 80, TCP 443, TCP 3478, UDP 3478, UDP 49152-65535   (source 0.0.0.0/0)
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }

STATE=/etc/aerosync
mkdir -p "$STATE"

PUBLIC_IP="${PUBLIC_IP:-$(curl -fsS https://api.ipify.org || curl -fsS https://ifconfig.me)}"
PRIVATE_IP="$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')"
DASHED="${PUBLIC_IP//./-}"
BASE="${AEROSYNC_DOMAIN:-$DASHED.sslip.io}"
PEER_HOST="peer.$BASE"
TURN_HOST="turn.$BASE"
TURN_USER=aerosync
if [ -f "$STATE/turn-pass" ]; then TURN_PASS="$(cat $STATE/turn-pass)"; else TURN_PASS="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20)"; echo "$TURN_PASS" > "$STATE/turn-pass"; chmod 600 "$STATE/turn-pass"; fi

echo "==> Public IP $PUBLIC_IP (private $PRIVATE_IP)"
echo "==> Hosts: $PEER_HOST  $TURN_HOST"

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y coturn nginx libnginx-mod-stream certbot iptables-persistent ca-certificates curl gnupg
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
npm install -g peer@1

# ---- OS firewall (Oracle Ubuntu images ship with a REJECT rule in iptables) ----
for r in "tcp 80" "tcp 443" "tcp 3478" "udp 3478"; do
  set -- $r
  iptables -C INPUT -p "$1" --dport "$2" -j ACCEPT 2>/dev/null || iptables -I INPUT 5 -p "$1" --dport "$2" -j ACCEPT
done
iptables -C INPUT -p udp --dport 49152:65535 -j ACCEPT 2>/dev/null || iptables -I INPUT 5 -p udp --dport 49152:65535 -j ACCEPT
netfilter-persistent save

# ---- certificates (standalone on port 80) ----
systemctl stop nginx || true
certbot certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email \
  --keep-until-expiring -d "$PEER_HOST" -d "$TURN_HOST"
LE="/etc/letsencrypt/live/$PEER_HOST"

install -d -o turnserver -g turnserver /etc/coturn/certs
cat > /etc/letsencrypt/renewal-hooks/deploy/aerosync.sh <<EOF
#!/bin/sh
install -o turnserver -g turnserver -m 600 $LE/fullchain.pem /etc/coturn/certs/fullchain.pem
install -o turnserver -g turnserver -m 600 $LE/privkey.pem /etc/coturn/certs/privkey.pem
systemctl restart coturn nginx
EOF
chmod +x /etc/letsencrypt/renewal-hooks/deploy/aerosync.sh
install -o turnserver -g turnserver -m 600 "$LE/fullchain.pem" /etc/coturn/certs/fullchain.pem
install -o turnserver -g turnserver -m 600 "$LE/privkey.pem" /etc/coturn/certs/privkey.pem
# certbot standalone renewals need port 80 free: nginx below only uses 443.

# ---- coturn ----
cat > /etc/turnserver.conf <<EOF
listening-port=3478
tls-listening-port=5349
listening-ip=0.0.0.0
external-ip=$PUBLIC_IP/$PRIVATE_IP
realm=$BASE
fingerprint
lt-cred-mech
user=$TURN_USER:$TURN_PASS
min-port=49152
max-port=65535
cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem
no-cli
no-multicast-peers
no-tlsv1
no-tlsv1_1
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
total-quota=100
stale-nonce=600
EOF
sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn 2>/dev/null || true
systemctl enable coturn
systemctl restart coturn

# ---- PeerJS signaling ----
cat > /etc/systemd/system/aerosync-peer.service <<EOF
[Unit]
Description=AeroSync PeerJS signaling
After=network-online.target
[Service]
ExecStart=$(command -v peerjs) --port 9000 --path / --key peerjs --proxied true
Restart=always
RestartSec=3
User=nobody
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now aerosync-peer
systemctl restart aerosync-peer

# ---- nginx: port 443 split by hostname (SNI): peer.* -> PeerJS (wss), turn.* -> coturn TLS ----
rm -f /etc/nginx/sites-enabled/default
cat > /etc/nginx/sites-available/aerosync-peer <<EOF
server {
    listen 127.0.0.1:9443 ssl;
    server_name $PEER_HOST;
    ssl_certificate $LE/fullchain.pem;
    ssl_certificate_key $LE/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:9000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
    }
}
EOF
ln -sf /etc/nginx/sites-available/aerosync-peer /etc/nginx/sites-enabled/aerosync-peer
mkdir -p /etc/nginx/stream.d
cat > /etc/nginx/stream.d/aerosync.conf <<EOF
map \$ssl_preread_server_name \$aerosync_backend {
    $TURN_HOST 127.0.0.1:5349;
    default    127.0.0.1:9443;
}
server {
    listen 443;
    listen [::]:443;
    ssl_preread on;
    proxy_pass \$aerosync_backend;
    proxy_timeout 3600s;
}
EOF
grep -q 'stream.d' /etc/nginx/nginx.conf || printf '\nstream {\n    include /etc/nginx/stream.d/*.conf;\n}\n' >> /etc/nginx/nginx.conf
nginx -t
systemctl enable nginx
systemctl restart nginx

# ---- output ----
ICE="[{\"urls\":[\"turn:$PUBLIC_IP:3478\",\"turn:$PUBLIC_IP:3478?transport=tcp\",\"turns:$TURN_HOST:443?transport=tcp\"],\"username\":\"$TURN_USER\",\"credential\":\"$TURN_PASS\"}]"
echo "$ICE" > "$STATE/ice.json"; echo "$PEER_HOST" > "$STATE/signaling"; chmod 600 "$STATE/ice.json"
sleep 2
echo
echo "================ AeroSync server ready ================"
curl -fsS "https://$PEER_HOST/" >/dev/null && echo "signaling  OK  https://$PEER_HOST" || echo "signaling  CHECK FAILED (Oracle Security List open for TCP 443?)"
systemctl is-active --quiet coturn && echo "turn       OK  $TURN_HOST:443 (TLS), $PUBLIC_IP:3478 (UDP/TCP)" || echo "turn       NOT RUNNING: journalctl -u coturn"
echo
CODE="$(printf '{"s":"%s","i":%s}' "$PEER_HOST" "$ICE" | base64 -w0)"
echo "$CODE" > "$STATE/host-code"; chmod 600 "$STATE/host-code"
echo "On every HOST PC (cmd / PowerShell):"
echo "  aerosync-host use-server $CODE"
echo
echo "In the WEB CLIENT (https://purnappc9.github.io/remote/) -> Network Settings:"
echo "  Signaling server : $PEER_HOST"
echo "  TURN / ICE       : $ICE"
echo "(saved in $STATE/ice.json - re-print anytime: sudo cat $STATE/ice.json)"
