/* Phase 5b: creates a staff account in a production database. Production signs in through the
   identity provider (Okta or Entra ID), so the account holds no usable password or authenticator
   secret: both are random and never shown. The provider's username claim must match --username.
   Usage: npm run create-user -- --username dana.whitfield --name "Dana Whitfield" --role admin [--title "Privacy officer"] [--dept CARD] [--unit CICU] [--email dana@example.org] [--sms +14155550100]
   Later accounts are better created by an administrator in the app; role changes need a second
   administrator. The creation is audited. */
import { randomBytes } from 'node:crypto';
import { hashPassword, newTotpSecret, sealWithKek } from './crypto.ts';
import { withAudit, appPool, ownerPool } from './db.ts';

const arg = (k: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : undefined; };
const ROLES = ['admin', 'doctor', 'nurse', 'pharmacist', 'billing', 'quality', 'receptionist', 'lab', 'pathologist', 'radiologist', 'insurance', 'executive', 'platform'];
const username = String(arg('username') || '').toLowerCase(), name = arg('name'), role = arg('role');
if (!/^[a-z0-9._-]{3,64}$/.test(username) || !name || !ROLES.includes(String(role))) { console.error('usage: npm run create-user -- --username <u> --name "<Full Name>" --role <' + ROLES.join('|') + '>'); process.exit(1); }
const email = arg('email') || null, sms = arg('sms') || null;
if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { console.error('--email is not an email address'); process.exit(1); }
if (sms && !/^\+[1-9]\d{7,14}$/.test(sms)) { console.error('--sms must be in international form, e.g. +14155550100'); process.exit(1); }
const db = ownerPool();
const exists = (await db.query('select 1 from app.users where username = $1', [username])).rowCount;
if (exists) { console.error(`account ${username} already exists`); process.exit(1); }
const id = 'U-' + randomBytes(4).toString('hex').toUpperCase();
await db.query('insert into app.users (id, username, name, role, dept, unit, title, status, password_hash, totp_secret_enc, email, sms) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
  [id, username, name, role, arg('dept') || null, arg('unit') || null, arg('title') || null, 'active', hashPassword(randomBytes(32).toString('base64url')), sealWithKek(newTotpSecret()), email, sms]);
await withAudit({ id, role: String(role) }, 'cli', async (_c, a) => { a({ action: 'user-create', resource: id, purpose: 'Operations', detail: `${username} as ${role} (identity-provider sign-in)` }); });
await db.end(); await appPool.end();
console.log(`created ${username} (${id}) as ${role}. Sign in through the identity provider with the same username.`);
