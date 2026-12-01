/* Phase 8: SMS replies R (reschedule) and X (cancel), _since exports that carry only changed resources,
   and key rotation not counting as a change. Driven through the API in-process. Reseeds before and after. */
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

const pollExport = async (k: any, ck: any) => { let m: any; for (let i = 0; i < 100; i++) { m = await app.inject({ method: 'GET', url: new URL(String(k.headers['content-location'])).pathname, headers: ck }); if (m.statusCode !== 202) break; await new Promise((r) => setTimeout(r, 50)); } return m; };
const ndjson = async (m: any, ck: any) => { const all: any[] = []; for (const o of J(m).output) all.push(...(await app.inject({ method: 'GET', url: new URL(o.url).pathname, headers: ck })).body.trim().split('\n').filter(Boolean).map((l: string) => JSON.parse(l))); return all; };
const subj = (x: any) => String((x.subject || x.patient || {}).reference || '').replace('Patient/', '') || x.id;

/* ---------------- _since: only what changed ---------------- */
test('_since exports carry only the resources that changed, and a key rotation is not a change', async () => {
  const ck = { cookie: await as('elena.cardio') };
  const b = await boot('elena.cardio');
  const A = b.patients[0].id;
  const B = b.patients.find((p: any) => p.id !== A && (p.problems || []).length)?.id;
  assert.ok(B, 'no second patient with problems');
  const C = b.patients.find((p: any) => p.id !== A && p.id !== B)?.id;
  await new Promise((r) => setTimeout(r, 20));
  const since = (await owner.query('select now() as n')).rows[0].n.toISOString();
  await new Promise((r) => setTimeout(r, 20));
  const w = await write('elena.cardio', { coll: 'vitalsLog', key: A, patient: A, version: (b.versions || {})[`vitalsLog|${A}`] || 0, body: [{ at: new Date().toISOString(), hr: 72, bp: '118/76' }] });
  assert.ok(w.ok, JSON.stringify(w));   // a new vitals entry for A
  await owner.query('update app.patients set bed = $2 where id = $1', [B, 'T8-1']);                                        // a chart change for B
  const touched = async (id: string) => (await owner.query('select updated_at from app.patients where id = $1', [id])).rows[0].updated_at;
  const t0 = await touched(C); await owner.query('update app.patients set dek_wrapped = dek_wrapped where id = $1', [C]);  // what rotate-kek does
  assert.equal(+(await touched(C)), +t0, 're-wrapping the data key marked the patient changed');

  const before = await audits('fhir-export');
  const k = await app.inject({ method: 'GET', url: `/fhir/r4/Patient/$export?_type=Patient,Observation,Condition&_since=${encodeURIComponent(since)}`, headers: { ...ck, prefer: 'respond-async' } });
  assert.equal(k.statusCode, 202, k.body);
  const rows = await ndjson(await pollExport(k, ck), ck);
  assert.deepEqual([...new Set(rows.map(subj))].sort(), [A, B].sort(), 'only the two changed patients');
  const ofA = rows.filter((x) => subj(x) === A), ofB = rows.filter((x) => subj(x) === B);
  assert.ok(ofA.length && ofA.every((x) => x.resourceType === 'Observation' && /-log\d+$/.test(x.id)), 'A: only the vitals log, not the chart');
  assert.ok(ofB.some((x) => x.resourceType === 'Patient') && ofB.some((x) => x.resourceType === 'Condition'), 'B: the chart');
  assert.ok(!ofB.some((x) => /-log\d+$/.test(x.id)), 'B: its unchanged vitals log was included');
  assert.equal(await audits('fhir-export') - before, 2, 'one disclosure row per patient exported, none for the rest');

  // without _since, everything as before
  const full = await app.inject({ method: 'GET', url: '/fhir/r4/Patient/$export?_type=Condition', headers: { ...ck, prefer: 'respond-async' } });
  const all = await ndjson(await pollExport(full, ck), ck);
  assert.ok(new Set(all.map(subj)).size > 2);
});

