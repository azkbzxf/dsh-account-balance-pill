/**
 * Offline harness for the session-cost pill half of client.js.
 *
 * Verifies the product rule end to end at the render boundary:
 *   - only Host-priced (shipped) models produce a visible amount,
 *   - a report with no priced row shows NO pill at all (never "¥0.00"),
 *   - CNY and USD totals are shown side by side, never summed,
 *   - the tooltip carries the per-model breakdown and the "custom models are
 *     not priced" note,
 *   - a failing endpoint hides the pill instead of throwing into the dock.
 *
 * Run: node test/cost-harness.mjs client.js
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const CLIENT_PATH = process.argv[2];
if (!CLIENT_PATH) throw new Error('usage: node test/cost-harness.mjs <client.js>');

// ------------------------------------------------------------- environment --
const createdStyles = [];
const pendingEffects = [];
let moduleFactory = null;

const documentStub = {
  visibilityState: 'visible',
  head: { appendChild(tag) { createdStyles.push(tag); } },
  createElement(tag) { return { tag, dataset: {}, textContent: '' }; },
  querySelector() { return null; },
  addEventListener() {},
  removeEventListener() {},
};

const React = {
  createElement(type, props, ...children) {
    return { type, props: Object.assign({}, props || {}, { children: children.length <= 1 ? children[0] : children }) };
  },
  memo(fn) { return fn; },
  Component: class Component {
    constructor(props) { this.props = props; this.state = {}; }
    setState() {}
  },
  useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); },
  useEffect(fn) { pendingEffects.push(fn); },
  useState(initial) { return [initial, () => {}]; },
};

globalThis.window = globalThis;
globalThis.window.__ModuleLoader__ = { load(definition) { moduleFactory = definition.factory; } };
globalThis.window.__DSH_BOOT__ = { release: { version: '2.0.24-next' } };
globalThis.document = documentStub;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};

const RealSetInterval = globalThis.setInterval;
const RealClearInterval = globalThis.clearInterval;
globalThis.setInterval = (...args) => RealSetInterval(...args);
globalThis.clearInterval = (...args) => RealClearInterval(...args);

await import(pathToFileURL(CLIENT_PATH).href);
assert.ok(moduleFactory, 'client module registered a factory');

const require = (name) => {
  if (name === 'react') return React;
  throw new Error(`unexpected require(${name})`);
};
const plugin = moduleFactory(require);

// ------------------------------------------------------------------- mocks --
let costCalls = [];
let costBehavior = 'ready';
let costPayload = null;

globalThis.fetch = async (url) => {
  costCalls.push(String(url));
  if (costBehavior === 'throw') throw new Error('network down');
  if (costBehavior === 'offline') return { ok: false, status: 404, async json() { return {}; } };
  if (costBehavior === 'bad') return { ok: false, status: 500, async json() { return {}; } };
  return { ok: true, status: 200, async json() { return costPayload; } };
};

let capturedCost = null;
const ctx = {
  get() { return undefined; },
  effect(callback) { const cleanup = callback(); return cleanup; },
  slots: {
    inject(owner, callback) { const cleanup = callback(); return typeof cleanup === 'function' ? cleanup : () => {}; },
    register(options, component) {
      if (options.id === 'session-cost') capturedCost = { options, component };
      return () => {};
    },
  },
  locale: {
    getSnapshot() { return { active: 'zh' }; },
    register() { return () => {}; },
  },
  inject(deps, callback) { callback({}); },
};

plugin.apply(ctx);
assert.ok(capturedCost, 'cost pill registered');
assert.equal(capturedCost.options.name, 'conversation.composer.dock');
assert.equal(capturedCost.options.id, 'session-cost');
assert.equal(capturedCost.options.order, 6, 'sits right after the balance pill');
assert.equal(capturedCost.options.locale, 'accountBalance');

const store = capturedCost.options.inject().store;
const flush = async () => {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
};

// ------------------------------------------------------------- rendering ---
const Component = capturedCost.component;

function findText(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(findText).join('');
  return findText(node.props && node.props.children);
}

function findButton(node) {
  if (node === null || node === undefined || typeof node !== 'object') return null;
  if (node.type === 'button') return node;
  const children = node.props && node.props.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findButton(child);
      if (found) return found;
    }
    return null;
  }
  return findButton(children);
}

const translations = {
  zh: {
    costLabel: '本会话 {amount}',
    costTitle: '本次会话费用估算',
    costEstimate: '估算值，按官方价目表计算',
    costRatesDeepSeek: 'DeepSeek 官方路由：人民币，峰谷分时',
    costRatesCatalog: '内置第三方提供商：美元，官网上架价',
    costTokens: 'Token 合计 {total}（未命中 {input} · 命中 {read} · 输出 {output}）',
    costPeak: '高峰 {tokens} token · {cost}',
    costOffpeak: '空闲 {tokens} token · {cost}',
    costNoModel: '仅统计官方内置模型，自定义模型不计费',
    costUnpriced: '已跳过 {count} 个自定义模型',
    updatedAt: '更新于 {time}',
    costFailed: '费用读取失败，正在重试',
  },
};

function t(key, params) {
  let template = translations.zh[key];
  if (typeof template !== 'string') return key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
}

function render(locale = 'zh', sessionId = 'session-1') {
  pendingEffects.length = 0;
  const wrapper = Component({
    store,
    t: locale === 'zh' ? t : (key) => key,
    useProjection: () => ({ steps: 3 }),
    useSession: (selector) => selector({ sessionId }),
  });
  assert.ok(wrapper && wrapper.props && wrapper.props.children, 'entry renders a boundary');
  const inner = wrapper.props.children;
  const tree = inner.type(inner.props);
  const cleanups = pendingEffects.map((fn) => fn()).filter((cleanup) => typeof cleanup === 'function');
  cleanups.forEach((cleanup) => cleanup());
  return tree;
}

/**
 * Render the way the real slot runtime does: a session-scoped slot hands the
 * entry a `sessionId` PROP (the standard prop the client Slot catalog lists),
 * so this path must work without `useSession` at all.
 */
