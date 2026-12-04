/**
 * Offline checks for the session-cost fold and its pricing rules.
 *
 * The contract under test is the one the pill relies on:
 *   - shipped DeepSeek routes bill in CNY at peak/off-peak rates,
 *   - shipped third-party providers bill in USD at the catalog snapshot rate,
 *   - a route the user declared themself is priced by NEITHER table and is
 *     therefore absent from the report (never "free"),
 *   - a repeated settlement for the same (turn, step) replaces, not adds.
 *
 * Run: node scripts/cost-smoke.mjs
 */
import assert from 'node:assert/strict';
import {
  applyUsageDelta,
  computeCost,
  createCostState,
  currencyOf,
  foldCost,
  isBuiltInProvider,
  peakStateOf,
  periodOf,
  priceOf,
  CNY,
  USD,
} from '../lib/cost.js';

/** One `assistant/message` settlement. */
function settlement({ turn = 0, step = 0, provider, model, time, usage }) {
  return {
    type: 'assistant/message',
    seq: 0,
    time,
    data: {
      turn,
      step,
      message: { role: 'assistant', source: { kind: 'model', provider, model } },
      stream: [],
      usage,
    },
  };
}

// Beijing 2026-10-01 is a Thursday; 10:00 +08:00 is inside the peak window.
const PEAK_TIME = Date.UTC(2026, 9, 1, 2, 0, 0);
// Beijing 2026-10-01 02:00 is off-peak.
const OFFPEAK_TIME = Date.UTC(2026, 8, 30, 18, 0, 0);
// Beijing 2026-10-03 (Saturday) 10:00 must bill off-peak since 2026-08-23.
const SATURDAY_PEAK_HOUR = Date.UTC(2026, 9, 3, 2, 0, 0);
// Before the peak/off-peak cutover.
const LEGACY_TIME = Date.UTC(2026, 0, 5, 2, 0, 0);

// ------------------------------------------------------------- route rules --
assert.equal(currencyOf('deepseek-official'), CNY, 'official DeepSeek route bills CNY');
assert.equal(currencyOf('deepseek-account'), CNY, 'account DeepSeek route bills CNY');
assert.equal(currencyOf('anthropic'), USD, 'built-in third-party route bills USD');
assert.equal(currencyOf('my-local-gateway'), null, 'a custom route has no currency');
assert.equal(currencyOf(''), null);

assert.equal(isBuiltInProvider('deepseek-official'), true);
assert.equal(isBuiltInProvider('openai'), true);
assert.equal(isBuiltInProvider('my-local-gateway'), false);

assert.equal(priceOf('deepseek-official', 'deepseek-flash').currency, CNY);
assert.equal(priceOf('deepseek-official', 'deepseek-v4-pro').currency, CNY);
assert.equal(priceOf('my-local-gateway', 'deepseek-flash'), null, 'a custom provider is not priced even for a known model id');
assert.equal(priceOf('deepseek-official', 'some-private-model'), null, 'an unknown model id is not priced');
assert.equal(priceOf('anthropic', 'claude-haiku-4-5').currency, USD);
assert.equal(priceOf('anthropic', 'claude-haiku-4-5').key, 'claude-haiku-4-5');
assert.equal(priceOf('openai', 'totally-made-up-model'), null);

// A profile-declared route reusing a shipped provider name but an unknown model
// must still be dropped: the catalog has no rate for it.
assert.equal(priceOf('openrouter', 'user-private-finetune-xyz'), null);

// A dated build id resolves its base key at a name boundary.
assert.equal(priceOf('deepseek-official', 'deepseek-v4-flash-2026-01').key, 'deepseek-v4-flash');
// ...but an unrelated family does not borrow a rate.
assert.equal(priceOf('deepseek-official', 'deepseek-v99'), null);

// ------------------------------------------------------------ peak windows --
assert.equal(peakStateOf(PEAK_TIME), 'peak', 'weekday 10:00 Beijing is peak');
assert.equal(peakStateOf(OFFPEAK_TIME), 'offpeak', 'weekday 02:00 Beijing is off-peak');
assert.equal(peakStateOf(SATURDAY_PEAK_HOUR), 'offpeak', 'weekends are off-peak all day');
assert.equal(periodOf(LEGACY_TIME), 'legacy', 'pre-cutover samples bill at the legacy flat rate');
assert.equal(periodOf(PEAK_TIME), 'peak');

