/* Phase 7: staging safeguards, SMART app registration, shared rate limits, refresh tokens, exports
   "changed since", and SMS replies. Driven through the API in-process. Reseeds before and after. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, mkdtempSync } from 'node:fs';
import { execSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, createSign } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { build } from '../src/server.ts';
import { runOnce, logTransport, sent, e164 } from '../src/outbox.ts';
import { resetLimits } from '../src/ratelimit.ts';
import { setCertFetcher, stringToSign } from '../src/sns.ts';
import { fromApp } from '../src/synthetic.ts';
import { appPool } from '../src/db.ts';
import { totp } from '../src/crypto.ts';
import { env } from '../src/env.ts';
// These suites sign the same accounts in many times a minute; hardening.test.ts covers both protections
env.ALLOW_TOTP_REUSE = true; env.RATE_LIMITS = false; process.env.TESSERA_QUIET = '1';

const root = new URL('..', import.meta.url).pathname;
const ctx: any = { window: {} }; vm.createContext(ctx);
for (const f of ['data.js', 'data2.js', 'data3.js', 'data4.js']) vm.runInContext(readFileSync(new URL(`../../tessera/${f}`, import.meta.url), 'utf8'), ctx);
const SEED = ctx.window.TESSERA_SEED;
let creds: any = {};
const app = build();
const owner = new pg.Pool({ host: 'localhost', port: env.PGPORT, database: 'tessera', user: 'tessera_owner', password: env.OWNER_PASSWORD, max: 2 });
const H = { 'x-tessera': '1', 'content-type': 'application/json' };
const ck = (r: any) => { const c = r.cookies.find((x: any) => x.name === 'tessera_sid'); return c ? `tessera_sid=${c.value}` : ''; };
const sessions: Record<string, string> = {};
async function as(u: string) {
  if (sessions[u]) return sessions[u];
  const a = await app.inject({ method: 'POST', url: '/api/auth/password', headers: H, payload: { username: u, password: creds[u].password } });
  const b = await app.inject({ method: 'POST', url: '/api/auth/mfa', headers: { ...H, cookie: ck(a) }, payload: { code: totp(creds[u].totpSecret) } });
  assert.equal(b.statusCode, 200, b.body); return (sessions[u] = ck(b));
}
const get = async (u: string, url: string) => app.inject({ method: 'GET', url, headers: { cookie: await as(u) } });
const bearer = (t: string, url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${t}` } });
const post = async (u: string, url: string, payload: any) => app.inject({ method: 'POST', url, headers: { ...H, cookie: await as(u) }, payload });
const J = (r: any) => JSON.parse(r.body);
async function write(u: string, w: any) { const r = await post(u, '/api/records', { writes: [w] }); return r.statusCode === 200 ? J(r).results[0] : { ok: false, status: r.statusCode }; }
const boot = async (u: string) => J(await get(u, '/api/bootstrap'));
const audits = async (action: string, outcome = 'success') => +(await owner.query('select count(*) from audit.log where action = $1 and outcome = $2', [action, outcome])).rows[0].count;

before(async () => { execSync('npm run -s seed', { cwd: root, stdio: 'ignore' }); creds = JSON.parse(readFileSync(new URL('../.dev-credentials.json', import.meta.url), 'utf8')); await app.ready(); });
after(async () => { await app.close(); await appPool.end(); await owner.end(); execSync('npm run -s seed', { cwd: root, stdio: 'ignore' }); });



/* ---------------- staging ---------------- */
test('the database says what it is: seed and server refuse a database marked production', async () => {
  assert.equal((await owner.query('select kind from public.deployment')).rows[0].kind, 'development');
  assert.deepEqual(JSON.parse(readFileSync(new URL('../seed/synthetic.json', import.meta.url), 'utf8')), fromApp(), 'seed/synthetic.json is out of date: run scripts/bundle-seed.ts');
  await owner.query("update public.deployment set kind = 'production'");
  try {
    const s = spawnSync('npm', ['run', '-s', 'seed'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(s.status, 0); assert.match(s.stderr, /marked production/);
    const v = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'src/server.ts'], { cwd: root, encoding: 'utf8', env: { ...process.env, API_PORT: '18799', TESSERA_QUIET: '1' }, timeout: 20000 });
    assert.notEqual(v.status, 0); assert.match(v.stderr, /marked production; these settings say development\. Refusing to start/);
    assert.ok((await owner.query('select count(*)::int as n from app.patients')).rows[0].n > 0, 'the refused seed changed data');
  } finally { await owner.query("update public.deployment set kind = 'development'"); }
});

