#!/bin/bash
set -euo pipefail
d=$LB_DOMAIN
site=/etc/nginx/sites-enabled/ladybird
cert=/data/tls/live/$d
mkdir -p /data/tls /var/www/acme /etc/letsencrypt/renewal-hooks/deploy
rm -f /etc/nginx/sites-enabled/default
cat >"$site" <<EOF
server {
  listen 80;
  listen [::]:80;
  server_name $d;
  location /.well-known/acme-challenge/ { root /var/www/acme; }
  location / { return 308 https://$d\$request_uri; }
}
EOF
nginx -t
nginx
if [[ ! -f $cert/fullchain.pem ]]; then
  if [[ $d == restore.test && $LB_LAB == 1 ]];then
    mkdir -p "$cert"
    openssl req -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -x509 -days 3 -subj /CN=restore.test -addext subjectAltName=DNS:restore.test -keyout "$cert/privkey.pem" -out "$cert/fullchain.pem"
  else
    certbot certonly --config-dir /data/tls --webroot -w /var/www/acme --non-interactive --agree-tos --register-unsafely-without-email -d "$d"
  fi
fi
cat >>"$site" <<EOF
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name $d;
  ssl_certificate $cert/fullchain.pem;
  ssl_certificate_key $cert/privkey.pem;
  access_log off;
  error_log /dev/null crit;
  if (\$host != $d) { return 444; }
  include /etc/nginx/snippets/ladybird-private-mcp.nginx.conf;
}
EOF
nginx -t
nginx -s reload
