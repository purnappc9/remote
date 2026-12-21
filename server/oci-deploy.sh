#!/usr/bin/env bash
# Run this in Oracle Cloud Shell:
#   curl -fsSL https://raw.githubusercontent.com/purnappc9/remote/main/server/oci-deploy.sh | bash -s -- <INSTANCE_OCID>
# It opens the TURN/signaling ports on the instance's subnet and runs server/setup-oracle.sh on the VM
# via the Oracle Cloud Agent Run Command (no SSH key needed). Prints the connect code at the end.
set -euo pipefail
OCID="${1:-}"
[ -n "$OCID" ] || { echo "usage: oci-deploy.sh <instance-ocid>"; exit 1; }
RAW="https://raw.githubusercontent.com/purnappc9/remote/main/server/setup-oracle.sh"

echo "==> Resolving instance networking..."
COMPARTMENT="$(oci compute instance get --instance-id "$OCID" --query 'data."compartment-id"' --raw-output)"
SUBNET="$(oci compute instance list-vnics --instance-id "$OCID" --query 'data[0]."subnet-id"' --raw-output)"
SL="$(oci network subnet get --subnet-id "$SUBNET" --query 'data."security-list-ids"[0]' --raw-output)"
echo "    subnet=$SUBNET"
echo "    security-list=$SL"

echo "==> Opening ingress ports (80,443,3478/tcp; 3478 + 49152-65535/udp)..."
oci network security-list get --security-list-id "$SL" --query 'data."ingress-security-rules"' > /tmp/ing.json
python3 - "$SL" <<'PY'
import json,subprocess,sys
sl=sys.argv[1]
cur=json.load(open('/tmp/ing.json'))
def norm(r):
    return (str(r.get('protocol')), r.get('source'),
            json.dumps(r.get('tcpOptions') or r.get('tcp-options') or {},sort_keys=True),
            json.dumps(r.get('udpOptions') or r.get('udp-options') or {},sort_keys=True))
have={norm(r) for r in cur}
def tcp(p): return {"protocol":"6","source":"0.0.0.0/0","isStateless":False,"tcpOptions":{"destinationPortRange":{"min":p,"max":p}}}
def udp(a,b):return {"protocol":"17","source":"0.0.0.0/0","isStateless":False,"udpOptions":{"destinationPortRange":{"min":a,"max":b}}}
want=[tcp(80),tcp(443),tcp(3478),udp(3478,3478),udp(49152,65535)]
add=[r for r in want if norm(r) not in have]
if not add:
    print("    all ports already open"); sys.exit(0)
new=cur+add
json.dump(new,open('/tmp/ing_new.json','w'))
subprocess.run(["oci","network","security-list","update","--security-list-id",sl,
    "--ingress-security-rules","file:///tmp/ing_new.json","--force"],check=True,
    stdout=subprocess.DEVNULL)
print(f"    added {len(add)} rule(s)")
PY

echo "==> Enabling Run Command agent plugin (if needed)..."
oci compute instance update --instance-id "$OCID" --force \
  --agent-config '{"pluginsConfig":[{"name":"Compute Instance Run Command","desiredState":"ENABLED"}]}' \
  >/dev/null 2>&1 || true

echo "==> Waiting 90s for the Run Command plugin to come up..."
sleep 90

echo "==> Running setup on the VM via Run Command (this takes ~2-3 min: apt, certbot, coturn, nginx)..."
SCRIPT="set -e; curl -fsSL $RAW -o /tmp/setup-oracle.sh; bash /tmp/setup-oracle.sh 2>&1; echo; echo CONNECT_CODE:; cat /etc/aerosync/host-code 2>/dev/null"
CMD_ID="$(oci instance-agent command create \
  --compartment-id "$COMPARTMENT" \
  --execution-time-out-in-seconds 1200 \
  --target "{\"instanceId\":\"$OCID\"}" \
  --content "{\"source\":{\"sourceType\":\"TEXT\",\"text\":$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$SCRIPT")},\"output\":{\"outputType\":\"TEXT\"}}" \
  --query 'data.id' --raw-output)"
echo "    command id: $CMD_ID"

echo "==> Waiting for completion..."
STATE=""
for i in $(seq 1 60); do
  sleep 12
  STATE="$(oci instance-agent command-execution get --instance-agent-command-id "$CMD_ID" --instance-id "$OCID" --query 'data."lifecycle-state"' --raw-output 2>/dev/null || echo PENDING)"
  echo "    [$((i*12))s] $STATE"
  case "$STATE" in SUCCEEDED|FAILED|TIMED_OUT) break;; esac
done

echo
echo "================= RESULT ($STATE) ================="
oci instance-agent command-execution get --instance-agent-command-id "$CMD_ID" --instance-id "$OCID" \
  --query 'data.content.output.text' --raw-output 2>/dev/null || echo "(no output captured - check console: Instance > Run command)"
