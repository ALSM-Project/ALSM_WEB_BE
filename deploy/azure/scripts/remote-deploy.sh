#!/bin/bash
# On the VM, started by the "Azure release" workflow through az vm run-command, as the admin user:
# deploy images that CI built and pushed to GHCR, by digest. Nothing is built here.
#
#   REL=<release id> BE_SHA=<ALSM_WEB_BE commit> BACKEND_IMAGE=ghcr.io/...@sha256:<digest>
#   WEB_IMAGE=ghcr.io/...@sha256:<digest> EXPECT_HOSTS="<user> <staff> <web3>" GHCR_TOKEN=<token>
#   /bin/bash /opt/alsm/releases/$REL/scripts/remote-deploy.sh
#
# 1. preflight: inputs, disk, host names and certificate, the stack is healthy
# 2. pull both images with the job's short-lived token, then forget the token
# 3. with the job queues drained: backup, verify the backup, switch, health check
# 4. any failure after the switch started: roll back to the release that was running
# DRY_RUN=1 stops after step 2. Exit 0 deployed; 1 refused or failed before any change; 2 failed and rolled back; 3 rollback failed too.
set -euo pipefail
: "${REL:?}" "${BE_SHA:?}" "${BACKEND_IMAGE:?}" "${WEB_IMAGE:?}" "${EXPECT_HOSTS:?}" "${GHCR_TOKEN:?}" "${GHCR_USER:?}"
DRY_RUN=${DRY_RUN:-0}
[[ $DRY_RUN == 0 || $DRY_RUN == 1 ]] || { echo "REFUSED: invalid dry_run"; exit 1; }
DIR=/opt/alsm/releases/$REL; cd "$DIR"; KIT=$DIR/scripts
LOG=/opt/alsm/deploy-$REL.log; exec > >(tee -a "$LOG") 2>&1
step() { echo "== $(date -u +%H:%M:%S) $*"; }
fail() { echo "REFUSED: $*"; exit 1; }
exec 9>/opt/alsm/deploy.lock; flock -n 9 || fail "another deploy is running"

step "preflight $REL"
[[ $REL =~ ^[0-9]{12}-[0-9a-f]{7}-[0-9a-f]{7}$ ]] || fail "bad release id $REL"
[[ $BE_SHA =~ ^[0-9a-f]{40}$ ]] || fail "bad commit $BE_SHA"
for i in "$BACKEND_IMAGE" "$WEB_IMAGE"; do [[ $i =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]] || fail "not an image digest: $i"; done
FREE=$(df --output=avail -BG / | tail -1 | tr -dc 0-9); [ "$FREE" -ge 15 ] || fail "only ${FREE} GB free on /"
HOSTS=$(CHECK_ONLY=1 bash "$KIT/deploy.sh" "$REL" | tail -1)
[ "$HOSTS" = "$EXPECT_HOSTS" ] || fail "the portals were built for '$EXPECT_HOSTS' but this VM serves '$HOSTS'"
PREV=$(basename "$(readlink -f /opt/alsm/current)")
[ "$PREV" != "$REL" ] || fail "$REL is already running"
STATUS=$(cd /opt/alsm/current && sudo docker compose ps --format '{{.Service}} {{.Health}}') ||
  fail "cannot inspect the running stack"
for service in backend worker web; do
  grep -Fxq "$service healthy" <<< "$STATUS" ||
    fail "the running $service is not healthy; fix it or roll back by hand first"
done