test('the API tells the app which deployment it is', async () => {
  assert.equal(J(await app.inject({ method: 'GET', url: '/api/auth/config' })).deployment, 'development');
});

/* ---------------- SMART app registration ---------------- */
const apps = async (u: string) => { const b = await boot(u); return { list: b.records.interop.apps as any[], v: b.versions['interop|apps'] }; };
const putApps = async (u: string, list: any[]) => { const { v } = await apps(u); return write(u, { coll: 'interop', key: 'apps', patient: '', version: v, body: list }); };
test('apps are registered pending, approved by a second administrator, and checked on the server', async () => {
  const newApp = { id: 'APP-T7', name: 'Diabetes coach', kind: 'Patient-facing (SMART)', scopes: 'patient/Observation.read patient/MedicationRequest.read', redirect: ['https://coach.example.com/cb'], status: 'Pending security review', registeredBy: 'U-1001' };
  let { list } = await apps('dana.admin');
  assert.equal((await putApps('dana.admin', [...list, { ...newApp, status: 'Approved' }])).status, 422, 'registered straight to approved');
  assert.equal((await putApps('dana.admin', [...list, { ...newApp, registeredBy: 'U-1002' }])).status, 403, 'registered in someone else\'s name');
  assert.equal((await putApps('dana.admin', [...list, { ...newApp, redirect: ['http://coach.example.com/cb'] }])).status, 422, 'plain http return address');
  assert.equal((await putApps('dana.admin', [...list, { ...newApp, redirect: ['https://coach.example.com/cb#x'] }])).status, 422, 'fragment in return address');
  assert.equal((await putApps('dana.admin', [...list, { ...newApp, scopes: 'patient/*.write' }])).status, 422, 'write scope');
  assert.equal((await putApps('dana.admin', [...list, { ...newApp, scopes: 'patient/*.read user/*.read' }])).status, 422, 'mixed contexts');
  assert.ok((await putApps('dana.admin', [...list, newApp])).ok, 'a valid registration was refused');
  ({ list } = await apps('dana.admin'));
  const approve = (by: string) => list.map((a) => a.id === 'APP-T7' ? { ...a, status: 'Approved', reviewedBy: by } : a);
  assert.equal((await putApps('dana.admin', approve('U-1001'))).status, 403, 'approved own registration');
  assert.equal((await putApps('leo.admin', approve('U-1001'))).status, 422, 'approval under another name');
  assert.ok((await putApps('leo.admin', approve('U-1002'))).ok);
  ({ list } = await apps('dana.admin'));
  assert.equal((await putApps('dana.admin', list.map((a) => a.id === 'APP-T7' ? { ...a, redirect: ['https://evil.example/cb'] } : a))).status, 422, 'changed an approved app without review');
  assert.ok((await putApps('dana.admin', list.map((a) => a.id === 'APP-T7' ? { ...a, redirect: ['https://coach.example.com/cb2'], status: 'Pending security review' } : a))).ok, 'sending back to review was refused');
  assert.equal((await putApps('dana.admin', list.filter((a) => a.id !== 'APP-T7'))).status, 422, 'removed an app');
  assert.equal((await putApps('elena.cardio', list)).status, 403);
});

/* ---------------- shared rate limits ---------------- */
test('two API instances share one rate limit', async () => {
  env.RATE_LIMITS = true; await resetLimits();
  const second = build(); await second.ready();
  try {
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await (i % 2 ? second : app).inject({ method: 'POST', url: '/api/auth/password', headers: H, payload: { username: 'nobody', password: 'x' }, remoteAddress: '10.9.9.9' })).statusCode);
    assert.equal(codes.filter((c) => c === 429).length, 2, `burst of 10 across both instances: ${codes.join(',')}`);
    assert.ok((await owner.query("select 1 from app.rate_buckets where k = 'auth|ip:10.9.9.9'")).rowCount);
  } finally { env.RATE_LIMITS = false; await resetLimits(); await second.close(); }
});

