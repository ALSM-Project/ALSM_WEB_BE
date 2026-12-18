#!/usr/bin/env python3
"""analyze.py: join bench JSON, sampler CSV and job timestamps from MongoDB into one table (read only)."""
import csv, glob, json, os, subprocess, sys
from datetime import datetime
R = '/opt/alsm/test-results'
ts = lambda s: datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()
pct = lambda v, p: sorted(v)[min(len(v) - 1, int(len(v) * p))] if v else 0
rows = []
for path in sorted(glob.glob(R + '/bench-c*.json')):
    b = json.load(open(path)); pids = {v: k for k, v in b['projects'].items()}
    js = 'const ids=%s.map(ObjectId);print(JSON.stringify(db.conversion_jobs.find({projectId:{$in:ids}},{projectId:1,status:1,createdAt:1,startedAt:1,completedAt:1,attemptCount:1,updatedAt:1,screenId:1}).toArray()))' % json.dumps(list(pids))
    jobs = json.loads(subprocess.run([ '/opt/alsm/tests/mq.sh'], input=js, capture_output=True, text=True).stdout)
    out = {'run': b['label']}
    end_all = 0
    for pid, name in pids.items():
        j = [x for x in jobs if x['projectId'] == pid]; done = [x for x in j if x['status'] == 'COMPLETED']
        first = min(ts(x['createdAt']) for x in j); last = max(ts(x.get('completedAt') or x['updatedAt']) for x in j); end_all = max(end_all, last)
        wait = [ts(x['startedAt']) - ts(x['createdAt']) for x in j if x.get('startedAt')]
        out[name] = {'jobs': len(j), 'ok': len(done), 'screens': len({x['screenId'] for x in j}), 'retried': sum(x['attemptCount'] > 1 for x in j), 'secs': round(last - first),
            'per_min': round(len(done) / (last - first) * 60, 1), 'wait_p50': round(pct(wait, .5)), 'wait_p95': round(pct(wait, .95)), 'wait_max': round(max(wait)),
            'run_p50': round(pct([ts(x['completedAt']) - ts(x['startedAt']) for x in done], .5), 1)}
    start = ts(b['loadStart']); f = f"{R}/bench/{b['label']}.csv"
    s = [{k: float(v) for k, v in r.items()} for r in csv.DictReader(open(f))]; s = [r for r in s if start <= r['t'] <= end_all]
    col = lambda k: [r[k] for r in s]; avg = lambda k: round(sum(col(k)) / len(s), 1)
    out['host'] = {'cpu_avg': avg('cpu_pct'), 'cpu_p95': round(pct(col('cpu_pct'), .95), 1), 'steal_avg': round(sum(col('steal_pct')) / len(s), 3), 'steal_max': max(col('steal_pct')), 'iowait_avg': avg('iowait_pct'),
        'mem_max_mb': round(max(col('mem_used_mb'))), 'disk_w_avg': avg('disk_w_mbs'), 'disk_w_max': max(col('disk_w_mbs')), 'iops_max': round(max(col('disk_iops'))), 'util_avg': avg('disk_util_pct'), 'util_p95': round(pct(col('disk_util_pct'), .95))}
    out['containers'] = {k[:-8]: {'anon_max_mb': round(max(col(k))), 'cpu_avg': round(sum(col(k[:-8] + '_cpu')) / len(s), 2), 'oom': int(max(col(k[:-8] + '_oom')))} for k in s[0] if k.endswith('_anon_mb')}
    out['api'] = {k: [v['p50'], v['p95'], v['p99'], v['max']] for k, v in b['latency'].items()}; out['api_errors'] = b['apiErrors']
    for k in ('build',): out[k] = b.get(k)
    out['uploads'] = b['uploads']; out['bulk'] = b['bulk']; rows.append(out)
json.dump(rows, open(R + '/benchmark.json', 'w'), indent=1)
for r in rows: print(json.dumps(r))
