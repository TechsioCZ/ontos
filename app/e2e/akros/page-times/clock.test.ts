import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { Host } from '@e2e-dev/core';
import { launch } from '@e2e-dev/core';
import type { WebFixtures } from '@e2e-dev/web';
import { web } from '@e2e-dev/web';
import { LAYOUTS } from '../lib/layouts.ts';
import type { PageKind } from './clock.ts';
import { startPageClock, visit } from './clock.ts';

/** Small stand-ins for the shop's pages: the same markers, with the content arriving when the test says. */
const later = (ms: number, script: string) => `<script>setTimeout(() => { ${script} }, ${ms})</script>`;
const slot = (html: string) => `document.querySelector('#slot').innerHTML = ${JSON.stringify(html)};`;
const amount = '<strong class="sf-variant-table__amount">2,55 Kč</strong>';
const card = (price: string) => `<article><h3><a>x</a></h3><p data-sf-product-price>${price}</p></article>`;
const summary = (status: string, total: string) =>
  `<aside data-sf-checkout-summary="${status}"><dl><dd>${total}</dd></dl></aside>`;
const line = (state: string) => `<span data-sf-line-state="${state}">x</span>`;
const orders = (content: string) => `<div data-sf-account-body><h1>Objednávky</h1>${content}</div>`;

const PAGES: Record<string, string> = {
  '/product': `<h1>DIN 933</h1><div id="slot"><output>Načítáme cenu</output></div>${later(700, slot(amount))}`,
  '/product-streamed': `<h1>x</h1><div id="slot" hidden>${amount}</div>${later(700, "document.querySelector('#slot').hidden = false;")}`,
  '/product-flash': `<div id="slot">${amount}</div>${later(200, slot('…'))}${later(900, slot(amount))}`,
  '/product-never': '<h1>x</h1><output>Načítáme cenu</output>',
  '/product-moved': `<h1>x</h1>${later(700, "location.replace('/product-ready')")}`,
  '/product-ready': amount,
  '/category': `<div data-testid="category-product-list" id="slot">${card('2,55 Kč')}${card('')}</div>${later(700, slot(card('2,55 Kč') + card('Na objednávku')))}`,
  '/cart': `<div id="slot">${summary('ready', '0,00 Kč')}</div>
    ${later(200, slot(summary('checking', '—') + line('unverified')))}${later(700, slot(summary('ready', '61,71 Kč') + line('verified')))}`,
  '/orders': `<div id="slot">${orders('<output>Načítání</output>')}</div>${later(700, slot(orders('<output>Zobrazeno 0 z 0</output>')))}`,
  '/assets': `${amount}<script src="/a.js"></script><script src="/b.js"></script>`,
};

let server: Server;
let host: Host<WebFixtures>;
let origin: string;
before(async () => {
  server = createServer((request, response) => {
    const path = request.url ?? '/';
    if (path.endsWith('.js')) {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=3600' }).end('1;');
      return;
    }
    const page = PAGES[path];
    response.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(`<!doctype html><link rel="icon" href="data:,"><body>${page ?? ''}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  host = await launch(web(LAYOUTS.desktop), { app: { url: origin } });
});
after(async () => {
  await host?.close();
  server?.close();
});

async function measured(kind: PageKind, path: string, visits = 1, timeoutMs = 10_000) {
  const session = await host.newSession();
  try {
    await session.browser.addInitScript(startPageClock, kind);
    const results = [];
    for (let index = 0; index < visits; index += 1) {
      if (index > 0) await session.browser.goto('about:blank');
      results.push(await visit(session.browser, `${origin}${path}`, timeoutMs));
    }
    return results;
  } finally {
    await session.close();
  }
}

/** Not before the content is there, and well before the 500 ms for which it must stay are over. */
const assertShownAfter = (shownMs: number | null | undefined, ms: number) =>
  assert.ok(shownMs != null && shownMs >= ms && shownMs < ms + 450, `shown after ${shownMs} ms, expected about ${ms}`);

for (const [name, kind, path, ms] of [
  ['the price, not the heading, stops the clock', 'product', '/product', 700],
  ['a price in a hidden streamed part does not count', 'product', '/product-streamed', 700],
  ['a price that disappears again does not count', 'product', '/product-flash', 900],
  ['a page that moves on is charged for both documents', 'product', '/product-moved', 700],
  ['a category waits for the price of every card', 'category', '/category', 700],
  ['a cart counts the checked total, not the empty one before it', 'cart', '/cart', 700],
  ['a customer without orders has an answer too', 'orders', '/orders', 700],
] as const) {
  test(name, async () => {
    const [result] = await measured(kind, path);
    assertShownAfter(result?.shownMs, ms);
  });
}

test('content that never comes has no time', async () => {
  const [result] = await measured('product', '/product-never', 1, 1_500);
  assert.equal(result?.shownMs, null);
});

test('a repeat visit counts only what went to the network', async () => {
  const [first, repeat] = await measured('product', '/assets', 2);
  assert.equal(first?.requests, 3);
  assert.equal(repeat?.requests, 1);
});
