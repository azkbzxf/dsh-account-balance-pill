/**
 * Regenerate lib/pricing-catalog.js from the pi-ai catalog that ships with the
 * RUNNING DSH installation.
 *
 * The plugin must work on a machine that has no pi-ai at all (and must not
 * import it at runtime: pi-ai is a peer the plugin does not declare), so the
 * shipped third-party rates are a build-time snapshot committed to the repo.
 * Run: node scripts/gen-catalog.mjs [dsh-install-dir]
 *
 * `dsh-install-dir` defaults to $DSH_INSTALL_DIR — inside Desktop that is an
 * ASAR path, so this script must be launched with the Electron runtime
 * (ELECTRON_RUN_AS_NODE=1) exactly like the dsh-doc skill documents.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const INSTALL = process.argv[2] ?? process.env.DSH_INSTALL_DIR;
if (!INSTALL) throw new Error('usage: node gen-catalog.mjs <dsh-install-dir>');

const PROVIDERS_DIR = join(INSTALL, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data');

/** Providers whose catalog rates are already CNY in the official adapter, so the USD snapshot must not own them. */
const SKIP = new Set();

const files = readdirSync(PROVIDERS_DIR).filter((name) => name.endsWith('.json') && name !== '.manifest.json');

/** @type {Record<string, Record<string, number[]>>} */
const catalog = {};
let models = 0;

for (const file of files.sort()) {
  const provider = basename(file, '.json');
  if (SKIP.has(provider)) continue;
  const parsed = JSON.parse(readFileSync(join(PROVIDERS_DIR, file), 'utf8'));
  /** @type {Record<string, number[]>} */
  const table = {};
  for (const api of Object.keys(parsed)) {
    for (const key of Object.keys(parsed[api])) {
      const model = parsed[api][key];
      if (model === null || typeof model !== 'object') continue;
      if (model.type !== 'chat') continue;
      const cost = model.cost;
      if (cost === null || typeof cost !== 'object') continue;
      const entry = [
        numberOr0(cost.input),
        numberOr0(cost.output),
        numberOr0(cost.cacheRead),
        numberOr0(cost.cacheWrite),
      ];
      if (entry.every((value) => value === 0)) continue;
      if (typeof model.id !== 'string' || model.id === '') continue;
      table[model.id] = entry;
      models += 1;
    }
  }
  if (Object.keys(table).length > 0) catalog[provider] = table;
}

/** @param {unknown} value */
function numberOr0(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const header = `/**
 * Third-party built-in provider rates — GENERATED, do not edit by hand.
 *
 * Source: the pi-ai model catalog shipped with DeepSeek Harness
 * (\`@earendil-works/pi-ai\` → \`providers/data/*.json\`, \`cost\` field), read at
 * build time by \`scripts/gen-catalog.mjs\`. Rates are the catalog's own unit:
 * US dollars per 1M tokens, per bucket \`[input, output, cacheRead, cacheWrite]\`.
 *
 * Only provider routes the harness SHIPS are listed here. A route the user
 * declared in their own profile has no entry, which is exactly what keeps a
 * custom model out of the cost pill: \`priceOf\` answers null and the fold drops
 * the row instead of pricing it with someone else's money.
 *
 * Regenerate after a DSH upgrade:
 *   ELECTRON_RUN_AS_NODE=1 "<dsh>" scripts/gen-catalog.mjs "$DSH_INSTALL_DIR"
 *
 * Providers: ${Object.keys(catalog).length} · models: ${models}
 */

/** @type {Readonly<Record<string, Readonly<Record<string, readonly number[]>>>>} */
export const THIRD_PARTY_PRICING = Object.freeze(${JSON.stringify(catalog)});

/** Provider routes this snapshot prices. */
export const THIRD_PARTY_PROVIDERS = Object.freeze(Object.keys(THIRD_PARTY_PRICING));
`;

const out = join(import.meta.dirname, '..', 'lib', 'pricing-catalog.js');
writeFileSync(out, header, 'utf8');
console.log(`wrote ${out} (${statSync(out).size} bytes, ${Object.keys(catalog).length} providers, ${models} models)`);
