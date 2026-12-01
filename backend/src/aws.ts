/* Phase 5b: the few AWS calls Tessera makes, with no SDK: Signature Version 4 on Node's crypto, and
   credentials from the ECS task role (or environment variables when run by hand).
   - KMS Decrypt: unwraps the master key once at startup (the key itself is stored only as KMS
     ciphertext; every unwrap is logged by CloudTrail and limited by the key policy to the task role).
   - KMS Sign / GetPublicKey: signs the audit checkpoints (Phase 6).
   - S3 PutObject / ListObjectsV2 / GetObject: the write-once audit checkpoints, in a bucket with Object
     Lock in compliance mode.
   Must not import env.ts (env.ts uses this to unwrap the master key). */
import { createHash, createHmac } from 'node:crypto';

export interface Creds { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expires?: number; }
const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/* Signs a request (SigV4). Returns the headers to send. `amzDate` is YYYYMMDDTHHMMSSZ. */
export function sign(o: { method: string; url: string; headers: Record<string, string>; body?: string | Buffer; region: string; service: string; creds: Creds; amzDate?: string; unsignedPayload?: boolean }) {
  const u = new URL(o.url);
  const amzDate = o.amzDate || new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = o.unsignedPayload ? 'UNSIGNED-PAYLOAD' : sha256(o.body || '');
  const headers: Record<string, string> = { ...o.headers, host: u.host, 'x-amz-date': amzDate };
  if (o.service === 's3') headers['x-amz-content-sha256'] = payloadHash;
  if (o.creds.sessionToken) headers['x-amz-security-token'] = o.creds.sessionToken;
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower: Record<string, string> = {}; for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const canonicalQuery = [...u.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const path = o.service === 's3' ? u.pathname.split('/').map((p) => enc(decodeURIComponent(p))).join('/') : (u.pathname || '/');
  const canonical = [o.method, path || '/', canonicalQuery, names.map((n) => `${n}:${lower[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + o.creds.secretAccessKey, day), o.region), o.service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${o.creds.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

/* Credentials: ECS task role (container credentials endpoint), else environment variables. Cached until
   five minutes before they expire. */
let cached: Creds | null = null;
export async function credentials(): Promise<Creds> {
  if (cached && (!cached.expires || cached.expires - Date.now() > 300000)) return cached;
  const rel = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI, full = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  if (rel || full) {
    const headers: Record<string, string> = {}; if (process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN) headers.authorization = process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const r = await fetch(full || `http://169.254.170.2${rel}`, { headers }); if (!r.ok) throw new Error(`container credentials: ${r.status}`);
    const j: any = await r.json();
    return (cached = { accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey, sessionToken: j.Token, expires: Date.parse(j.Expiration) });
  }
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) return (cached = { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN });
  throw new Error('no AWS credentials (task role or AWS_ACCESS_KEY_ID)');
}

const region = () => process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-west-2';

async function kms(target: string, payload: any) {
  const url = process.env.KMS_ENDPOINT || `https://kms.${region()}.amazonaws.com/`;
  const body = JSON.stringify(payload);
  const headers = sign({ method: 'POST', url, headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `TrentService.${target}` }, body, region: region(), service: 'kms', creds: await credentials() });
  const r = await fetch(url, { method: 'POST', headers, body });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`KMS ${target} failed: ${r.status} ${j.__type || ''}`.trim());
  return j;
}

/* KMS Decrypt of a base64 ciphertext blob; returns the plaintext bytes. */
export async function kmsDecrypt(ciphertextB64: string, keyId?: string): Promise<Buffer> {
  const j = await kms('Decrypt', { CiphertextBlob: ciphertextB64, ...(keyId ? { KeyId: keyId } : {}), EncryptionContext: { app: 'tessera', purpose: 'master-key' } });
  return Buffer.from(j.Plaintext, 'base64');
}

/* Phase 6: audit checkpoints are signed by an asymmetric KMS key (ECC P-256). The private half never
   leaves KMS; anyone holding the public key can verify a checkpoint, with no secret at all. */
export async function kmsSign(keyId: string, message: Buffer): Promise<{ signature: string; keyId: string }> {
  const j = await kms('Sign', { KeyId: keyId, Message: message.toString('base64'), MessageType: 'RAW', SigningAlgorithm: 'ECDSA_SHA_256' });
  return { signature: j.Signature, keyId: j.KeyId };
}
export async function kmsPublicKey(keyId: string): Promise<{ der: Buffer; keyId: string }> {
  const j = await kms('GetPublicKey', { KeyId: keyId });
  if (j.KeySpec && j.KeySpec !== 'ECC_NIST_P256') throw new Error(`audit signing key must be ECC_NIST_P256, not ${j.KeySpec}`);
  return { der: Buffer.from(j.PublicKey, 'base64'), keyId: j.KeyId };
}

/* S3 for the write-once audit checkpoints */
export async function s3(method: 'PUT' | 'GET', bucket: string, key: string, q: Record<string, string> = {}, body?: string, extra: Record<string, string> = {}) {
  const base = process.env.S3_ENDPOINT ? `${process.env.S3_ENDPOINT.replace(/\/$/, '')}/${bucket}` : `https://${bucket}.s3.${region()}.amazonaws.com`;
  const u = new URL(`${base}/${key.split('/').map(encodeURIComponent).join('/')}`); for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  const headers = sign({ method, url: u.toString(), headers: extra, body: body || '', region: region(), service: 's3', creds: await credentials() });
  const r = await fetch(u, { method, headers, body });
  const text = await r.text();
  if (!r.ok) { const e: any = new Error(`S3 ${method} ${key}: ${r.status} ${(text.match(/<Code>([^<]+)/) || [])[1] || ''}`.trim()); e.status = r.status; e.code = (text.match(/<Code>([^<]+)/) || [])[1]; throw e; }
  return text;
}
