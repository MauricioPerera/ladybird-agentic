#!/bin/bash
set -euo pipefail
umask 077
for u in ladybird-ui ladybird-auth codex-webhook lbfolio lbvoice; do
  id "$u" >/dev/null 2>&1 || useradd -r -U -M -d "/var/lib/$u" -s /usr/sbin/nologin "$u"
done
chmod 711 /data
chmod 700 /data/secrets
volume(){
  install -d -o "$2" -g "$3" -m "$4" "/data/$1"
  ln -sfnT "/data/$1" "/var/lib/$1"
}
for v in ladybird-ui ladybird-linkedin-publication ladybird-archives ladybird-whatsapp-links ladybird-dot-forwarder; do volume "$v" ladybird-ui ladybird-ui 700; done
volume ladybird-auth ladybird-auth codex-webhook 700
volume codex-webhook ladybird-auth codex-webhook 2770
volume ladybird-permissions ladybird-auth ladybird-ui 2750
volume ladybird-folio-bridge lbfolio lbfolio 700
install -d -o ladybird-ui -g ladybird-ui -m700 /var/lib/ladybird-ui/Downloads /run/ladybird-{private-ui,private-mcp,dot-forwarder}
install -d -o ladybird-auth -g codex-webhook -m750 /run/codex-webhook
install -d -o ladybird-ui -g www-data -m2750 /run/ladybird-auto-attachments
install -d -o lbfolio -g lbfolio -m711 /run/ladybird-folio-inbox
install -d -o lbvoice -g lbvoice -m700 /data/ladybird-voice
install -d -o lbvoice -g lbvoice -m711 /run/ladybird-voice
install -o ladybird-ui -g ladybird-ui -m600 /data/secrets/gateway-token /var/lib/ladybird-ui/mcp-gateway-token
policy=/var/lib/ladybird-permissions/permissions.json
if [[ ! -e $policy ]];then
  echo '{"version":1,"revision":0,"administration":false,"rules":[]}' > "$policy"
  chown ladybird-auth:ladybird-ui "$policy";chmod 640 "$policy"
fi
for service in browser gateway auth forwarder;do
  user=ladybird-ui
  case $service in
    browser) keys='ladybird-native-service human-approval-token';;
    gateway) keys='ladybird-native-service human-approval-token ladybird-document-approval';;
    auth) keys=ladybird-document-approval;user=ladybird-auth;;
    forwarder) keys='ladybird-native-service attachment-link-key';;
  esac
  dir=/run/keys-"$service"
  if [[ $service == browser ]]; then dir=/root/browser-keys;fi
  install -d -m 700 -o "$user" "$dir"
  for key in $keys;do install -m400 -o "$user" "/data/secrets/$key" "$dir/$key";done
done
RUNTIME_DIRECTORY=/run/ladybird-dot-forwarder LADYBIRD_DOT_OWNER=operador python3 -I -B /opt/ladybird-dot-forwarder/prepare-dot-subscription.py
install -d -m755 /usr/local/libexec/ladybird-private-ui /usr/local/share/ladybird-private-mcp
install -m755 /opt/assets/whisper-cli /usr/local/libexec/ladybird-private-ui/
ln -sfn /opt/assets/ggml-base.bin /usr/local/share/ladybird-private-mcp/ggml-base.bin
