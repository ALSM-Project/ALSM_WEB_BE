#!/bin/bash
# Exercise the workflow's generated VM bootstrap without Azure, Docker, or network calls.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
WORKFLOW=${1:-$ROOT/.github/workflows/azure-release.yml}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# Extract the exact Run Command script written by the workflow's quoted heredoc.
awk '
  /^          cat > "\$RUNNER_TEMP\/bootstrap\.sh" <<.SH.$/ { capture=1; next }
  capture && /^          SH$/ { found=1; exit }
  capture { sub(/^          /, ""); print }
  END { if (!found) exit 1 }
' "$WORKFLOW" > "$TMP/bootstrap.sh"
/bin/sh -n "$TMP/bootstrap.sh"
/bin/bash -n "$ROOT/deploy/azure/scripts/remote-deploy.sh"

# Use a temporary release directory and mocked download; keep the real shell and tar pipeline.
sed "s|/opt/alsm/releases|$TMP/releases|g" "$TMP/bootstrap.sh" > "$TMP/bootstrap-test.sh"
mkdir -p "$TMP/bin" "$TMP/fixture/repo/deploy/azure/scripts"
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
cat > "$TMP/bin/bash" <<'STUB'
#!/bin/sh
exit 91
STUB
chmod +x "$TMP/bin/curl" "$TMP/bin/bash"
cat > "$TMP/fixture/repo/deploy/azure/scripts/remote-deploy.sh" <<'STUB'
#!/bin/bash
set -euo pipefail
[[ -n $BASH_VERSION && $BASH == /bin/bash ]]
[[ $EXPECT_HOSTS == 'user.example staff.example workspace.example' ]]
printf '%s\n' "$DRY_RUN" > "$MARKER"
printf 'mock remote deployment\n'
exit "$DEPLOY_EXIT"
STUB
tar -czf "$TMP/release.tar.gz" -C "$TMP/fixture" repo
export PATH="$TMP/bin:$PATH" ARCHIVE="$TMP/release.tar.gz" MARKER="$TMP/remote-started"
export REL=202612181234-1234567-89abcde BE_SHA=synthetic REPO=example/repo
export EXPECT_HOSTS='user.example staff.example workspace.example'
export GHCR_TOKEN=synthetic-test-token DRY_RUN=1 FETCH_EXIT=0 DEPLOY_EXIT=0

run_bootstrap() {
  local expected=$1 actual; shift
  rm -f "$MARKER"
  if env "$@" /bin/sh "$TMP/bootstrap-test.sh" > "$TMP/output" 2>&1; then
    actual=0
  else
    actual=$?
  fi
  if grep -Fq "$GHCR_TOKEN" "$TMP/output"; then
    echo 'FAIL: bootstrap output exposed the synthetic token' >&2; exit 1
  fi
  if [ "$actual" -ne "$expected" ]; then
    echo "FAIL: expected exit $expected, got $actual" >&2
    cat "$TMP/output" >&2; exit 1
  fi
}

run_bootstrap 0
[ "$(cat "$MARKER")" = 1 ]
echo 'PASS: sh wrapper executes Bash; dry-run parameter is preserved'

for code in 2 3; do
  run_bootstrap "$code" DRY_RUN= DEPLOY_EXIT="$code"
  [ -f "$MARKER" ] && [ -z "$(cat "$MARKER")" ]
done
echo 'PASS: rollback and rollback-failure exit codes survive the tail pipeline'

# curl emits a complete archive but exits unsuccessfully; tar alone would return zero.
run_bootstrap 19 FETCH_EXIT=19
[ ! -e "$MARKER" ]
echo 'PASS: pipefail rejects a failed download before starting remote deployment'

run_bootstrap 1 -u REL
[ ! -e "$MARKER" ]
echo 'PASS: missing required parameters stop the bootstrap'
