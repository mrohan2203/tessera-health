/* Writes backend/seed/synthetic.json from the app's synthetic data (tessera/data*.js), for the container
   image, which does not include the web app. Only what src/seed.ts reads. A test fails if it drifts.
   Run: node --experimental-strip-types scripts/bundle-seed.ts */
import { writeFileSync } from 'node:fs';
import { loadSynthetic } from '../src/synthetic.ts';
const s = loadSynthetic({ preferApp: true });
writeFileSync(new URL('../seed/synthetic.json', import.meta.url), JSON.stringify(s) + '\n');
console.log(`wrote seed/synthetic.json: ${s.users.length} users, ${s.patients.length} patients (synthetic)`);
