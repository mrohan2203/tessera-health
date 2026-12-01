/* Phase 5: write-once audit checkpoints. The hash chain in the database proves no single row was
   edited, but someone with schema rights could rebuild the whole chain. So every few minutes the head
   of the chain (last row number and hash, row count) is signed with a key the database never holds
   and written where it cannot be changed: a write-once directory locally (files created exclusively,
   then made read-only), an S3 bucket with Object Lock in compliance mode in production. Each checkpoint
   also signs the previous one, so a deleted checkpoint is noticed. Verification compares the live
   chain against every checkpoint. */
import { createHmac, timingSafeEqual, verify as ecVerify, createPublicKey } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export interface Checkpoint { seq: number; hash: string; count: number; at: string; prev: string; sig: string; alg?: string; kid?: string; }
export interface WormStore { put(name: string, body: string): Promise<void>; list(): Promise<string[]>; get(name: string): Promise<string>; }

export class LocalWorm implements WormStore {
  dir: string;
  constructor(dir: string) { this.dir = dir; mkdirSync(dir, { recursive: true }); }
  async put(name: string, body: string) { const f = join(this.dir, name); writeFileSync(f, body, { flag: 'wx', mode: 0o444 }); chmodSync(f, 0o444); } // 'wx': never overwrites
  async list() { return readdirSync(this.dir).filter((f) => /^checkpoint-\d{12}\.json$/.test(f)).sort(); }
  async get(name: string) { return readFileSync(join(this.dir, name), 'utf8'); }
}
/* Production: an S3 bucket created with Object Lock. Each checkpoint is written in compliance mode with a
   retain-until date six years out: nobody, including the account root, can delete or change it before
   then. If-None-Match stops a second object being written under the same name, and Content-MD5 is
   required by S3 for locked writes. */
import { createHash } from 'node:crypto';
import { s3, kmsSign, kmsPublicKey } from './aws.ts';
export class S3Worm implements WormStore {
  bucket: string; days: number;
  constructor(bucket: string, days = 2190) { this.bucket = bucket; this.days = days; }
  async put(name: string, body: string) {
    const until = new Date(Date.now() + this.days * 864e5).toISOString().replace(/\.\d{3}Z$/, 'Z');
    try {
      await s3('PUT', this.bucket, name, {}, body, { 'content-type': 'application/json', 'content-md5': createHash('md5').update(body).digest('base64'), 'if-none-match': '*', 'x-amz-object-lock-mode': 'COMPLIANCE', 'x-amz-object-lock-retain-until-date': until });
    } catch (e: any) { if (e.status === 412) { const x: any = new Error(`EEXIST: ${name} already written`); x.code = 'EEXIST'; throw x; } throw e; }
  }
  async list() {
    const out: string[] = []; let token = '';
    do {
      const xml = await s3('GET', this.bucket, '', { 'list-type': '2', prefix: 'checkpoint-', ...(token ? { 'continuation-token': token } : {}) });
      for (const m of xml.matchAll(/<Key>(checkpoint-\d{12}\.json)<\/Key>/g)) out.push(m[1]);
      token = (xml.match(/<NextContinuationToken>([^<]+)/) || [])[1] || '';
    } while (token);
    return out.sort();
  }
  async get(name: string) { return s3('GET', this.bucket, name); }
}

/* Signers. HS256: an HMAC key (development, and checkpoints written before Phase 6). ES256-KMS: an
   asymmetric AWS KMS key (production, Phase 6): the API can ask KMS to sign but never sees the private
   key, and verification needs only the public key, so an auditor can check checkpoints with no secret
   and without the power to forge one. */
export interface Signer { alg: string; kid?: string; retired?: boolean; arn?: () => Promise<string>; sign(m: Buffer): Promise<string>; verify(m: Buffer, sig: string): Promise<boolean>; }
export function hmacSigner(key: Buffer): Signer {
  const mac = (m: Buffer) => createHmac('sha256', key).update(m).digest('hex');
  return { alg: 'HS256', sign: async (m) => mac(m), verify: async (m, sig) => { const a = Buffer.from(mac(m)), b = Buffer.from(String(sig)); return a.length === b.length && timingSafeEqual(a, b); } };
}
export function kmsSigner(keyId: string, retired = false): Signer {
  let pub: Promise<{ der: Buffer; keyId: string }> | null = null;
  const key = () => (pub ??= kmsPublicKey(keyId).catch((e) => { pub = null; throw e; }));
  const s: Signer = {
    alg: 'ES256-KMS', kid: keyId, retired,
    arn: async () => (await key()).keyId,   // the key's full ARN, as KMS records it in each signature
    async sign(m) { const r = await kmsSign(keyId, m); s.kid = r.keyId; return r.signature; },
    async verify(m, sig) { const k = await key(); return ecVerify('sha256', m, createPublicKey({ key: k.der, format: 'der', type: 'spki' }), Buffer.from(String(sig), 'base64')); },
  };
  return s;
}
export interface Signers { write: Signer | null; verify: Signer[]; }
/* From the settings: KMS signs when configured (production), else the HMAC key. Both verify, so
   checkpoints written before the switch still check out. Retired KMS keys (Phase 8: after moving the
   key to another account) only verify, and only checkpoints written before the current key's first.
   Null when nothing is set. */
