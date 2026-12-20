// bench.mjs <300|1000|fair|mixed> <label>: drives one workload over HTTPS and records project ids and API latency.
import fs from 'node:fs';
import { account, call, files, ok, project, screens, sleep, upload } from './lib.mjs';
import { copybooks, programs } from './synth.mjs';
const [, , scenario, label] = process.argv;
const out = { scenario, label, projects: {}, uploads: {}, startedAt: new Date().toISOString() };
const tag = () => String.fromCharCode(65 + Math.floor(Math.random() * 26)) + String.fromCharCode(65 + Math.floor(Math.random() * 26));
const live = new Set();
const renewal = setInterval(() => { for (const a of live) a.renew().catch(() => {}); }, 8 * 60_000);
async function tenant(name, count) {
  const a = await account(name); live.add(a);
  const pid = await project(a, `${label} ${name}`, 'COBOL_TO_JAVA');
  await upload(a, pid, copybooks());
  out.uploads[name] = await upload(a, pid, programs(count, tag()));
  const ids = (await screens(a, pid)).map((s) => s.id);
  if (ids.length !== count) throw Error(`${name}: ${ids.length} screens for ${count} programs`);
  return { a, pid, ids, name };
}
async function start(t) {
  out.projects[t.name] = t.pid;
  const began = performance.now();
  const r = await ok(t.a.token, 'POST', `/projects/${t.pid}/conversions/bulk`, { screenIds: t.ids }, { timeout: 600000 });
  (out.bulk ??= {})[t.name] = { ms: Math.round(performance.now() - began), accepted: (r.json.jobs ?? r.json).length };
}
async function finished(t) {
  for (;;) {
    const l = (await ok(t.a.token, 'GET', `/projects/${t.pid}/conversions`)).json;
    const rows = Array.isArray(l) ? l : l.items ?? l.data;
    if (rows.length >= t.ids.length && rows.every((j) => /COMPLETED|FAILED|DEAD/.test(j.status))) return;
    await sleep(4000);
  }
}
// Latency of ordinary reads by another signed-in user while the workload runs.
const viewer = await account('viewer'); live.add(viewer);
const vp = await project(viewer, `${label} viewer`, 'COBOL_TO_JAVA');
const lat = { ready: [], projects: [], project: [] }; let errors = 0, stop = false;
async function probe() {
  while (!stop) {
    for (const [key, route] of [['ready', '/health/ready'], ['projects', '/projects'], ['project', `/projects/${vp}`]]) {
      const r = await call(viewer.token, 'GET', route).catch(() => ({ status: 0, ms: 0 }));
      if (r.status === 200) lat[key].push(r.ms); else errors++;
    }
    await sleep(400);
  }
}
const pct = (v, p) => { const s = [...v].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0); };

if (scenario === '300' || scenario === '1000') {
  const t = await tenant('a', Number(scenario));
  out.loadStart = new Date().toISOString(); const p = probe(); await start(t); await finished(t); stop = true; await p;
} else if (scenario === 'fair') {
  const big = await tenant('a', 1000), small = await tenant('b', 10);
  out.loadStart = new Date().toISOString(); const p = probe(); await start(big); await sleep(15000); await start(small);
  await finished(small); await finished(big); stop = true; await p;
} else if (scenario === 'mixed') {
  const t = await tenant('a', 300);
  const r = await account('builder'); live.add(r);
  const rp = await project(r, `${label} build`, 'BMS_DSPF_TO_REACT'); await upload(r, rp, files('/fx/bms', /\.bms$/i));
  const rs = (await screens(r, rp)).map((s) => s.id);
  await ok(r.token, 'POST', `/projects/${rp}/conversions/bulk`, { screenIds: rs }); await finished({ a: r, pid: rp, ids: rs });
  const cfg = { outputOption: 'scaffold', frameworkTarget: 'react-19', stylingOption: 'tailwind', includeTypeScriptStrict: true, includeUnitTests: false,
    includeStorybook: false, includeDocumentation: true, selectedScreenIds: rs, exportMode: 'ready-to-run' };
  out.loadStart = new Date().toISOString(); const p = probe(); await start(t);
  const build = (async () => { const b = performance.now(); await ok(r.token, 'POST', `/projects/${rp}/export/build`, cfg); let s;
    for (let i = 0; i < 400; i++) { s = (await ok(r.token, 'POST', `/projects/${rp}/export/build-status`, cfg)).json; if (!/QUEUED|BUILDING|RUNNING|PENDING|PREPARING/.test(s.uiStatus)) break; await sleep(1500); }
    out.build = { status: s.uiStatus, ms: Math.round(performance.now() - b) }; })();
  const u = await account('uploader'); live.add(u);
  const up = await project(u, `${label} upload`, 'COBOL_TO_JAVA');
  const load = upload(u, up, programs(300, tag())).then((x) => { out.uploads.during = x; });
  await Promise.all([build, load, finished(t)]); stop = true; await p;
} else throw Error('unknown scenario');
clearInterval(renewal);
out.loadEnd = new Date().toISOString(); out.apiErrors = errors;
out.latency = Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50: pct(v, 0.5), p95: pct(v, 0.95), p99: pct(v, 0.99), max: Math.round(Math.max(0, ...v)) }]));
fs.writeFileSync(`/out/bench-${label}.json`, JSON.stringify(out, null, 1)); console.log(JSON.stringify(out));
