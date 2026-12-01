/* Rate limits (Phase 5; shared across instances in Phase 7). Token buckets kept in Postgres
   (app.rate_buckets), so two or more API instances behind the load balancer enforce one limit together.
   Sign-in is limited per address, the API per session or address, FHIR per token. Over the limit the
   request gets 429 with Retry-After, and the event is audited at most once a minute per key (per
   instance) so a flood cannot flood the audit log too. If the database cannot answer, each instance
   falls back to its own in-memory buckets rather than letting everything through. */
import { appPool } from './db.ts';
export interface Limit { perMinute: number; burst: number; }
export const LIMITS: Record<string, Limit> = {
  auth: { perMinute: 20, burst: 10 },   // sign-in steps per address (account lockout also applies)
  api: { perMinute: 600, burst: 120 },  // per session or address
  fhir: { perMinute: 120, burst: 40 },  // per app token or address
};
type Result = { ok: boolean; retryAfter: number; auditNow: boolean };
const lastAudit = new Map<string, number>();
const verdict = (k: string, l: Limit, ok: boolean, tokens: number, now: number): Result => {
  if (ok) return { ok: true, retryAfter: 0, auditNow: false };
  const retryAfter = Math.max(1, Math.ceil(((1 - tokens) / l.perMinute) * 60));
  const la = lastAudit.get(k) || 0; const auditNow = now - la > 60000; if (auditNow) lastAudit.set(k, now);
  return { ok: false, retryAfter, auditNow };
};

/* In-memory buckets: the fallback, and what the unit test of the arithmetic uses */
const buckets = new Map<string, { tokens: number; at: number }>();
export function takeLocal(kind: string, key: string, now = Date.now()): Result {
  const l = LIMITS[kind]; const k = kind + '|' + key;
  const b = buckets.get(k) || { tokens: l.burst, at: now };
  b.tokens = Math.min(l.burst, b.tokens + ((now - b.at) / 60000) * l.perMinute); b.at = now;
  const ok = b.tokens >= 1; if (ok) b.tokens -= 1; buckets.set(k, b);
  return verdict(k, l, ok, b.tokens, now);
}

const SQL = `insert into app.rate_buckets as b (k, tokens, at, ok) values ($1, $2::float8 - 1, clock_timestamp(), true)
  on conflict (k) do update set
    ok = least($2::float8, b.tokens + extract(epoch from clock_timestamp() - b.at) / 60 * $3::float8) >= 1,
    tokens = least($2::float8, b.tokens + extract(epoch from clock_timestamp() - b.at) / 60 * $3::float8)
             - case when least($2::float8, b.tokens + extract(epoch from clock_timestamp() - b.at) / 60 * $3::float8) >= 1 then 1 else 0 end,
    at = clock_timestamp()
  returning ok, tokens`;
let dbDown = 0;
export async function take(kind: string, key: string): Promise<Result> {
  const l = LIMITS[kind]; const k = kind + '|' + key; const now = Date.now();
  if (now - dbDown > 30000) {
    try { const r = (await appPool.query(SQL, [k, l.burst, l.perMinute])).rows[0]; return verdict(k, l, r.ok, Number(r.tokens), now); }
    catch { dbDown = now; } // keep limiting locally for 30 seconds, then try the shared store again
  }
  return takeLocal(kind, key, now);
}
export async function resetLimits() { buckets.clear(); lastAudit.clear(); dbDown = 0; await appPool.query('delete from app.rate_buckets'); }
// Drop idle buckets so storage stays bounded
setInterval(() => {
  const cut = Date.now() - 10 * 60000; for (const [k, b] of buckets) if (b.at < cut) buckets.delete(k);
  appPool.query("delete from app.rate_buckets where at < now() - interval '10 minutes'").catch(() => {});
}, 60000).unref();