export function auditSigners(e: { AUDIT_SIGNING_KMS_KEY: string; AUDIT_SIGNING_KEY_HEX: string; AUDIT_VERIFY_KMS_KEYS?: string }): Signers | null {
  const kms = e.AUDIT_SIGNING_KMS_KEY ? kmsSigner(e.AUDIT_SIGNING_KMS_KEY) : null;
  const retired = String(e.AUDIT_VERIFY_KMS_KEYS || '').split(',').map((x) => x.trim()).filter(Boolean).map((k) => kmsSigner(k, true));
  const hmac = e.AUDIT_SIGNING_KEY_HEX ? hmacSigner(Buffer.from(e.AUDIT_SIGNING_KEY_HEX, 'hex')) : null;
  if (!kms && !hmac && !retired.length) return null;
  return { write: kms || hmac, verify: [kms, ...retired, hmac].filter(Boolean) as Signer[] };
}
const asSigners = (k: Buffer | Signers): Signers => (Buffer.isBuffer(k) ? { write: hmacSigner(k), verify: [hmacSigner(k)] } : k);
// HS256 keeps the original message so checkpoints written before Phase 6 still verify
const message = (c: Omit<Checkpoint, 'sig'>) => Buffer.from(JSON.stringify(c.alg && c.alg !== 'HS256' ? [c.alg, c.seq, c.hash, c.count, c.at, c.prev] : [c.seq, c.hash, c.count, c.at, c.prev]));
const name = (seq: number) => `checkpoint-${String(seq).padStart(12, '0')}.json`;

export async function writeCheckpoint(db: any, store: WormStore, keys: Buffer | Signers) {
  const w = asSigners(keys).write; if (!w) return null;
  const head = (await db.query('select seq, hash from audit.log order by seq desc limit 1')).rows[0];
  if (!head) return null;
  const count = +(await db.query('select count(*) from audit.log')).rows[0].count;
  const names = await store.list();
  const last = names.length ? JSON.parse(await store.get(names[names.length - 1])) as Checkpoint : null;
  if (last && last.seq === +head.seq) return last; // nothing new
  const c: Omit<Checkpoint, 'sig'> = { seq: +head.seq, hash: head.hash, count, at: new Date().toISOString(), prev: last ? last.sig : '', ...(w.alg !== 'HS256' ? { alg: w.alg } : {}) };
  const sig = await w.sign(message(c));
  const cp: Checkpoint = { ...c, sig, ...(w.kid ? { kid: w.kid } : {}) };
  await store.put(name(cp.seq), JSON.stringify(cp));
  return cp;
}

export async function verifyCheckpoints(db: any, store: WormStore, keys: Buffer | Signers) {
  const { verify } = asSigners(keys);
  const problems: string[] = []; let prev = '', lastAlg = '', currentSeen = false;
  // A KMS checkpoint names its key; only configured keys are trusted (anyone can make a KMS key and sign)
  const kmsKeys = verify.filter((x) => x.alg === 'ES256-KMS');
  const byKid = async (kid?: string) => { if (!kid) return kmsKeys.find((x) => !x.retired) || kmsKeys[0];
    for (const x of kmsKeys) if (x.kid === kid || (x.arn && (await x.arn().catch(() => '')) === kid)) return x; return undefined; };
  const names = await store.list();
  const chain = (await db.query('select * from audit.verify()')).rows[0];
  if (!chain.ok) problems.push(`hash chain broken at row ${chain.broken_at}`);
  const max = +((await db.query('select coalesce(max(seq), 0) as m from audit.log')).rows[0].m);
  for (const n of names) {
    const cp = JSON.parse(await store.get(n)) as Checkpoint;
    const { sig, kid, ...rest } = cp; const alg = cp.alg || 'HS256'; lastAlg = alg;
    const v = alg === 'ES256-KMS' ? await byKid(kid) : verify.find((x) => x.alg === alg);
    if (alg === 'ES256-KMS' && kmsKeys.length && !v) problems.push(`${n}: signed by ${String(kid).slice(0, 120)}, which is not a trusted signing key`);
    else if (!v) problems.push(`${n}: signed with ${alg}, and no ${alg} key is configured to check it`);
    else if (v.retired && currentSeen) problems.push(`${n}: signed by a retired key after the current key took over`);
    else if (!(await v.verify(message(rest), sig).catch(() => false))) problems.push(`${n}: signature invalid`);
    if (cp.prev !== prev) problems.push(`${n}: does not follow the previous checkpoint (one is missing or replaced)`);
    prev = cp.sig; if (v && v.alg === 'ES256-KMS' && !v.retired) currentSeen = true;
    if (cp.seq > max) { problems.push(`${n}: the log ends at row ${max}, before this checkpoint (rows were removed)`); continue; }
    const row = (await db.query('select hash from audit.log where seq = $1', [cp.seq])).rows[0];
    if (!row) problems.push(`${n}: row ${cp.seq} is missing`);
    else if (row.hash !== cp.hash) problems.push(`${n}: row ${cp.seq} no longer matches (the chain was rebuilt)`);
    const cnt = +(await db.query('select count(*) from audit.log where seq <= $1', [cp.seq])).rows[0].count;
    if (cnt !== cp.count) problems.push(`${n}: ${cp.count} rows were signed up to ${cp.seq}, ${cnt} are there now`);
  }
  return { ok: problems.length === 0, checkpoints: names.length, chain: chain.ok, problems, alg: lastAlg };
}