function renderWithSessionProp(locale, sessionId) {
  pendingEffects.length = 0;
  const wrapper = Component({
    store,
    t: locale === 'zh' ? t : (key) => key,
    useProjection: () => ({ steps: 3 }),
    sessionId,
  });
  const inner = wrapper.props.children;
  const tree = inner.type(inner.props);
  const cleanups = pendingEffects.map((fn) => fn()).filter((cleanup) => typeof cleanup === 'function');
  cleanups.forEach((cleanup) => cleanup());
  return tree;
}

// -------------------------------------------------------- payload fixtures --
/** A report shaped exactly like the Host half answers. */
function report({ rows, totals, tokens, unpriced = [] }) {
  return {
    ok: true,
    sessionId: 'session-1',
    estimated: true,
    updatedAt: Date.UTC(2026, 11, 4, 12, 0, 0),
    rows,
    totals,
    tokens: tokens ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      tokens: rows.reduce((sum, row) => sum + row.tokens, 0),
    },
    unpriced,
    events: 42,
  };
}

const DEEPSEEK_ROW = {
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  currency: 'CNY',
  priceKey: 'deepseek-flash',
  inputTokens: 120_000,
  outputTokens: 8_000,
  cacheReadTokens: 900_000,
  cacheWriteTokens: 0,
  tokens: 1_028_000,
  cost: 0.0182,
  peakTokens: 0,
  offpeakTokens: 1_028_000,
  peakCost: 0,
  offpeakCost: 0.0182,
};

// --------------------------------------------------------------- behaviour --
assert.equal(render('zh'), null, 'no session yet → nothing rendered');

store.setSession('session-1');
store.activate();
await flush();
assert.ok(costCalls.length >= 1, 'polled the cost endpoint');
assert.match(costCalls[0], /\/plugins\/dsh-account-balance-pill\/session-cost\?session=session-1$/);

// An empty report (no priced model) must not render a ¥0 pill.
costPayload = report({ rows: [], totals: [], unpriced: ['my-gateway/deepseek-flash'] });
store.refresh('manual');
await flush();
assert.equal(store.getSnapshot().phase, 'empty');
assert.equal(render('zh'), null, 'a session with only custom models shows NO cost pill');

// A priced DeepSeek row renders the amount.
costPayload = report({ rows: [DEEPSEEK_ROW], totals: [{ currency: 'CNY', cost: 0.0182 }] });
store.refresh('manual');
await flush();
assert.equal(store.getSnapshot().phase, 'ready');
let tree = render('zh');
assert.ok(tree !== null, 'priced session renders the pill');
let label = findText(tree);
assert.ok(label.includes('本会话'), `label prefix: ${label}`);
assert.ok(label.includes('¥0.0182'), `sub-cent amount keeps 4 decimals: ${label}`);

// The session-scoped slot's own `sessionId` prop works without `useSession`:
// that is the shape the real slot runtime passes.
assert.equal(store.getSnapshot().sessionId, 'session-1');
const propTree = renderWithSessionProp('zh', 'session-1');
assert.ok(propTree !== null, 'renders from the sessionId prop alone');
assert.ok(findText(propTree).includes('¥0.0182'));

let button = findButton(tree);
assert.equal(button.props['aria-label'], button.props.title, 'aria-label mirrors the tooltip');
assert.ok(button.props.title.includes('DeepSeek 官方路由'), 'tooltip names the CNY rate source');
assert.ok(button.props.title.includes('仅统计官方内置模型'), 'tooltip states the custom-model rule');
assert.ok(button.props.title.includes('deepseek-official/deepseek-flash'), 'tooltip has the per-model row');
assert.ok(button.props.title.includes('空闲 1,028,000 token'), 'tooltip splits peak/off-peak');

