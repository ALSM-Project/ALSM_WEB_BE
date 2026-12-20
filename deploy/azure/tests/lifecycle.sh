#!/usr/bin/env bash
# Throwaway stack without Internet access. lifecycle.sh [payments] = payment regression; lifecycle.sh full = contract
# lifecycle and TXT->CSV, which also converts files.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
SRC=/opt/alsm/current/src
IMAGE=$(sudo docker inspect alsm-backend-1 --format '{{.Config.Image}}')
W=$(openssl rand -hex 24)
# The password the backend's contract-lifecycle test gives its synthetic accounts.
SP=$(sed -n "s/^const password = '\\(.*\\)';/\\1/p" "$SRC/ALSM_WEB_BE/test/contract-lifecycle.e2e.cjs")
printf 'IMAGE=%s\nA_SECRET=%s\nB_SECRET=%s\nK_SECRET=%s\nW_SECRET=%s\n' "$IMAGE" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -base64 32)" "$W" > lc.env
dc() { sudo docker compose --env-file lc.env -f lifecycle.compose.yml ${OVERRIDE:+-f "$OVERRIDE"} "$@"; }
[ "${KEEP:-}" ] || trap 'dc down -v >/dev/null 2>&1; rm -f lc.env' EXIT
dc down -v >/dev/null 2>&1
dc up -d --wait --wait-timeout 240 2>&1 | tail -2
run() { sudo docker run --rm --network container:alsm-lifecycle-mongo-1 --user root \
  -e 'ALSM_PAYMENT_TEST_URI=mongodb://127.0.0.1:27017/alsm_payment_azure?replicaSet=lc' \
  -e QA_API_ORIGIN=http://127.0.0.1:3000/api/v1 -e QA_WEBHOOK_TOKEN="$W" -e SYNTHETIC_PASSWORD="$SP" \
  -v "$SRC/ALSM_WEB_BE/test:/app/pkg/test:ro" -v /opt/alsm/tests:/t:ro -v "$SRC/ALSM_TOOL:/app/ALSM_TOOL:ro" \
  -v /opt/alsm/fixtures:/fx:ro "$@"; }
prep='mkdir -p /app/pkg2/test && ln -sfn /app/ALSM_TOOL /app/pkg2/../ALSM_TOOL 2>/dev/null; node /t/patch-lifecycle.mjs /app/pkg/test/contract-lifecycle.e2e.cjs /app/pkg2/test/t.cjs'
if [ "${1:-payments}" = payments ]; then   # contract payments only, no conversion
  run "$IMAGE" sh -c "$prep && node /t/stage-webhook.cjs" 2>&1 | grep -E '^(PASS|FAIL|     )|rror' | cut -c1-500 | tee /opt/alsm/test-results/payments.txt || true
  exit
fi
run "$IMAGE" sh -c "$prep && node /app/pkg2/test/t.cjs" 2>&1 \
  | grep -E '^(PASS|FAIL|     )|rror' | cut -c1-420 | tee /opt/alsm/test-results/lifecycle.txt || true
echo '--- TXT to CSV'
run "$IMAGE" node /t/enterprise-data.cjs 2>&1 | tail -80 | tee /opt/alsm/test-results/enterprise-data.txt || true
dc logs api worker 2>&1 | grep -ciE 'unhandled|out of memory' || true
