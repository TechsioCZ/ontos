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
const unavailable = '<span class="sf-product-card__price-unavailable">Cena není dostupná</span>';
const list = (content: string) => `<div data-testid="category-product-list">${content}</div>`;
const grid = (cards: string) => `<div data-sf-product-listing="featured">${cards}</div>`;
const home = (content: string) => `<section aria-labelledby="featured-title"><div id="slot">${content}</div></section>`;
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
  '/category-empty-price': list(card('2,55 Kč') + card('')),
  '/category-hidden': `<div hidden>${list(card('2,55 Kč'))}</div>`,
  '/category-no-cards': list('<p>Žádné produkty</p>'),
  '/category-no-list': '<output aria-busy="true">Načítáme ceny</output>',
  '/category-no-price': list(card(unavailable) + card('Na objednávku')),
  '/category-pending': `<div data-testid="category-product-list" data-pending="">${card('2,55 Kč')}</div>`,
  // Gone at every look of the clock and back before anything else can run: always there to be seen, never for long.
  '/category-restless': `<div id="slot">${list(card('2,55 Kč'))}</div><script>
    const slot = document.querySelector('#slot');
    const cards = slot.innerHTML;
    const wait = window.setTimeout.bind(window);
    window.setTimeout = (run, ms) => {
      if (ms !== 16) return wait(run, ms);
      if (slot.innerHTML !== '') return wait(() => { slot.innerHTML = ''; run(); }, ms);
      slot.innerHTML = cards;
      run();
    };
  </script>`,
  '/cart': `<div id="slot">${summary('ready', '0,00 Kč')}</div>
    ${later(200, slot(summary('checking', '—') + line('unverified')))}${later(700, slot(summary('ready', '61,71 Kč') + line('verified')))}`,
  '/orders': `<div id="slot">${orders('<output>Načítání</output>')}</div>${later(700, slot(orders('<output>Zobrazeno 0 z 0</output>')))}`,
  '/home': `${home('<output aria-busy="true">Načítáme ceny</output>')}${later(700, slot(grid(card('2,55 Kč') + card(unavailable))))}`,
  '/home-rerendered': `${home(grid(card('2,55 Kč')))}${later(200, slot(grid(card('2,55 Kč'))))}`,
  '/home-no-cards': home(''),
  '/home-loading': home('<output aria-busy="true">Načítáme ceny</output>'),
  '/home-frame': '<div data-route-loading><article></article></div>',
  '/home-empty-price': home(grid(card('2,55 Kč') + card(''))),
  '/home-unavailable': home(grid(card(unavailable) + card(unavailable))),
  '/home-on-order': home(grid(card('Na objednávku'))),
  '/home-transparent': home(`<div style="opacity:0">${grid(card('2,55 Kč') + card('2,55 Kč'))}</div>`),
  '/home-streamed': `${home('<output aria-busy="true">Načítáme ceny</output>')}<div hidden>${grid(card('2,55 Kč'))}</div>`,
  '/home-replaced': `${home('')}<script>setInterval(() => {
    const slot = document.querySelector('#slot');
    slot.innerHTML = slot.innerHTML === '' ? ${JSON.stringify(grid(card('2,55 Kč')))} : '';
  }, 150)</script>`,
  '/home-withdrawn': `${home(grid(card('2,55 Kč')))}${later(200, `document.querySelector('[data-sf-product-price]').innerHTML = ${JSON.stringify(unavailable)};`)}`,
  '/home-broken-query': `${home(grid(card(unavailable)))}<script>Element.prototype.closest = Element.prototype.checkVisibility = () => { throw new Error('x'); };</script>`,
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

const none = { cards: 0, hidden: 0, priced: 0, replaced: 0, unavailable: 0, waiting: 0 };
for (const [name, path, miss] of [
  ['no cards', '/home-no-cards', { ...none, reason: 'no-cards' }],
  ['a price placeholder', '/home-loading', { ...none, reason: 'loading' }],
  ['a loading frame', '/home-frame', { ...none, reason: 'loading' }],
  ['a card without its price', '/home-empty-price', { ...none, cards: 2, priced: 1, reason: 'loading', waiting: 1 }],
  ['unavailable prices', '/home-unavailable', { ...none, cards: 2, reason: 'price-unavailable', unavailable: 2 }],
  ['transparent prices', '/home-transparent', { ...none, cards: 2, hidden: 2, reason: 'price-hidden' }],
  ['a streamed part never put in place', '/home-streamed', { ...none, hidden: 1, reason: 'price-hidden' }],
  [
    'prices that became unavailable',
    '/home-withdrawn',
    { ...none, cards: 1, reason: 'price-unavailable', unavailable: 1 },
  ],
  ['cards that are all on order', '/home-on-order', { ...none, cards: 1, reason: 'unknown' }],
] as const) {
  test(`a home that is not shown tells of ${name}`, async () => {
    const [result] = await measured('home', path, 1, 1_200);
    assert.equal(result?.shownMs, null);
    assert.deepEqual(result?.miss, miss);
  });
}

for (const [path, reason] of [
  ['/category-no-list', 'no-ready-cards'],
  ['/category-no-cards', 'no-ready-cards'],
  ['/category-pending', 'no-ready-cards'],
  ['/category-empty-price', 'price-not-visible'],
  ['/category-hidden', 'price-not-visible'],
  ['/category-no-price', 'no-price'],
  ['/category-restless', 'not-stable'],
] as const) {
  test(`a category that is not shown, ${path}, tells of ${reason}`, async () => {
    const [result] = await measured('category', path, 1, 1200);
    assert.equal(result?.shownMs, null);
    assert.deepEqual(result?.miss, { reason });
  });
}

test('a home whose cards keep being replaced tells so', async () => {
  const [result] = await measured('home', '/home-replaced', 1, 1_500);
  assert.equal(result?.shownMs, null);
  assert.equal(result?.miss?.reason, 'cards-replaced');
  const miss = result?.miss;
  assert.ok(miss !== undefined && 'replaced' in miss && miss.replaced > 1);
});

test('a home that is shown has no reason, also after one new render', async () => {
  for (const [path, ms] of [
    ['/home', 700],
    ['/home-rerendered', 0],
  ] as const) {
    const [result] = await measured('home', path);
    assertShownAfter(result?.shownMs, ms);
    assert.deepEqual(Object.keys(result ?? {}).toSorted(), ['firstByteMs', 'requests', 'shownMs']);
  }
});

test('a page that cannot be asked keeps its failure and has no reason', async () => {
  const [broken] = await measured('home', '/home-broken-query', 1, 1_200);
  assert.equal(broken?.shownMs, null);
  assert.equal(broken?.miss, undefined);
  const [product] = await measured('product', '/product-never', 1, 1_200);
  assert.equal(product?.miss, undefined);
});

test('a repeat visit counts only what went to the network', async () => {
  const [first, repeat] = await measured('product', '/assets', 2);
  assert.equal(first?.requests, 3);
  assert.equal(repeat?.requests, 1);
});
