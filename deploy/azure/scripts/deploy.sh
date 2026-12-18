#!/usr/bin/env bash
# On the server: build images for one release, then switch to it. Data volumes are never touched.
set -euo pipefail
REL=${1:?release id}; DIR=/opt/alsm/releases/$REL; cd "$DIR"
# Host names of the three portals, first match wins:
#   1. a base given as $2: user.<base>, staff.<base>, web3.<base> (sslip.io pre-production)
#   2. /opt/alsm/shared/site.env: USER_HOST, STAFF_HOST, WEB3_HOST (the official names, see README)
#   3. the hosts of the release that is running now
if [ -n "${2:-}" ]; then USER_HOST=user.$2; STAFF_HOST=staff.$2; WEB3_HOST=web3.$2
else F=/opt/alsm/shared/site.env; [ -f $F ] || F=/opt/alsm/current/.env   # read as data, never run
  eval "$(grep -E '^(USER|STAFF|WEB3)_HOST=[A-Za-z0-9.-]+$' $F 2>/dev/null || true)"; fi
: "${USER_HOST:?no host names: pass a base, e.g. 203-0-113-10.sslip.io}" "${STAFF_HOST:?}" "${WEB3_HOST:?}"
for h in "$USER_HOST" "$STAFF_HOST" "$WEB3_HOST"; do [[ $h =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "bad host name: $h" >&2; exit 1; }; done
# A certificate for these names: the installed one, else one issued earlier by "alsm https". Outside sslip.io it must
# be a real (not self-signed) certificate, so official names never go live with a browser warning.
C=/opt/alsm/shared/certs
covers() { sudo openssl x509 -in "$1" -noout -checkend 604800 >/dev/null 2>&1 || return 1
  for h in "$USER_HOST" "$STAFF_HOST" "$WEB3_HOST"; do [[ $(sudo openssl x509 -in "$1" -noout -checkhost "$h") == *'does match'* ]] || return 1; done
  case $USER_HOST in *.sslip.io) return 0;; esac
  [ "$(sudo openssl x509 -in "$1" -noout -issuer -nameopt RFC2253 | cut -d= -f2-)" != "$(sudo openssl x509 -in "$1" -noout -subject -nameopt RFC2253 | cut -d= -f2-)" ]; }
if ! covers $C/fullchain.pem; then
  for d in $(sudo find /opt/alsm/letsencrypt/live -mindepth 1 -maxdepth 1 -type d 2>/dev/null); do
    covers "$d/fullchain.pem" && { sudo sh -c "cat '$d/fullchain.pem' > $C/fullchain.pem; cat '$d/privkey.pem' > $C/privkey.pem"; echo "certificate $(basename "$d") installed"; break; }
  done
fi
covers $C/fullchain.pem || { echo "no valid certificate for $USER_HOST $STAFF_HOST $WEB3_HOST: run \"alsm https --agree --dns\" first" >&2; exit 1; }
# CHECK_ONLY=1: print the host names this deploy would serve and stop.
[ -z "${CHECK_ONLY:-}" ] || { echo "$USER_HOST $STAFF_HOST $WEB3_HOST"; exit 0; }
# A release keeps the concurrency chosen with "alsm concurrency" unless the caller sets one.
NOW=$(sed -n 's/^CONVERSION_WORKER_CONCURRENCY=//p' /opt/alsm/current/.env 2>/dev/null || true)
CONVERSION_WORKER_CONCURRENCY=${CONVERSION_WORKER_CONCURRENCY:-${NOW:-2}}
cat > .env <<ENV
RELEASE_ID=$REL
USER_HOST=$USER_HOST
STAFF_HOST=$STAFF_HOST
WEB3_HOST=$WEB3_HOST
CONVERSION_WORKER_CONCURRENCY=${CONVERSION_WORKER_CONCURRENCY:-2}
ALSM_TOOL_WARM_POOL_SIZE=${CONVERSION_WORKER_CONCURRENCY:-2}
ENV
sudo docker image inspect "alsm-backend:$REL" >/dev/null 2>&1 || sudo docker build --quiet --build-arg RELEASE_ID="$REL" -f Dockerfile.backend -t "alsm-backend:$REL" src
sudo docker image inspect "alsm-web:$REL" >/dev/null 2>&1 || sudo docker build --quiet --build-arg RELEASE_ID="$REL" \
  --build-arg USER_URL="https://$USER_HOST" --build-arg STAFF_URL="https://$STAFF_HOST" --build-arg WEB3_URL="https://$WEB3_HOST" \
  --build-arg GOOGLE_CLIENT_ID="$(sed -n 's/^GOOGLE_CLIENT_ID=//p' /opt/alsm/shared/app.env)" -f Dockerfile.web -t "alsm-web:$REL" src
sudo docker compose up -d --wait --wait-timeout 300
[ -L /opt/alsm/current ] && [ "$(readlink /opt/alsm/current)" != "$DIR" ] && readlink /opt/alsm/current > /opt/alsm/previous || true
ln -sfn "$DIR" /opt/alsm/current
# The tools live outside the release so that they survive a rollback.
mkdir -p /opt/alsm/bin && cp scripts/* /opt/alsm/bin/ && chmod +x /opt/alsm/bin/*.sh && sudo ln -sfn /opt/alsm/bin/alsm.sh /usr/local/bin/alsm
echo "release $REL live"
