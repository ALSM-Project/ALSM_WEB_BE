#!/usr/bin/env bash
# bench.sh <concurrency>...: for each level redeploy the live release with that concurrency and run every workload.
set -uo pipefail
cd /opt/alsm; REL=$(basename "$(readlink current)"); R=/opt/alsm/test-results/bench; mkdir -p "$R"
read -ra CASES <<< "${CASES:-300 300b 1000 fair mixed}"
# A finished COBOL batch triggers a background Java prebuild; wait until the host has been quiet for 30 s.
idle() { python3 - <<'PY'
import time
def cpu(): v=[int(x) for x in open('/proc/stat').readline().split()[1:9]]; return sum(v), v[3]+v[4]
quiet=0; began=time.time()
while quiet<15 and time.time()-began<1200:
    a=cpu(); time.sleep(2); b=cpu(); quiet = quiet+1 if 1-(b[1]-a[1])/(b[0]-a[0]) < 0.1 else 0
print(f"idle after {time.time()-began:.0f}s", flush=True)
PY
}
for c in "$@"; do
  CONVERSION_WORKER_CONCURRENCY=$c bash "releases/$REL/scripts/deploy.sh" "$REL" >/dev/null 2>&1 || { echo "deploy c=$c FAILED"; exit 1; }
  echo "c=$c effective: $(sudo docker exec alsm-worker-1 printenv CONVERSION_WORKER_CONCURRENCY ALSM_TOOL_WARM_POOL_SIZE COBOL_CONVERSION_BATCH_SIZE | tr '\n' ' ')"
  sleep 20
  for s in "${CASES[@]}"; do
    idle
    L=c$c-$s
    python3 tests/sampler.py "$R/$L.csv" & S=$!
    tests/run.sh bench.mjs "${s%b}" "$L" > "$R/$L.log" 2>&1 || echo "$L exited with error: $(tail -3 "$R/$L.log" | cut -c1-300)"
    sleep 3; kill $S; wait $S 2>/dev/null
    echo "$(date -u +%T) $L done"
  done
done
echo "kernel oom lines: $(sudo dmesg | grep -ciE 'out of memory|oom-kill')"; echo BENCH-END
