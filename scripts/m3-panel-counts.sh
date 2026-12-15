#!/usr/bin/env bash
# Report what the isolated plane ingested from the real repository. Counts and keys only.
set -u
B="http://127.0.0.1:4417"
JAR=/home/operator/acceptance-tmp/p.txt
rm -f "$JAR"
S=$(cat /home/operator/psa-acceptance/panel-live/control/panel/bootstrap.secret)
L=$(curl -s -c "$JAR" -X POST "$B/api/auth/login" -H "content-type: application/json" -H "origin: $B" -H "host: 127.0.0.1:4417" -d "{\"secret\":\"$S\"}")
C=$(printf "%s" "$L" | sed -n 's/.*"csrf":"\([^"]*\)".*/\1/p')
auth() { curl -s -b "$JAR" -H "origin: $B" -H "host: 127.0.0.1:4417" -H "x-csrf-token: $C" -H "content-type: application/json" -H "x-superagent-protocol: 0.2" "$@"; }
auth "$B/api/sources" > /home/operator/acceptance-tmp/sources.json
auth -o /dev/null -w 'POLL=%{http_code}\n' -X POST "$B/api/sources/poll" -d '{}'
sleep 3
auth "$B/api/sources" > /home/operator/acceptance-tmp/sources2.json
python3 - <<'PY'
import json
for name in ("/home/operator/acceptance-tmp/sources.json", "/home/operator/acceptance-tmp/sources2.json"):
    j = json.load(open(name))
    r = j.get("runtime", {})
    print("==", name.split("/")[-1])
    for s in r.get("sources", []):
        print("  source", s["instanceId"], "state", s["state"], "summary", json.dumps(s.get("lastSummary"), ensure_ascii=False)[:160])
    for key in ("events", "observations", "actions", "followUps", "releaseApprovals", "cursors"):
        v = j.get(key)
        print("  ", key, len(v) if isinstance(v, list) else v)
    for e in (j.get("events") or [])[:8]:
        print("     event", e.get("eventType"), e.get("externalThreadKey"))
PY
rm -f "$JAR"
