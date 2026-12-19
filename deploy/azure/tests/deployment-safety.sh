#!/bin/bash
# Test the VM deployment control flow against an isolated fake stack.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export REL=202612181234-1234567-89abcde BE_SHA=1234567890123456789012345678901234567890
export BACKEND_IMAGE="ghcr.io/alsm-project/alsm-backend@sha256:$(printf 'a%.0s' {1..64})"
export WEB_IMAGE="ghcr.io/alsm-project/alsm-web@sha256:$(printf 'b%.0s' {1..64})"
export EXPECT_HOSTS='user.example staff.example workspace.example' GHCR_USER=fixture GHCR_TOKEN=synthetic-token
export FIXTURE="$T" EVENTS="$T/events" PATH="$T/bin:$PATH"
D=$T/alsm/releases/$REL; P=$T/alsm/releases/previous
mkdir -p "$D/scripts" "$P" "$T/bin" "$T/backup"
ln -s "$P" "$T/alsm/current"
printf 'USER_HOST=user.example\nSTAFF_HOST=staff.example\nWEB3_HOST=workspace.example\n' > "$P/.env"
touch "$D/components.lock"
sed "s|/opt/alsm|$T/alsm|g" "$ROOT/scripts/remote-deploy.sh" > "$D/scripts/remote-deploy.sh"

cat > "$T/bin/sudo" <<'SH'
#!/bin/bash
set -eu
[[ $1 != DOCKER_CONFIG=* ]] || shift
if [[ $1 != docker ]]; then exec "$@"; fi
shift
case "$*" in
  'compose ps '*)
    echo 'backend healthy'
    [[ ${UNHEALTHY:-0} != 1 ]] && echo 'worker healthy'
    echo 'web healthy'
    ;;
  'login '*) token=$(cat); [[ $token == "$GHCR_TOKEN" ]] ;;
  "pull -q $BACKEND_IMAGE") echo pull-backend >> "$EVENTS"; [[ ${PULL_FAIL:-0} != 1 ]] ;;
  "pull -q $WEB_IMAGE") echo pull-web >> "$EVENTS" ;;
  'logout '*) ;;
  'image inspect '*alsm.hosts*) echo "$EXPECT_HOSTS" ;;
  'image inspect '*) echo "$BE_SHA" ;;
  'tag '*) echo tag >> "$EVENTS" ;;
  *) exit 90 ;;
esac
SH
cat > "$T/bin/df" <<'SH'
#!/bin/sh
printf 'Avail\n100G\n'
SH
cat > "$T/bin/curl" <<'SH'
#!/bin/bash
set -eu
[[ $* != *'-k'* ]]
if [[ ${HEALTH_FAIL:-0} == 1 ]] && ! grep -qx rollback "$EVENTS"; then echo 500; else echo 200; fi
SH
chmod +x "$T/bin/"*
cat > "$D/scripts/deploy.sh" <<'SH'
if [ "${CHECK_ONLY:-}" = 1 ]; then echo "$EXPECT_HOSTS"; else echo switch >> "$EVENTS"; fi
SH
cat > "$D/scripts/alsm.sh" <<'SH'
case "$2" in active) echo 0;; *) echo "$2" >> "$EVENTS";; esac
SH
cat > "$D/scripts/backup.sh" <<'SH'
echo backup >> "$EVENTS"; echo "$FIXTURE/backup"
SH
cat > "$D/scripts/verify-backup.sh" <<'SH'
echo verify >> "$EVENTS"; [ "${VERIFY_FAIL:-0}" != 1 ]
SH
cat > "$D/scripts/rollback.sh" <<'SH'
echo rollback >> "$EVENTS"; [ "${ROLLBACK_FAIL:-0}" != 1 ]
SH
cat > "$D/scripts/prune-releases.sh" <<'SH'
echo prune >> "$EVENTS"
SH
run() {
  local expected=$1 rc=0; shift
  : > "$EVENTS"
  env "$@" /bin/bash "$D/scripts/remote-deploy.sh" > "$T/output" 2>&1 || rc=$?
  if [[ $rc != "$expected" ]]; then cat "$T/output" >&2; echo "expected $expected got $rc" >&2; exit 1; fi
  ! grep -Fq "$GHCR_TOKEN" "$T/output" "$T/alsm/deploy-$REL.log" || exit 1
}
run 0 DRY_RUN=1
! grep -Eq 'tag|pause|backup|switch|prune' "$EVENTS" || exit 1
grep -qx pull-web "$EVENTS"
run 0 DRY_RUN=0
for e in pull-backend pull-web tag pause backup verify switch resume prune; do grep -qx "$e" "$EVENTS"; done
echo 'PASS: dry_run=1 stops before tagging/drain; dry_run=0 deploys, backs up, verifies and resumes'

run 1 UNHEALTHY=1
! grep -q pull "$EVENTS" || exit 1
run 1 PULL_FAIL=1
! grep -Eq 'pull-web|pause|switch' "$EVENTS" || exit 1
run 1 VERIFY_FAIL=1
grep -qx resume "$EVENTS"
! grep -qx switch "$EVENTS" || exit 1
echo 'PASS: unhealthy/missing service, failed pull and failed backup verification prevent switching'

run 2 HEALTH_FAIL=1
grep -qx rollback "$EVENTS"
grep -qx resume "$EVENTS"
run 3 HEALTH_FAIL=1 ROLLBACK_FAIL=1
grep -qx rollback "$EVENTS"
grep -qx resume "$EVENTS"
echo 'PASS: failed health checks roll back, preserve return codes and resume queues'
