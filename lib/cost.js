/**
 * Per-session token cost estimation — pure folds, no cordis/HTTP imports, so
 * the whole calculation is unit-testable against a captured event log.
 *
 * ## What is priced
 *
 * Only routes the harness SHIPS are priced:
 *
 * - the two official DeepSeek routes (`deepseek-official`, `deepseek-account`)
 *   at the published CNY peak/off-peak rates, and
 * - the built-in third-party providers of the shipped pi-ai catalog at that
 *   catalog's own USD-per-1M-token rates (see `./pricing-catalog.js`).
 *
 * A route or model the user added to their own profile matches neither table,
 * so {@link priceOf} answers null, {@link computeCost} drops the row, and the
 * pill never shows a number nobody can verify. That is the whole rule: a
 * custom model is not "priced at zero", it is absent.
 *
 * ## How usage is attributed
 *
 * A usage sample rides `assistant/message` (`data.usage`) — the durable
 * settlement the harness itself bills from. Samples are folded per
 * `provider/model`, so a session that switched models (or was delegated to a
 * different model) prices each leg at its own rate. A repeat for the same
 * (turn, step) REPLACES the earlier sample instead of double counting, mirroring
 * the shipped `tokenUsage` projection. Model attribution comes from
 * `data.message.source`; a sample with no attribution is dropped, because
 * guessing a rate would produce a wrong number rather than no number.
 *
 * @module dsh-account-balance-pill/cost
 */

import { THIRD_PARTY_PRICING } from './pricing-catalog.js';

/** The two routes the shipped DeepSeek adapter registers; these bill in CNY. */
export const DEEPSEEK_ROUTES = Object.freeze(['deepseek-official', 'deepseek-account']);

/** CNY is the currency of {@link DEEPSEEK_PRICING}; the third-party catalog is USD. */
export const CNY = 'CNY';
export const USD = 'USD';

/** Empty token bucket. */
export function zeroBuckets() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

/** Provider usage → buckets (cache fields are absent on some reports). */
export function bucketsOf(usage) {
  return {
    inputTokens: countOf(usage === null || usage === undefined ? undefined : usage.inputTokens),
    outputTokens: countOf(usage === null || usage === undefined ? undefined : usage.outputTokens),
    cacheReadTokens: countOf(usage === null || usage === undefined ? undefined : usage.cacheReadTokens),
    cacheWriteTokens: countOf(usage === null || usage === undefined ? undefined : usage.cacheWriteTokens),
  };
}

/** @param {unknown} value */
function countOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Total tokens across all buckets. */
export function totalTokens(buckets) {
  return buckets.inputTokens + buckets.outputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
}

//#region pricing tables
/**
 * Official DeepSeek prices, CNY per 1M tokens.
 *
 * Peak windows are Beijing weekday 09:00–12:00 and 14:00–18:00; everything
 * else (nights, weekends, statutory holidays) bills at the off-peak rate, which
 * is exactly half. `cacheWrite` has no DeepSeek equivalent — context caching is
 * automatic and every cached token reports as a cache READ — so it inherits the
 * cache-miss input rate to stay conservative if a report ever carries it.
 *
 * Current rates (V4.1-Flash era, from 2026-09-10):
 *   deepseek-flash    cache-hit 0.02/0.04 · cache-miss 1/2   · output 4/8
 *   deepseek-v4-pro   cache-hit 0.15/0.30 · cache-miss 4.5/9 · output 13.5/27
 */
export const DEEPSEEK_PRICING = {
  'deepseek-flash': {
    offpeak: { input: 1, cacheRead: 0.02, cacheWrite: 1, output: 4 },
    peak: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
  },
  'deepseek-v4-pro': {
    offpeak: { input: 4.5, cacheRead: 0.15, cacheWrite: 4.5, output: 13.5 },
    peak: { input: 9, cacheRead: 0.3, cacheWrite: 9, output: 27 },
  },
  // Retired ids the API still accepts and still serves as V4.1-Flash.
  'deepseek-v4-flash': {
    offpeak: { input: 1, cacheRead: 0.02, cacheWrite: 1, output: 4 },
    peak: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
  },
  'deepseek-v4-flash-vision-exp': {
    offpeak: { input: 1, cacheRead: 0.02, cacheWrite: 1, output: 4 },
    peak: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
  },
  'deepseek-v41-flash': {
    offpeak: { input: 1, cacheRead: 0.02, cacheWrite: 1, output: 4 },
    peak: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
  },
  'deepseek-chat': {
    offpeak: { input: 1, cacheRead: 0.02, cacheWrite: 1, output: 4 },
    peak: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
  },
  'deepseek-reasoner': {
    offpeak: { input: 1, cacheRead: 0.02, cacheWrite: 1, output: 4 },
    peak: { input: 2, cacheRead: 0.04, cacheWrite: 2, output: 8 },
  },
};

