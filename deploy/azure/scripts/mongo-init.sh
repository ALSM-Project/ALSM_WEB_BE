#!/usr/bin/env bash
# Idempotent: one-node replica set (transactions need one) and a least-privilege app user.
set -euo pipefail
U="mongodb://mongo:27017/admin?directConnection=true"
run() { mongosh "$U" --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --eval "$1"; }
for _ in $(seq 60); do run 'db.adminCommand({ping:1}).ok' >/dev/null 2>&1 && break; sleep 2; done
run 'try { rs.status().ok } catch (e) { if (e.codeName !== "NotYetInitialized") throw e;
  rs.initiate({_id:"alsm",members:[{_id:0,host:"mongo:27017"}]}) }'
for _ in $(seq 60); do [ "$(run 'db.hello().isWritablePrimary')" = true ] && break; sleep 1; done
run 'const a=db.getSiblingDB("admin"); if (!a.getUser("alsm_app")) a.createUser({user:"alsm_app",
  pwd:process.env.ALSM_APP_DB_PASSWORD, roles:[{role:"readWrite",db:process.env.ALSM_DB_NAME},{role:"dbAdmin",db:process.env.ALSM_DB_NAME}]});
  print("mongo ready")'
