#!/usr/bin/env bash
# Item three: let the standing plane mint and refresh its own GitHub App installation token instead of
# holding a static one that GitHub expires in about an hour. Same home, same port, same database, same staged
# release proposal: only the process and its Source policy change.
set -u
export PATH=/home/operator/toolchain/bin:/usr/bin:/bin
export TMPDIR=/home/operator/acceptance-tmp
D=/home/operator/pi-superagent-main-dev
H=/home/operator/psa-acceptance/panel-live
PORT=4417
BROKER=4418
REPO=example-org/superagent-test-repo

PID=$(cat "$H/plane.pid" 2>/dev/null)
if [ -n "$PID" ] && [ -r "/proc/$PID/cmdline" ]; then
  CMD=$(tr "\0" " " < "/proc/$PID/cmdline")
  echo "OLD_PID=$PID"
  echo "OLD_CMDLINE=$CMD"
  # The plane was started with a relative path, so the command line alone proves nothing. Ownership is proved
  # from the working directory plus the environment the process actually holds.
  CWD=$(readlink "/proc/$PID/cwd" 2>/dev/null)
  HOMEVAR=$(tr "\0" "\n" < "/proc/$PID/environ" 2>/dev/null | sed -n 's/^PI_SUPERAGENT_HOME=//p')
  echo "OLD_CWD=$CWD OLD_HOME=$HOMEVAR"
  case "$CMD" in *"apps/server/dist/index.js"*) CMD_OK=yes ;; *) CMD_OK=no ;; esac
  if [ "$CMD_OK" = yes ] && [ "$CWD" = "$D" ] && [ "$HOMEVAR" = "$H" ]; then
    echo "OWNERSHIP=proved: cmdline, cwd and PI_SUPERAGENT_HOME all identify this acceptance plane"
  else
    echo "OWNERSHIP=not_proved, refusing to signal it"; exit 94
  fi
  kill "$PID"
  WPID=$(cat "$H/worker.pid" 2>/dev/null); [ -n "$WPID" ] && kill "$WPID" 2>/dev/null
  for i in $(seq 1 30); do [ -r "/proc/$PID" ] || break; sleep 1; done
  echo "OLD_PROCESS_GONE=$([ -r /proc/$PID ] && echo no || echo yes)"
else
  echo "OLD_PID=none-running"
fi

cp "$H/config/external-sources.json" "$H/config/external-sources.json.pre-mint" 2>/dev/null
cat > "$H/config/external-sources.json" <<JSON
{
  "schemaVersion": "0.1",
  "enabled": true,
  "sources": [
    { "kind": "github", "instanceId": "$REPO", "repository": "$REPO",
      "tokenEnv": "PSA_PANEL_GITHUB_TOKEN",
      "appAuth": {
        "appIdEnv": "PSA_GH_APP_ID",
        "installationIdEnv": "PSA_GH_INSTALLATION_ID",
        "keyFileEnv": "PSA_GH_KEY_FILE"
      },
      "pollIntervalMs": 60000, "initialLookbackMinutes": 43200 }
  ]
}
JSON
echo "CONFIG=written (previous kept as external-sources.json.pre-mint)"

if ss -ltn | grep -q ":$PORT "; then echo "PORT_${PORT}_BUSY=refusing to start a second plane"; exit 91; fi

cd "$D" || exit 93
export PSA_GH_APP_ID=5958985 PSA_GH_INSTALLATION_ID=186644451
export PSA_GH_KEY_FILE=/home/operator/.local/share/pi-canary/github-app.pem
nohup env \
  PI_SUPERAGENT_HOME="$H" PI_SUPERAGENT_PROJECTS="$H/config/projects.yaml" \
  PI_SUPERAGENT_EXTERNAL_SOURCES="$H/config/external-sources.json" \
  PI_SUPERAGENT_PORT=$PORT PI_SUPERAGENT_BROKER_PORT=$BROKER \
  PI_SUPERAGENT_WORKER_PIPE=/home/operator/at/plive.sock PI_SUPERAGENT_WORKER_SLOTS=2 \
  PI_SUPERAGENT_WORKER_HOME="$H/worker-home" PI_SUPERAGENT_ROOT="$D" \
  PI_SUPERAGENT_PI_CLI="$D/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" \
  PI_SUPERAGENT_MODEL=qwen3.8-flash PI_SUPERAGENT_NODE=/home/operator/toolchain/bin/node \
  PSA_GH_APP_ID="$PSA_GH_APP_ID" PSA_GH_INSTALLATION_ID="$PSA_GH_INSTALLATION_ID" PSA_GH_KEY_FILE="$PSA_GH_KEY_FILE" \
  node apps/server/dist/index.js > "$H/plane.log" 2>&1 &
echo $! > "$H/plane.pid"
echo "NEW_PID=$(cat "$H/plane.pid")"
WORKER_PIPE=/home/operator/at/plive.sock
echo "WORKER_SOCKET=$WORKER_PIPE"
  /home/operator/toolchain/bin/node "$D/apps/worker-agent/scripts/worker-host.mjs" \
    --node /home/operator/toolchain/bin/node \
    --service "$D/apps/worker-agent/dist/agent-service.js" \
    --worker-home /home/operator/psa-acceptance/panel-live/worker-home \
    --socket "$WORKER_PIPE" \
    > "$H/worker.log" 2>&1 &
echo $! > "$H/worker.pid"
echo "WORKER_PID=$(cat "$H/worker.pid")"
for i in $(seq 1 30); do
  [ -S "$WORKER_PIPE" ] && { echo "WORKER_SOCKET_OK after ${i}s"; break; }
  sleep 1
done
[ -S "$WORKER_PIPE" ] || { echo "WORKER_SOCKET_TIMEOUT"; exit 95; }
for i in $(seq 1 60); do
  sleep 1
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/api/health" 2>/dev/null || echo 000)
  [ "$code" = "200" ] && { echo "HEALTH=$code after ${i}s"; break; }
done
echo "BIND=$(ss -ltn | grep ":$PORT " | head -1)"
echo "WAIT_FOR_FIRST_POLL=75"
sleep 75
bash /home/operator/acceptance-tmp/q23-counts.sh 2>&1 | head -20
echo "DONE"
