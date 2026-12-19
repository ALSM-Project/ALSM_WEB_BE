#!/usr/bin/env bash
# Optional: replace the self-signed certificate with a Let's Encrypt one. Running this with --agree means that YOU accept
# the Let's Encrypt subscriber agreement (https://letsencrypt.org/repository/). Valid 90 days; run again to renew.
set -euo pipefail
[ "${1:-}" = --agree ] || { sed -n 2,3p "$0"; echo "usage: alsm https --agree"; exit 2; }
S=/opt/alsm/shared; H=$(sed -n 's/^USER_HOST=user\.//p' /opt/alsm/current/.env); L=/opt/alsm/letsencrypt; mkdir -p "$L"
sudo docker run --rm -v "$L:/etc/letsencrypt" -v "$S/acme:/var/www/acme" certbot/certbot certonly --webroot -w /var/www/acme --non-interactive --agree-tos \
  --register-unsafely-without-email --cert-name alsm -d "user.$H" -d "staff.$H" -d "web3.$H"
[ -f "$S/certs/self-signed.pem" ] || { sudo cp -p "$S/certs/fullchain.pem" "$S/certs/self-signed.pem"; sudo cp -p "$S/certs/privkey.pem" "$S/certs/self-signed.key"; }
sudo sh -c "cat '$L/live/alsm/fullchain.pem' > '$S/certs/fullchain.pem'; cat '$L/live/alsm/privkey.pem' > '$S/certs/privkey.pem'"
cd /opt/alsm/current; sudo docker compose exec -T web nginx -t && sudo docker compose exec -T web nginx -s reload
