/* The synthetic dataset (fictional patients and staff) used by the seed. In the repository it comes from
   the web app (tessera/data*.js), so demo and live mode share one dataset; the container image carries
   the same data as seed/synthetic.json (scripts/bundle-seed.ts). */
import vm from 'node:vm';
import { existsSync, readFileSync } from 'node:fs';
export interface Synthetic { users: any[]; patients: any[]; vip: any[]; staffRelations: Record<string, any>; }
const APP = new URL('../../tessera/', import.meta.url);
const BUNDLE = new URL('../seed/synthetic.json', import.meta.url);
export function fromApp(): Synthetic {
  const ctx: any = { window: {}, console }; vm.createContext(ctx);
  for (const f of ['data.js', 'data2.js', 'data3.js', 'data4.js']) vm.runInContext(readFileSync(new URL(f, APP), 'utf8'), ctx, { filename: f });
  const S = ctx.window.TESSERA_SEED;
  return JSON.parse(JSON.stringify({ users: S.users, patients: S.patients, vip: S.vip || [], staffRelations: S.staffRelations || {} }));
}
export function loadSynthetic(o: { preferApp?: boolean } = {}): Synthetic {
  if (o.preferApp !== false && existsSync(new URL('data.js', APP))) return fromApp();
  return JSON.parse(readFileSync(BUNDLE, 'utf8'));
}
