#!/usr/bin/env python3
"""Every 2 s append host CPU/steal/iowait, memory, disk and per-container memory/CPU to a CSV (reads /proc and cgroup files only)."""
import csv, glob, subprocess, sys, time
names = {}
for line in subprocess.check_output(['sudo', 'docker', 'ps', '--no-trunc', '--format', '{{.ID}} {{.Names}}'], text=True).split('\n'):
    if line: names[line.split()[0]] = line.split()[1].replace('alsm-', '').rsplit('-', 1)[0]
disk = subprocess.check_output("lsblk -ndo PKNAME $(findmnt -no SOURCE /)", shell=True, text=True).strip()
def one(path, key=None):
    with open(path) as f: text = f.read()
    return int(text) if key is None else int(next((l.split()[1] for l in text.split('\n') if l.startswith(key + ' ')), 0))
def snap():
    cpu = [int(x) for x in open('/proc/stat').readline().split()[1:9]]
    mem = {l.split(':')[0]: int(l.split()[1]) for l in open('/proc/meminfo')}
    d = next(l.split() for l in open('/proc/diskstats') if l.split()[2] == disk)
    c = {}
    for i, n in names.items():
        b = f'/sys/fs/cgroup/system.slice/docker-{i}.scope/'
        try: c[n] = (one(b + 'memory.current'), one(b + 'memory.stat', 'anon'), one(b + 'cpu.stat', 'usage_usec'), one(b + 'memory.events', 'oom_kill'))
        except OSError: c[n] = (0, 0, 0, 0)
    return time.time(), cpu, mem, d, c
cols = [f'{n}_{k}' for n in names.values() for k in ('mem_mb', 'anon_mb', 'cpu', 'oom')]
with open(sys.argv[1], 'w', newline='') as f:
    w = csv.writer(f); w.writerow(['t', 'cpu_pct', 'steal_pct', 'iowait_pct', 'mem_used_mb', 'disk_w_mbs', 'disk_r_mbs', 'disk_iops', 'disk_util_pct'] + cols)
    prev = snap()
    while True:
        time.sleep(2); now = snap(); dt = now[0] - prev[0]
        dc = [a - b for a, b in zip(now[1], prev[1])]; tot = sum(dc) or 1
        dd = lambda i: int(now[3][i]) - int(prev[3][i])
        row = [round(now[0], 1), 100 * (tot - dc[3] - dc[4]) / tot, 100 * dc[7] / tot, 100 * dc[4] / tot, (now[2]['MemTotal'] - now[2]['MemAvailable']) / 1024,
               dd(9) * 512 / 1e6 / dt, dd(5) * 512 / 1e6 / dt, (dd(3) + dd(7)) / dt, dd(12) / 10 / dt]
        for n in names.values():
            m, a, u, o = now[4][n]; row += [m / 1048576, a / 1048576, max(0, (u - prev[4][n][2]) / 1e6 / dt), o]
        w.writerow([round(x, 2) for x in row]); f.flush(); prev = now