/**
 * The 峰谷 rates in force between the cutover and the V4.1-Flash release
 * (2026-08-17 … 2026-09-09), so a session spanning the price change keeps each
 * sample at the rate that was billed at the time.
 */
export const DEEPSEEK_V4_ERA_PRICING = {
  'deepseek-v4-flash': {
    offpeak: { input: 1.5, cacheRead: 0.05, cacheWrite: 1.5, output: 4.5 },
    peak: { input: 3, cacheRead: 0.1, cacheWrite: 3, output: 9 },
  },
  'deepseek-v4-pro': {
    offpeak: { input: 4.5, cacheRead: 0.15, cacheWrite: 4.5, output: 13.5 },
    peak: { input: 9, cacheRead: 0.3, cacheWrite: 9, output: 27 },
  },
};

/** Flat rates before the peak/off-peak cutover (2026-08-17 00:00 +08:00). */
export const DEEPSEEK_LEGACY_PRICING = {
  'deepseek-v4-flash': { input: 1, cacheRead: 0.02, cacheWrite: 1, output: 2 },
  'deepseek-v4-pro': { input: 3, cacheRead: 0.025, cacheWrite: 3, output: 6 },
  'deepseek-chat': { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 3 },
  'deepseek-reasoner': { input: 4, cacheRead: 1, cacheWrite: 4, output: 16 },
};

/** Peak/off-peak cutover: 2026-08-17 00:00:00 +08:00. */
export const PEAK_CUTOVER_MS = Date.UTC(2026, 7, 16, 16, 0, 0);
/** Weekend-off-peak cutover: 2026-08-23 00:00:00 +08:00. */
export const WEEKEND_CUTOVER_MS = Date.UTC(2026, 7, 22, 16, 0, 0);
/** V4.1-Flash release: 2026-09-10 00:00:00 +08:00. */
export const V41_CUTOVER_MS = Date.UTC(2026, 8, 9, 16, 0, 0);

/** Beijing hour (UTC+8, no DST) of a timestamp. */
function beijingHourOf(timeMs) {
  return (new Date(timeMs).getUTCHours() + 8) % 24;
}

/** Beijing day-of-week (0 = Sunday) of a timestamp. */
function beijingDayOf(timeMs) {
  return new Date(timeMs + 8 * 3600 * 1000).getUTCDay();
}

/** Intraday 峰谷 state of a timestamp. */
export function peakStateOf(timeMs) {
  if (!Number.isFinite(timeMs)) return 'offpeak';
  if (timeMs >= WEEKEND_CUTOVER_MS) {
    const day = beijingDayOf(timeMs);
    if (day === 0 || day === 6) return 'offpeak';
  }
  const hour = beijingHourOf(timeMs);
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18) ? 'peak' : 'offpeak';
}

/**
 * Billing period of one sample: the key its bucket folds under and, with the
 * model, the rate it is priced at.
 * @param {number} timeMs - event time.
 */
export function periodOf(timeMs) {
  if (!Number.isFinite(timeMs)) return 'offpeak';
  if (timeMs < PEAK_CUTOVER_MS) return 'legacy';
  if (timeMs < V41_CUTOVER_MS) return `v4:${peakStateOf(timeMs)}`;
  return peakStateOf(timeMs);
}
//#endregion

//#region route resolution
/** Characters that end one name segment, so a dated build id can resolve its base key. */
const SEPARATORS = new Set(['-', '.', '_', ':', '@', '+', '/']);

/** @param {string} modelId @param {string} key */
function matchesSegment(modelId, key) {
  if (!modelId.startsWith(key)) return false;
  const next = modelId.charAt(key.length);
  return next === '' || SEPARATORS.has(next);
}

/**
 * Resolve the pricing key for one model id inside one table: exact first, then
 * the longest key the id extends at a name boundary (a dated build like
 * `deepseek-v4-flash-2026-01` resolves `deepseek-v4-flash`, while an unrelated
 * `deepseek-v99` resolves nothing instead of silently borrowing a family rate).
 * @param {string} modelId - model id, already lowercased.
 * @param {Record<string, unknown>} table - the table to search.
 */
export function keyInTable(modelId, table) {
  if (Object.prototype.hasOwnProperty.call(table, modelId)) return modelId;
  let best = null;
  for (const key of Object.keys(table)) {
    if (!matchesSegment(modelId, key)) continue;
    if (best === null || key.length > best.length) best = key;
  }
  return best;
}

