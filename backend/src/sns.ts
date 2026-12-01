/* Phase 7: checking that a message really comes from Amazon SNS before acting on it. SNS signs every
   message with a certificate it serves from sns.<region>.amazonaws.com; the signature covers the
   message's fields in a fixed order. Anything else (a forged reply posted straight to the API) is refused. */
import { createVerify, X509Certificate } from 'node:crypto';

const certs = new Map<string, Promise<string>>();
export const certUrlOk = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' && /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(x.hostname) && x.pathname.endsWith('.pem'); } catch { return false; } };
let fetchCert = async (url: string) => { const r = await fetch(url, { signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(`certificate ${r.status}`); return r.text(); };
export const setCertFetcher = (f: (url: string) => Promise<string>) => { fetchCert = f; certs.clear(); }; // tests

const FIELDS: Record<string, string[]> = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
  UnsubscribeConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
};
export function stringToSign(m: any) {
  return (FIELDS[m.Type] || []).filter((k) => m[k] !== undefined && m[k] !== null).map((k) => `${k}\n${m[k]}\n`).join('');
}
/* Throws unless the message is signed by SNS, is for the expected topic and is less than an hour old */
export async function verifySns(m: any, topicArn: string) {
  if (!m || typeof m !== 'object' || !FIELDS[m.Type]) throw new Error('not an SNS message');
  if (!topicArn || m.TopicArn !== topicArn) throw new Error('unexpected topic');
  if (!certUrlOk(String(m.SigningCertURL || ''))) throw new Error('certificate not from SNS');
  const age = Date.now() - Date.parse(m.Timestamp); if (!(age < 3600e3 && age > -300e3)) throw new Error('stale message');
  const alg = m.SignatureVersion === '2' ? 'RSA-SHA256' : m.SignatureVersion === '1' ? 'RSA-SHA1' : null; if (!alg) throw new Error('unknown signature version');
  const url = String(m.SigningCertURL);
  if (!certs.has(url)) certs.set(url, fetchCert(url).catch((e) => { certs.delete(url); throw e; }));
  const pem = await certs.get(url)!;
  const cert = new X509Certificate(pem);
  if (!/sns\.amazonaws\.com/.test(cert.subject) || new Date(cert.validTo) < new Date()) throw new Error('certificate not valid for SNS');
  const ok = createVerify(alg).update(stringToSign(m), 'utf8').verify(cert.publicKey, String(m.Signature || ''), 'base64');
  if (!ok) throw new Error('signature invalid');
}
