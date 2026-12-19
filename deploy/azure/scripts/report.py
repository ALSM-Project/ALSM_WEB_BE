#!/usr/bin/env python3
"""Read-only report of what the application already records: upload sessions, job timestamps, builds, proxy log, recorded samples."""
import csv, glob, json, re, subprocess, sys
from datetime import datetime, timezone
ts = lambda s: datetime.fromisoformat(s).timestamp() if s else None
clock = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime('%H:%M:%S')
pct = lambda v, p: sorted(v)[min(len(v) - 1, int(len(v) * p))] if v else 0
line = lambda k, v: print(f'  {k:<24}{v}')
n = int(sys.argv[1]) if len(sys.argv) > 1 else 3
js = '''const N=%d;const last=db.conversion_jobs.aggregate([{$group:{_id:"$projectId",at:{$max:"$createdAt"}}},{$sort:{at:-1}},{$limit:N}]).toArray();
print(JSON.stringify(last.reverse().map(({_id})=>({project:db.projects.findOne({_id},{name:1}),
 uploads:db.upload_sessions.aggregate([{$match:{projectId:_id}},{$project:{status:1,createdAt:1,updatedAt:1,finalizedAt:1,files:{$size:{$ifNull:["$manifest",[]]}},bytes:{$sum:"$manifest.sizeBytes"}}}]).toArray(),
 jobs:db.conversion_jobs.find({projectId:_id},{status:1,createdAt:1,startedAt:1,completedAt:1,updatedAt:1,attemptCount:1,errorCode:1,errorMessage:1}).toArray(),
 builds:db.build_artifacts.find({projectId:String(_id)},{artifactType:1,status:1,createdAt:1,completedAt:1,failureReason:1}).toArray()}))))''' % n
data = json.loads(subprocess.run(['/usr/local/bin/alsm', 'mq'], input=js, capture_output=True, text=True, check=True).stdout)
log = subprocess.run(['sudo', 'docker', 'logs', 'alsm-web-1'], capture_output=True, text=True).stdout.split('\n')
hits = [(ts(m[1]), m[2], int(m[3]), float(m[4]))
        for m in (re.match(r'\S+ (\S+) \S+ "(\S+ /api/\S*)" (\d+) bytes=\d+ rt=([\d.]+)', l) for l in log) if m]
samples = []
for f in glob.glob('/opt/alsm/monitor/*.csv'):
    for r in csv.DictReader(open(f)):
        try: samples.append({k: float(v) for k, v in r.items()})
        except (TypeError, ValueError): pass
for d in data:
    jobs = d['jobs']; first = min(ts(j['createdAt']) for j in jobs); last = max(ts(j.get('completedAt') or j['updatedAt']) for j in jobs)
    ok = [j for j in jobs if j['status'] == 'COMPLETED']; bad = [j for j in jobs if j['status'] not in ('COMPLETED', 'QUEUED', 'PROCESSING')]
    open_ = len(jobs) - len(ok) - len(bad); begun = min([ts(u['createdAt']) for u in d['uploads']] + [first])
    wait = [ts(j['startedAt']) - ts(j['createdAt']) for j in jobs if j.get('startedAt')]
    run = [ts(j['completedAt']) - ts(j['startedAt']) for j in ok if j.get('startedAt') and j.get('completedAt')]
    print(f"\n{(d['project'] or {}).get('name', '?')}  ({d['project']['_id'] if d['project'] else '?'}), UTC {clock(begun)} - {clock(last)}")
    for u in d['uploads']:
        line('upload', f"{u['files']} files, {u['bytes'] / 1e6:.1f} MB, {ts(u.get('finalizedAt') or u['updatedAt']) - ts(u['createdAt']):.1f} s, {u['status']}")
    line('files', f"{len(jobs)} jobs: {len(ok)} successful, {len(bad)} failed, {open_} not finished, {sum(j.get('attemptCount', 1) > 1 for j in jobs)} retried")
    line('queue waiting', f'median {pct(wait, .5):.1f} s, p95 {pct(wait, .95):.1f} s, longest {max(wait or [0]):.1f} s')
    line('conversion (per batch)', f'median {pct(run, .5):.1f} s, p95 {pct(run, .95):.1f} s, longest {max(run or [0]):.1f} s')
    line('total processing', f'{last - first:.0f} s from first job created to last job finished')
    line('throughput', f'{len(ok) / max(1, last - first) * 60:.1f} successful files per minute')
    errors = {}
    for j in bad: k = f"{j.get('errorCode')}: {(j.get('errorMessage') or '')[:150]}"; errors[k] = errors.get(k, 0) + 1
    for k, c in sorted(errors.items(), key=lambda x: -x[1])[:8]: line('failed', f'{c} x {k}')
    for b in d['builds']: line('build', f"{b['artifactType']} {b['status']} {(ts(b.get('completedAt')) or ts(b['createdAt'])) - ts(b['createdAt']):.0f} s {b.get('failureReason') or ''}")
    api = [h for h in hits if begun <= h[0] <= last + 5]
    if api:
        up = [h[3] for h in api if 'conversion-sources' in h[1]]; rest = [h[3] for h in api if 'conversion-sources' not in h[1]]
        line('API latency', f'{len(rest)} requests: median {pct(rest, .5) * 1000:.0f} ms, p95 {pct(rest, .95) * 1000:.0f} ms, max {max(rest or [0]) * 1000:.0f} ms; {sum(h[2] >= 500 for h in api)} server errors')
        if up: line('upload requests', f'{len(up)}, slowest {max(up):.1f} s')
    s = [r for r in samples if begun <= r['t'] <= last]
    if s:
        c = lambda k: [r[k] for r in s]
        line('host CPU', f"average {sum(c('cpu_pct')) / len(s):.0f} %, p95 {pct(c('cpu_pct'), .95):.0f} %, steal max {max(c('steal_pct')):.1f} %")
        line('host RAM', f"highest {max(c('mem_used_mb')) / 1024:.1f} GB of 15.6 GB")
        line('disk', f"write average {sum(c('disk_w_mbs')) / len(s):.1f} MB/s, max {max(c('disk_w_mbs')):.1f} MB/s, busy p95 {pct(c('disk_util_pct'), .95):.0f} %")
        for k in ('worker', 'backend', 'mongo', 'redis'):
            if k + '_anon_mb' in s[0]: line('  ' + k, f"CPU average {sum(c(k + '_cpu')) / len(s):.2f} cores, RAM highest {max(c(k + '_anon_mb')):.0f} MB, out-of-memory kills {max(c(k + '_oom')):.0f}")
    else: line('CPU / RAM', 'not recorded: run "alsm monitor start" before the test')
