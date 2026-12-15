#!/usr/bin/env bash
# Configure the isolated acceptance plane: enable the source flags, then show what the Panel now exposes.
# Production is untouched: this talks to a separate home on a separate loopback port.
set -u
export PATH=/home/operator/toolchain/bin:/usr/bin:/bin
H=/home/operator/psa-acceptance/panel-live
PORT=4417
B="http://127.0.0.1:$PORT"
JAR=/home/operator/acceptance-tmp/psa-panel-cookies.txt
rm -f "$JAR"

SECRET=$(cat "$H/control/panel/bootstrap.secret" 2>/dev/null)
if [ -z "$SECRET" ]; then echo "SECRET=missing"; exit 91; fi
# Login response goes nowhere near stdout: it carries a session token, and a session token in a log line is a
# credential in a log line. Only lengths are reported.
LOGIN_JSON=$(curl -s -c "$JAR" -X POST "$B/api/auth/login" -H 'content-type: application/json' \
  -H "origin: $B" -H "host: 127.0.0.1:$PORT" -d "{\"secret\":\"$SECRET\"}")
CSRF=$(printf '%s' "$LOGIN_JSON" | sed -n 's/.*"csrf":"\([^"]*\)".*/\1/p')
echo "LOGIN=done csrf_len=${#CSRF} secret_len=${#SECRET} body_len=${#LOGIN_JSON}"
unset SECRET LOGIN_JSON

auth() { curl -s -b "$JAR" -H "origin: $B" -H "host: 127.0.0.1:$PORT" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -H 'x-superagent-protocol: 0.2' "$@"; }

for f in externalSources persistentRouter mailbox outboxSkeleton; do
  code=$(auth -o /dev/null -w '%{http_code}' -X POST "$B/api/features/$f" -d '{"enabled":true}')
  echo "FLAG_$f=$code"
done
echo "FLAGS=$(auth "$B/api/features" | tr -d '\n ' | head -c 300)"
echo "SOURCES=$(auth "$B/api/sources" | tr -d '\n' | head -c 500)"
echo "PROPOSALS=$(auth "$B/api/release-approvals/proposals" | tr -d '\n' | head -c 300)"
echo "APPROVALS=$(auth "$B/api/release-approvals" | tr -d '\n' | head -c 300)"
rm -f "$JAR"
