#!/usr/bin/env bash
# Create the manual-test accounts and two active test contracts. The password stays in shared/test-accounts.txt (root only).
set -euo pipefail
S=/opt/alsm/shared; F=$S/test-accounts.txt; T=/opt/alsm/current; H=$(sed -n 's/^USER_HOST=user\.//p' $T/.env)
sudo test -f $F || { P="Alsm-$(openssl rand -hex 6)-9"; printf 'Password of every account: %s\n\nadmin@test.example.com       Platform Admin (staff portal)\nteamlead@test.example.com    Team Lead (staff portal)\nsales@test.example.com       Sales Manager (staff portal)\nstaff@test.example.com       Conversion Staff (staff portal)\nsupport@test.example.com     Internal Support (staff portal)\ntrial@test.example.com       Trial customer (user portal)\nenterprise@test.example.com  Enterprise customer, self-service contract, instalments (user/web3 portal)\npartner@test.example.com     Partner customer, managed contract (web3 portal)\n' "$P" | sudo install -m 600 /dev/stdin $F; }
run() { sudo docker run --rm --network host --add-host "user.$H:127.0.0.1" -e HOST_BASE="$H" -e TEST_PASSWORD="$(sudo sed -n 's/^Password of every account: //p' $F)" \
  -e NODE_EXTRA_CA_CERTS=/ca.pem -v $S/certs/fullchain.pem:/ca.pem:ro -v $T/tests/lib.mjs:/t/lib.mjs:ro -v $T/scripts/test-accounts.mjs:/t/a.mjs:ro node:22-bookworm-slim node /t/a.mjs "$1"; }
run register
echo 'if (db.getName() === "alsm_preprod") print("platform admin:", db.users.updateOne({ email: "admin@test.example.com" }, { $set: { isPlatformAdmin: true } }).matchedCount);' | alsm mq
run setup | tee /tmp/setup.txt
grep '^PAY' /tmp/setup.txt | while read -r _ who id ref amount _; do echo "== $who"; alsm pay "$ref" "$amount" < /dev/null; echo "const c=db.contracts.findOne({_id:ObjectId('$id')}); print(c.status, c.activationStatus, c.serviceMode)" | alsm mq; done
rm -f /tmp/setup.txt
