/* Phase 6: message delivery, the SMART consent flow and FHIR bulk export. Driven through the API
   in-process, with mock AWS endpoints. Reseeds before and after. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import pg from 'pg';
import { build } from '../src/server.ts';
import { runOnce, logTransport, awsTransport, sent, MAX_ATTEMPTS, e164, type Transport } from '../src/outbox.ts';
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


/* ---------------- message delivery ---------------- */
const deliveries = async (subject: string) => (await owner.query('select d.* from app.deliveries d join app.outbox o on o.id = d.outbox_id where o.subject = $1 order by d.id', [subject])).rows;
const queue = (channel: string, toRole: string | null, toUser: string | null, subject: string) => owner.query('insert into app.outbox (channel, to_user, to_role, subject, body) values ($1,$2,$3,$4,$5) returning id', [channel, toUser, toRole, subject, 'Open Tessera.']).then((r) => r.rows[0].id);
const drain = async (t: Transport = logTransport) => { const all = { expanded: 0, sent: 0, failed: 0, retry: 0, skipped: 0 }; for (let i = 0; i < 20; i++) { const s = await runOnce(t, 200); for (const k of Object.keys(all) as (keyof typeof all)[]) all[k] += s[k]; if (!s.expanded && !s.sent && !s.failed && !s.retry && !s.skipped) break; } return all; };

test('a role message fans out to each active person, is sent once, and is audited without addresses', async () => {
  await drain(); sent.length = 0;
  const id = await queue('pager', 'receptionist', null, 'T6 bed request');
  const r = await drain();
  const people = (await owner.query("select id, sms from app.users where role = 'receptionist' and status = 'active'")).rows;
  assert.ok(people.length >= 1); assert.equal(r.sent, people.length);
  assert.deepEqual(sent.map((m) => m.to).sort(), people.map((p: any) => p.sms).sort());
  assert.equal((await owner.query('select sent_at from app.outbox where id = $1', [id])).rows[0].sent_at !== null, true);
  const rows = (await owner.query("select * from audit.log where action = 'message-send' and resource = $1", [`outbox:${id}`])).rows;
  assert.equal(rows.length, people.length); assert.ok(rows.every((x: any) => x.actor === 'system:outbox' && x.detail === 'pager via log'));
  const logText = (await owner.query("select string_agg(detail || resource, ' ') as t from audit.log where action = 'message-send'")).rows[0].t;
  for (const p of people) assert.ok(!logText.includes(p.sms), 'an address reached the audit log');
  assert.equal((await drain()).sent, 0, 'sent twice');
});

test('a patient SMS goes to the number in the encrypted record, in E.164, with the patient token audited', async () => {
  sent.length = 0;
  const p = SEED.patients.find((x: any) => x.phone); const token = (await owner.query('select token from app.patients where id = $1', [p.id])).rows[0].token;
  await queue('sms', `patient:${token}`, null, 'T6 reminder');
  await drain();
  assert.equal(sent.length, 1); assert.equal(sent[0].to, e164(p.phone)); assert.match(sent[0].to, /^\+1\d{10}$/);
  assert.equal((await owner.query("select patient_token from audit.log where action = 'message-send' order by seq desc limit 1")).rows[0].patient_token, token);
  // the contact function answers only the delivery worker
  const c = await appPool.connect();
  try { await c.query('begin'); await c.query("select set_config('app.role', 'doctor', true)"); assert.equal((await c.query('select * from app.message_contact($1)', [token])).rowCount, 0); await c.query('rollback'); } finally { c.release(); }
});

