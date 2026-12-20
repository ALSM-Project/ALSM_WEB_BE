#!/bin/bash
# Exercise the actual Actions deployment step, Azure CLI argument shape, and sh/Bash wrapper.
# The fake Azure agent clears the caller environment (as runAsUser does) and passes unnamed
# public and protected parameters in order. No Azure, Docker, or network calls occur.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
WORKFLOW=${1:-$ROOT/.github/workflows/azure-release.yml}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/fixture/repo/deploy/azure/scripts" "$TMP/vm/releases/previous" "$TMP/runner"
ln -s "$TMP/vm/releases/previous" "$TMP/vm/current"

awk '
  { sub(/\r$/, "") }
  /^      - name: Deploy on the VM$/ { step=1 }
  step && /^        run: \|$/ { capture=1; next }
  capture && /^          / { sub(/^          /, ""); print; next }
  capture && NF { exit }
  END { if (!capture) exit 1 }
' "$WORKFLOW" > "$TMP/runner.sh"
/bin/bash -n "$TMP/runner.sh"

cat > "$TMP/bin/az" <<'STUB'
#!/bin/bash
set -euo pipefail
[[ $1 == vm && $2 == run-command ]]
action=$3; shift 3
case $action in
  create)
    script= payload= protected= user= sync=
    while (($#)); do
      case "$1" in
        --script) script=$2; shift 2 ;;
        --parameters) payload=$2; shift 2 ;;
        --protected-parameters) protected=$2; shift 2 ;;
        --run-as-user) user=$2; shift 2 ;;
        --async-execution) sync=$2; shift 2 ;;
        --only-show-errors) shift ;;
        *) shift 2 ;;
      esac
    done
    [[ $user == azureuser && $sync == false && $payload == =* && $protected == "=$TOKEN" ]]
    [[ $payload != *"$TOKEN"* && $script != *"$TOKEN"* ]]
    if printf '%s' "${payload#=}" | base64 -d | grep -Fq "$TOKEN"; then exit 1; fi
    printf '%s\n' "$script" | sed "s|/opt/alsm|$FIXTURE/vm|g" > "$FIXTURE/wrapper.sh"
    /bin/sh -n "$FIXTURE/wrapper.sh"
    args=("${payload#=}" "${protected#=}")
    case "${FAULT:-}" in
      missing) args=() ;;
      missing-token) args=("${payload#=}") ;;
      corrupt) args[0]='invalid!!!' ;;
      truncated) args[0]=$(printf '%s\n' "$REL" "$SHA" | base64 -w0) ;;
    esac
    rc=0
    env -i PATH="$PATH" ARCHIVE="$ARCHIVE" MARKER="$MARKER" FETCH_EXIT="$FETCH_EXIT" DEPLOY_EXIT="$DEPLOY_EXIT" \
      /bin/sh "$FIXTURE/wrapper.sh" "${args[@]}" > "$FIXTURE/vm-output" 2>&1 || rc=$?
    echo "$rc" > "$FIXTURE/vm-rc"
    jq -n --arg state "${STATE:-Succeeded}" --argjson rc "$rc" --rawfile output "$FIXTURE/vm-output" \
      '{executionState:$state,exitCode:$rc,output:$output,error:""}' > "$FIXTURE/view.json"
    exit "${CREATE_EXIT:-0}"
    ;;
  show) cat "$FIXTURE/view.json" ;;
  delete) touch "$FIXTURE/deleted" ;;
  *) exit 90 ;;
esac
STUB

