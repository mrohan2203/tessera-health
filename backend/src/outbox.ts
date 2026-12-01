/* Phase 6: the outbox delivery worker. Messages are queued in app.outbox in the same transaction as the
   event that caused them (a critical result, a bed request ...). This worker sends them:
     1. expand: a message to a role becomes one delivery per active person in that role
     2. send:   due deliveries are claimed with FOR UPDATE SKIP LOCKED (several API instances can run the
                worker; each delivery goes out once), the address is looked up at send time, the
                provider is called, and the outcome is recorded with an audit row
     3. retry:  failures back off (1, 2, 4 ... 60 minutes) and give up after MAX_ATTEMPTS
   Email goes through Amazon SES, pager and SMS through Amazon SNS (both HIPAA-eligible; a BAA with AWS
   covers them). Development uses a log transport that sends nothing. Addresses never reach a log, the
   audit row or the database outside app.users / the encrypted patient record. */
import { withAudit, type Actor } from './db.ts';
import { kms, decText, blindIndex } from './crypto.ts';
import { sign, credentials } from './aws.ts';
import { metrics, logLine } from './observe.ts';

export const MAX_ATTEMPTS = 6;
const SYSTEM: Actor = { id: 'system:outbox', role: 'system-messaging' };
export interface Msg { channel: 'pager' | 'email' | 'sms'; to: string; subject: string; body: string; }
export interface Transport { name: string; send(m: Msg): Promise<string>; }   // resolves to the provider's message id

/* ---------- transports ---------- */
export const sent: Msg[] = [];   // the log transport's record, for tests
export const logTransport: Transport = {
  name: 'log',
  async send(m) { sent.push(m); logLine({ msg: 'outbox (log transport, nothing sent)', channel: m.channel, to: mask(m.to) }); return 'log-' + sent.length; },
};
const region = () => process.env.AWS_REGION || 'us-west-2';
async function signedFetch(url: string, service: string, body: string, contentType: string, extra: Record<string, string> = {}) {
  const headers = sign({ method: 'POST', url, headers: { 'content-type': contentType, ...extra }, body, region: region(), service, creds: await credentials() });
  const r = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
  return { r, text: await r.text() };
}
export function awsTransport(from: string, configurationSet = ''): Transport {
  return {
    name: 'aws',
    async send(m) {
      if (m.channel === 'email') {   // SES v2 SendEmail
        const url = `${process.env.SES_ENDPOINT || `https://email.${region()}.amazonaws.com`}/v2/email/outbound-emails`;
        const { r, text } = await signedFetch(url, 'ses', JSON.stringify({ FromEmailAddress: from, Destination: { ToAddresses: [m.to] },
          Content: { Simple: { Subject: { Data: m.subject, Charset: 'UTF-8' }, Body: { Text: { Data: m.body + '\n\nThis is an automated message from Tessera. Do not reply.', Charset: 'UTF-8' } } } },
          ...(configurationSet ? { ConfigurationSetName: configurationSet } : {}) }), 'application/json');
        if (!r.ok) throw providerError('SES', r.status, (text.match(/"(?:__type|code|Code)"\s*:\s*"([^"]+)/) || [])[1]);
        return JSON.parse(text).MessageId;
      }
      // SNS Publish to a phone number, as a transactional SMS (pager messages go the same way)
      const url = process.env.SNS_ENDPOINT || `https://sns.${region()}.amazonaws.com/`;
      const form = new URLSearchParams({ Action: 'Publish', Version: '2010-03-31', PhoneNumber: m.to, Message: `${m.subject}: ${m.body}`.slice(0, 600),
        'MessageAttributes.entry.1.Name': 'AWS.SNS.SMS.SMSType', 'MessageAttributes.entry.1.Value.DataType': 'String', 'MessageAttributes.entry.1.Value.StringValue': 'Transactional' });
      const { r, text } = await signedFetch(url, 'sns', form.toString(), 'application/x-www-form-urlencoded; charset=utf-8');
      if (!r.ok) throw providerError('SNS', r.status, (text.match(/<Code>([^<]+)/) || [])[1]);
      return (text.match(/<MessageId>([^<]+)/) || [])[1] || '';
    },
  };
}
function providerError(p: string, status: number, code?: string) {
  const e: any = new Error(`${p} ${status} ${code || ''}`.trim());
  e.permanent = status >= 400 && status < 500 && status !== 429 && !/Throttl/i.test(code || ''); // a bad address will not get better
  return e;
}
const mask = (a: string) => (a.includes('@') ? a.replace(/^(.).*(@.*)$/, '$1…$2') : a.replace(/.(?=.{2})/g, '•'));
/* Patient numbers are stored as typed; SMS needs E.164. US numbers only, others are skipped. */
export function e164(phone: string | null | undefined) {
  const d = String(phone || '').replace(/[^\d+]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(d)) return d;
  const n = d.replace(/\D/g, '');
  return n.length === 10 ? '+1' + n : n.length === 11 && n[0] === '1' ? '+' + n : null;
}