test('failures back off and retry, a bad address fails at once, and nobody gets a message twice', async () => {
  let calls = 0;
  const flaky: Transport = { name: 'flaky', async send() { calls++; const e: any = new Error('SES 503 ServiceUnavailable'); throw e; } };
  const id = await queue('email', null, 'U-1001', 'T6 flaky');
  await runOnce(flaky, 200);
  let d = (await deliveries('T6 flaky'))[0];
  assert.equal(d.status, 'pending'); assert.equal(d.attempts, 1); assert.ok(new Date(d.next_attempt_at) > new Date(), 'no back-off');
  for (let i = 1; i < MAX_ATTEMPTS; i++) { await owner.query('update app.deliveries set next_attempt_at = now() where id = $1', [d.id]); await runOnce(flaky, 200); }
  d = (await deliveries('T6 flaky'))[0];
  assert.equal(d.status, 'failed'); assert.equal(d.attempts, MAX_ATTEMPTS); assert.equal(calls, MAX_ATTEMPTS); assert.match(d.last_error, /SES 503/);
  assert.ok((await owner.query('select sent_at from app.outbox where id = $1', [id])).rows[0].sent_at, 'finished message left open');
  const bad: Transport = { name: 'bad', async send() { const e: any = new Error('SES 400 MessageRejected'); e.permanent = true; throw e; } };
  await queue('email', null, 'U-1001', 'T6 rejected'); await runOnce(bad, 200);
  assert.equal((await deliveries('T6 rejected'))[0].status, 'failed');
  // no address on file: skipped, not retried
  const adm = (await owner.query("select id from app.users where role = 'admin' order by id limit 1")).rows[0].id;
  await owner.query('update app.users set email = null where id = $1', [adm]);
  await queue('email', null, adm, 'T6 no address'); await drain();
  assert.equal((await deliveries('T6 no address'))[0].status, 'skipped');
  // two workers at once: each delivery once
  sent.length = 0; await queue('pager', 'nurse', null, 'T6 race');
  await runOnce(logTransport, 0); // expand only
  await Promise.all([runOnce(logTransport, 200), runOnce(logTransport, 200), runOnce(logTransport, 200)]);
  const n = (await deliveries('T6 race')).length;
  assert.ok(n > 1); assert.equal(sent.length, n, 'a delivery went out twice or not at all');
});