step "pull images"
DC=$(mktemp -d); Q() { bash "$KIT/alsm.sh" queues "$1"; }
trap 'sudo rm -rf "$DC"; [ -n "${PAUSED:-}" ] && Q resume >/dev/null 2>&1; true' EXIT
printf '%s' "${GHCR_TOKEN:?}" | sudo DOCKER_CONFIG="$DC" docker login ghcr.io -u "$GHCR_USER" --password-stdin >/dev/null
sudo DOCKER_CONFIG="$DC" docker pull -q "$BACKEND_IMAGE"
sudo DOCKER_CONFIG="$DC" docker pull -q "$WEB_IMAGE"
sudo DOCKER_CONFIG="$DC" docker logout ghcr.io >/dev/null; sudo rm -rf "$DC"; unset GHCR_TOKEN
for image in "$BACKEND_IMAGE" "$WEB_IMAGE"; do
  [ "$(sudo docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$BE_SHA" ] ||
    fail "an image was not built from $BE_SHA"
done
[ "$(sudo docker image inspect -f '{{index .Config.Labels "alsm.hosts"}}' "$WEB_IMAGE")" = "$EXPECT_HOSTS" ] ||
  fail "the web image is for a different host set"
if [ "$DRY_RUN" = 1 ]; then step "dry run: checks and image pull passed; running stack unchanged"; exit 0; fi
sudo docker tag "$BACKEND_IMAGE" "alsm-backend:$REL"; sudo docker tag "$WEB_IMAGE" "alsm-web:$REL"
printf 'BACKEND_IMAGE=%s\nWEB_IMAGE=%s\n' "$BACKEND_IMAGE" "$WEB_IMAGE" > IMAGES
{ echo "ALSM_WEB_BE $BE_SHA"; awk '!/^#/ && NF {print $1, $3}' components.lock; } > COMMITS

# Stop handing out jobs and let the running ones finish; waiting jobs stay in Redis and resume afterwards.
step "drain job queues"; PAUSED=1; Q pause >/dev/null
for i in $(seq 240); do n=$(Q active); [ "$n" = 0 ] && break; echo "  waiting for $n running job(s)"; sleep 5; done
[ "$n" = 0 ] || fail "jobs still running after 20 minutes; nothing was changed"

switch() {
  step "backup"; B=$(bash "$KIT/backup.sh" | tail -1) && [ -d "$B" ] || { echo "backup failed: nothing was changed"; return 1; }
  echo "  $B"
    step "verify backup"; VERIFY_SCHEMA_ONLY=1 bash "$KIT/verify-backup.sh" "$B" | tail -3 || { echo "backup check failed: nothing was changed"; return 1; }
  step "switch to $REL"
  if bash "$KIT/deploy.sh" "$REL" && healthy "$HOSTS"; then step "deployed $REL (previous $PREV, backup $B)"; return 0; fi
  step "FAILED: rolling back to $PREV"
  PH=$(sed -n -E 's/^(USER|STAFF|WEB3)_HOST=//p' "/opt/alsm/releases/$PREV/.env" | xargs)
  if bash "$KIT/rollback.sh" "$PREV" && healthy "$PH"; then echo "rolled back to $PREV"; return 2; fi
  echo "ROLLBACK FAILED: run 'alsm status' on the VM"; return 3
}
healthy() { # every portal answers through nginx, and the API is ready
  local h p c n=0
  local -a hosts tls
  read -r -a hosts <<< "$1"
  [ "${#hosts[@]}" = 3 ] || return 1
  for h in "${hosts[@]}"; do
    tls=()
    case "$h" in *.sslip.io) tls=(--cacert /opt/alsm/shared/certs/fullchain.pem);; esac
    for p in / /api/v1/health/ready; do
      c=$(curl -sS "${tls[@]}" -o /dev/null -w '%{http_code}' --max-time 20 --resolve "$h:443:127.0.0.1" "https://$h$p" || true)
      echo "  $h$p $c"; [ "$c" = 200 ] || n=$((n + 1))
    done
  done
  [ $n = 0 ]
}
rc=0; switch || rc=$?
step "resume job queues"; if Q resume >/dev/null; then PAUSED=; else echo "FAILED: could not resume job queues"; [ "$rc" != 0 ] || rc=1; fi
step "remove releases older than the last 5"; bash "$KIT/prune-releases.sh" 5 || true
exit $rc
