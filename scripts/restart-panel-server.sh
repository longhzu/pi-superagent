#!/usr/bin/env bash
set -euo pipefail

D=/home/operator/pi-superagent-main-dev
H=/home/operator/psa-acceptance/panel-live
CLI="$D/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
NODE=/home/operator/toolchain/bin/node
PORT=4417
BROKER=4418
DB="$H/data/control.db"
PIDFILE="$H/plane.pid"
LOG="$H/plane.log"

fail() { printf 'REFUSED: %s\n' "$1" >&2; exit 1; }
test -f "$CLI" || fail "Pi CLI not found: $CLI"
test -f "$DB" || fail "panel database not found: $DB"
test -f "$H/config/projects.yaml" || fail 'projects config missing'
test -f "$H/config/external-sources.json" || fail 'external sources config missing'
test -d "$H/worker-home/agent" || fail 'worker agent config directory missing'
test -S /home/operator/at/plive.sock || fail 'worker socket is not present'

servers=$(ps -eo pid=,args= | awk '$0 ~ /apps\/server\/dist\/index\.js/ && $0 !~ /awk/ {print $1 ":" $0}')
printf 'OTHER_SERVER_INVENTORY=%s\n' "$(printf '%s' "$servers" | tr '\n' ';')"

old=''
if [ -r "$PIDFILE" ]; then old=$(tr -cd '0-9' < "$PIDFILE"); fi
if [ -n "$old" ] && [ -r "/proc/$old/cmdline" ]; then
  cmd=$(tr '\0' ' ' < "/proc/$old/cmdline")
  cwd=$(readlink -f "/proc/$old/cwd" 2>/dev/null || true)
  home=$(tr '\0' '\n' < "/proc/$old/environ" 2>/dev/null | sed -n 's/^PI_SUPERAGENT_HOME=//p' || true)
  [ "$cwd" = "$D" ] && [ "$home" = "$H" ] && [[ "$cmd" == *"apps/server/dist/index.js"* ]] || fail "PID file PID $old failed ownership proof"
  kill -TERM "$old"
  for _ in $(seq 1 50); do kill -0 "$old" 2>/dev/null || break; sleep 0.2; done
  kill -0 "$old" 2>/dev/null && fail "owned PID $old did not exit after TERM"
elif [ -n "$old" ]; then
  printf 'STALE_PLANE_PID=%s (not signalled)\n' "$old"
fi