/**
 * Whether a `provider/model` route belongs to the shipped set at all.
 * @param {string} provider - provider route id.
 */
export function isBuiltInProvider(provider) {
  if (typeof provider !== 'string' || provider === '') return false;
  if (DEEPSEEK_ROUTES.includes(provider)) return true;
  return Object.prototype.hasOwnProperty.call(THIRD_PARTY_PRICING, provider);
}

/**
 * Resolve the billed currency of a route, or null when the route is not shipped.
 * @param {string} provider - provider route id.
 */
export function currencyOf(provider) {
  if (DEEPSEEK_ROUTES.includes(provider)) return CNY;
  if (Object.prototype.hasOwnProperty.call(THIRD_PARTY_PRICING, provider)) return USD;
  return null;
}

/**
 * Resolve one route's rate set per billing period, or null when the route is
 * custom (unknown provider, or a model the shipped catalog does not list).
 * @param {string} provider - provider route id.
 * @param {string} model - model id as logged.
 * @returns {{currency: string, key: string, periods: Record<string, {input: number, output: number, cacheRead: number, cacheWrite: number} | null>} | null}
 */
export function priceOf(provider, model) {
  if (typeof provider !== 'string' || typeof model !== 'string' || model === '') return null;
  const modelId = model.toLowerCase();

  if (DEEPSEEK_ROUTES.includes(provider)) {
    const key = keyInTable(modelId, DEEPSEEK_PRICING);
    if (key === null) return null;
    const current = DEEPSEEK_PRICING[key];
    const era = keyInTable(modelId, DEEPSEEK_V4_ERA_PRICING);
    const legacy = keyInTable(modelId, DEEPSEEK_LEGACY_PRICING);
    const eraRates = era === null ? null : DEEPSEEK_V4_ERA_PRICING[era];
    const legacyRates = legacy === null ? null : DEEPSEEK_LEGACY_PRICING[legacy];
    const offpeak = eraRates === null ? current.offpeak : eraRates.offpeak;
    const peak = eraRates === null ? current.peak : eraRates.peak;
    return {
      currency: CNY,
      key,
      periods: {
        offpeak: current.offpeak,
        peak: current.peak,
        'v4:offpeak': offpeak,
        'v4:peak': peak,
        legacy: legacyRates === null ? current.offpeak : legacyRates,
      },
    };
  }

  const table = THIRD_PARTY_PRICING[provider];
  if (table === undefined) return null;
  const key = keyInTable(modelId, table);
  if (key === null) return null;
  const entry = table[key];
  // Catalog rows are [input, output, cacheRead, cacheWrite] in USD/1M tokens.
  const rate = {
    input: entry[0] ?? 0,
    output: entry[1] ?? 0,
    cacheRead: entry[2] ?? 0,
    cacheWrite: entry[3] ?? 0,
  };
  if (rate.input === 0 && rate.output === 0 && rate.cacheRead === 0 && rate.cacheWrite === 0) return null;
  // A third-party route has one published rate; every period bills the same.
  return {
    currency: USD,
    key,
    periods: { offpeak: rate, peak: rate, 'v4:offpeak': rate, 'v4:peak': rate, legacy: rate },
  };
}

/** CNY (or USD) cost of one bucket set under one rate set (rates are per 1M tokens). */
export function costOf(buckets, rate) {
  return (
    buckets.inputTokens * rate.input
    + buckets.cacheReadTokens * rate.cacheRead
    + buckets.cacheWriteTokens * rate.cacheWrite
    + buckets.outputTokens * rate.output
  ) / 1e6;
}
//#endregion

//#region fold
/** Every period a row can carry, in a stable display order. */
export const PERIODS = Object.freeze(['offpeak', 'peak', 'v4:offpeak', 'v4:peak', 'legacy']);

function addInto(target, source) {
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheReadTokens += source.cacheReadTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  return target;
}

function subtractFrom(target, source) {
  target.inputTokens -= source.inputTokens;
  target.outputTokens -= source.outputTokens;
  target.cacheReadTokens -= source.cacheReadTokens;
  target.cacheWriteTokens -= source.cacheWriteTokens;
  return target;
}

function makeRow() {
  return {
    offpeak: zeroBuckets(),
    peak: zeroBuckets(),
    'v4:offpeak': zeroBuckets(),
    'v4:peak': zeroBuckets(),
    legacy: zeroBuckets(),
  };
}

/** One session's incremental fold state. */
export function createCostState() {
  return {
    /** `provider\u0000model` → per-period buckets. */
    models: new Map(),
    lastSample: null,
    consumed: 0,
  };
}

/**
 * Extract the model attribution and the usage sample one event carries.
 * @param {any} event - a session event.
 */
