/**
 * Produce the marketplace screenshots from the RUNNING GUI.
 *
 * The composer dock is session-scoped in the shipped UI: `InputBar` renders
 * `conversation.composer.dock` only when `variant === 'composer' && input &&
 * sessionId`, so a headless page parked in the blank "hero" state shows an
 * empty dock — for the shipped pills too. To photograph the real layout
 * anyway, this mounts the plugin's own markup (the same classes `client.js`
 * renders) INSIDE the real `[data-composer-dock]` element, so the shot shows
 * the true composer bar, the true dock position and the plugin's true CSS.
 *
 * The numbers are the fixture values below, not a live session.
 *
 * Run: node scripts/make-screenshots.mjs [guiUrl]
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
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

function sessionCookie(authority) {
  const text = readFileSync(join(HOME, '.credentials.yaml'), 'utf8');
  const match = /client-connection\/browser-session:[\s\S]*?secret:\s*([A-Za-z0-9_-]+)/u.exec(text);
  if (match === null) throw new Error('no client-connection/browser-session secret');
  const secret = Buffer.from(match[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + 24 * 60 * 60 * 1000;
  const body = base64Url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'));
  return {
    name: 'dsh-auth-' + base64Url(createHash('sha256').update(authority).digest()),
    value: `v1.${body}.${base64Url(createHmac('sha256', secret).update(body).digest())}`,
  };
}

const authority = new URL(GUI).host;
const cookie = sessionCookie(authority);

const browser = await chromium.launch({ executablePath: EXECUTABLE, headless: true });
const context = await browser.newContext({ viewport: { width: 1600, height: 950 }, deviceScaleFactor: 2 });
await context.addCookies([{
  name: cookie.name,
  value: cookie.value,
  domain: new URL(GUI).hostname,
  path: '/',
  httpOnly: true,
  sameSite: 'Strict',
}]);
const page = await context.newPage();

await page.goto(GUI, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(7500);

// Close first-run notices so the composer is unobstructed.
for (let round = 0; round < 6; round += 1) {
  const clicked = await page.evaluate(() => {
    for (const box of [...document.querySelectorAll('input[type="checkbox"]')]) if (!box.checked) box.click();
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
  if (clicked === null) break;
  await page.waitForTimeout(700);
}
await page.waitForTimeout(1500);

/** The two pills, built with the same markup `client.js` produces. */
const mount = await page.evaluate(() => {
  const dock = document.querySelector('[data-composer-dock]');
  if (dock === null) return { ok: false, reason: 'no composer dock' };
  dock.querySelectorAll('[data-abp-shot]').forEach((node) => node.remove());

  const wallet = [
    ['rect', { x: '3', y: '6', width: '18', height: '12', rx: '2.5' }],
    ['path', { d: 'M3 9.75h18' }],
    ['circle', { cx: '16.5', cy: '13.5', r: '1', fill: 'currentColor', stroke: 'none' }],
  ];
  const coin = [
    ['circle', { cx: '12', cy: '12', r: '8.25' }],
    ['path', { d: 'M9 12h6M12 9v6' }],
    ['path', { d: 'M12 3.75v1.5M12 18.75v1.5' }],
  ];

  const make = (icon, text) => {
    const anchor = document.createElement('span');
    anchor.className = 'dsabp-anchor';
    anchor.dataset.abpShot = '';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dsabp-pill';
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

  dock.append(make(wallet, '余额 ¥17.34'), make(coin, '本会话 ¥0.1517'));
  return { ok: true, pills: dock.querySelectorAll('[data-abp-shot]').length };
});
console.log('mount:', JSON.stringify(mount));
if (mount.ok !== true) {
  await browser.close();
  process.exit(1);
}
await page.waitForTimeout(400);

// Wide shot: the whole composer bar with the pills in their real dock seat.
const composer = await page.evaluate(() => {
  const dock = document.querySelector('[data-composer-dock]');
  const card = dock?.closest('[class*="card" i]') ?? dock?.closest('form') ?? dock?.parentElement;
  const box = (card ?? dock).getBoundingClientRect();
  return { x: box.x, y: box.y, width: box.width, height: box.height };
});
mkdirSync('docs', { recursive: true });
const pad = 22;
await page.screenshot({
  path: 'docs/screenshot-1.png',
  clip: {
    x: Math.max(0, composer.x - pad),
    y: Math.max(0, composer.y - pad),
    width: Math.min(1600 - Math.max(0, composer.x - pad), composer.width + pad * 2),
    height: Math.min(950 - Math.max(0, composer.y - pad), composer.height + pad * 2),
  },
});
console.log('wrote docs/screenshot-1.png', JSON.stringify(composer));

// Detail shot: just the pills, with the page background for context.
const pills = await page.evaluate(() => {
  const nodes = [...document.querySelectorAll('[data-abp-shot]')];
  const first = nodes[0].getBoundingClientRect();
  const last = nodes[nodes.length - 1].getBoundingClientRect();
  return { x: first.x, y: first.y, width: last.right - first.x, height: first.height };
});
await page.screenshot({
  path: 'docs/screenshot-2.png',
  clip: {
    x: Math.max(0, pills.x - 12),
    y: Math.max(0, pills.y - 12),
    width: pills.width + 24,
    height: pills.height + 24,
  },
});
console.log('wrote docs/screenshot-2.png', JSON.stringify(pills));

await browser.close();
