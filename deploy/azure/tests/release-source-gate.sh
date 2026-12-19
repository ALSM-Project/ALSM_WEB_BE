#!/bin/bash
# Exercise the real Azure source-verification step with synthetic GitHub API results.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
WORKFLOW="$ROOT/../../.github/workflows/azure-release.yml"
awk '
  /^      - name: Verify backend CI and component lock$/ {step=1}
  step && /^        run: \|$/ {capture=1; next}
  capture && /^          / {sub(/^          /, ""); print; next}
  capture && NF {exit}
  END {if (!capture) exit 1}
' "$WORKFLOW" > "$T/gate.sh"
mkdir -p "$T/ALSM_WEB_BE/deploy/azure/scripts" "$T/bin"
cp "$ROOT/scripts/component-sync.py" "$T/ALSM_WEB_BE/deploy/azure/scripts/"
# Keep the migration case deterministic even after the real tool pins are updated.
awk '
  $1 == "ALSM_TOOL_BE" {print $1, $2, "422a43c9c61721012172833f17911dd3f7339dae"; next}
  $1 == "ALSM_TOOL" {print $1, $2, "bbafb3ad86665d40dddcec36687c42d6fa103e40"; next}
  /^# ci-proof ALSM_TOOL(_BE)? / {next}
  {print}
' "$ROOT/components.lock" > "$T/ALSM_WEB_BE/deploy/azure/components.lock"
git -C "$T/ALSM_WEB_BE" init -q
git -C "$T/ALSM_WEB_BE" -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm fixture
export FIXTURE_SHA=$(git -C "$T/ALSM_WEB_BE" rev-parse HEAD)
export GITHUB_REPOSITORY=ALSM-Project/ALSM_WEB_BE GITHUB_EVENT_NAME=workflow_run
export GITHUB_OUTPUT="$T/output" GITHUB_STEP_SUMMARY="$T/summary" PATH="$T/bin:$PATH"
cat > "$T/bin/gh" <<'SH'
#!/bin/bash
set -euo pipefail
case "$*" in
  *actions/workflows/ci.yml/runs*)
    jq -n --arg sha "$FIXTURE_SHA" --arg conclusion "${CI_CONCLUSION:-success}" \
      '{id:123,run_attempt:2,head_sha:$sha,head_branch:"develop",event:"push",head_repository:{full_name:"ALSM-Project/ALSM_WEB_BE"},status:"completed",conclusion:$conclusion}' ;;
  *actions/runs/123/attempts/2/jobs*)
    jq -n --arg conclusion "${JOB_CONCLUSION:-success}" '{jobs:[{name:"Build & Validate",status:"completed",conclusion:$conclusion}]}' ;;
  *branches/develop*) echo "${CURRENT:-$FIXTURE_SHA}" ;;
  *) exit 90 ;;
esac
SH
chmod +x "$T/bin/gh"
cd "$T"
run_gate() {
  local expected=$1 result=0; shift
  : > "$GITHUB_OUTPUT"; : > "$GITHUB_STEP_SUMMARY"
  env "$@" bash "$T/gate.sh" > "$T/result" 2>&1 || result=$?
  if [ "$result" != "$expected" ]; then cat "$T/result"; exit 1; fi
}
run_gate 0
grep -qx 'ready=false' "$GITHUB_OUTPUT"
grep -q 'deferred' "$GITHUB_STEP_SUMMARY"
echo 'PASS: migration baseline defers image build until both tool CI proofs exist'
LOCK=ALSM_WEB_BE/deploy/azure/components.lock
while read -r name _ sha; do
  case "$name" in ALSM_TOOL|ALSM_TOOL_BE) echo "# ci-proof $name $sha 123 1";; esac
done < "$LOCK" > "$T/proofs"
cat "$T/proofs" >> "$LOCK"
run_gate 0
grep -qx 'ready=true' "$GITHUB_OUTPUT"
grep -qx "sha=$FIXTURE_SHA" "$GITHUB_OUTPUT"
run_gate 1 CI_CONCLUSION=failure
run_gate 1 JOB_CONCLUSION=skipped
run_gate 0 CURRENT=0000000000000000000000000000000000000001
grep -qx 'ready=false' "$GITHUB_OUTPUT"
echo 'PASS: exact CI-verified source passes and failed, skipped or superseded backend releases stop'
rm ALSM_WEB_BE/deploy/azure/scripts/component-sync.py
run_gate 1
run_gate 0 GITHUB_EVENT_NAME=workflow_dispatch
grep -qx 'ready=true' "$GITHUB_OUTPUT"
echo 'PASS: verified historical manual rollback remains available'