test('SES and SNS requests are signed and shaped as AWS expects', async () => {
  const seen: any[] = [];
  const mock = http.createServer(async (req, res) => {
    let body = ''; for await (const ch of req) body += ch; seen.push({ url: req.url, headers: req.headers, body });
    if (req.url!.startsWith('/v2/email/outbound-emails')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"MessageId":"ses-1"}'); }
    if (new URLSearchParams(body).get('PhoneNumber') === '+15550000000') { res.writeHead(400); return res.end('<ErrorResponse><Error><Code>InvalidParameter</Code></Error></ErrorResponse>'); }
    res.writeHead(200); res.end('<PublishResponse><PublishResult><MessageId>sns-1</MessageId></PublishResult></PublishResponse>');
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(mock.address() as any).port}`;
  Object.assign(process.env, { SES_ENDPOINT: base, SNS_ENDPOINT: base + '/', AWS_ACCESS_KEY_ID: 'AKIDTEST', AWS_SECRET_ACCESS_KEY: 'secret', AWS_REGION: 'us-west-2' });
  try {
    const t = awsTransport('tessera@notify.example.org', 'tessera');
    assert.equal(await t.send({ channel: 'email', to: 'dana@example.org', subject: 'Role change to approve', body: 'Open Tessera.' }), 'ses-1');
    const e = JSON.parse(seen[0].body);
    assert.equal(e.FromEmailAddress, 'tessera@notify.example.org'); assert.deepEqual(e.Destination.ToAddresses, ['dana@example.org']); assert.equal(e.ConfigurationSetName, 'tessera');
    assert.match(seen[0].headers.authorization, /\/us-west-2\/ses\/aws4_request/);
    assert.equal(await t.send({ channel: 'sms', to: '+14155550100', subject: 'Critical result', body: 'Open Tessera.' }), 'sns-1');
    const f = new URLSearchParams(seen[1].body);
    assert.equal(f.get('Action'), 'Publish'); assert.equal(f.get('PhoneNumber'), '+14155550100'); assert.equal(f.get('MessageAttributes.entry.1.Value.StringValue'), 'Transactional');
    assert.match(seen[1].headers.authorization, /\/us-west-2\/sns\/aws4_request/);
    await assert.rejects(t.send({ channel: 'pager', to: '+15550000000', subject: 's', body: 'b' }), (e: any) => e.permanent === true && /InvalidParameter/.test(e.message));
  } finally { mock.close(); for (const k of ['SES_ENDPOINT', 'SNS_ENDPOINT']) delete process.env[k]; }
});

test('administrators keep staff contact details; nobody else sees or changes them', async () => {
  const nurse = (await boot('grace.rn')).users; assert.ok(nurse.every((u: any) => u.email === undefined && u.sms === undefined), 'a nurse saw contact details');
  const adm = (await boot('dana.admin')).users; const target = adm.find((u: any) => u.username === 'grace.rn');
  assert.match(target.email, /@bayview\.example\.org$/);
  const ok = await write('dana.admin', { coll: 'users', key: target.id, version: 0, body: { ...target, email: 'grace.new@example.org', sms: '+14155550142' } });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.equal((await owner.query('select email from app.users where id = $1', [target.id])).rows[0].email, 'grace.new@example.org');
  const a = (await owner.query("select detail from audit.log where action = 'user-contact' order by seq desc limit 2")).rows.map((r: any) => r.detail);
  assert.deepEqual(a.sort(), ['email set', 'sms set']);
  assert.equal((await write('dana.admin', { coll: 'users', key: target.id, version: 0, body: { ...target, sms: '415 555 0142' } })).status, 400);
  assert.equal((await write('grace.rn', { coll: 'users', key: target.id, version: 0, body: { ...target, email: 'x@example.org' } })).status, 403);
  const ob = J(await get('dana.admin', '/api/outbox'));
  assert.equal(ob.transport, 'log'); assert.ok(ob.messages.some((m: any) => m.subject === 'T6 race' && m.delivered > 1));
});

/* ---------------- SMART on FHIR consent ---------------- */
import { createHash, randomBytes } from 'node:crypto';
const CB = 'http://localhost:9750/callback';
const FHIR = `http://localhost:${env.API_PORT}/fhir/r4`;
function pkcePair() { const v = randomBytes(32).toString('base64url'); return { v, ch: createHash('sha256').update(v).digest('base64url') }; }
async function authorize(client: string, scope: string, extra: Record<string, string> = {}) {
  const k = pkcePair(); const state = randomBytes(8).toString('hex');
  const q = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: CB, scope, state, aud: FHIR, code_challenge: k.ch, code_challenge_method: 'S256', ...extra });
  const r = await app.inject({ method: 'GET', url: '/api/smart/authorize?' + q });
  return { r, k, state, id: (String(r.headers.location || '').match(/#consent-([\w-]+)$/) || [])[1] };
}
const token = (form: Record<string, string>) => app.inject({ method: 'POST', url: '/api/smart/token', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://cardiac-risk.example.org' }, payload: new URLSearchParams(form).toString() });
const codeFrom = (redirect: string) => new URL(redirect).searchParams;

test('SMART discovery document points at the authorize and token endpoints', async () => {
  const d = J(await app.inject({ method: 'GET', url: '/fhir/r4/.well-known/smart-configuration' }));
  assert.match(d.authorization_endpoint, /\/api\/smart\/authorize$/); assert.deepEqual(d.code_challenge_methods_supported, ['S256']);
  assert.ok(d.capabilities.includes('launch-standalone'));
});

test('a clinician sees the request in plain language, narrows it, and the app swaps the code for a narrowed token', async () => {
  const { r, k, state, id } = await authorize('APP-2', 'launch/patient openid user/Observation.read user/Condition.read user/Patient.rs');
  assert.equal(r.statusCode, 302); assert.ok(id, 'no consent id'); assert.ok(String(r.headers.location).startsWith(env.APP_ORIGIN + '/'));
  const req = J(await get('elena.cardio', '/api/smart/request/' + id));
  assert.equal(req.app.name, 'Cardiac risk calculator'); assert.equal(req.redirectHost, 'localhost:9750');
  assert.deepEqual(req.scopes.map((s: any) => s.scope), ['user/Observation.read', 'user/Patient.read'], 'Condition was not approved by the admin; .rs reads as .read');
  assert.match(req.scopes[0].text, /lab results and vital signs for patients you are allowed to see/);
  assert.equal((await get('marcus.billing', '/api/smart/request/' + id)).statusCode, 403, 'billing could connect a clinical app');
  const d = J(await post('elena.cardio', '/api/smart/decision', { id, approve: true, scopes: ['user/Observation.read'] }));
  const p = codeFrom(d.redirect); assert.equal(p.get('state'), state); const code = p.get('code')!;
  assert.equal((await post('elena.cardio', '/api/smart/decision', { id, approve: true })).statusCode, 404, 'decided twice');
  const t = await token({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: 'APP-2', code_verifier: k.v });
  assert.equal(t.statusCode, 200, t.body); assert.equal(t.headers['access-control-allow-origin'], '*');
  const tok = J(t); assert.equal(tok.scope, 'user/Observation.read'); assert.equal(tok.patient, undefined);
  assert.equal((await bearer(tok.access_token, '/fhir/r4/Observation?patient=P01')).statusCode, 200);
  assert.equal((await bearer(tok.access_token, '/fhir/r4/Patient/P01')).statusCode, 403, 'a left-out scope still worked');
  // the same code again: refused, and everything it gave out is revoked
  assert.equal(J(await token({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: 'APP-2', code_verifier: k.v })).error, 'invalid_grant');
  assert.equal((await bearer(tok.access_token, '/fhir/r4/Observation?patient=P01')).statusCode, 401, 'token survived a replayed code');
  const a = (await owner.query("select outcome, detail from audit.log where action in ('smart-consent', 'smart-token') order by seq desc limit 3")).rows;
  assert.ok(a.some((x: any) => /code used twice/.test(x.detail))); assert.ok(a.some((x: any) => x.outcome === 'success' && /token for/.test(x.detail)));
});

test('the token endpoint insists on PKCE, the right client and redirect, and burns the code on any failed try', async () => {
  const { k, id } = await authorize('APP-2', 'user/Observation.read');
  const code = codeFrom(J(await post('elena.cardio', '/api/smart/decision', { id, approve: true })).redirect).get('code')!;
  const wrong = await token({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: 'APP-2', code_verifier: pkcePair().v });
  assert.equal(J(wrong).error, 'invalid_grant');
  assert.equal(J(await token({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: 'APP-2', code_verifier: k.v })).error, 'invalid_grant', 'a burnt code worked');
  const x = await authorize('APP-2', 'user/Observation.read');
  const code2 = codeFrom(J(await post('elena.cardio', '/api/smart/decision', { id: x.id, approve: true })).redirect).get('code')!;
  assert.equal(J(await token({ grant_type: 'authorization_code', code: code2, redirect_uri: CB, client_id: 'APP-1', code_verifier: x.k.v })).error, 'invalid_grant', 'another client used the code');
  assert.equal(J(await token({ grant_type: 'password', username: 'x' })).error, 'unsupported_grant_type');
});

test('bad requests: unknown app or redirect never redirects; missing PKCE or no approved scope goes back with an error', async () => {
  const u = await authorize('APP-2', 'user/Observation.read', { redirect_uri: 'https://evil.example/cb' });
  assert.equal(u.r.statusCode, 400); assert.equal(u.r.headers.location, undefined, 'redirected to an unregistered address');
  assert.equal((await authorize('APP-3', 'patient/*.read', { redirect_uri: 'https://wellness.example.com/oauth/callback' })).r.statusCode, 400, 'an unapproved app got through');
  const n = await authorize('APP-2', 'user/Observation.read', { code_challenge_method: 'plain' });
  assert.equal(codeFrom(String(n.r.headers.location)).get('error'), 'invalid_request');
  const s = await authorize('APP-2', 'user/MedicationRequest.read');
  assert.equal(codeFrom(String(s.r.headers.location)).get('error'), 'invalid_scope');
  const aud = await authorize('APP-2', 'user/Observation.read', { aud: 'https://other.example/fhir' });
  assert.equal(codeFrom(String(aud.r.headers.location)).get('error'), 'invalid_request');
});

test('a patient connects their app, sees it under Connected apps, and disconnects it', async () => {
  const pt = SEED.users.find((x: any) => x.role === 'patient');
  const { k, id } = await authorize('APP-1', 'patient/*.read launch/patient');
  assert.equal((await get('grace.rn', '/api/smart/request/' + id)).statusCode, 403, 'a nurse connected a patient app');
  const req = J(await get(pt.username, '/api/smart/request/' + id)); assert.equal(req.patientContext, true); assert.match(req.scopes[0].text, /^Read your whole health record/);
  const code = codeFrom(J(await post(pt.username, '/api/smart/decision', { id, approve: true })).redirect).get('code')!;
  const tok = J(await token({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: 'APP-1', code_verifier: k.v }));
  assert.equal(tok.patient, pt.patientId);
  assert.equal((await bearer(tok.access_token, `/fhir/r4/Patient/${pt.patientId}`)).statusCode, 200);
  const g = J(await get(pt.username, '/api/smart/grants')).grants; const mine = g.find((x: any) => x.app === 'Bayview Patient App' && !x.revokedAt);
  assert.ok(mine && mine.lastUsed);
  assert.equal((await post('elena.cardio', `/api/smart/grants/${mine.id}/revoke`, {})).statusCode, 404, 'someone else revoked my connection');
  assert.equal((await post(pt.username, `/api/smart/grants/${mine.id}/revoke`, {})).statusCode, 200);
  assert.equal((await bearer(tok.access_token, `/fhir/r4/Patient/${pt.patientId}`)).statusCode, 401, 'token survived disconnecting');
  // declining sends the app access_denied and creates no grant
  const d = await authorize('APP-1', 'patient/*.read');
  const back = codeFrom(J(await post(pt.username, '/api/smart/decision', { id: d.id, approve: false })).redirect);
  assert.equal(back.get('error'), 'access_denied'); assert.equal(back.get('code'), null);
});

/* ---------------- FHIR bulk export ---------------- */
const kick = (h: Record<string, string>, url = '/fhir/r4/Patient/$export') => app.inject({ method: 'GET', url, headers: { prefer: 'respond-async', accept: 'application/fhir+json', ...h } });
async function poll(h: Record<string, string>, loc: string) {
  const path = new URL(loc).pathname;
  for (let i = 0; i < 100; i++) { const r = await app.inject({ method: 'GET', url: path, headers: h }); if (r.statusCode !== 202) return r; await new Promise((x) => setTimeout(x, 50)); }
  throw new Error('export never finished');
}
const ndjson = (body: string) => body.trim().split('\n').map((l) => JSON.parse(l));

test('bulk export: async kick-off, manifest, NDJSON files limited to what the caller can read, one audit row per patient', async () => {
  const ck = { cookie: await as('elena.cardio') };
  assert.equal((await app.inject({ method: 'GET', url: '/fhir/r4/Patient/$export', headers: ck })).statusCode, 400, 'ran without Prefer: respond-async');
  assert.equal((await kick(ck, '/fhir/r4/Patient/$export?_since=not-a-date')).statusCode, 400);
  assert.equal((await kick(ck, '/fhir/r4/Patient/$export?_type=Claim')).statusCode, 400);
  const before = await audits('fhir-export');
  const k = await kick(ck, '/fhir/r4/Patient/$export?_type=Patient,Condition,Observation');
  assert.equal(k.statusCode, 202, k.body); const loc = String(k.headers['content-location']); assert.match(loc, /\/fhir\/r4\/\$export-status\/[\w-]{32}$/);
  assert.equal((await kick(ck)).statusCode, 429, 'a second export ran alongside the first');
  const m = await poll(ck, loc); assert.equal(m.statusCode, 200, m.body);
  const man = J(m); assert.equal(man.requiresAccessToken, true); assert.ok(man.transactionTime);
  assert.deepEqual([...new Set(man.output.map((o: any) => o.type))].sort(), ['Condition', 'Observation', 'Patient']);
  const pf = man.output.find((o: any) => o.type === 'Patient');
  const f = await app.inject({ method: 'GET', url: new URL(pf.url).pathname, headers: ck });
  assert.equal(f.statusCode, 200); assert.match(String(f.headers['content-type']), /fhir\+ndjson/);
  const pts = ndjson(f.body); assert.equal(pts.length, pf.count);
  // exactly the patients elena could open one at a time
  const visible = J(await get('elena.cardio', '/api/patients')).patients.map((p: any) => p.id).sort();
  assert.deepEqual(pts.map((p: any) => p.id).sort(), visible);
  assert.equal(await audits('fhir-export') - before, visible.length, 'one disclosure row per patient');
  // someone else cannot see the job or its files; the files are encrypted at rest
  assert.equal((await app.inject({ method: 'GET', url: new URL(loc).pathname, headers: { cookie: await as('samuel.gmed') } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: new URL(pf.url).pathname, headers: { cookie: await as('samuel.gmed') } })).statusCode, 404);
  const raw = (await owner.query('select body_enc from app.export_files limit 1')).rows[0].body_enc.toString('latin1');
  assert.ok(!raw.includes('resourceType'), 'export file stored in plaintext');
  // delete: files and key gone
  assert.equal((await app.inject({ method: 'DELETE', url: new URL(loc).pathname, headers: ck })).statusCode, 202);
  assert.equal((await app.inject({ method: 'GET', url: new URL(pf.url).pathname, headers: ck })).statusCode, 404);
  assert.equal((await owner.query("select count(*)::int as n from app.export_jobs where key_wrapped is not null and status <> 'in-progress'")).rows[0].n, 0);
});

test('bulk export through an app token honours its scopes; a patient exports only their own record; old exports expire', async () => {
  const pt = SEED.users.find((x: any) => x.role === 'patient');
  const t = J(await post(pt.username, '/api/fhir/authorize', { app: 'APP-1' })).access_token;
  const h = { authorization: `Bearer ${t}` };
  const k = await kick(h, '/fhir/r4/$export'); assert.equal(k.statusCode, 202, k.body);
  const man = J(await poll(h, String(k.headers['content-location'])));
  for (const o of man.output) {
    const rows = ndjson((await app.inject({ method: 'GET', url: new URL(o.url).pathname, headers: h })).body);
    assert.ok(rows.every((x: any) => (x.resourceType === 'Patient' ? x.id : (x.subject || x.patient).reference.split('/')[1]) === pt.patientId), `${o.type} carries another patient`);
  }
  // APP-2 tokens hold Observation and Patient only
  const x = await authorize('APP-2', 'user/Observation.read');
  const code = codeFrom(J(await post('samuel.gmed', '/api/smart/decision', { id: x.id, approve: true })).redirect).get('code')!;
  const at = J(await token({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: 'APP-2', code_verifier: x.k.v })).access_token;
  assert.equal((await kick({ authorization: `Bearer ${at}` }, '/fhir/r4/Patient/$export?_type=Condition')).statusCode, 403);
  const k2 = await kick({ authorization: `Bearer ${at}` });
  const m2 = J(await poll({ authorization: `Bearer ${at}` }, String(k2.headers['content-location'])));
  assert.deepEqual([...new Set(m2.output.map((o: any) => o.type))], ['Observation']);
  // 24 hours later the files are gone
  await owner.query("update app.export_jobs set completed_at = now() - interval '25 hours' where status = 'complete'");
  assert.equal((await poll({ authorization: `Bearer ${at}` }, String(k2.headers['content-location']))).statusCode, 404);
  assert.equal((await owner.query('select count(*)::int as n from app.export_files')).rows[0].n, 0);
});