if ss -ltn | grep -Eq ":($PORT|$BROKER) "; then fail '4417 or 4418 already has a listener'; fi
printf 'OLD_SERVER_PID=absent-or-cleaned\n'
lease_state=$($NODE --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db=new DatabaseSync(process.argv[1], {readOnly:true}); const rows=db.prepare("select name, owner_id, generation, expires_at from leases").all(); console.log(JSON.stringify(rows)); db.close();' "$DB")
printf 'LEASES=%s\n' "$lease_state"
if LEASES="$lease_state" "$NODE" -e 'const rows=JSON.parse(process.env.LEASES); const now=Date.now(); if(rows.some(r=>Date.parse(r.expires_at)>now)) process.exit(1)' ; then :; else fail 'database lease is still live'; fi

if [ -e "$LOG" ]; then
  backup="$LOG.pre-r7"
  if [ -e "$backup" ]; then backup="$LOG.pre-r7.$(date -u +%Y%m%dT%H%M%SZ)"; fi
  cp -p "$LOG" "$backup"
  sha256sum "$backup"
fi

export PSA_GH_APP_ID=5958985 PSA_GH_INSTALLATION_ID=186644451
export PSA_GH_KEY_FILE=/home/operator/.local/share/pi-canary/github-app.pem
TOKEN=$(PI_SUPERAGENT_M3_REPO=example-org/superagent-test-repo "$NODE" --input-type=module -e 'const { mintInstallationToken } = await import("file:///home/operator/pi-superagent-main-dev/scripts/m3-installation-token.mjs"); const m = await mintInstallationToken(); process.stdout.write(m.token);' 2>/dev/null) || fail 'GitHub installation token mint failed'
[ -n "$TOKEN" ] || fail 'GitHub installation token is empty'

cd "$D"
nohup env \
  PI_SUPERAGENT_HOME="$H" PI_SUPERAGENT_PROJECTS="$H/config/projects.yaml" \
  PI_SUPERAGENT_EXTERNAL_SOURCES="$H/config/external-sources.json" \
  PI_SUPERAGENT_PORT="$PORT" PI_SUPERAGENT_BROKER_PORT="$BROKER" \
  PI_SUPERAGENT_WORKER_PIPE=/home/operator/at/plive.sock PI_SUPERAGENT_WORKER_SLOTS=2 \
  PI_SUPERAGENT_WORKER_HOME="$H/worker-home" PI_SUPERAGENT_ROOT="$D" \
  PI_SUPERAGENT_PI_CLI="$CLI" PI_SUPERAGENT_MODEL=qwen3.8-flash \
  PI_SUPERAGENT_NODE="$NODE" PSA_GH_APP_ID="$PSA_GH_APP_ID" \
  PSA_GH_INSTALLATION_ID="$PSA_GH_INSTALLATION_ID" PSA_GH_KEY_FILE="$PSA_GH_KEY_FILE" \
  PSA_PANEL_GITHUB_TOKEN="$TOKEN" \
  "$NODE" apps/server/dist/index.js >> "$LOG" 2>&1 &
start_status=$?
unset TOKEN
[ "$start_status" -eq 0 ] || fail "server start command exited $start_status"
new=$!
printf '%s\n' "$new" > "$PIDFILE"
printf 'START_PID=%s START_EXIT=%s\n' "$new" "$start_status"

healthy=0
for _ in $(seq 1 60); do
  code=$(curl --max-time 2 -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/health" 2>/dev/null || true)
  if [ "$code" = 200 ]; then healthy=1; break; fi
  if ! kill -0 "$new" 2>/dev/null; then break; fi
  sleep 1
done
[ "$healthy" -eq 1 ] || fail "health did not return 200 for PID $new; inspect appended log segment"
printf 'HEALTH=200 PID=%s\n' "$new"
cmd=$(tr '\0' ' ' < "/proc/$new/cmdline")
cwd=$(readlink -f "/proc/$new/cwd")
env_names=$(tr '\0' '\n' < "/proc/$new/environ" | sed 's/=.*//' | grep -E '^(PI_SUPERAGENT_HOME|PI_SUPERAGENT_PROJECTS|PI_SUPERAGENT_EXTERNAL_SOURCES|PI_SUPERAGENT_PORT|PI_SUPERAGENT_BROKER_PORT|PI_SUPERAGENT_WORKER_PIPE|PI_SUPERAGENT_WORKER_HOME|PI_SUPERAGENT_ROOT|PI_SUPERAGENT_PI_CLI|PI_SUPERAGENT_MODEL|PI_SUPERAGENT_NODE)$' | sort | tr '\n' ',')
printf 'VERIFY_PID=%s\nVERIFY_CMD=%s\nVERIFY_CWD=%s\nVERIFY_ENV_NAMES=%s\n' "$new" "$cmd" "$cwd" "$env_names"
[ "$cwd" = "$D" ] && [[ "$cmd" == *"apps/server/dist/index.js"* ]] || fail 'started PID failed cmdline/cwd verification'
printf 'VERIFY_CLI='; tr '\0' '\n' < "/proc/$new/environ" | sed -n 's/^PI_SUPERAGENT_PI_CLI=/PI_SUPERAGENT_PI_CLI=/p'
printf 'VERIFY_LISTENERS='; ss -ltnp | grep -E ':4417 |:4418 ' || true
printf 'VERIFY_HEALTH='; curl --max-time 2 -sS -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$PORT/api/health"
printf 'VERIFY_WORKER_SOCKET='; test -S /home/operator/at/plive.sock && echo present || fail 'worker socket disappeared'
printf 'VERIFY_PRODUCTION_PID_380886='; kill -0 380886 2>/dev/null && echo alive || echo absent
printf 'VERIFY_LEASES='; $NODE --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db=new DatabaseSync(process.argv[1], {readOnly:true}); console.log(JSON.stringify(db.prepare("select name, owner_id, generation, expires_at from leases").all())); db.close();' "$DB"
