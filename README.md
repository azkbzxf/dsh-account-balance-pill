# dsh-account-balance-pill

A [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) plugin that puts two money readouts in the composer bottom bar — the stat row under the message box that already carries `N turns · M steps`, tokens/s, token usage and the context ring:

1. the remaining balance of the signed-in DeepSeek account, and
2. **the estimated API cost of the current session** — the feature modelled on [`dsh-session-cost`](https://github.com/KIDLi1412/dsh-session-cost).

```
[welcome] 余额 ¥12.34   [coin] 本会话 ¥0.42   [stats] 1 轮 160 步 · 254 tok/s   [usage] 10.9M tok · 缓存命中 98%   (ring) 9%
```

![Both pills rendered with the plugin's own stylesheet inside the running GUI](docs/preview.png)

- Package name: `dsh-account-balance-pill`
- Shape: one DSH **bundle** — a Host row inserted by `dsh.bundle.patch` plus a Web Client half; no dependencies, no build step
- Rendering: two entries in the slot `conversation.composer.dock` — `account-balance` (order 5) and `session-cost` (order 6)
- Balance data: the account Remote that ships with DSH (`ctx.get('remote.account').getBalance(...)`, the same call **Settings → Account** makes). The plugin stores nothing, reads no credential file, and makes no DeepSeek network request of its own.
- Cost data: one loopback-only endpoint served by this bundle's Host half, folding the live session's event log. No credential, no outbound call.

## The rule that matters / 计费口径

> **Only the models the harness ships are priced. Anything you added to your own profile is left out entirely.**

| Route | Priced? | Rate source | Currency |
| --- | --- | --- | --- |
| `deepseek-official`, `deepseek-account` (the two shipped DeepSeek adapters) | yes | official DeepSeek 模型&价格 page, peak/off-peak | CNY |
| built-in third-party providers of the shipped pi-ai catalog (`openai`, `anthropic`, `google`, `openrouter`, `xai`, `groq`, …) | yes | that catalog's own list price (`cost` field) | USD |
| **any provider you declared yourself** (a gateway, a proxy, a local model, a corporate endpoint) | **no** | — | — |
| any model id neither table lists | no | — | — |

A session that ran only on your own route therefore shows **no cost pill at all** — not `¥0.00`. A session that mixed both shows only the shipped leg, and the tooltip states how many custom models were skipped. This is deliberate: a wrong number is worse than no number.

Checks behind the two tables:

- DeepSeek CNY rates: `deepseek-flash` cache-hit 0.02 / cache-miss 1 / output 4 (off-peak), exactly double at peak; `deepseek-v4-pro` 0.15 / 4.5 / 13.5 (off-peak), double at peak. Peak windows are Beijing **weekday 09:00–12:00 and 14:00–18:00**; nights, weekends and statutory holidays bill at the off-peak rate. Earlier price eras (pre-2026-08-17 flat rates, the 2026-08-17→09-09 V4 era, and the 2026-09-10 V4.1 cutover) each keep their own table, so a long session is never repriced retroactively.
- Third-party USD rates come from the pi-ai catalog shipped with the running DSH (`@earendil-works/pi-ai` → `providers/data/*.json`), snapshotted into [`lib/pricing-catalog.js`](lib/pricing-catalog.js) at build time — 35 providers, ~1 480 models. Regenerate after a DSH upgrade:

  ```sh
  ELECTRON_RUN_AS_NODE=1 "<dsh executable>" scripts/gen-catalog.mjs "$DSH_INSTALL_DIR"
  ```

## What it shows / 显示规则

### Balance

| Account state | Bottom bar |
| --- | --- |
| Signed in with a balance | Wallet icon + `余额 ¥12.34`; tooltip with the topped-up / granted breakdown, last-update time and a click-to-refresh hint |
| Signed out, or no account grant (the Remote returns `null`) | Nothing — no placeholder, no error |
| Read failure (offline, host refused) | Keeps the last known value, dimmed as stale; stays hidden if no value was ever read |
| Currencies | `¥` for CNY and `$` for USD; topped-up + granted are combined per currency, CNY first |

Amounts truncate to cents, matching the official Settings page, so the pill never shows more money than is available; thousands are grouped; `0` shows `¥0.00` and anything under one cent shows `<¥0.01`.

### Session cost

| Session state | Bottom bar |
| --- | --- |
| Ran on shipped models | Coin icon + `本会话 ¥0.42` |
| Ran only on custom models | **nothing** (the tooltip rule is stated in the docs, not fabricated as ¥0) |
| No usage yet | nothing |
| Endpoint or session unavailable | nothing; the last good value survives a later failure, dimmed |
| Mixed CNY + USD | `¥0.031 + $0.50` — two currencies are never summed |

Tooltip contents: the estimate disclaimer, total tokens (cache miss / cache hit / output), one line per model with its cost, token count and peak/off-peak split, which rate table applied, the "shipped models only" rule, the skipped-custom-model count, and the last-update time.

Amount formatting: ≥ 1 unit keeps 2 decimals with thousands grouping (`¥1,234.57`); under 1 unit keeps up to 4 decimals with trailing zeros trimmed to 2 (`¥0.0182`), so a cheap turn never reads as `¥0.02` and a non-zero cost never collapses to `¥0.00`.

## How the cost is computed / 算法

The Host half folds the live session's durable event log incrementally, per session id, so steady-state work is O(new events):

1. A usage sample is taken from `assistant/message` (`data.usage`) — the same settlement the harness itself bills from.
2. It is attributed to `data.message.source.provider` + `.model`. A sample with no attribution is **dropped**, never guessed.
3. Samples fold per `provider/model`; a repeat for the same `(turn, step)` **replaces** the earlier one instead of double counting — the same replace semantics the shipped `tokenUsage` projection uses.
4. Each sample lands in its billing period (`peak` / `offpeak` / the two earlier eras), then each period's buckets are priced at that period's rate.
5. Rows whose route resolves in neither table are excluded from both the rows and the token total, and reported only as an `unpriced` diagnostic list.

Endpoint:

```
GET /plugins/dsh-account-balance-pill/session-cost?session=<session id>
```

Answered only for a loopback peer socket (127/8 or `::1`, IPv4-mapped form included) and only for `GET`; a non-loopback caller gets 403 before any session work, a non-GET gets 405, a missing id 400, an unknown or dead session 404. The path avoids the `/api` prefix on purpose: that prefix is owned by `@deepseek-ai/dsh-client-connection` as an RPC bridge with its own browser-session fence, so a plugin route there is not reachable by plain fetch.

## Refresh / 刷新时机

Balance — on mount; every 30 s while visible; 1.5 s after a turn completes; on focus/visibility when older than 15 s; as soon as a late-loading account Remote appears; on click.

Cost — on mount and on session switch; every 30 s while visible; 0.8 s after a turn completes (a completed turn is when a new settlement lands); on focus/visibility; on click.

Each kind keeps one request in flight, spaces automatic requests ≥ 3 s apart, and backs off exponentially from 4 s to 60 s after failures.

## Install / 安装

```sh
dsh plugin --profile <profile> add github:azkbzxf/dsh-account-balance-pill
```

A newly added bundle activates on the running instance. Replacing an already-installed copy needs a DSH restart for the fresh client bundle to be served.

Inside DSH Desktop's plugin manager:

```json
{ "action": "install_bundle", "target": "D:\\path\\to\\dsh-account-balance-pill" }
```

Remove:

```sh
dsh plugin --profile <profile> remove dsh-account-balance-pill
```

## Compatibility / 兼容性

- Targets the DSH Web GUI shared by DSH Desktop and `dsh web`, verified on DSH Desktop 2.0.24-next with client packages `0.2.2-rc.5`.
- Uses only supported extension points: the list slot `conversation.composer.dock`, the shipped account Remote, and one exact web-server route. It never replaces existing UI, reads another plugin's DOM, or appends to `document.body`.
- Styles use Harness theme tokens only (`--dsw-*` / `--dsh-*`), so light/dark and font-size changes are inherited. All visible text goes through the DSH client locale service (zh/en).
- Every dependency is optional: no account Remote → the balance pill stays hidden; no cost endpoint → the cost pill stays hidden; a render failure is caught by an error boundary per entry, so the rest of the dock is unaffected.
- The Host half declares **no** hard dependency (`export const inject = []`) and waits for `webServer` via `ctx.inject`, so it can never be the reason the client half fails to load.
- The account service is read through the service registry (`ctx.get('remote.account')`) because the `ctx.remote.account` property chain is only readable from contexts that declare that dependency explicitly.

## Renderer configuration / 可调参数

Balance poll interval (ms, clamped to 5 s – 1 h):

```js
window.__DSH_ACCOUNT_BALANCE__ = { intervalMs: 60000 };
```

## Development / 开发

```sh
npm run check      # syntax-check every shipped file
npm test           # cost fold + both offline render harnesses
npm run gen:catalog  # resnapshot the third-party rate table from the installed pi-ai
```

| Test | Covers |
| --- | --- |
| [`scripts/cost-smoke.mjs`](scripts/cost-smoke.mjs) | peak/off-peak/legacy pricing, cache-hit vs miss, third-party USD rows, custom routes absent, replace-not-add, mixed currencies |
| [`test/harness.mjs`](test/harness.mjs) | balance pill: slot registration, locale, request metadata, formatting, hidden/stale states, timers |
| [`test/cost-harness.mjs`](test/cost-harness.mjs) | cost pill: no priced row → no pill, sub-cent formatting, multi-currency, tooltip contract, failure states, session switch |
| [`test/host-harness.mjs`](test/host-harness.mjs) | route wiring, incremental fold, log rewind, loopback/method/session-id fences |

Verification against the running GUI (real Chromium, real slot runtime; mints the loopback browser cookie from this Home's `client-connection/browser-session` secret, since the launch token only lives in the Host's memory):

```sh
node scripts/browser-verify.mjs
```

It reports the injected stylesheet, the live dock state, the Host's answer for every live session (the product rule in force on this machine), the endpoint fences, and a visual preview of both pills rendered with the plugin's own CSS (`scripts/verify-pill.png`).

Note that the composer dock is session-scoped in the shipped UI: it only renders entries while an attached session's composer is shown, so a headless page sitting in the blank "hero" state shows an empty dock for the shipped pills too.

File map: `client.js` — Client half (both pills, stores, formatting, styles); `index.js` — Host half (cost route, per-session fold cache); `lib/cost.js` — pure fold + rate tables; `lib/pricing-catalog.js` — generated USD snapshot; `scripts/gen-catalog.mjs` — its generator; `cordis.patch.yml` — the bundle patch; `locale/{en,zh}.json` — plugin-list metadata; `icon.svg` — artwork.

## Known limitations / 已知限制

- The balance comes from the DeepSeek account platform and lags the ledger by a few seconds.
- Cost is an **estimate** from published list prices: it ignores free tiers, promotional credits, per-account discounts and provider-side rounding. Cache-hit volume is priced only as far as the provider reports the `cacheReadTokens` bucket.
- Third-party rates are a snapshot taken from the pi-ai catalog at build time. After a DSH upgrade that bumps the catalog, rerun `npm run gen:catalog` to pick up new models and prices.
- A model the user declared in their profile is never priced — by design. Its usage is reported only as a count of skipped routes.
- The dock row renders only while a session's composer is visible (existing behaviour of the shipped slot).

## License

MIT.
