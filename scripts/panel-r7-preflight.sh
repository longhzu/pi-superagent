#!/usr/bin/env bash
set -euo pipefail
H=/home/operator/psa-acceptance/panel-live
D=/home/operator/pi-superagent-main-dev
NODE=/home/operator/toolchain/bin/node
echo 'PORTS'
ss -ltnp | grep -E ':4417 |:4418 ' || true
echo 'PLANE_PID_FILE'
cat "$H/plane.pid" 2>/dev/null || true
echo 'OLD_PID_3253424'
if test -r /proc/3253424/cmdline; then echo alive; else echo absent; fi
echo 'LEASES'
"$NODE" --input-type=module -e 'import {DatabaseSync} from "node:sqlite";const db=new DatabaseSync("/home/operator/psa-acceptance/panel-live/data/control.db",{readOnly:true});console.log(JSON.stringify(db.prepare("select name,owner_id,generation,expires_at from leases").all()));db.close();'
echo 'WORKER_SOCKET'
test -S /home/operator/at/plive.sock && echo present
echo 'WORKER_LISTENERS'
ss -xlp | grep -F /home/operator/at/plive.sock
echo 'WORKER_CMDLINE'
tr '\0' ' ' </proc/3219274/cmdline
echo
echo 'WORKER_CONFIG'
stat -c '%a %n' "$H/worker-home/agent/models.json" "$H/worker-home/agent/settings.json"
echo 'CLI'
test -f "$D/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" && echo present
echo 'PRODUCTION_380886'
kill -0 380886 2>/dev/null && echo alive || echo absent
echo 'OTHER_SERVERS'
ps -eo pid=,args= | awk '$0 ~ /apps\/server\/dist\/index\.js/ && $0 !~ /awk/ {print}'
