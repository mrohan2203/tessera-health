/* npm run audit:checkpoint — write a signed write-once checkpoint of the audit chain now.
   npm run audit:verify     — check the live chain against every checkpoint. With a KMS signing key,
   verifying needs only kms:GetPublicKey, so an auditor can run it without the power to sign. */
import { appPool } from './db.ts';
import { env } from './env.ts';
import { LocalWorm, S3Worm, writeCheckpoint, verifyCheckpoints, auditSigners } from './worm.ts';
const keys = auditSigners(env); const store = env.WORM_BUCKET ? new S3Worm(env.WORM_BUCKET, env.WORM_RETENTION_DAYS) : new LocalWorm(env.WORM_DIR);
if (!keys) { console.error('Set AUDIT_SIGNING_KMS_KEY (production) or AUDIT_SIGNING_KEY_HEX (development)'); process.exit(1); }
if (process.argv[2] === 'checkpoint') { const c = await writeCheckpoint(appPool, store, keys); console.log(c ? `checkpoint at row ${c.seq} (${c.alg || 'HS256'})` : 'empty log'); }
else { const r = await verifyCheckpoints(appPool, store, keys); console.log(JSON.stringify(r, null, 1)); process.exitCode = r.ok ? 0 : 1; }
await appPool.end();