/* ---------------- SMART refresh tokens ---------------- */
const CB = 'http://localhost:9750/callback';
const FHIR = `http://localhost:${env.API_PORT}/fhir/r4`;
async function connect(user: string, client: string, scope: string) {
  const v = randomBytes(32).toString('base64url'), ch = createHash('sha256').update(v).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: CB, scope, state: 's1', aud: FHIR, code_challenge: ch, code_challenge_method: 'S256' });
  const id = (String((await app.inject({ method: 'GET', url: '/api/smart/authorize?' + q })).headers.location).match(/#consent-([\w-]+)$/) || [])[1];
  const req = J(await get(user, '/api/smart/request/' + id));
  const code = new URL(J(await post(user, '/api/smart/decision', { id, approve: true })).redirect).searchParams.get('code')!;
  return { req, tok: J(await token({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: client, code_verifier: v })) };
}
const token = (form: Record<string, string>) => app.inject({ method: 'POST', url: '/api/smart/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(form).toString() });
test('refresh tokens: only for apps allowed to stay connected, swapped on use, a replay ends the connection', async () => {
  const pt = SEED.users.find((x: any) => x.role === 'patient');
  const { req, tok } = await connect(pt.username, 'APP-1', 'patient/*.read offline_access');
  assert.ok(req.scopes.some((s: any) => s.scope === 'offline_access' && /up to 30 days/.test(s.text)), 'consent does not show staying connected');
  assert.ok(tok.refresh_token, 'no refresh token'); assert.match(tok.scope, /offline_access/);
  const r1 = J(await token({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: 'APP-1' }));
  assert.ok(r1.access_token && r1.refresh_token && r1.refresh_token !== tok.refresh_token);
  assert.equal((await bearer(r1.access_token, `/fhir/r4/Patient/${pt.patientId}`)).statusCode, 200);
  assert.equal(J(await token({ grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: 'APP-2' })).error, 'invalid_grant', 'another client used the token');
  assert.equal(J(await token({ grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: 'APP-1', scope: 'patient/*.read user/*.read' })).error, 'invalid_scope', 'a refresh widened the scopes');
  // the first refresh token again: the whole connection ends
  assert.equal(J(await token({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: 'APP-1' })).error, 'invalid_grant');
  assert.equal((await bearer(r1.access_token, `/fhir/r4/Patient/${pt.patientId}`)).statusCode, 401, 'token survived a replayed refresh token');
  assert.equal(J(await token({ grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: 'APP-1' })).error, 'invalid_grant', 'the newer refresh token survived');
  // an app not allowed to stay connected gets none, even when it asks
  const c2 = await connect('elena.cardio', 'APP-2', 'user/Observation.read offline_access');
  assert.ok(!c2.req.scopes.some((s: any) => s.scope === 'offline_access')); assert.equal(c2.tok.refresh_token, undefined);
  // disconnecting ends refresh tokens too
  const c3 = await connect(pt.username, 'APP-1', 'patient/*.read offline_access');
  const g = J(await get(pt.username, '/api/smart/grants')).grants.find((x: any) => !x.revokedAt);
  assert.equal((await post(pt.username, `/api/smart/grants/${g.id}/revoke`, {})).statusCode, 200);
  assert.equal(J(await token({ grant_type: 'refresh_token', refresh_token: c3.tok.refresh_token, client_id: 'APP-1' })).error, 'invalid_grant');
});

/* ---------------- bulk export: _since ---------------- */
test('bulk export with _since returns only patients whose record changed after that moment', async () => {
  const ck = { cookie: await as('elena.cardio') };
  const kick = (url: string) => app.inject({ method: 'GET', url, headers: { ...ck, prefer: 'respond-async' } });
  assert.equal((await kick('/fhir/r4/Patient/$export?_since=yesterday')).statusCode, 400);
  assert.equal((await kick(`/fhir/r4/Patient/$export?_since=${encodeURIComponent(new Date(Date.now() + 864e5).toISOString())}`)).statusCode, 400, 'a future _since');
  await new Promise((r) => setTimeout(r, 20));
  const since = (await owner.query('select now() as n')).rows[0].n.toISOString();
  await owner.query("update app.patients set bed = bed where id = 'P01'");
  const k = await kick(`/fhir/r4/Patient/$export?_type=Patient&_since=${encodeURIComponent(since)}`);
  assert.equal(k.statusCode, 202, k.body);
  let m: any; for (let i = 0; i < 100; i++) { m = await app.inject({ method: 'GET', url: new URL(String(k.headers['content-location'])).pathname, headers: ck }); if (m.statusCode !== 202) break; await new Promise((r) => setTimeout(r, 50)); }
  const out = J(m).output; assert.equal(out.length, 1);
  const rows = (await app.inject({ method: 'GET', url: new URL(out[0].url).pathname, headers: ck })).body.trim().split('\n').map((l: string) => JSON.parse(l));
  assert.deepEqual(rows.map((p: any) => p.id), ['P01']);
});

/* ---------------- SMS replies ---------------- */
const TOPIC = 'arn:aws:sns:us-west-2:111122223333:tessera-sms-inbound';
const dir = mkdtempSync(join(tmpdir(), 'tessera-sns-'));
execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/k.pem -out ${dir}/c.pem -days 2 -subj "/CN=sns.amazonaws.com"`, { stdio: 'ignore' });
const KEY = readFileSync(join(dir, 'k.pem'), 'utf8'), CERT = readFileSync(join(dir, 'c.pem'), 'utf8');
const CERT_URL = 'https://sns.us-west-2.amazonaws.com/SimpleNotificationService-test.pem';
function snsMessage(sms: any, o: { key?: string; topic?: string; id?: string } = {}) {
  const m: any = { Type: 'Notification', MessageId: o.id || randomBytes(8).toString('hex'), TopicArn: o.topic || TOPIC, Message: JSON.stringify(sms), Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: CERT_URL };
  m.Signature = createSign('RSA-SHA256').update(stringToSign(m)).sign(o.key || KEY, 'base64');
  return m;
}
const inbound = (m: any) => app.inject({ method: 'POST', url: '/api/sms/inbound', headers: { 'content-type': 'text/plain; charset=UTF-8', 'x-amz-sns-message-type': m.Type }, payload: JSON.stringify(m) });
test('a reply of C to an appointment reminder confirms that appointment; forged or stray replies change nothing', async () => {
  env.SMS_INBOUND_TOPIC_ARN = TOPIC; setCertFetcher(async (u) => { assert.equal(u, CERT_URL); return CERT; });
  const p = SEED.patients.find((x: any) => x.id === 'P03');
  assert.ok((await write('sofia.frontdesk', { coll: 'appts', key: 'K-T7', patient: 'P03', version: 0, body: { _k: 'K-T7', patient: 'P03', time: '16:45', reason: 'Follow-up visit', provider: 'U-2002', status: 'Scheduled' } })).ok);
  sent.length = 0; for (let i = 0; i < 5; i++) await runOnce(logTransport, 200);
  assert.ok(sent.some((m) => m.channel === 'sms' && m.to === e164(p.phone)), 'reminder not sent');
  const from = e164(p.phone)!;
  const confirmations = async () => (await owner.query("select count(*)::int as n from audit.log where action = 'sms-reply' and detail = 'appointment confirmed by text'")).rows[0].n;
  const before = await confirmations();
  // forged: wrong key, wrong topic, certificate from elsewhere
  const other = execSync('openssl genrsa 2048 2>/dev/null').toString();
  assert.equal((await inbound(snsMessage({ originationNumber: from, messageBody: 'C' }, { key: other }))).statusCode, 403);
  assert.equal((await inbound(snsMessage({ originationNumber: from, messageBody: 'C' }, { topic: TOPIC + '-x' }))).statusCode, 403);
  const bad = snsMessage({ originationNumber: from, messageBody: 'C' }); bad.SigningCertURL = 'https://evil.example/sns.pem';
  assert.equal((await inbound(bad)).statusCode, 403);
  assert.equal((await owner.query("select count(*)::int as n from app.appt_confirmations where appt_key = 'K-T7'")).rows[0].n, 0, 'a forged reply confirmed');
  // something else, then C
  assert.equal((await inbound(snsMessage({ originationNumber: from, messageBody: 'what time?' }))).statusCode, 200);
  assert.equal((await owner.query("select count(*)::int as n from app.appt_confirmations where appt_key = 'K-T7'")).rows[0].n, 0);
  const ok = snsMessage({ originationNumber: from, messageBody: ' c ' });
  assert.equal((await inbound(ok)).statusCode, 200);
  assert.equal((await inbound(ok)).statusCode, 200, 'a retried delivery');
  assert.equal((await owner.query("select count(*)::int as n from app.appt_confirmations where appt_key = 'K-T7' and patient_id = 'P03'")).rows[0].n, 1);
  const appt = (await boot('sofia.frontdesk')).records.appts.find((a: any) => a._k === 'K-T7'); assert.ok(appt.smsConfirmedAt, 'the front desk does not see the confirmation');
  assert.equal(await confirmations() - before, 1);
  // a number Tessera never texted
  assert.equal((await inbound(snsMessage({ originationNumber: '+14155550199', messageBody: 'C' }))).statusCode, 200);
  assert.equal((await owner.query("select understood from app.inbound_sms order by received_at desc limit 1")).rows[0].understood, 'no-match');
  const log = (await owner.query("select string_agg(detail, ' ') as t from audit.log where action in ('sms-reply', 'sms-inbound')")).rows[0].t;
  assert.ok(!log.includes(from) && !log.includes(String(p.phone)), 'a phone number reached the audit log');
});
