#!/usr/bin/env bash
# One entry point for operating the Azure pre-production stack. Run "alsm help".
set -euo pipefail
R=/opt/alsm/current; cd "$R"; S=/opt/alsm/shared; M=/opt/alsm/monitor; B=/opt/alsm/bin
dc() { sudo docker compose "$@"; }
mq() { sudo docker exec -i -e U="$(sudo sed -n 's/^MONGODB_URI=//p' $S/app.env)" alsm-mongo-1 sh -c 'f=$(mktemp); cat >$f; mongosh --quiet "$U" $f; rm -f $f'; }
queues() { sudo docker exec -i -e CMD="${1:-counts}" alsm-backend-1 node - <<'JS'
const { Queue } = require('bullmq');
const connection = { host: process.env.REDIS_HOST, port: +process.env.REDIS_PORT, password: process.env.REDIS_PASSWORD };
(async () => {
  let active = 0;
  for (const name of ['conversion', 'ai-validation', 'build-artifact', 'data-migration', 'upload-processing']) {
    const q = new Queue(name, { connection });
    if (process.env.CMD === 'pause') await q.pause();
    if (process.env.CMD === 'resume') await q.resume();
    const c = await q.getJobCounts('active', 'wait', 'prioritized', 'paused', 'delayed', 'failed'); active += c.active;
    if (process.env.CMD === 'counts') console.log(name.padEnd(18), `running=${c.active} waiting=${c.wait + c.prioritized + c.paused} delayed=${c.delayed} failed=${c.failed} workers=${(await q.getWorkers()).length}${(await q.isPaused()) ? ' PAUSED' : ''}`);
    await q.close();
  }
  if (process.env.CMD === 'active') console.log(active);
})().catch((e) => { console.error(e.message); process.exit(1); });
JS
}
service() { case "${1:-}" in web|backend|worker|mongo|redis|mailpit) ;; *) echo "service must be: web backend worker mongo redis mailpit"; exit 2;; esac; }
# Stop handing out jobs, let the running ones finish, run "$@", then hand out jobs again. Waiting jobs stay in Redis.
drained() {
  trap 'queues resume >/dev/null 2>&1 || true' EXIT
  queues pause; local n i; for i in $(seq 240); do n=$(queues active); [ "$n" = 0 ] && break; echo "waiting for $n running job(s)"; sleep 5; done
  [ "$n" = 0 ] || { echo "Jobs still running after 20 minutes: nothing was changed."; exit 1; }
  "$@"
}
case "${1:-help}" in
  status)
    dc ps --format 'table {{.Service}}\t{{.Status}}'; echo
    sudo docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.BlockIO}}'; echo
    free -h | sed -n 1,2p; df -h / | tail -1; uptime; echo
    queues; echo; echo "release $(basename "$(readlink /opt/alsm/current)"), conversion concurrency $(sudo docker exec alsm-worker-1 printenv CONVERSION_WORKER_CONCURRENCY), batch $(sudo docker exec alsm-worker-1 printenv COBOL_CONVERSION_BATCH_SIZE), AI concurrency $(sudo docker exec alsm-worker-1 printenv VALIDATION_WORKER_CONCURRENCY)";;
  watch) exec sudo docker stats --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.BlockIO}}';;
  queues) case "${2:-counts}" in counts|pause|resume|active) queues "${2:-counts}";; *) echo "usage: alsm queues [pause|resume|active]"; exit 2;; esac;;
  health) for n in $(sed -n -E 's/^(USER|STAFF|WEB3)_HOST=//p' .env); do printf '%s ' "$n"; curl -sk --resolve "$n:443:127.0.0.1" -w ' %{http_code}\n' "https://$n/api/v1/health/ready"; done;;
  logs) service "${2:-}"; dc logs --no-log-prefix --tail "${3:-200}" -f "$2" | sed -u -E 's/\x1b\[[0-9;]*m//g';;
  errors) dc logs --no-log-prefix --since "${2:-1h}" backend worker | sed -E 's/\x1b\[[0-9;]*m//g' | grep -E ' (ERROR|WARN|FATAL) |Unhandled|OutOfMemory' | tail -80 || true;;
  concurrency)
    N=${2:-}; [[ "$N" =~ ^[234]$ ]] || { echo "usage: alsm concurrency 2|3|4"; exit 2; }
    apply() { sed -i -E "s/^(CONVERSION_WORKER_CONCURRENCY|ALSM_TOOL_WARM_POOL_SIZE)=.*/\1=$N/" .env; dc up -d --no-deps --wait --wait-timeout 300 worker 2>&1 | tail -1; }
    drained apply; echo "conversion concurrency is now $(sudo docker exec alsm-worker-1 printenv CONVERSION_WORKER_CONCURRENCY)";;
  restart) service "${2:-}"; again() { dc restart -t 150 "$1"; dc up -d --no-deps --wait --wait-timeout 300 "$1" 2>&1 | tail -1; }
    case $2 in worker|backend|redis|mongo) drained again "$2";; *) again "$2";; esac;;
  monitor)
    mkdir -p $M; case "${2:-}" in
      start) [ -f $M/pid ] && kill -0 "$(cat $M/pid)" 2>/dev/null && { echo "already recording"; exit 0; }
        F=$M/$(date -u +%Y%m%dT%H%M%SZ).csv; nohup python3 "$B/sampler.py" "$F" >/dev/null 2>&1 & echo $! > $M/pid; echo "recording to $F";;
      stop) [ -f $M/pid ] && kill "$(cat $M/pid)" 2>/dev/null; rm -f $M/pid; echo stopped;;
      *) echo "usage: alsm monitor start|stop"; exit 2;; esac;;
  report) shift; python3 "$B/report.py" "$@";;
  accounts) sudo cat $S/test-accounts.txt;;
  pay)
    REF=${2:-}; AMT=${3:-}; [[ "$REF" =~ ^[A-Za-z0-9-]{6,40}$ && "$AMT" =~ ^[0-9]+$ ]] || { echo "usage: alsm pay <payment reference> <amount in VND> [transaction id, to repeat a delivery]"; exit 2; }
    ID=${4:-$(date +%s)}; echo "simulated transfer $ID: $AMT VND, $REF"
    sudo docker exec -e R="$REF" -e A="$AMT" -e I="$ID" alsm-backend-1 node -e 'const e=process.env;if(!/@example|staging/.test(e.SMTP_FROM+e.APP_ENV)||e.CASSO_API_KEY)throw Error("only for pre-production");fetch("http://127.0.0.1:3000/api/v1/webhook/casso",{method:"POST",headers:{"content-type":"application/json","secure-token":e.CASSO_WEBHOOK_TOKEN},body:JSON.stringify({error:0,data:[{id:+e.I,tid:"TEST"+e.I,description:"CK "+e.R,amount:+e.A,cusum_balance:0,when:new Date().toISOString()}]})}).then(async r=>console.log(r.status,await r.text()))';;
  allow-ip)
    [[ "${2:-}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo "usage: alsm allow-ip <your public IPv4>"; exit 2; }
    sudo grep -q "allow $2;" $S/nginx/access.conf || sudo sed -i "1i allow $2;  # added $(date -u +%F)" $S/nginx/access.conf
    dc exec -T web nginx -t -q && dc exec -T web nginx -s reload 2>/dev/null; sudo cat $S/nginx/access.conf;;
  backup) bash "$B/backup.sh";;
  verify-backup) bash "$B/verify-backup.sh" "${@:2}";;
  verify) bash "$B/verify.sh";;
  https) bash "$B/lets-encrypt.sh" "${@:2}";;
  rollback) bash "$B/rollback.sh" "${@:2}";;
  mq) mq;;
  *) cat <<'H'
alsm status                 containers, CPU, RAM, disk, queues, active settings
alsm watch                  live CPU/RAM per container (Ctrl+C to leave)
alsm queues                 running / waiting / failed jobs per queue
alsm health                 health check through each portal
alsm logs <service> [n]     follow a log: web backend worker mongo redis mailpit
alsm errors [1h]            recent errors and warnings of backend and worker
alsm monitor start|stop     record CPU, RAM, disk every 2 s while you test
alsm report [n]             timings of the last n projects that converted something (default 3)
alsm concurrency 2|3|4      finish running jobs, change conversion concurrency, continue the queue
alsm restart <service>      finish running jobs, restart one service, continue the queue
alsm accounts               test accounts
alsm pay <ref> <vnd> [id]   simulated bank transfer (pre-production only)
alsm allow-ip <ipv4>        let one more address open the portals
alsm verify                 technical checks (converts nothing)
alsm https --agree [--dns]   certificate from Let's Encrypt (you accept its terms); --dns: TXT records, no A change
alsm rollback [release]     return to the previous release
alsm backup | verify-backup
H
  ;;
esac
