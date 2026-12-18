#!/usr/bin/env bash
# Run twice a day by /etc/cron.d/alsm-cert-renew (installed by "alsm https"). Renews every Let's Encrypt certificate
# issued by HTTP-01 that is due (30 days before expiry), then installs the one covering the names being served and
# reloads nginx only if it changed. DNS-01 certificates need TXT records, so they are renewed by hand: "alsm https --dns".
set -euo pipefail
S=/opt/alsm/shared; L=/opt/alsm/letsencrypt; C=$S/certs; echo "== $(date -u +%FT%TZ)"
for f in $(sudo find "$L/renewal" -name '*.conf' 2>/dev/null); do
  n=$(basename "$f" .conf)
  if sudo grep -qx 'authenticator = webroot' "$f"; then
    sudo docker run --rm -v "$L:/etc/letsencrypt" -v "$S/acme:/var/www/acme" certbot/certbot renew --quiet --cert-name "$n" ${DRY_RUN:+--dry-run} ||
      echo "renewal of $n failed"
  else
    exp=$(sudo openssl x509 -in "$L/live/$n/fullchain.pem" -noout -enddate | cut -d= -f2)
    sudo openssl x509 -in "$L/live/$n/fullchain.pem" -noout -checkend 2592000 >/dev/null || echo "WARNING: $n (DNS-01) expires $exp: run alsm https --agree --dns"
  fi
done
[ -z "${DRY_RUN:-}" ] || exit 0
eval "$(grep -E '^(USER|STAFF|WEB3)_HOST=[A-Za-z0-9.-]+$' /opt/alsm/current/.env)"
for d in $(sudo find "$L/live" -mindepth 1 -maxdepth 1 -type d 2>/dev/null); do
  ok=1; for h in "$USER_HOST" "$STAFF_HOST" "$WEB3_HOST"; do
    [[ $(sudo openssl x509 -in "$d/fullchain.pem" -noout -checkhost "$h") == *'does match'* ]] || ok=; done
  [ -n "$ok" ] || continue
  sudo cmp -s "$d/fullchain.pem" "$C/fullchain.pem" && exit 0
  # Written in place, so the files keep their owner and mode (the key stays 600).
  sudo sh -c "cat '$d/fullchain.pem' > '$C/fullchain.pem'; cat '$d/privkey.pem' > '$C/privkey.pem'"
  cd /opt/alsm/current && sudo docker compose exec -T web nginx -t && sudo docker compose exec -T web nginx -s reload
  echo "installed renewed certificate $(basename "$d")"; exit 0
done
echo "no Let's Encrypt certificate covers $USER_HOST $STAFF_HOST $WEB3_HOST"
