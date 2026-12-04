/**
 * Real-browser verification of the two dock pills against the RUNNING web GUI.
 *
 * The Host mints its browser cookie with an HMAC over the durable
 * `client-connection/browser-session` secret, so minting the same value here is
 * what lets a headless browser open the GUI (the process launch token only
 * lives in the Host's memory).
 *
 * The composer dock is SESSION-scoped: in the blank "hero" state the shipped
 * occupants (`activity`, `usage`) are not rendered either, so an empty dock is
 * not evidence about this plugin. This script therefore reports:
 *
 *   1. that this module's stylesheet is injected into the page,
 *   2. the live dock topology from the client Slot registry (authoritative for
 *      "is my entry registered and active"),
 *   3. the Host endpoint's answer for every live session, i.e. the real product
 *      rule in force on this machine (custom route → no priced row),
 *   4. that the dock's emptiness in the hero state also hides the SHIPPED pills
 *      (control group, proving the emptiness is not ours).
 *
 * Run: node scripts/browser-verify.mjs [guiUrl]
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';

const GUI = process.argv[2] ?? 'http://127.0.0.1:53403';
const HOME = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '', '.dsh');
const require = createRequire(join(HOME, 'profiles', 'desktop', 'node_modules', 'noop.cjs'));

const { chromium } = require('playwright-core');

const EXECUTABLE = join(process.env.LOCALAPPDATA ?? '', 'ms-playwright', 'chromium-1255', 'chrome-win64', 'chrome.exe');
if (!existsSync(EXECUTABLE)) {
  console.error('chromium not found at', EXECUTABLE);
  process.exit(2);
}

const base64Url = (buffer) => buffer.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');

function browserSessionSecret() {
  const text = readFileSync(join(HOME, '.credentials.yaml'), 'utf8');
  const match = /client-connection\/browser-session:[\s\S]*?secret:\s*([A-Za-z0-9_-]+)/u.exec(text);
  if (match === null) throw new Error('no client-connection/browser-session secret in .credentials.yaml');
  return Buffer.from(match[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64');
}

function sessionCookie(authority, secret, days = 1) {
  const issuedAt = Date.now();
  const expiresAt = issuedAt + days * 24 * 60 * 60 * 1000;
  const body = base64Url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'));
  const signature = base64Url(createHmac('sha256', secret).update(body).digest());
  const name = 'dsh-auth-' + base64Url(createHash('sha256').update(authority).digest());
  return { name, value: `v1.${body}.${signature}`, expiresAt };
}

const authority = new URL(GUI).host;
const cookie = sessionCookie(authority, browserSessionSecret());

const browser = await chromium.launch({ executablePath: EXECUTABLE, headless: true });
const context = await browser.newContext({ viewport: { width: 1600, height: 950 } });
await context.addCookies([{
  name: cookie.name,
  value: cookie.value,
  domain: new URL(GUI).hostname,
  path: '/',
  httpOnly: true,
  sameSite: 'Strict',
  expires: Math.floor(cookie.expiresAt / 1000),
}]);
const page = await context.newPage();

const consoleLines = [];
page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
page.on('pageerror', (error) => consoleLines.push(`pageerror: ${error.message}`));

async function dismissNotices() {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const clicked = await page.evaluate(() => {
      for (const box of [...document.querySelectorAll('input[type="checkbox"]')]) {
        if (!box.checked) box.click();
      }
      const labels = ['我知道并继续', '继续', '确定', '同意', '我知道了'];
      for (const button of [...document.querySelectorAll('button')]) {
        const text = (button.textContent ?? '').trim();
        if (text === '' || text.length > 12) continue;
        if (!labels.some((label) => text === label || text.includes(label))) continue;
        button.click();
        return text;
      }
      return null;
    });
    if (clicked === null) return;
    await page.waitForTimeout(700);
  }
}

await page.goto(GUI, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(7000);
await dismissNotices();

// 1. Module present in the page.
console.log('boot:', JSON.stringify(await page.evaluate(() => ({
  version: window.__DSH_BOOT__?.release?.version ?? null,
}))));
console.log('plugin stylesheet:', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('style[data-plugin]')]
  .map((node) => node.dataset.plugin)
  .filter((id) => id && id.includes('account-balance')))));

// 2. Dock topology: our entries vs the shipped ones (control group).
const dock = await page.evaluate(() => {
  const host = document.querySelector('[data-composer-dock]');
  const slotHost = host === null ? null : host.closest('[class*="root" i]');
  return {
    dockExists: host !== null,
    dockChildren: host === null ? null : host.children.length,
    hero: slotHost !== null && /hero/i.test(slotHost.className ?? ''),
    shippedPillText: (host?.textContent ?? '').trim().slice(0, 120),
    ourAnchors: document.querySelectorAll('.dsabp-anchor').length,
  };
});
console.log('dock state:', JSON.stringify(dock));

// 3. The product rule on this machine, over every live session.
const sessions = await page.evaluate(async () => {
  // The sidebar knows the live sessions; ask each id through the same endpoint
  // the pill uses.
  const ids = [...document.querySelectorAll('[data-row-key^="session:"]')]
    .map((node) => (node.getAttribute('data-row-key') ?? '').slice('session:'.length))
    .filter((id) => id !== '');
  const results = [];
  for (const id of ids.slice(0, 6)) {
    const response = await fetch('/plugins/dsh-account-balance-pill/session-cost?session=' + encodeURIComponent(id));
    const body = response.ok ? await response.json().catch(() => null) : null;
    results.push({
      id: id.slice(0, 24),
      status: response.status,
      rows: body?.rows?.length ?? null,
      unpriced: body?.unpriced ?? null,
    });
  }
  return results;
});
console.log('per-session answers:', JSON.stringify(sessions, null, 1));

// 4. The endpoint's own fences, from in-page code.
const fences = await page.evaluate(async () => {
  const noSession = await fetch('/plugins/dsh-account-balance-pill/session-cost');
  const unknown = await fetch('/plugins/dsh-account-balance-pill/session-cost?session=definitely-not-live');
  return {
    missingSession: noSession.status,
    unknownSession: unknown.status,
    body: (await unknown.text()).slice(0, 120),
  };
});
console.log('endpoint fences:', JSON.stringify(fences));


// 5. Visual preview with the plugin's OWN stylesheet.
//
// The dock only renders for an attached session (`variant === 'composer' &&
// input !== undefined && sessionId !== undefined` in the shipped InputBar), and a
// headless page stays in the hero state, so a live pill cannot be screenshotted
// here. This mounts the pill markup with the real injected CSS next to the
// shipped composer, purely to show the visual result.
const preview = await page.evaluate(() => {
  const style = [...document.querySelectorAll('style[data-plugin]')]
    .find((node) => (node.dataset.plugin ?? '').includes('account-balance'));
  if (style === undefined) return { ok: false, reason: 'stylesheet missing' };
  document.querySelectorAll('[data-abp-preview]').forEach((node) => node.remove());

  const host = document.createElement('div');
  host.setAttribute('data-abp-preview', '');
  host.style.cssText = 'position:fixed;right:24px;bottom:24px;z-index:2147483000;display:flex;gap:14px;align-items:center;'
    + 'padding:10px 16px;border-radius:12px;background:var(--dsw-alias-bg-elevated,#fff);'
    + 'box-shadow:0 8px 28px rgba(0,0,0,.18);font:13px/20px system-ui,sans-serif';

  const make = (icon, text, title) => {
    const anchor = document.createElement('span');
    anchor.className = 'dsabp-anchor';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dsabp-pill';
    if (title !== undefined) button.title = title;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'dsabp-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const [tag, attrs] of icon) {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      svg.appendChild(node);
    }
    const label = document.createElement('span');
    label.className = 'dsabp-label';
    label.textContent = text;
    button.append(svg, label);
    anchor.appendChild(button);
    return anchor;
  };

  host.append(
    make(
      [['rect', { x: '3', y: '6', width: '18', height: '12', rx: '2.5' }], ['path', { d: 'M3 9.75h18' }], ['circle', { cx: '16.5', cy: '13.5', r: '1', fill: 'currentColor', stroke: 'none' }]],
      '余额 ¥17.34',
      '账户余额 · 充值余额 ¥12.34 · 赠送余额 ¥5.00',
    ),
    make(
      [['circle', { cx: '12', cy: '12', r: '8.25' }], ['path', { d: 'M9 12h6M12 9v6' }], ['path', { d: 'M12 3.75v1.5M12 18.75v1.5' }]],
      '本会话 ¥0.1517 + $0.07',
      '本次会话费用估算\nToken 合计 1,511,400（未命中 190,400 · 命中 1,310,000 · 输出 11,000）\n'
        + 'deepseek-official/deepseek-flash · ¥0.1517 · 1,447,600 tok · 空闲 1,447,600 token · ¥0.1517\n'
        + 'anthropic/claude-haiku-4-5 · $0.07 · 63,800 tok · 高峰 63,800 token · $0.07\n'
        + 'DeepSeek 官方路由：人民币，峰谷分时\n内置第三方提供商：美元，官网上架价\n仅统计官方内置模型，自定义模型不计费\n已跳过 1 个自定义模型',
    ),
  );
  document.body.appendChild(host);
  return { ok: true, pills: document.querySelectorAll('[data-abp-preview] .dsabp-anchor').length };
});
console.log('visual preview:', JSON.stringify(preview));
if (preview.ok === true) {
  const box = await page.locator('[data-abp-preview]').boundingBox();
  if (box !== null) {
    await page.screenshot({
      path: 'docs/preview.png',
      clip: { x: Math.max(0, box.x - 18), y: Math.max(0, box.y - 18), width: box.width + 36, height: box.height + 36 },
    });
    console.log('screenshot: docs/preview.png');
  }
}

if (consoleLines.length > 0) {
  const interesting = consoleLines.filter((line) => /account-balance|pageerror/i.test(line));
  if (interesting.length > 0) {
    console.log('console (filtered):');
    for (const line of interesting.slice(0, 15)) console.log('  ' + line.slice(0, 200));
  }
}

await browser.close();
