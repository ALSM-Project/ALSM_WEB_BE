#!/usr/bin/env bash
# First run only: fresh pre-production secrets and a self-signed certificate. Never overwrites, never prints a value.
set -euo pipefail
umask 077
ADMIN_IP="${1:?admin IP}"; BASE="${2:?host base, e.g. 203-0-113-10.sslip.io}"
S=/opt/alsm/shared
mkdir -p $S/nginx $S/certs $S/acme $S/mongo /opt/alsm/backups /opt/alsm/releases
r() { openssl rand -hex 32; }; k() { openssl rand -base64 32 | tr -d '\n'; }
if [ ! -f $S/app.env ]; then
  DBPW=$(r); RPW=$(r); U=https://user.$BASE; T=https://staff.$BASE; W=https://web3.$BASE
  printf 'MONGO_INITDB_ROOT_USERNAME=alsm_root\nMONGO_INITDB_ROOT_PASSWORD=%s\nALSM_APP_DB_PASSWORD=%s\nALSM_DB_NAME=alsm_preprod\n' "$(r)" "$DBPW" > $S/mongo.env
  printf 'REDIS_PASSWORD=%s\n' "$RPW" > $S/redis.env
  cat > $S/app.env <<ENV
NODE_ENV=production
APP_ENV=staging
PORT=3000
MONGODB_URI=mongodb://alsm_app:$DBPW@mongo:27017/alsm_preprod?replicaSet=alsm&authSource=admin
REDIS_HOST=redis
REDIS_PORT=6379
REDIS_PASSWORD=$RPW
JWT_ACCESS_SECRET=$(r)
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_SECRET=$(r)
JWT_REFRESH_EXPIRES_IN=7d
CURSOR_HMAC_SECRET=$(r)
MFA_ENCRYPTION_KEY=$(k)
MFA_ISSUER=ALSM-Staging
BANK_ACCOUNT_ENCRYPTION_KEY=$(k)
CONTRACT_EVIDENCE_ENCRYPTION_KEY=$(k)
CORS_ORIGINS=$U,$T,$W
APP_BASE_URL=$U
CONTRACT_PORTAL_URL=$U
STAFF_PORTAL_URL=$T
PARTNER_PORTAL_URL=$W
WEB1_URL=$U
WEB3_URL=$W
GOOGLE_CLIENT_ID=963268003293-477mcf0nflkao7pfc1vcgqlbhakncifs.apps.googleusercontent.com
CONVERSION_WORKER_ENABLED=true
COBOL_BATCH_EXECUTION_ENABLED=true
COBOL_CONVERSION_BATCH_SIZE=5
MAX_BULK_CONVERSION_ITEMS=1000
MAX_UPLOAD_FILE_SIZE_MB=50
MAX_UPLOAD_FILES_PER_REQUEST=300
MAX_UPLOAD_FILES_PER_SESSION=1000
READY_TO_RUN_ENABLED=true
BUILD_WORKER_CONCURRENCY=1
STORAGE_ROOT=/app/storage
PYTHON_EXECUTABLE=python3
TOOL_CONVERT_DIR=/app/tools/convert2fe
JAVA_EXECUTABLE=java
TOOL2JAVA_JAR_PATH=/app/tools/cobol2java/target/akaBatch-1.0.jar
CONVERSION_TOOL_TIMEOUT_MS=120000
CONTRACT_PDF_FONT_PATH=fonts/times.ttf
CONTRACT_PDF_FONT_BOLD_PATH=fonts/timesbd.ttf
CONTRACT_PDF_FONT_ITALIC_PATH=fonts/timesi.ttf
SMTP_HOST=mailpit
SMTP_PORT=1025
SMTP_SECURE=false
SMTP_USER=mailpit
SMTP_PASS=mailpit
SMTP_FROM=ALSM Staging <no-reply@example.invalid>
CASSO_API_KEY=
CASSO_WEBHOOK_TOKEN=$(r)
SMS_PROVIDER=DISABLED
CONTRACT_SIGNING_MODE=DISABLED
VNPT_ECONTRACT_ENVIRONMENT=DISABLED
VALIDATION_WORKER_ENABLED=true
VALIDATION_WORKER_CONCURRENCY=2
AI_VALIDATION_ENABLED=false
AI_PROVIDER_PRIVACY_APPROVED=false
AI_RATE_LIMIT_MAX_PER_MIN=20
ENV
fi
[ -f $S/mongo/mongo.key ] || openssl rand -base64 756 > $S/mongo/mongo.key
sudo chown 999:999 $S/mongo/mongo.key; sudo chmod 400 $S/mongo/mongo.key; chmod 755 $S/mongo
if [ ! -f $S/certs/fullchain.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 60 -subj "/CN=ALSM pre-production" \
    -addext "subjectAltName=DNS:user.$BASE,DNS:staff.$BASE,DNS:web3.$BASE" \
    -keyout $S/certs/privkey.pem -out $S/certs/fullchain.pem 2>/dev/null
fi
[ -f $S/nginx/access.conf ] || printf 'allow %s;       # administrator\nallow 172.28.0.1;  # this VM\ndeny all;\n' "$ADMIN_IP" > $S/nginx/access.conf
chmod 755 $S $S/nginx $S/certs $S/acme; chmod 644 $S/nginx/access.conf $S/certs/fullchain.pem
echo "server initialised"
