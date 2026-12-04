/**
 * Host half of the account-balance-pill bundle.
 *
 * Two jobs:
 *
 * 1. **Balance** — nothing. The balance is read entirely by the Client half
 *    through the shipped account Remote (`remote.account.getBalance`), the same
 *    call the Settings > Account panel uses, so no credential ever reaches the
 *    browser from here.
 *
 * 2. **Session cost** — one loopback-only endpoint,
 *    `GET /plugins/dsh-account-balance-pill/session-cost?session=<id>`,
 *    answering the estimated cost of ONE live session. The fold is incremental
 *    per session id (only events appended since the last read are processed), so
 *    steady-state work is O(new events) however long the log grows.
 *
 * The path deliberately avoids the `/api` prefix: that prefix is owned by
 * `@deepseek-ai/dsh-client-connection` as a fetch/RPC bridge with its own
 * browser-session fence, while a plugin-owned exact route under
 * `/plugins/<id>/` is answered directly and carries its own loopback fence
 * here (peer socket address, never the client-controlled Host header).
 *
 * Only costs the harness can stand behind are reported: samples whose
 * `provider/model` resolves in the shipped DeepSeek table (CNY, 峰谷) or the
 * shipped pi-ai catalog snapshot (USD) are priced; a model the user declared in
 * their own profile resolves in neither and is deliberately absent from the
 * response, so the pill shows no number for it rather than a wrong one.
 *
 * @module dsh-account-balance-pill
 */

import { applyUsageDelta, computeCost, createCostState } from './lib/cost.js';

export const SESSION_COST_PATH = '/plugins/dsh-account-balance-pill/session-cost';

/**
 * No hard dependency: the balance half is Client-only, so this Host half must
 * never be the reason it fails to load. The cost route is registered inside
 * `ctx.inject(['webServer'], …)` and waits for the carrier instead.
 */
export const inject = [];

/** In-memory per-session fold states, keyed by session id. */
const costStates = new Map();

/** Bound the cache so a long-lived process cannot accumulate dead sessions. */
const MAX_CACHED_SESSIONS = 64;

/** Write a JSON response. */
function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * Loopback fence, decided on the PEER SOCKET address (never the
 * client-controllable Host header). IPv4-mapped IPv6 is normalized.
 * @param {string | undefined} address - socket remote address.
 */
function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  const value = address.toLowerCase();
  if (value === '::1') return true;
  const ipv4 = value.startsWith('::ffff:') ? value.slice(7) : value;
  const octets = ipv4.split('.');
  // 127/8 only: every 127.x.y.z is loopback, nothing else is.
  return octets.length === 4
    && octets[0] === '127'
    && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** Refuse non-GET and non-loopback callers before any work. */
function rejectForeignCaller(req, res) {
  if (req.method !== 'GET') {
    json(res, 405, { ok: false, error: 'method-not-allowed' });
    return true;
  }
  if (isLoopbackAddress(req.socket === undefined ? undefined : req.socket.remoteAddress)) return false;
  json(res, 403, { ok: false, error: 'forbidden' });
  return true;
}

/**
 * Enumerate a live session's events from an offset across session shapes: the
 * count is `session.seq` and each event is read with `session.eventAt(seq)`
 * (0-based), the same reads the shipped token meter uses. Older shapes that
 * keep an `events` array are still accepted.
 * @param {any} session - live session.
 * @param {number} from - first seq to read.
 */
function liveSessionEvents(session, from) {
  if (Array.isArray(session.events)) {
    return { count: session.events.length, events: session.events.slice(from) };
  }
  const total = typeof session.seq === 'number' ? session.seq : 0;
  if (typeof session.eventAt !== 'function') return { count: 0, events: [] };
  const events = [];
  for (let seq = from; seq < total; seq += 1) {
    const event = session.eventAt(seq);
    if (event !== undefined) events.push(event);
  }
  return { count: total, events };
}

/** Drop the least-recently-used fold states once the cache is over its bound. */
function trimCache(keep) {
  if (costStates.size <= MAX_CACHED_SESSIONS) return;
  for (const id of costStates.keys()) {
    if (costStates.size <= MAX_CACHED_SESSIONS) break;
    if (id === keep) continue;
    costStates.delete(id);
  }
}

/**
 * Fold the events added since the last read for one live session.
 * @param {any} sessions - the harness `sessions` service.
 * @param {string} sessionId - session to price.
 * @returns {object | null} the cost report, or null when the session is not live.
 */
export function foldSessionCost(sessions, sessionId) {
  if (sessions === undefined || sessions === null || typeof sessions.list !== 'function') return null;
  let session = null;
  for (const candidate of sessions.list()) {
    if (candidate.id === sessionId) {
      session = candidate;
      break;
    }
  }
  if (session === null) return null;

  let state = costStates.get(sessionId);
  if (state === undefined) state = createCostState();
  // Re-key so iteration order tracks recent use.
  costStates.delete(sessionId);
  costStates.set(sessionId, state);

  const { count, events } = liveSessionEvents(session, state.consumed);
  if (state.consumed > count) {
    // The log was replaced under us (restore/fork): recompute from scratch.
    state = createCostState();
    costStates.set(sessionId, state);
    applyUsageDelta(state, liveSessionEvents(session, 0).events);
    state.consumed = count;
  } else if (state.consumed < count) {
    applyUsageDelta(state, events);
    state.consumed = count;
  }
  trimCache(sessionId);

  const report = computeCost(state);
  return { ...report, events: count };
}

/**
 * Answer one cost request.
 * @param {any} ctx - plugin context.
 * @param {any} req - HTTP request.
 * @param {any} res - HTTP response.
 */
async function handleSessionCost(ctx, req, res) {
  if (rejectForeignCaller(req, res)) return;
  try {
    const url = new URL(req.url === undefined ? '/' : req.url, 'http://loopback');
    const sessionId = url.searchParams.get('session');
    if (sessionId === null || sessionId === '') {
      json(res, 400, { ok: false, error: 'missing-session', message: '?session=<id> is required' });
      return;
    }
    const report = foldSessionCost(ctx.get('sessions'), sessionId);
    if (report === null) {
      json(res, 404, { ok: false, error: 'unknown-session', message: `session "${sessionId}" is not live` });
      return;
    }
    json(res, 200, { ok: true, sessionId, estimated: true, updatedAt: Date.now(), ...report });
  } catch (error) {
    ctx.logger?.warn?.(`account-balance-pill: session cost failed: ${String(error)}`);
    json(res, 500, { ok: false, error: 'internal', message: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Register the cost route. Everything is optional: without a web server there
 * is no browser to answer, and without the sessions service the route reports
 * "unknown session" instead of failing activation.
 * @param {any} ctx - plugin context.
 */
export function apply(ctx) {
  ctx.inject(['webServer'], (child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact',
      path: SESSION_COST_PATH,
      handler: (req, res) => handleSessionCost(child, req, res),
    }), 'account-balance-pill: session cost route');
  });
  // A session that ends should not keep its fold state alive.
  ctx.on('session/disposed', (session) => {
    if (session !== null && session !== undefined && typeof session.id === 'string') costStates.delete(session.id);
  });
}
