#!/usr/bin/env bash
# Certificate from Let's Encrypt. Running this with --agree means that YOU accept the Let's Encrypt subscriber
# agreement (https://letsencrypt.org/repository/). Valid 90 days; run again to renew.
#   alsm https --agree         HTTP-01: the host names must already point to this VM (sslip.io, or after DNS cutover)
#   alsm https --agree --dns   DNS-01: you add a TXT record per host at the DNS provider; no A record changes
# Host names: /opt/alsm/shared/site.env when it exists (the official names), otherwise those of the running release.
# LE_EMAIL=<address> registers an address for expiry notices.
set -euo pipefail
[ "${1:-}" = --agree ] || { sed -n 2,7p "$0"; exit 2; }
MODE=${2:-}; S=/opt/alsm/shared; L=/opt/alsm/letsencrypt; sudo mkdir -p "$L"
F=$S/site.env; [ -f $F ] || F=/opt/alsm/current/.env   # read as data, never run
eval "$(grep -E '^(USER|STAFF|WEB3)_HOST=[A-Za-z0-9.-]+$' $F)"; : "${USER_HOST:?}" "${STAFF_HOST:?}" "${WEB3_HOST:?}"
N=alsm-${USER_HOST#*.}; N=${N//./-}
EMAIL=(--register-unsafely-without-email); [ -n "${LE_EMAIL:-}" ] && EMAIL=(--email "$LE_EMAIL" --no-eff-email)
D=(-d "$USER_HOST" -d "$STAFF_HOST" -d "$WEB3_HOST")
if [ "$MODE" = --dns ]; then
  [ -t 0 ] || { echo "DNS-01 asks you to add TXT records: run it in an interactive SSH session (ssh -t)." >&2; exit 2; }
  cat <<TXT
Let's Encrypt will show one TXT value for each of: _acme-challenge.$USER_HOST, _acme-challenge.$STAFF_HOST,
_acme-challenge.$WEB3_HOST. Add each at the DNS provider (type TXT, TTL 300) WITHOUT changing any A record, check it
from another terminal with
    nslookup -type=TXT _acme-challenge.$USER_HOST 8.8.8.8
and only then press Enter. The TXT records can be deleted once the certificate is issued.
TXT
  sudo docker run --rm -it -v "$L:/etc/letsencrypt" certbot/certbot certonly --manual --preferred-challenges dns \
    --agree-tos "${EMAIL[@]}" --cert-name "$N" "${D[@]}"
else
  # A certificate first issued by DNS-01 is not due yet but cannot renew unattended: after the DNS cutover, issue it
  # again by HTTP-01 once, so that renew-cert.sh can renew it from then on.
  FORCE=(); sudo grep -qx 'authenticator = manual' "$L/renewal/$N.conf" 2>/dev/null && FORCE=(--force-renewal)
  sudo docker run --rm -v "$L:/etc/letsencrypt" -v "$S/acme:/var/www/acme" certbot/certbot certonly --webroot -w /var/www/acme \
    --non-interactive --agree-tos "${EMAIL[@]}" "${FORCE[@]}" --cert-name "$N" "${D[@]}"
fi
# Renewal twice a day (HTTP-01 certificates; DNS-01 ones get a warning in the log 30 days before expiry).
printf '%s\n' '# ALSM: renew Let'"'"'s Encrypt certificates (scripts/renew-cert.sh)' \
  "17 3,15 * * * $(id -un) /opt/alsm/bin/renew-cert.sh >> /opt/alsm/cert-renew.log 2>&1" | sudo tee /etc/cron.d/alsm-cert-renew >/dev/null
sudo chmod 644 /etc/cron.d/alsm-cert-renew
# Install it now only if these are the names being served; otherwise deploy.sh installs it with those names.
if grep -qx "USER_HOST=$USER_HOST" /opt/alsm/current/.env; then
  [ -f "$S/certs/self-signed.pem" ] || { sudo cp -p "$S/certs/fullchain.pem" "$S/certs/self-signed.pem"; sudo cp -p "$S/certs/privkey.pem" "$S/certs/self-signed.key"; }
  sudo sh -c "cat '$L/live/$N/fullchain.pem' > '$S/certs/fullchain.pem'; cat '$L/live/$N/privkey.pem' > '$S/certs/privkey.pem'"
  cd /opt/alsm/current; sudo docker compose exec -T web nginx -t && sudo docker compose exec -T web nginx -s reload
else
  echo "Certificate $N stored. It is installed by the next deploy that serves $USER_HOST."
fi
