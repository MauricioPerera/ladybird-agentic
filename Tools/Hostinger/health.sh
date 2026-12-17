#!/bin/bash
set -euo pipefail
test -f /run/lb-ready
test -S /run/ladybird-folio-inbox/events.sock
test -S /run/ladybird-event-delivery.sock
test -S /run/ladybird-whatsapp-tools.sock
test -s /run/ladybird-private-mcp/token
d=$LB_DOMAIN
args=()
if [[ $d == restore.test ]];then args=(--cacert /data/tls/live/restore.test/fullchain.pem);fi
status=$(curl -sS --max-time 7 --resolve "$d:443:127.0.0.1" "${args[@]}" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{}' "https://$d/mcp")
test "$status" = 401
for port in 7334 7331 8791 16283;do
  timeout 2 bash -c "true >/dev/tcp/127.0.0.1/$port" 2>/dev/null
done