cat > "$TMP/bin/curl" <<'STUB'
#!/bin/sh
set -eu
[ "$1" = -fsSL ] && [ "$2" = -H ]
[ "$3" = "Authorization: Bearer $GHCR_TOKEN" ]
[ "$4" = "https://api.github.com/repos/$REPO/tarball/$BE_SHA" ]
cat "$ARCHIVE"
exit "$FETCH_EXIT"
STUB
# Bash must be selected explicitly rather than through PATH.
printf '#!/bin/sh\nexit 91\n' > "$TMP/bin/bash"
printf '#!/bin/sh\nexit 0\n' > "$TMP/bin/sleep"
chmod +x "$TMP/bin/"*
cat > "$TMP/fixture/repo/deploy/azure/scripts/remote-deploy.sh" <<'STUB'
#!/bin/bash
set -euo pipefail
[[ $BASH == /bin/bash && $REL == 202612181234-1234567-89abcde ]]
[[ $BE_SHA == 1234567890123456789012345678901234567890 ]]
[[ $BACKEND_IMAGE == ghcr.io/alsm-project/alsm-backend@sha256:$(printf 'a%.0s' {1..64}) ]]
[[ $WEB_IMAGE == ghcr.io/alsm-project/alsm-web@sha256:$(printf 'b%.0s' {1..64}) ]]
[[ $EXPECT_HOSTS == 'user.example staff.example workspace.example' ]]
[[ $REPO == example/repo && $GHCR_USER == 'github-actions[bot]' && $GHCR_TOKEN == synthetic-test-token ]]
[[ -z $DRY_RUN || $DRY_RUN == 1 ]]
# Consume stdin to reproduce a subprocess such as docker exec without stealing the Bash program.
cat >/dev/null
printf '%s\n' "${DRY_RUN:-0}" > "$MARKER"
echo 'mock remote deployment'
exit "$DEPLOY_EXIT"
STUB
touch "$TMP/fixture/repo/deploy/azure/components.lock"
tar -czf "$TMP/release.tar.gz" -C "$TMP/fixture" repo
export PATH="$TMP/bin:$PATH" FIXTURE="$TMP" ARCHIVE="$TMP/release.tar.gz" MARKER="$TMP/remote-started"
export REL=202612181234-1234567-89abcde SHA=1234567890123456789012345678901234567890
export HOSTS='user.example staff.example workspace.example' GITHUB_REPOSITORY=example/repo GITHUB_ACTOR='github-actions[bot]'
export BACKEND="ghcr.io/alsm-project/alsm-backend@sha256:$(printf 'a%.0s' {1..64})"
export WEB="ghcr.io/alsm-project/alsm-web@sha256:$(printf 'b%.0s' {1..64})"
export RG=fixture VM=fixture RUN_AS_USER=azureuser GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1
export RUNNER_TEMP="$TMP/runner" GITHUB_STEP_SUMMARY="$TMP/summary"
export TOKEN=synthetic-test-token DRY=1 FETCH_EXIT=0 DEPLOY_EXIT=0

run_step() {
  local expected=$1 vm_expected=$2 actual=0; shift 2
  local cleanup_expected=1
  for arg in "$@"; do [ "$arg" != STATE=Running ] || cleanup_expected=0; done
  rm -f "$MARKER" "$TMP/deleted" "$TMP/vm-rc" "$TMP/summary"
  env "$@" /bin/bash "$TMP/runner.sh" </dev/null > "$TMP/output" 2>&1 || actual=$?
  if grep -Fq "$TOKEN" "$TMP/output" "$TMP/summary" "$TMP/vm-output" 2>/dev/null; then
    echo 'FAIL: synthetic token leaked to logs' >&2; exit 1
  fi
  if [[ $actual != "$expected" || $(cat "$TMP/vm-rc") != "$vm_expected" ]]; then
    echo "FAIL: expected runner=$expected VM=$vm_expected; got $actual / $(cat "$TMP/vm-rc")" >&2
    cat "$TMP/output" >&2; exit 1
  fi
  if [ "$cleanup_expected" = 1 ]; then [ -f "$TMP/deleted" ]; else [ ! -f "$TMP/deleted" ]; fi
}

run_step 0 0
[ "$(cat "$MARKER")" = 1 ]
grep -q 'dry run passed' "$TMP/output"
run_step 0 0 DRY=0
[ "$(cat "$MARKER")" = 0 ]
grep -q "deployed $REL" "$TMP/output"
echo 'PASS: clean runAsUser environment, all public/protected arguments, sh to Bash, dry and real modes'

for code in 2 3; do
  run_step 1 "$code" DRY=0 DEPLOY_EXIT="$code"
  [ "$(cat "$MARKER")" = 0 ]
done
echo 'PASS: rollback and rollback-failure exit codes survive the tail pipeline'

run_step 1 0 STATE=Running
grep -q 'left .* for inspection' "$TMP/output"
run_step 0 0 CREATE_EXIT=1
echo 'PASS: incomplete instance view fails without terminating an active command; terminal state survives CLI error'

run_step 1 19 FETCH_EXIT=19
[ ! -e "$MARKER" ]
[ -z "$(find "$TMP/vm/releases" -maxdepth 1 -name '.incoming.*' -print)" ]
echo 'PASS: pipefail rejects a failed download and cleans the staging directory'

for fault in missing missing-token corrupt truncated; do
  run_step 1 1 FAULT="$fault"
  [ ! -e "$MARKER" ]
done
for var in DRY=invalid HOSTS='only.example' BACKEND='wrong' REL='../bad' SHA='short'; do
  # Multi-word HOSTS is covered by the initial success case.
  run_step 1 1 "$var"
  [ ! -e "$MARKER" ]
done
echo 'PASS: missing, malformed and invalid parameters fail before deployment'

ln -sfn "$TMP/vm/releases/$REL" "$TMP/vm/current"
run_step 1 1
[ ! -e "$MARKER" ]
echo 'PASS: the running release kit cannot be overwritten'
