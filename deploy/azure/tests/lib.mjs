// Shared client. Runs on the VM against the loopback address; refuses any other target.
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
export const BASE = process.env.HOST_BASE;
if (!/^[\d-]+\.sslip\.io$/.test(BASE ?? '')) throw Error('HOST_BASE must be the pre-production sslip.io base');
export const url = (p = 'user') => `https://${p}.${BASE}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function call(token, method, route, body, extra = {}) {
  const form = body instanceof FormData;
  const t = performance.now();
  const r = await fetch((extra.base ?? url()) + '/api/v1' + route, { method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}), ...extra.headers },
    body: form ? body : body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(extra.timeout ?? 120000) });
  const bytes = Buffer.from(await r.arrayBuffer()); let json; try { json = JSON.parse(bytes); } catch { /* binary */ }
  return { status: r.status, json, bytes, headers: r.headers, ms: performance.now() - t };
}
export async function ok(...a) { const r = await call(...a); if (r.status >= 300) throw Error(`${a[1]} ${a[2]} -> ${r.status} ${r.bytes.toString().slice(0, 300)}`); return r; }
export async function mailCode(email) {
  for (let i = 0; i < 40; i++) {
    const l = await (await fetch(`http://127.0.0.1:8025/api/v1/search?query=${encodeURIComponent('to:' + email)}`)).json();
    if (l.messages?.length) { const m = await (await fetch(`http://127.0.0.1:8025/api/v1/message/${l.messages[0].ID}`)).json();
      const c = (m.Text + m.HTML).match(/\b(\d{6})\b/); if (c) return c[1]; }
    await sleep(500);
  } throw Error('no verification mail');
}
// Synthetic identity; the random password lives only in this process.
export async function account(label) {
  const email = `qa-${label}-${crypto.randomBytes(4).toString('hex')}@example.invalid`, password = 'Qa1!' + crypto.randomBytes(12).toString('hex');
  await ok(null, 'POST', '/auth/register', { email, password, fullName: 'QA ' + label });
  const before = await call(null, 'POST', '/auth/login', { email, password });
  const v = await ok(null, 'POST', '/auth/verify-email', { email, code: await mailCode(email) });
  const a = { email, password, loginBeforeVerify: before.status, refresh: v.json.refreshToken, token: v.json.accessToken };
  a.renew = async () => { const r = await ok(null, 'POST', '/auth/login', { email, password }); a.token = r.json.accessToken; };
  return a;
}
export function files(dir, re) { return fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => ({ name: f, content: fs.readFileSync(path.join(dir, f)) })); }
export async function project(a, name, conversionType) { return (await ok(a.token, 'POST', '/projects', { name, conversionType })).json.id; }
// Same protocol as the portals: session manifest, parallel batches, finalize.
export async function upload(a, pid, list, { batch = 50, parallel = 3 } = {}) {
  const t = performance.now();
  const s = (await ok(a.token, 'POST', `/projects/${pid}/conversion-sources/sessions`, { files: list.map((f, i) => ({ clientFileId: 'f' + i, fileName: f.name, sizeBytes: f.content.length })) })).json;
  const parts = []; for (let i = 0; i < list.length; i += batch) parts.push(list.slice(i, i + batch));
  const lat = []; let n = 0;
  await Promise.all(Array.from({ length: parallel }, async () => { while (n < parts.length) { const k = n++; const form = new FormData();
    for (const f of parts[k]) form.append('files', new Blob([f.content]), f.name);
    lat.push((await ok(a.token, 'POST', `/projects/${pid}/conversion-sources?deferDependencyAnalysis=true`, form, { timeout: 300000,
      headers: { 'x-upload-session-id': s.sessionId, 'x-upload-batch-id': 'b' + k, 'x-idempotency-key': `${s.sessionId}-${k}` } })).ms); } }));
  const sent = performance.now() - t; await ok(a.token, 'POST', `/projects/${pid}/conversion-sources/sessions/${s.sessionId}/finalize`);
  let st; for (let i = 0; i < 600; i++) { st = (await ok(a.token, 'GET', `/projects/${pid}/conversion-sources/sessions/${s.sessionId}`)).json.status; if (!/PROCESSING|FINALIZING|UPLOADING|QUEUED|OPEN|ACTIVE/.test(st)) break; await sleep(500); }
  return { status: st, files: list.length, uploadMs: Math.round(sent), readyMs: Math.round(performance.now() - t), batchMaxMs: Math.round(Math.max(...lat)) };
}
export const screens = async (a, pid) => { const j = (await ok(a.token, 'GET', `/projects/${pid}/screens`)).json; return Array.isArray(j) ? j : j.items ?? j.data; };
export const jobs = async (a, pid) => { const j = (await ok(a.token, 'GET', `/projects/${pid}/conversions`)).json; return Array.isArray(j) ? j : j.items ?? j.data; };
export async function settle(a, pid, count, timeout = 300000) {
  const end = Date.now() + timeout; let l = [];
  while (Date.now() < end) { l = await jobs(a, pid); if (l.length >= count && l.every((j) => /COMPLETED|FAILED|DEAD/.test(j.status))) break; await sleep(1000); }
  return l;
}
export const tally = (l) => l.reduce((o, j) => ((o[j.status] = (o[j.status] ?? 0) + 1), o), {});
