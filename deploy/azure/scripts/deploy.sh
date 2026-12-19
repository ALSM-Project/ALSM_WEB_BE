#!/usr/bin/env bash
# On the server: build images for one release, then switch to it. Data volumes are never touched.
set -euo pipefail
REL=${1:?release id}; BASE=${2:-$(sed -n 's/^USER_HOST=user\.//p' /opt/alsm/current/.env 2>/dev/null)}; BASE=${BASE:?host base, e.g. 203-0-113-10.sslip.io}; DIR=/opt/alsm/releases/$REL; cd "$DIR"
# A release keeps the concurrency chosen with "alsm concurrency" unless the caller sets one.
NOW=$(sed -n 's/^CONVERSION_WORKER_CONCURRENCY=//p' /opt/alsm/current/.env 2>/dev/null || true)
CONVERSION_WORKER_CONCURRENCY=${CONVERSION_WORKER_CONCURRENCY:-${NOW:-2}}
cat > .env <<ENV
RELEASE_ID=$REL
USER_HOST=user.$BASE
STAFF_HOST=staff.$BASE
WEB3_HOST=web3.$BASE
CONVERSION_WORKER_CONCURRENCY=${CONVERSION_WORKER_CONCURRENCY:-2}
ALSM_TOOL_WARM_POOL_SIZE=${CONVERSION_WORKER_CONCURRENCY:-2}
ENV
sudo docker image inspect "alsm-backend:$REL" >/dev/null 2>&1 || sudo docker build --quiet --build-arg RELEASE_ID="$REL" -f Dockerfile.backend -t "alsm-backend:$REL" src
sudo docker image inspect "alsm-web:$REL" >/dev/null 2>&1 || sudo docker build --quiet --build-arg RELEASE_ID="$REL" \
  --build-arg USER_URL="https://user.$BASE" --build-arg STAFF_URL="https://staff.$BASE" --build-arg WEB3_URL="https://web3.$BASE" \
  --build-arg GOOGLE_CLIENT_ID="$(sed -n 's/^GOOGLE_CLIENT_ID=//p' /opt/alsm/shared/app.env)" -f Dockerfile.web -t "alsm-web:$REL" src
sudo docker compose up -d --wait --wait-timeout 300
[ -L /opt/alsm/current ] && [ "$(readlink /opt/alsm/current)" != "$DIR" ] && readlink /opt/alsm/current > /opt/alsm/previous || true
ln -sfn "$DIR" /opt/alsm/current
# The tools live outside the release so that they survive a rollback.
mkdir -p /opt/alsm/bin && cp scripts/* /opt/alsm/bin/ && chmod +x /opt/alsm/bin/*.sh && sudo ln -sfn /opt/alsm/bin/alsm.sh /usr/local/bin/alsm
echo "release $REL live"
