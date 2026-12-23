#!/usr/bin/env bash
# Adds the AeroSync auth service to an existing relay (run as root on the VM).
#   curl -fsSL https://raw.githubusercontent.com/purnappc9/remote/main/server/add-auth.sh | sudo bash
set -euo pipefail

mkdir -p /etc/aerosync /opt/aerosync
NODE="$(command -v node || echo /usr/bin/node)"

curl -fsSL https://raw.githubusercontent.com/purnappc9/remote/main/server/auth.js -o /opt/aerosync/auth.js

cat > /etc/systemd/system/aerosync-auth.service <<EOF
[Unit]
Description=AeroSync auth (login + connect tokens)
After=network.target

[Service]
Environment=AEROSYNC_DIR=/etc/aerosync
ExecStart=$NODE /opt/aerosync/auth.js
Restart=always
RestartSec=2
User=root

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now aerosync-auth
systemctl restart aerosync-auth

# nginx: expose https://peer.<base>/auth/ -> 127.0.0.1:9101 (strip the /auth/ prefix)
CONF=/etc/nginx/sites-available/aerosync-peer
if [ -f "$CONF" ] && ! grep -q '/auth/' "$CONF"; then
  sed -i 's#\(\s*\)\(location / {\)#\1location /auth/ { proxy_pass http://127.0.0.1:9101/; proxy_http_version 1.1; }\n\1\2#' "$CONF"
fi
nginx -t
systemctl reload nginx

sleep 1
echo "---- auth service ----"
systemctl is-active aerosync-auth || true
echo "---- local check (should return the ed25519 public key) ----"
curl -s "http://127.0.0.1:9101/pubkey" && echo
echo
echo "================ ADMIN KEY (keep this secret) ================"
cat /etc/aerosync/admin-key
echo
echo "============================================================="
echo "Create a user:"
echo "  curl -s -X POST https://peer.129-225-96-66.sslip.io/auth/admin/users -H \"x-admin-key: \$(cat /etc/aerosync/admin-key)\" -H 'Content-Type: application/json' -d '{\"username\":\"NAME\"}'"
echo "Default password for new users: Hello@123 (they must change it on first login)."
