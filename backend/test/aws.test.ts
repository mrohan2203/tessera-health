/* Phase 5b: the AWS pieces, tested against AWS's published signing examples and local mock services
   (nothing here calls AWS). */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes, generateKeyPairSync, sign as ecSign } from 'node:crypto';
import { spawn } from 'node:child_process';
import { sign, kmsDecrypt } from '../src/aws.ts';
import { S3Worm, kmsSigner, hmacSigner, writeCheckpoint, verifyCheckpoints, LocalWorm, auditSigners } from '../src/worm.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AWS_ACCESS_KEY_ID = 'AKIDTEST'; process.env.AWS_SECRET_ACCESS_KEY = 'secret'; process.env.AWS_REGION = 'us-west-2';
const seen: any[] = []; const objects = new Map<string, { body: string; headers: any }>();
const plain = randomBytes(32);
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }); const KEY_ARN = 'arn:aws:kms:us-west-2:111122223333:key/audit';
// Phase 8: a second key, in a separate security account
const ec2 = generateKeyPairSync('ec', { namedCurve: 'P-256' }); const SEC_ARN = 'arn:aws:kms:us-west-2:444455556666:key/0d8e7c1a-0000-4000-8000-000000000001';
const keyFor = (id: string) => (/444455556666/.test(id) ? { arn: SEC_ARN, k: ec2 } : { arn: KEY_ARN, k: ec });
const mock = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  seen.push({ method: req.method, url: req.url, headers: req.headers, body });
  if (req.headers['x-amz-target'] === 'TrentService.Decrypt') {
    const j = JSON.parse(body);
    if (j.CiphertextBlob !== 'Y2lwaGVy' || j.EncryptionContext?.app !== 'tessera') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ __type: 'InvalidCiphertextException' })); }
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ Plaintext: plain.toString('base64') }));
  }
  if (req.headers['x-amz-target'] === 'TrentService.Sign') {
    const j = JSON.parse(body);
    if (j.SigningAlgorithm !== 'ECDSA_SHA_256' || j.MessageType !== 'RAW') { res.writeHead(400); return res.end('{}'); }
    const kk = keyFor(j.KeyId);
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ KeyId: kk.arn, Signature: ecSign('sha256', Buffer.from(j.Message, 'base64'), kk.k.privateKey).toString('base64') }));
  }
  if (req.headers['x-amz-target'] === 'TrentService.GetPublicKey') {
    const kk = keyFor(JSON.parse(body).KeyId);
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ KeyId: kk.arn, KeySpec: 'ECC_NIST_P256', PublicKey: kk.k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }));
  }
  const u = new URL(req.url!, 'http://x'); const key = decodeURIComponent(u.pathname.replace(/^\/worm\/?/, ''));
  if (req.method === 'PUT') {
    if (req.headers['if-none-match'] === '*' && objects.has(key)) { res.writeHead(412); return res.end('<Error><Code>PreconditionFailed</Code></Error>'); }
    if (createHash('md5').update(body).digest('base64') !== req.headers['content-md5']) { res.writeHead(400); return res.end('<Error><Code>BadDigest</Code></Error>'); }
    objects.set(key, { body, headers: req.headers }); res.writeHead(200); return res.end();
  }
  if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
    const keys = [...objects.keys()].filter((k) => k.startsWith(u.searchParams.get('prefix') || '')).sort();
    const page = u.searchParams.get('continuation-token') ? keys.slice(2) : keys.slice(0, 2);
    const next = !u.searchParams.get('continuation-token') && keys.length > 2 ? '<NextContinuationToken>t2</NextContinuationToken>' : '';
    res.writeHead(200); return res.end(`<ListBucketResult>${page.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}${next}</ListBucketResult>`);
  }
  if (req.method === 'GET' && objects.has(key)) { res.writeHead(200); return res.end(objects.get(key)!.body); }
  res.writeHead(404); res.end('<Error><Code>NoSuchKey</Code></Error>');
});
await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(mock.address() as any).port}`;
process.env.KMS_ENDPOINT = base + '/'; process.env.S3_ENDPOINT = base;
after(() => mock.close());

test('Signature Version 4 matches the AWS documentation examples (IAM and S3)', () => {
  const iam = sign({ method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, body: '', region: 'us-east-1', service: 'iam', creds: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, amzDate: '20150830T123600Z' });
  assert.match(iam.authorization, /Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$/);
  const s3 = sign({ method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', headers: { range: 'bytes=0-9' }, body: '', region: 'us-east-1', service: 's3', creds: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }, amzDate: '20130524T000000Z' });
  assert.match(s3.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
});

test('KMS Decrypt: signed request with the encryption context; errors surface', async () => {
  assert.deepEqual(await kmsDecrypt('Y2lwaGVy'), plain);
  const r = seen.find((x) => x.headers['x-amz-target'] === 'TrentService.Decrypt');
  assert.match(r.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/us-west-2\/kms\/aws4_request/);
  assert.equal(JSON.parse(r.body).EncryptionContext.purpose, 'master-key');
  await assert.rejects(kmsDecrypt('b3RoZXI='), /InvalidCiphertextException/);
});

test('S3 write-once store: compliance lock for six years, no overwrite, paged listing', async () => {
  const w = new S3Worm('worm');
  for (const n of [1, 2, 3]) await w.put(`checkpoint-${String(n).padStart(12, '0')}.json`, JSON.stringify({ n }));
  const h = objects.get('checkpoint-000000000001.json')!.headers;
  assert.equal(h['x-amz-object-lock-mode'], 'COMPLIANCE');
  const years = (Date.parse(h['x-amz-object-lock-retain-until-date']) - Date.now()) / (365.25 * 864e5);
  assert.ok(years > 5.9 && years < 6.1, `retention ${years} years`);
  assert.match(h.authorization, /\/us-west-2\/s3\/aws4_request/);
  await assert.rejects(w.put('checkpoint-000000000001.json', '{}'), /EEXIST/, 'overwrote a checkpoint');
  assert.deepEqual(await w.list(), ['checkpoint-000000000001.json', 'checkpoint-000000000002.json', 'checkpoint-000000000003.json']);
  assert.equal(await w.get('checkpoint-000000000002.json'), '{"n":2}');
});

test('production refuses to start without KMS, database TLS, the write-once bucket or the KMS signing key', async () => {
  // asynchronous child: the mock KMS lives in this process and must keep answering
  const run = (extra: Record<string, string>) => new Promise<{ stdout: string; stderr: string }>((resolve) => {
    const c = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e', "import('./src/env.ts').then((m) => console.log('KEK', m.env.KEK_HEX))"],
      { cwd: new URL('..', import.meta.url).pathname, env: { PATH: process.env.PATH, NODE_ENV: 'production', AWS_ACCESS_KEY_ID: 'AKIDTEST', AWS_SECRET_ACCESS_KEY: 'secret', AWS_REGION: 'us-west-2', KMS_ENDPOINT: base + '/', OWNER_PASSWORD: 'x', APP_PASSWORD: 'x', INDEX_KEY_HEX: '00'.repeat(32), SESSION_PEPPER_HEX: '00'.repeat(32), ...extra } });
    let stdout = '', stderr = ''; c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d));
    const t = setTimeout(() => c.kill(), 15000); c.on('close', () => { clearTimeout(t); resolve({ stdout, stderr }); });
  });
  assert.match((await run({ KEK_HEX: '11'.repeat(32) })).stderr, /KEK_KMS_CIPHERTEXT/);
  assert.match((await run({ KEK_KMS_CIPHERTEXT: 'Y2lwaGVy' })).stderr, /PGSSL=1/);
  assert.match((await run({ KEK_KMS_CIPHERTEXT: 'Y2lwaGVy', PGSSL: '1' })).stderr, /WORM_BUCKET/);
  assert.match((await run({ KEK_KMS_CIPHERTEXT: 'Y2lwaGVy', PGSSL: '1', WORM_BUCKET: 'b' })).stderr, /AUDIT_SIGNING_KMS_KEY/);
  assert.match((await run({ KEK_KMS_CIPHERTEXT: 'Y2lwaGVy', PGSSL: '1', WORM_BUCKET: 'b', AUDIT_SIGNING_KEY_HEX: '22'.repeat(32) })).stderr, /AUDIT_SIGNING_KMS_KEY/, 'production accepted an HMAC signing key');
  const ok = await run({ KEK_KMS_CIPHERTEXT: 'Y2lwaGVy', PGSSL: '1', WORM_BUCKET: 'b', AUDIT_SIGNING_KMS_KEY: 'alias/tessera-audit' });
  assert.equal(ok.stdout.trim(), 'KEK ' + plain.toString('hex'), 'master key not unwrapped from KMS at startup: ' + ok.stderr);
});

/* Phase 6: checkpoints signed by an asymmetric KMS key, verified with the public key alone */
test('KMS-signed audit checkpoints: verify with the public key, old HMAC checkpoints still check, forgeries fail', async () => {
  const head = { seq: 10, hash: 'h10' }; let count = 10;
  const db = { query: async (q: string, p?: any[]) => {
    if (/order by seq desc limit 1/.test(q)) return { rows: [{ seq: head.seq, hash: head.hash }] };
    if (/audit\.verify/.test(q)) return { rows: [{ ok: true }] };
    if (/max\(seq\)/.test(q)) return { rows: [{ m: head.seq }] };
    if (/where seq = \$1/.test(q)) return { rows: [{ hash: p![0] === 10 ? 'h10' : p![0] === 20 ? 'h20' : '?' }] };
    if (/where seq <= \$1/.test(q)) return { rows: [{ count: p![0] }] };
    return { rows: [{ count }] };
  } };
  const store = new LocalWorm(mkdtempSync(join(tmpdir(), 'tessera-kms-')));
  const hmac = hmacSigner(randomBytes(32)), kms = kmsSigner('alias/tessera-audit');
  await writeCheckpoint(db, store, { write: hmac, verify: [hmac] });           // written before the switch
  head.seq = 20; head.hash = 'h20'; count = 20;
  const cp = await writeCheckpoint(db, store, { write: kms, verify: [kms, hmac] });
  assert.equal(cp!.alg, 'ES256-KMS'); assert.equal(cp!.kid, KEY_ARN);
  const signReq = seen.find((x) => x.headers['x-amz-target'] === 'TrentService.Sign');
  assert.match(signReq.headers.authorization, /\/us-west-2\/kms\/aws4_request/);
  const v = await verifyCheckpoints(db, store, { write: null, verify: [kmsSigner('alias/tessera-audit'), hmac] });
  assert.equal(v.ok, true, v.problems.join('; ')); assert.equal(v.alg, 'ES256-KMS');
  // an auditor with only the public key cannot check the old HMAC checkpoint, and says so
  const pubOnly = await verifyCheckpoints(db, store, { write: null, verify: [kmsSigner('alias/tessera-audit')] });
  assert.match(pubOnly.problems.join(';'), /HS256, and no HS256 key/);
  // a checkpoint re-signed with any other EC key is rejected
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const forged = { ...cp!, count: 999, sig: ecSign('sha256', Buffer.from(JSON.stringify(['ES256-KMS', 20, 'h20', 999, cp!.at, cp!.prev])), other.privateKey).toString('base64') };
  const s2 = new LocalWorm(mkdtempSync(join(tmpdir(), 'tessera-kms-')));
  await s2.put('checkpoint-000000000020.json', JSON.stringify(forged));
  assert.match((await verifyCheckpoints(db, s2, { write: null, verify: [kms] })).problems.join(';'), /signature invalid/);
});

test('moving the signing key to another account: old checkpoints verify with the retired key, only until the new key takes over', async () => {
  const head = { seq: 10 };
  const db = { query: async (q: string, p?: any[]) => {
    if (/order by seq desc limit 1/.test(q)) return { rows: [{ seq: head.seq, hash: 'h' + head.seq }] };
    if (/audit\.verify/.test(q)) return { rows: [{ ok: true }] };
    if (/max\(seq\)/.test(q)) return { rows: [{ m: head.seq }] };
    if (/where seq = \$1/.test(q)) return { rows: [{ hash: 'h' + p![0] }] };
    if (/where seq <= \$1/.test(q)) return { rows: [{ count: p![0] }] };
    return { rows: [{ count: head.seq }] };
  } };
  const store = new LocalWorm(mkdtempSync(join(tmpdir(), 'tessera-move-')));
  const before = auditSigners({ AUDIT_SIGNING_KMS_KEY: 'alias/tessera-audit', AUDIT_SIGNING_KEY_HEX: '' })!;
  const after = auditSigners({ AUDIT_SIGNING_KMS_KEY: SEC_ARN, AUDIT_SIGNING_KEY_HEX: '', AUDIT_VERIFY_KMS_KEYS: KEY_ARN })!;
  await writeCheckpoint(db, store, before);
  head.seq = 20; const cp = await writeCheckpoint(db, store, after);
  assert.equal(cp!.kid, SEC_ARN);
  let v = await verifyCheckpoints(db, store, after);
  assert.equal(v.ok, true, v.problems.join('; '));
  // without the retired key configured, the old checkpoint names a key that is not trusted
  v = await verifyCheckpoints(db, store, auditSigners({ AUDIT_SIGNING_KMS_KEY: SEC_ARN, AUDIT_SIGNING_KEY_HEX: '' })!);
  assert.match(v.problems.join(';'), /checkpoint-000000000010\.json: signed by .*111122223333.*not a trusted signing key/);
  // someone in the workload account re-enables the old key and signs a new checkpoint with it
  head.seq = 30; await writeCheckpoint(db, store, before);
  v = await verifyCheckpoints(db, store, after);
  assert.match(v.problems.join(';'), /checkpoint-000000000030\.json: signed by a retired key after the current key took over/);
  // or signs with a key of their own: the checkpoint says which key, and that key is not trusted
  const s3 = new LocalWorm(mkdtempSync(join(tmpdir(), 'tessera-move-')));
  const evil = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const forged = { seq: 30, hash: 'h30', count: 30, at: new Date().toISOString(), prev: '', alg: 'ES256-KMS', kid: 'arn:aws:kms:us-west-2:999999999999:key/evil' } as any;
  forged.sig = ecSign('sha256', Buffer.from(JSON.stringify(['ES256-KMS', 30, 'h30', 30, forged.at, ''])), evil.privateKey).toString('base64');
  await s3.put('checkpoint-000000000030.json', JSON.stringify(forged));
  assert.match((await verifyCheckpoints(db, s3, after)).problems.join(';'), /999999999999.*not a trusted signing key/);
});