// ------------------------------------------------------- official DeepSeek --
{
  // 1M cache-miss input + 1M output in the peak window on deepseek-flash:
  // 2 + 8 = ¥10. Off-peak the same volume is 1 + 4 = ¥5.
  const peak = foldCost([
    settlement({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ]);
  assert.equal(peak.rows.length, 1);
  assert.equal(peak.rows[0].currency, CNY);
  assert.ok(Math.abs(peak.rows[0].cost - 10) < 1e-9, `peak cost was ${peak.rows[0].cost}`);
  assert.equal(peak.rows[0].peakTokens, 2_000_000);
  assert.equal(peak.rows[0].offpeakTokens, 0);
  assert.equal(peak.totals.length, 1);
  assert.equal(peak.totals[0].currency, CNY);

  const offpeak = foldCost([
    settlement({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      time: OFFPEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ]);
  assert.ok(Math.abs(offpeak.rows[0].cost - 5) < 1e-9, `offpeak cost was ${offpeak.rows[0].cost}`);
  assert.equal(offpeak.rows[0].peakTokens, 0);
  assert.equal(offpeak.rows[0].offpeakTokens, 2_000_000);

  // Cache hits price at the hit rate: 1M cached tokens, off-peak = ¥0.02.
  const cached = foldCost([
    settlement({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      time: OFFPEAK_TIME,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 },
    }),
  ]);
  assert.ok(Math.abs(cached.rows[0].cost - 0.02) < 1e-9, `cache-hit cost was ${cached.rows[0].cost}`);

  // deepseek-v4-pro at peak: 9 input + 27 output = ¥36 per 1M+1M.
  const pro = foldCost([
    settlement({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ]);
  assert.ok(Math.abs(pro.rows[0].cost - 36) < 1e-9, `pro cost was ${pro.rows[0].cost}`);
}

// ------------------------------------------------------- legacy / V4 eras ---
{
  // Pre-cutover deepseek-v4-pro flat rate: 3 input + 6 output = ¥9.
  const legacy = foldCost([
    settlement({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      time: LEGACY_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ]);
  assert.ok(Math.abs(legacy.rows[0].cost - 9) < 1e-9, `legacy cost was ${legacy.rows[0].cost}`);

  // V4-era window (2026-08-20, off-peak): v4-flash 1.5 input + 4.5 output = ¥6.
  const era = foldCost([
    settlement({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      time: Date.UTC(2026, 7, 20, 18, 0, 0),
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ]);
  assert.ok(Math.abs(era.rows[0].cost - 6) < 1e-9, `v4-era cost was ${era.rows[0].cost}`);
}

// ------------------------------------------------- third-party built-ins ----
{
  const report = foldCost([
    settlement({
      turn: 0,
      step: 0,
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    }),
  ]);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].currency, USD);
  const priced = priceOf('anthropic', 'claude-haiku-4-5');
  const rate = priced.periods.offpeak.input;
  assert.ok(rate > 0, 'haiku has a real input rate');
  assert.ok(Math.abs(report.rows[0].cost - rate) < 1e-9, `third-party cost was ${report.rows[0].cost}, expected ${rate}`);
  // A third-party route has no peak split: everything is one published rate.
  assert.equal(report.rows[0].peakCost + report.rows[0].offpeakCost > 0, true);
}

// -------------------------------------------------- custom route is absent --
{
  const report = foldCost([
    settlement({
      turn: 0,
      step: 0,
      provider: 'my-local-gateway',
      model: 'deepseek-flash',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
    }),
  ]);
  assert.equal(report.rows.length, 0, 'a custom route produces no priced row');
  assert.equal(report.totals.length, 0, 'and no money total at all');
  assert.deepEqual(report.unpriced, ['my-local-gateway/deepseek-flash'], 'it is reported as unpriced for diagnostics');
  assert.equal(report.tokens.tokens, 0, 'unpriced tokens are not folded into the priced token total');

  // A session mixing both keeps only the shipped leg.
  const mixed = foldCost([
    settlement({
      turn: 0,
      step: 0,
      provider: 'my-local-gateway',
      model: 'deepseek-flash',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
    settlement({
      turn: 0,
      step: 1,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ]);
  assert.equal(mixed.rows.length, 1);
  assert.equal(mixed.rows[0].provider, 'deepseek-official');
  assert.ok(Math.abs(mixed.rows[0].cost - 10) < 1e-9, `mixed cost was ${mixed.rows[0].cost}`);
  assert.deepEqual(mixed.unpriced, ['my-local-gateway/deepseek-flash']);
}

// ------------------------------------------------------ replace semantics ---
{
  // The same (turn, step) reported twice must replace, not double count.
  const events = [
    settlement({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
    settlement({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ];
  const replaced = foldCost(events);
  assert.ok(Math.abs(replaced.rows[0].cost - 10) < 1e-9, `replace cost was ${replaced.rows[0].cost}`);
  assert.equal(replaced.rows[0].cost, 10);

  // Incremental folding must agree with a whole-log fold.
  const state = createCostState();
  applyUsageDelta(state, events.slice(0, 1));
  applyUsageDelta(state, events.slice(1));
  const incremental = computeCost(state);
  assert.ok(Math.abs(incremental.rows[0].cost - 10) < 1e-9, 'incremental folding matches');

  // A different (turn, step) adds.
  const added = foldCost([
    ...events,
    settlement({
      turn: 1,
      step: 0,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      time: PEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
  ]);
  assert.ok(Math.abs(added.rows[0].cost - 20) < 1e-9, `add cost was ${added.rows[0].cost}`);
}

// -------------------------------------------------- attribution is required --
{
  // No `message.source` → no attribution → no rate: the sample is dropped
  // rather than folded into some other model's row.
  const events = [
    {
      type: 'assistant/message',
      seq: 0,
      time: PEAK_TIME,
      data: {
        turn: 0,
        step: 0,
        message: { role: 'assistant', source: { kind: 'model' } },
        stream: [],
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      },
    },
  ];
  const report = foldCost(events);
  assert.equal(report.rows.length, 0, 'unattributed usage is not priced');
  assert.equal(report.tokens.tokens, 0);
}

// ---------------------------------------------------------- multi-currency --
{
  const report = foldCost([
    settlement({
      turn: 0,
      step: 0,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      time: OFFPEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }),
    settlement({
      turn: 0,
      step: 1,
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      time: OFFPEAK_TIME,
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    }),
  ]);
  assert.equal(report.rows.length, 2);
  assert.equal(report.totals.length, 2, 'CNY and USD are never summed together');
  assert.equal(report.totals[0].currency, CNY, 'CNY sorts first');
  assert.ok(Math.abs(report.totals[0].cost - 5) < 1e-9);
  assert.equal(report.rows.some((row) => row.currency === USD), true);
}

console.log('cost smoke: all assertions passed');