/* ---------- the worker ---------- */
async function expand(c: any) {
  const msgs = (await c.query('select * from app.outbox where expanded_at is null order by id limit 50 for update skip locked')).rows;
  for (const m of msgs) {
    let to: string[] = [];
    if (m.to_user) to = [m.to_user];
    else if (String(m.to_role).startsWith('patient:')) to = [m.to_role];
    else if (m.to_role) to = (await c.query("select id from app.users where role = $1 and status = 'active' order by id", [m.to_role])).rows.map((r: any) => r.id);
    for (const r of to) await c.query('insert into app.deliveries (outbox_id, recipient) values ($1,$2) on conflict do nothing', [m.id, r]);
    await c.query('update app.outbox set expanded_at = now(), sent_at = case when $2 then now() else null end where id = $1', [m.id, to.length === 0]);
  }
  return msgs.length;
}

/* The address for one delivery, or null when there is none on file. */
async function address(c: any, channel: string, recipient: string): Promise<{ to: string | null; token?: string }> {
  if (recipient.startsWith('patient:')) {
    const token = recipient.slice(8);
    if (channel !== 'sms') return { to: null, token };
    const row = (await c.query('select * from app.message_contact($1)', [token])).rows[0];
    if (!row || !row.phone_enc) return { to: null, token };
    return { to: e164(decText(kms.unwrap(row.dek_wrapped), row.phone_enc)), token };
  }
  const u = (await c.query("select email, sms, status from app.users where id = $1", [recipient])).rows[0];
  if (!u || u.status !== 'active') return { to: null };
  return { to: channel === 'email' ? u.email : u.sms };
}

export async function runOnce(transport: Transport, limit = 25) {
  const stats = { expanded: 0, sent: 0, failed: 0, retry: 0, skipped: 0 };
  await withAudit(SYSTEM, 'worker', async (c) => { stats.expanded = await expand(c); });
  // Claim due deliveries and send them inside the transaction that holds their row locks: another
  // instance skips them, and the outcome commits together with its audit rows.
  await withAudit(SYSTEM, 'worker', async (c, audit) => {
    const due = (await c.query(`select d.*, o.channel, o.subject, o.body from app.deliveries d join app.outbox o on o.id = d.outbox_id
      where d.status = 'pending' and d.next_attempt_at <= now() order by d.id limit $1 for update of d skip locked`, [limit])).rows;
    for (const d of due) {
      const a = await address(c, d.channel, d.recipient);
      const base = { resource: `outbox:${d.outbox_id}`, patient_token: a.token || '', purpose: a.token ? 'Treatment' : 'Operations' };
      if (!a.to) {
        await c.query("update app.deliveries set status = 'skipped', last_error = 'no address on file' where id = $1", [d.id]);
        audit({ action: 'message-send', ...base, outcome: 'skipped', detail: `${d.channel}: no address on file` }); stats.skipped++; metrics.inc('outbox_deliveries_total', { channel: d.channel, status: 'skipped' }); continue;
      }
      try {
        const ref = await transport.send({ channel: d.channel, to: a.to, subject: d.subject, body: d.body });
        // SMS keeps a keyed hash of the number (never the number), so a reply can be matched to it
        await c.query("update app.deliveries set status = 'sent', attempts = attempts + 1, sent_at = now(), provider_ref = $2, last_error = null, addr_idx = $3 where id = $1", [d.id, String(ref || '').slice(0, 200), d.channel === 'email' ? null : blindIndex(a.to)]);
        audit({ action: 'message-send', ...base, detail: `${d.channel} via ${transport.name}` }); stats.sent++; metrics.inc('outbox_deliveries_total', { channel: d.channel, status: 'sent' });
      } catch (e: any) {
        const attempts = d.attempts + 1, last = e.permanent || attempts >= MAX_ATTEMPTS;
        const err = String(e.message || 'error').replace(/[^\w .:-]/g, '').slice(0, 120);
        await c.query(`update app.deliveries set attempts = $2, last_error = $3, status = $4, next_attempt_at = now() + make_interval(mins => $5) where id = $1`,
          [d.id, attempts, err, last ? 'failed' : 'pending', Math.min(60, 2 ** (attempts - 1))]);
        audit({ action: 'message-send', ...base, outcome: last ? 'failed' : 'retry', detail: `${d.channel} via ${transport.name}: ${err} (attempt ${attempts})` });
        if (last) stats.failed++; else stats.retry++;
        metrics.inc('outbox_deliveries_total', { channel: d.channel, status: last ? 'failed' : 'retry' });
        if (last) logLine({ msg: 'outbox delivery failed', channel: d.channel, outbox: d.outbox_id, error: err });
      }
    }
    // a message is done when none of its deliveries is pending
    if (due.length) await c.query(`update app.outbox o set sent_at = now() where o.id = any($1::bigint[]) and o.sent_at is null
      and not exists (select 1 from app.deliveries d where d.outbox_id = o.id and d.status = 'pending')`, [[...new Set(due.map((d: any) => d.outbox_id))]]);
  });
  return stats;
}

/* Runs every 20 seconds in each API instance (row locks keep them from sending twice). */
export function startWorker(transport: Transport, everyMs = 20000) {
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try { const s = await runOnce(transport); if (s.sent || s.failed || s.retry || s.skipped) logLine({ msg: 'outbox', ...s }); }
    catch (e) { logLine({ msg: 'outbox worker error', error: (e as Error).message }); }
    finally { busy = false; }
  };
  const t = setInterval(tick, everyMs); t.unref(); setTimeout(tick, 2000).unref();
  return () => clearInterval(t);
}