// The unpriced list is a count, never money.
costPayload = report({
  rows: [DEEPSEEK_ROW],
  totals: [{ currency: 'CNY', cost: 0.0182 }],
  unpriced: ['my-gateway/deepseek-flash', 'my-gateway/qwen3-private'],
});
store.refresh('manual');
await flush();
button = findButton(render('zh'));
assert.ok(button.props.title.includes('已跳过 2 个自定义模型'), `unpriced count: ${button.props.title}`);
assert.ok(!button.props.title.includes('my-gateway'), 'unpriced rows are not printed as priced models');

// Two currencies stay two amounts, never one sum.
const USD_ROW = {
  provider: 'anthropic',
  model: 'claude-haiku-4-5',
  currency: 'USD',
  priceKey: 'claude-haiku-4-5',
  inputTokens: 500_000,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  tokens: 500_000,
  cost: 0.5,
  peakTokens: 0,
  offpeakTokens: 500_000,
  peakCost: 0,
  offpeakCost: 0.5,
};
costPayload = report({
  rows: [USD_ROW, DEEPSEEK_ROW],
  totals: [{ currency: 'CNY', cost: 0.0182 }, { currency: 'USD', cost: 0.5 }],
});
store.refresh('manual');
await flush();
label = findText(render('zh'));
assert.ok(label.includes('¥0.0182 + $0.50'), `mixed currencies stay separate: ${label}`);
button = findButton(render('zh'));
assert.ok(button.props.title.includes('内置第三方提供商'), 'tooltip names the USD rate source');

// A large amount groups digits and keeps 2 decimals.
costPayload = report({
  rows: [{ ...DEEPSEEK_ROW, cost: 1234.5678, tokens: 40_000_000 }],
  totals: [{ currency: 'CNY', cost: 1234.5678 }],
});
store.refresh('manual');
await flush();
label = findText(render('zh'));
assert.ok(label.includes('¥1,234.57'), `large amount formatting: ${label}`);

// A malformed row is dropped by the client guard, not rendered.
costPayload = report({
  rows: [{ provider: 'deepseek-official', model: 'deepseek-flash', currency: 'CNY', cost: 'not-a-number', tokens: 5 }],
  totals: [{ currency: 'CNY', cost: 1 }],
});
store.refresh('manual');
await flush();
assert.equal(render('zh'), null, 'a row without a finite cost is ignored');

// A failing endpoint keeps the last good value but marks it stale.
costPayload = report({ rows: [DEEPSEEK_ROW], totals: [{ currency: 'CNY', cost: 0.0182 }] });
store.refresh('manual');
await flush();
costBehavior = 'bad';
store.refresh('manual');
await flush();
let snapshot = store.getSnapshot();
assert.equal(snapshot.error, true, 'failure is flagged');
assert.equal(snapshot.phase, 'ready', 'last good value survives a failed read');
button = findButton(render('zh'));
assert.equal(button.props['data-error'], 'true');
assert.ok(button.props.title.includes('费用读取失败'), 'tooltip reports the failure');

// A 404 (session not live yet) empties the pill instead of erroring.
costBehavior = 'offline';
store.refresh('manual');
await flush();
assert.equal(store.getSnapshot().phase, 'empty');

// Recovering works.
costBehavior = 'ready';
costPayload = report({ rows: [DEEPSEEK_ROW], totals: [{ currency: 'CNY', cost: 0.0182 }] });
store.refresh('manual');
await flush();
assert.equal(store.getSnapshot().phase, 'ready');
assert.ok(findText(render('zh')).includes('¥0.0182'));

// Switching session resets the report and re-targets the endpoint.
const before = costCalls.length;
costPayload = report({ rows: [], totals: [], unpriced: [] });
store.setSession('session-2');
await flush();
assert.ok(costCalls.length > before, 'a new session triggers a new read');
assert.match(costCalls[costCalls.length - 1], /session=session-2$/);
assert.equal(render('zh', 'session-2'), null, 'the new session starts with no priced rows');

// An English locale falls back to the English dictionary when the locale
// service has no entry for the key.
costPayload = report({ rows: [DEEPSEEK_ROW], totals: [{ currency: 'CNY', cost: 0.0182 }] });
store.setSession('session-3');
await flush();
assert.equal(findText(render('en', 'session-3')).trim(), 'Session ¥0.0182');

// The store survives a throwing fetch without leaking an unhandled rejection.
costBehavior = 'throw';
store.setSession('session-4');
await flush();
assert.equal(store.getSnapshot().error, true);
assert.equal(render('zh', 'session-4'), null);

store.deactivate();
store.dispose();

console.log('cost pill harness: all assertions passed');
process.exit(0);
