#!/usr/bin/env bash
# Adds the AeroSync roster service to an existing relay (run as root on the VM).
#   curl -fsSL https://raw.githubusercontent.com/purnappc9/remote/main/server/add-roster.sh | sudo bash
set -euo pipefail

mkdir -p /etc/aerosync /opt/aerosync
NODE="$(command -v node || echo /usr/bin/node)"

# Fetch roster.js from the repo (same source as this script).
curl -fsSL https://raw.githubusercontent.com/purnappc9/remote/main/server/roster.js -o /opt/aerosync/roster.js

cat > /etc/systemd/system/aerosync-roster.service <<EOF
[Unit]
Description=AeroSync roster (presence directory)
After=network.target

[Service]
ExecStart=$NODE /opt/aerosync/roster.js
Restart=always
RestartSec=2
User=root

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now aerosync-roster
systemctl restart aerosync-roster

# nginx: expose https://peer.<base>/roster/ -> 127.0.0.1:9100 (strip the /roster/ prefix)
CONF=/etc/nginx/sites-available/aerosync-peer
if [ -f "$CONF" ] && ! grep -q '/roster/' "$CONF"; then
  sed -i 's#\(\s*\)\(location / {\)#\1location /roster/ { proxy_pass http://127.0.0.1:9100/; proxy_http_version 1.1; }\n\1\2#' "$CONF"
fi
nginx -t
systemctl reload nginx

sleep 1
echo "---- roster service ----"
systemctl is-active aerosync-roster || true
echo "---- local check ----"
curl -s "http://127.0.0.1:9100/devices?user=__none__" && echo
echo "roster deployed. Public path: https://peer.129-225-96-66.sslip.io/roster/devices?user=<slug>"
