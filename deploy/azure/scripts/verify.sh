#!/usr/bin/env bash
# alsm verify: technical checks with the manual-test accounts.
set -euo pipefail
S=/opt/alsm/shared; T=/opt/alsm/current; H=$(sed -n 's/^USER_HOST=user\.//p' $T/.env)
sudo docker run --rm --network host --add-host "user.$H:127.0.0.1" --add-host "staff.$H:127.0.0.1" --add-host "web3.$H:127.0.0.1" -e HOST_BASE="$H" \
  -e TEST_PASSWORD="$(sudo sed -n 's/^Password of every account: //p' $S/test-accounts.txt)" -e NODE_EXTRA_CA_CERTS=/ca.pem -v $S/certs/fullchain.pem:/ca.pem:ro \
  -v $T/tests/lib.mjs:/t/lib.mjs:ro -v /opt/alsm/bin/verify.mjs:/t/v.mjs:ro node:22-bookworm-slim node /t/v.mjs
sudo docker exec alsm-worker-1 sh -c 'f=/app/storage/.verify-$$; echo ok > $f && grep -q ok $f && rm $f && echo "PASS storage volume: write, read, delete"'
for c in backend worker; do sudo docker exec alsm-$c-1 sh -c 'test -s "$TOOL2JAVA_JAR_PATH" && test -d "$TOOL_CONVERT_DIR" && python3 -V && java -version 2>&1 | head -1 && javac -version && mvn -v | head -1' | paste -sd' ' | sed "s/^/PASS engines and toolchain in $c: /"; done