/* ---------------- SMS replies R and X ---------------- */
const TOPIC = 'arn:aws:sns:us-west-2:111122223333:tessera-sms-inbound';
const dir = mkdtempSync(join(tmpdir(), 'tessera-sns-'));
execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/k.pem -out ${dir}/c.pem -days 2 -subj "/CN=sns.amazonaws.com"`, { stdio: 'ignore' });
const KEY = readFileSync(join(dir, 'k.pem'), 'utf8'), CERT = readFileSync(join(dir, 'c.pem'), 'utf8');
const CERT_URL = 'https://sns.us-west-2.amazonaws.com/SimpleNotificationService-test.pem';
function snsMessage(sms: any) {
  const m: any = { Type: 'Notification', MessageId: randomBytes(8).toString('hex'), TopicArn: TOPIC, Message: JSON.stringify(sms), Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: CERT_URL };
  m.Signature = createSign('RSA-SHA256').update(stringToSign(m)).sign(KEY, 'base64');
  return m;
}
const reply = async (from: string, text: string) => { const r = await app.inject({ method: 'POST', url: '/api/sms/inbound', headers: { 'content-type': 'text/plain; charset=UTF-8' }, payload: JSON.stringify(snsMessage({ originationNumber: from, messageBody: text })) }); assert.equal(r.statusCode, 200); };
const state = async () => (await owner.query("select kind from app.appt_replies where appt_key = 'K-T8' and patient_id = 'P03'")).rows.map((r: any) => r.kind);
const appt = async () => (await boot('sofia.frontdesk')).records.appts.find((a: any) => a._k === 'K-T8');

test('R and X ask the front desk to reschedule or cancel; the patient gets an acknowledgement; the latest reply wins', async () => {
  env.SMS_INBOUND_TOPIC_ARN = TOPIC; setCertFetcher(async () => CERT);
  const p = SEED.patients.find((x: any) => x.id === 'P03'); const from = e164(p.phone)!;
  const wr = await write('sofia.frontdesk', { coll: 'appts', key: 'K-T8', patient: 'P03', version: 0, body: { _k: 'K-T8', patient: 'P03', time: '16:15', reason: 'Follow-up visit', provider: 'U-2002', status: 'Scheduled' } }); assert.ok(wr.ok, JSON.stringify(wr));
  sent.length = 0; for (let i = 0; i < 5; i++) await runOnce(logTransport, 200);
  const reminder = sent.find((m) => m.to === from && m.subject === 'Appointment reminder');
  assert.ok(reminder && /R to reschedule or X to cancel/.test(reminder.body), 'the reminder does not offer R and X');

  // R: a request, not a change; the front desk is paged and the patient told
  sent.length = 0; await reply(from, 'r');
  assert.deepEqual(await state(), ['reschedule']);
  let a = await appt(); assert.equal(a.status, 'Scheduled', 'a text changed the appointment itself'); assert.equal(a.smsRequest.kind, 'reschedule'); assert.ok(!a.smsConfirmedAt);
  for (let i = 0; i < 5; i++) await runOnce(logTransport, 200);
  assert.ok(sent.some((m) => m.channel === 'pager' && m.subject === 'Reschedule request' && !m.body.includes(String(p.name))), 'the front desk was not paged (or the page named the patient)');
  assert.ok(sent.some((m) => m.channel === 'sms' && m.to === from && /request to reschedule/.test(m.body)), 'no acknowledgement to the patient');

  // C after the acknowledgement still reaches the same appointment, and replaces the request
  await reply(from, 'C');
  assert.deepEqual(await state(), ['confirm']);
  a = await appt(); assert.ok(a.smsConfirmedAt); assert.ok(!a.smsRequest);

  // X
  sent.length = 0; await reply(from, 'cancel');
  assert.deepEqual(await state(), ['cancel']);
  a = await appt(); assert.equal(a.smsRequest.kind, 'cancel'); assert.equal(a.status, 'Scheduled');
  for (let i = 0; i < 5; i++) await runOnce(logTransport, 200);
  assert.ok(sent.some((m) => m.channel === 'pager' && m.subject === 'Cancellation request'));

  // anything else changes nothing
  await reply(from, 'maybe next week');
  assert.deepEqual(await state(), ['cancel']);
  assert.equal((await owner.query('select understood from app.inbound_sms order by received_at desc limit 1')).rows[0].understood, 'unknown');

  // the reply table is written only through the delivery worker's function
  await assert.rejects(appPool.query("insert into app.appt_replies (patient_id, appt_key, kind) values ('P03', 'K-T8', 'cancel')"));
  assert.equal((await appPool.query("select app.reply_appointment($1, 'K-T8', 'confirm') as ok", [p.token || 'x'])).rows[0].ok, false, 'callable outside the delivery worker');
  const log = (await owner.query("select string_agg(detail, ' ') as t from audit.log where action = 'sms-reply'")).rows[0].t;
  assert.match(log, /asked by text to reschedule/); assert.match(log, /asked by text to cancel/);
  assert.ok(!log.includes(from), 'a phone number reached the audit log');
});
