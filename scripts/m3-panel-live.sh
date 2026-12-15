#!/usr/bin/env bash
# Mount a persistent, loopback-only ControlPlane on pi-prod-host so the operator can approve from a browser.
# Separate home, separate SQLite, separate port: nothing here reads or writes /opt/pi-superagent.
set -u
export PATH=/home/operator/toolchain/bin:/usr/bin:/bin
export TMPDIR=/home/operator/acceptance-tmp
D=/home/operator/pi-superagent-main-dev
ROOT=/home/operator/psa-acceptance
H=$ROOT/panel-live
PORT=4417
BROKER=4418
REPO=example-org/superagent-test-repo
for p in $PORT $BROKER; do
  if ss -ltn | grep -q ":$p "; then echo "PORT_${p}_BUSY=refusing to start"; exit 91; fi
done
rm -rf "$H"
mkdir -p "$H/control/agent" "$H/config" "$H/data" "$H/worker-home/agent" "$H/at" "$H/source/src"
# The broker needs an existing credential file; the value is copied with 600 perms and never printed or logged.
cp /home/operator/.local/share/pi-canary/auth.json "$H/control/agent/auth.json"
chmod 600 "$H/control/agent/auth.json"
cp "$ROOT/projects.yaml" "$H/config/projects.yaml"
printf "export function add(a, b) { return a + b; }\\n" > "$H/source/src/calc.js"
git -C "$H/source" init -q --initial-branch=main 2>/dev/null
git -C "$H/source" config user.name "Panel Live" 2>/dev/null
git -C "$H/source" config user.email "panel@localhost" 2>/dev/null
git -C "$H/source" add src/calc.js >/dev/null 2>&1 && git -C "$H/source" commit -qm fixture >/dev/null 2>&1
cat > "$H/config/external-sources.json" <<JSON
{
  "schemaVersion": "0.1",
  "enabled": true,
  "sources": [
    { "kind": "github", "instanceId": "$REPO", "repository": "$REPO",
      "tokenEnv": "PSA_PANEL_GITHUB_TOKEN", "pollIntervalMs": 60000, "initialLookbackMinutes": 43200 }
  ]
}
JSON
cd "$D" || exit 93
export PSA_GH_APP_ID=5958985 PSA_GH_INSTALLATION_ID=186644451
export PI_SUPERAGENT_M3_REPO=$REPO
export PSA_GH_KEY_FILE=/home/operator/.local/share/pi-canary/github-app.pem
TOKEN=$(node --input-type=module -e "const { mintInstallationToken } = await import(\"file:///home/operator/pi-superagent-main-dev/scripts/m3-installation-token.mjs\"); const m = await mintInstallationToken(); process.stdout.write(m.token);" 2>/dev/null)
if [ -z "$TOKEN" ]; then echo "TOKEN_MINT=failed"; exit 92; fi
echo "TOKEN_MINT=ok length=${#TOKEN} (value discarded after export into the child environment)"
nohup env \
  PI_SUPERAGENT_HOME="$H" PI_SUPERAGENT_PROJECTS="$H/config/projects.yaml" \
  PI_SUPERAGENT_EXTERNAL_SOURCES="$H/config/external-sources.json" \
  PI_SUPERAGENT_PORT=$PORT PI_SUPERAGENT_BROKER_PORT=$BROKER \
  PI_SUPERAGENT_WORKER_PIPE=/home/operator/at/plive.sock PI_SUPERAGENT_WORKER_SLOTS=2 \
  PI_SUPERAGENT_WORKER_HOME="$H/worker-home" PI_SUPERAGENT_ROOT="$D" \
  PI_SUPERAGENT_PI_CLI="$D/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" \
  PI_SUPERAGENT_MODEL=qwen3.8-flash PI_SUPERAGENT_NODE=/home/operator/toolchain/bin/node \
  PSA_PANEL_GITHUB_TOKEN="$TOKEN" \
  node apps/server/dist/index.js > "$H/plane.log" 2>&1 &
echo $! > "$H/plane.pid"
echo "PLANE_PID=$(cat "$H/plane.pid")"
for i in $(seq 1 60); do
  sleep 1
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/api/health" 2>/dev/null || echo 000)
  [ "$code" = "200" ] && { echo "HEALTH=$code after ${i}s"; break; }
done
echo "BIND=$(ss -ltn | grep ":$PORT " || echo NOT_LISTENING)"
echo "HOST=$(hostname) MACHINE_ID=$(cat /etc/machine-id)"
echo "SECRET_PATH=$H/control/panel/bootstrap.secret"
echo "EVIDENCE_DIR=$H/data/evidence"
echo "PANEL_URL=http://127.0.0.1:$PORT"
echo "TUNNEL=ssh -N -L $PORT:127.0.0.1:$PORT pi-prod-tunnel"