function sampleOf(event) {
  if (event === null || typeof event !== 'object') return undefined;
  if (event.type !== 'assistant/message') return undefined;
  const data = event.data;
  if (data === null || typeof data !== 'object' || data.usage === undefined || data.usage === null) return undefined;
  const source = data.message === null || data.message === undefined ? undefined : data.message.source;
  const provider = source !== null && source !== undefined && typeof source.provider === 'string' ? source.provider : '';
  const model = source !== null && source !== undefined && typeof source.model === 'string' ? source.model : '';
  if (provider === '' || model === '') return undefined;
  return {
    key: `${provider}\u0000${model}`,
    turn: data.turn,
    step: data.step,
    usage: data.usage,
  };
}

/**
 * Fold a slice of new events onto a session state (mutating, incremental).
 *
 * A replacement for the same (turn, step) subtracts the previous sample's
 * buckets from the row it was attributed to, so folding in slices stays exact
 * when a settlement is re-reported.
 * @param {ReturnType<typeof createCostState>} state - fold state, mutated in place.
 * @param {readonly any[]} events - new events in seq order.
 */
export function applyUsageDelta(state, events) {
  let last = state.lastSample;
  for (const event of events) {
    const sample = sampleOf(event);
    if (sample === undefined) continue;
    const buckets = bucketsOf(sample.usage);
    const period = periodOf(event.time);
    if (last !== null && last.turn === sample.turn && last.step === sample.step) {
      const previous = state.models.get(last.key);
      if (previous !== undefined) subtractFrom(previous[last.period], last.buckets);
    }
    let row = state.models.get(sample.key);
    if (row === undefined) {
      row = makeRow();
      state.models.set(sample.key, row);
    }
    addInto(row[period], buckets);
    last = { key: sample.key, turn: sample.turn, step: sample.step, buckets, period };
  }
  state.lastSample = last;
}

/**
 * Price one folded session.
 *
 * Rows are only produced for SHIPPED routes: anything the user configured
 * themselves is absent from both rate tables, so it never reaches the result.
 * @param {ReturnType<typeof createCostState>} state - folded state.
 * @returns {{rows: Array<object>, totals: Array<{currency: string, cost: number}>, tokens: object, unpriced: string[]}}
 */
export function computeCost(state) {
  const rows = [];
  const totals = new Map();
  const all = zeroBuckets();
  /** Routes seen but not priced — reported for diagnostics, never displayed as money. */
  const unpriced = [];

  for (const [key, periods] of state.models) {
    const separator = key.indexOf('\u0000');
    const provider = key.slice(0, separator);
    const model = key.slice(separator + 1);
    const rates = priceOf(provider, model);
    if (rates === null) {
      const preview = zeroBuckets();
      for (const period of PERIODS) addInto(preview, periods[period]);
      if (totalTokens(preview) > 0) unpriced.push(key.replace('\u0000', '/'));
      continue;
    }
    const row = {
      provider,
      model,
      currency: rates.currency,
      priceKey: rates.key,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      tokens: 0,
      cost: 0,
      peakTokens: 0,
      offpeakTokens: 0,
      peakCost: 0,
      offpeakCost: 0,
    };
    for (const period of PERIODS) {
      const buckets = periods[period];
      if (totalTokens(buckets) === 0) continue;
      addInto(all, buckets);
      addInto(row, buckets);
      const rate = rates.periods[period];
      const cost = rate === null || rate === undefined ? 0 : costOf(buckets, rate);
      row.cost += cost;
      if (period === 'peak' || period === 'v4:peak') {
        row.peakTokens += totalTokens(buckets);
        row.peakCost += cost;
      } else if (period === 'offpeak' || period === 'v4:offpeak') {
        row.offpeakTokens += totalTokens(buckets);
        row.offpeakCost += cost;
      }
    }
    row.tokens = totalTokens(row);
    if (row.tokens === 0) continue;
    rows.push(row);
    totals.set(rates.currency, (totals.get(rates.currency) ?? 0) + row.cost);
  }

  rows.sort((left, right) => right.cost - left.cost || right.tokens - left.tokens);
  const totalsList = [];
  totals.forEach((cost, currency) => {
    totalsList.push({ currency, cost });
  });
  totalsList.sort((left, right) => (left.currency === CNY ? -1 : right.currency === CNY ? 1 : 0));

  return {
    rows,
    totals: totalsList,
    tokens: { ...all, tokens: totalTokens(all) },
    unpriced: unpriced.sort(),
  };
}

/** Fold a whole event log from scratch (convenience for tests). */
export function foldCost(events) {
  const state = createCostState();
  applyUsageDelta(state, events);
  return computeCost(state);
}
//#endregion
