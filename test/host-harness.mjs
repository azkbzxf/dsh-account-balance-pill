/**
 * Offline checks for the Host half: the route registration and the live-session
 * fold, driven by fake `sessions`/`webServer` services.
 *
 * Run: node test/host-harness.mjs
 */
import assert from 'node:assert/strict';
import { apply, inject, SESSION_COST_PATH, foldSessionCost } from '../index.js';

assert.deepEqual(inject, [], 'the Host half declares no hard dependency, so a missing service cannot kill the balance pill');
assert.equal(SESSION_COST_PATH, '/plugins/dsh-account-balance-pill/session-cost');

/** One `assistant/message` settlement, in the shape the durable log stores. */
function settlement({ seq, turn = 0, step = 0, provider, model, time, usage }) {
  return {
    type: 'assistant/message',
    seq,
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

const PEAK_TIME = Date.UTC(2026, 9, 1, 2, 0, 0);

/** A live-session stand-in exposing the `seq` + `eventAt` shape the plugin reads. */
function fakeSession(id, events) {
  return {
    id,
    seq: events.length,
    eventAt(seq) {
      return events[seq];
    },
  };
}

// --------------------------------------------------------- route wiring ----
{
  const routes = [];
  const ctx = {
    logger: { warn() {}, info() {} },
    effect(callback) {
      const cleanup = callback();
      return cleanup;
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['webServer']);
      callback({
        webServer: { register(route) { routes.push(route); return () => {}; } },
        effect(callback) { return callback(); },
      });
    },
    on(name) {
      assert.equal(name, 'session/disposed');
    },
  };
  apply(ctx);
  assert.equal(routes.length, 1, 'one route registered');
  assert.equal(routes[0].kind, 'exact');
  assert.equal(routes[0].path, SESSION_COST_PATH);
}

// ------------------------------------------------------ live session fold ---
{
  const events = [
    settlement({ seq: 0, provider: 'deepseek-official', model: 'deepseek-flash', time: PEAK_TIME, usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } }),
  ];
  const session = fakeSession('live-1', events);
  const sessions = { list: () => [session] };

  const first = foldSessionCost(sessions, 'live-1');
  assert.ok(first !== null);
  assert.equal(first.rows.length, 1);
  assert.equal(first.rows[0].currency, 'CNY');
  assert.ok(Math.abs(first.rows[0].cost - 10) < 1e-9, `peak cost was ${first.rows[0].cost}`);
  assert.equal(first.events, 1);

  // Incremental: appending one more settlement only processes the new event.
  events.push(settlement({ seq: 1, turn: 1, provider: 'deepseek-official', model: 'deepseek-flash', time: PEAK_TIME, usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } }));
  session.seq = events.length;
  const second = foldSessionCost(sessions, 'live-1');
  assert.ok(Math.abs(second.rows[0].cost - 20) < 1e-9, `incremental cost was ${second.rows[0].cost}`);
  assert.equal(second.events, 2);

  // A log replaced under us (restore/fork) is recomputed, not double counted.
  events.length = 1;
  session.seq = 1;
  const rewound = foldSessionCost(sessions, 'live-1');
  assert.ok(Math.abs(rewound.rows[0].cost - 10) < 1e-9, `rewound cost was ${rewound.rows[0].cost}`);

  // An unknown session is not live: null, so the route answers 404.
  assert.equal(foldSessionCost(sessions, 'nope'), null);
  // A profile with no sessions service must not throw.
  assert.equal(foldSessionCost(undefined, 'live-1'), null);
}

// ------------------------------------------- custom model stays unpriced ----
{
  const events = [
    settlement({ seq: 0, provider: 'my-own-gateway', model: 'deepseek-flash', time: PEAK_TIME, usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } }),
  ];
  const report = foldSessionCost({ list: () => [fakeSession('custom-1', events)] }, 'custom-1');
  assert.equal(report.rows.length, 0, 'a custom route is not priced');
  assert.equal(report.totals.length, 0, 'and contributes no money total');
  assert.deepEqual(report.unpriced, ['my-own-gateway/deepseek-flash']);
}

// ------------------------------------------------------------- HTTP layer ---
{
  const { apply: applyAgain } = await import('../index.js');
  let handler = null;
  const ctx = {
    logger: { warn() {} },
    effect(callback) {
      return callback();
    },
    inject(deps, callback) {
      callback({
        webServer: { register(route) { handler = route.handler; return () => {}; } },
        effect(callback2) { return callback2(); },
        // A child context inherits the parent's service lookups.
        get: (key) => ctx.get(key),
        logger: ctx.logger,
      });
    },
    on() {},
    get(key) {
      if (key !== 'sessions') return undefined;
      return {
        list: () => [fakeSession('http-1', [
          settlement({ seq: 0, provider: 'deepseek-official', model: 'deepseek-flash', time: PEAK_TIME, usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } }),
        ])],
      };
    },
  };
  applyAgain(ctx);
  assert.ok(handler !== null);

  /** Minimal response recorder. */
  function response() {
    return {
      status: 0,
      body: '',
      headers: null,
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { this.body = body; },
    };
  }

  // Loopback GET with a session → 200 + the priced payload.
  const ok = response();
  await handler({ method: 'GET', url: `${SESSION_COST_PATH}?session=http-1`, socket: { remoteAddress: '127.0.0.1' }, headers: {} }, ok);
  assert.equal(ok.status, 200);
  const payload = JSON.parse(ok.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.sessionId, 'http-1');
  assert.equal(payload.rows[0].provider, 'deepseek-official');
  assert.ok(Math.abs(payload.rows[0].cost - 10) < 1e-9);

  // IPv4-mapped IPv6 loopback is accepted too.
  const mapped = response();
  await handler({ method: 'GET', url: `${SESSION_COST_PATH}?session=http-1`, socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} }, mapped);
  assert.equal(mapped.status, 200);

  // A non-loopback peer is refused before any session work.
  const foreign = response();
  await handler({ method: 'GET', url: `${SESSION_COST_PATH}?session=http-1`, socket: { remoteAddress: '10.1.2.3' }, headers: {} }, foreign);
  assert.equal(foreign.status, 403);

  // Non-GET is refused.
  const post = response();
  await handler({ method: 'POST', url: `${SESSION_COST_PATH}?session=http-1`, socket: { remoteAddress: '127.0.0.1' }, headers: {} }, post);
  assert.equal(post.status, 405);

  // No session id → 400; unknown session → 404.
  const missing = response();
  await handler({ method: 'GET', url: SESSION_COST_PATH, socket: { remoteAddress: '127.0.0.1' }, headers: {} }, missing);
  assert.equal(missing.status, 400);

  const unknown = response();
  await handler({ method: 'GET', url: `${SESSION_COST_PATH}?session=gone`, socket: { remoteAddress: '127.0.0.1' }, headers: {} }, unknown);
  assert.equal(unknown.status, 404);
}

console.log('host harness: all assertions passed');
