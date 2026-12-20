import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DEV_PROJECT_ID } from './lifecycle.mjs';
import { verifyReference } from './reference-verify.mjs';

const origin = 'https://ontos-shop.web-revolution.cz';
const media = 'application/vnd.ontos.search+json';
const config = JSON.parse(readFileSync(new URL('../zerops-stable/example.config.json', import.meta.url), 'utf8'));
config.projectId = DEV_PROJECT_ID;
for (const name of ['shop', 'n1']) {
  delete config.services[name];
  delete config.variables[name];
}
config.origins = {
  shell: 'https://ontos.web-revolution.cz', storefront: 'https://ontos-akros.web-revolution.cz',
  shop: origin, n1: 'https://ontos-n1.web-revolution.cz',
};
const question = { kind: 'full', language: 'cs', query: 'vrták' };
const result = () => ({
  identity: { audience: { signedIn: false, market: null, company: null }, question },
  outcome: 'ANSWER', kind: 'full', answer: {
    state: 'results', groupOrder: ['PRODUCTS', 'CONTENT', 'CATEGORIES'], products: { items: [], total: 0 },
    categories: { state: 'ready', items: [] }, content: { state: 'disabled' },
  },
});
const html = '<form action="/search"></form><main><h1>Výsledky pro „vrták“</h1></main><script src="/main.js"></script>';
const response = (body, type, status = 200) => new Response(body, {
  status, headers: { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' },
});
const productId = 'a54d3074-26ab-4bd0-9f06-6e994b4a8607';
const variantId = 'a54d3074-26ab-4bd0-9f06-6e994b4a8608';
const unitId = 'a54d3074-26ab-4bd0-9f06-6e994b4a8609';
const expectation = { productId, query: question.query };
const list = { ...question, kind: 'list', filters: {} };
const purchaseMedia = 'application/vnd.ontos.purchase+json';
const row = { productId, name: 'private', matches: [], link: { state: 'available', url: `${origin}/cs/cs-product/reference` } };
const full = () => {
  const value = result();
  value.answer.products = { items: [structuredClone(row)], total: 1 };
  return value;
};
const listing = () => ({ ...result(), kind: 'list', identity: { ...result().identity, question: list }, answer: {
  state: 'results', sort: 'RELEVANCE', items: [{ ...structuredClone(row), stock: {
    state: 'IN_STOCK', variants: [{ variantId, state: 'IN_STOCK', available: { amount: '2', unitId } }],
  } }],
} });
const facts = () => ({ purchase: { variantId, unitId, quantity: '1', scope: 'digest', availability: { kind: 'AVAILABLE' },
  price: { kind: 'PRICED', amount: '12.30', currencyCode: 'CZK' } } });
const probe = (value, page = listing(), purchase = facts(), waits = []) => verifyReference(config, expectation, async (_, init) => {
  if (init.headers.accept === 'text/html') return response(html, 'text/html');
  if (init.headers.accept === purchaseMedia) return response(JSON.stringify(purchase), purchaseMedia);
  const body = JSON.parse(init.body).kind === 'list' ? page : typeof value === 'function' ? value() : value;
  return response(JSON.stringify(body), media);
}, async ms => waits.push(ms));

test('loads the Czech route, searches as guest and verifies the same stocked selection at its canonical address', async () => {
  const calls = [];
  const outcome = await verifyReference(config, expectation, async (url, init) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    if (calls.length === 1) {
      assert.equal(init.method, 'GET');
      assert.deepEqual(init.headers, { accept: 'text/html' });
      return response(html, 'text/html');
    }
    if (calls.length === 4) {
      assert.equal(init.method, 'GET');
      assert.deepEqual(init.headers, { accept: purchaseMedia, 'storefront-quantity': '1' });
      return response(JSON.stringify(facts()), purchaseMedia);
    }
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, { accept: media, 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin' });
    assert.deepEqual(JSON.parse(init.body), calls.length === 2 ? question : list);
    return response(JSON.stringify(calls.length === 2 ? full() : listing()), media);
  });
  assert.deepEqual(calls, [`${origin}/search?q=vrt%C3%A1k&lang=cs`, `${origin}/search`, `${origin}/search`, `${row.link.url}?variant=${variantId}`]);
  assert.equal(outcome, 'product-hit');
});

test('only valid empty publication gets bounded retries; refusal, unrelated and nonproduct hits fail immediately', async () => {
  const waits = [];
  await assert.rejects(probe(result(), listing(), facts(), waits));
  assert.deepEqual(waits, [3000, 3000, 3000]);
  let calls = 0;
  assert.equal(await probe(() => ++calls === 1 ? result() : full()), 'product-hit');
  assert.equal(calls, 2);
  const category = result();
  category.answer.categories.items.push({ name: row.name, link: row.link, categoryId: productId });
  const other = full();
  other.answer.products.items[0].productId = variantId;
  for (const value of [category, other, { ...result(), outcome: 'REFUSED' }]) {
    const retries = [];
    await assert.rejects(probe(value, listing(), facts(), retries));
    assert.deepEqual(retries, []);
  }
});

test('rejects unsafe or inconsistent links, wrong listing identity and missing stock', async () => {
  for (const url of ['//evil.test/cs/a', 'https://evil.test/cs/a', '/cs/../x', '/cs/%2f', '/cs/a?variant=x', '/cs/a#x', '/search']) {
    const value = full();
    value.answer.products.items[0].link.url = url;
    await assert.rejects(probe(value));
  }
  for (const change of [v => v.productId = variantId, v => v.link.url = '/cs/other', v => delete v.stock,
    v => v.stock.state = 'UNKNOWN', v => v.stock.variants[0].state = 'OUT_OF_STOCK', v => v.stock.variants[0].available.amount = '0']) {
    const page = listing();
    change(page.answer.items[0]);
    await assert.rejects(probe(full(), page));
  }
  const page = listing();
  page.identity.question = question;
  await assert.rejects(probe(full(), page));
});

test('requires a priced and available one-unit answer for the very same variant and unit', async () => {
  for (const change of [v => v.variantId = productId, v => v.unitId = productId, v => v.quantity = '2',
    v => v.availability.kind = 'INDETERMINATE', v => v.price.kind = 'NOT_READ', v => v.price.amount = '0',
    v => v.price.amount = 'NaN', v => v.price.currencyCode = '']) {
    const purchase = facts();
    change(purchase.purchase);
    await assert.rejects(probe(full(), listing(), purchase));
  }
});

test('rejects refusal, fixture, wrong identity, outage and malformed answers even at HTTP 200', async () => {
  for (const change of [
    v => v.outcome = 'REFUSED', v => v.fixture = true, v => v.kind = 'list',
    v => v.identity.audience.signedIn = true, v => v.identity.question = { ...question, language: 'en' },
    v => v.answer.state = 'empty', v => v.answer.stock = { state: 'unavailable' },
    v => v.answer.products = {}, v => v.answer.products.items.push({}), v => v.answer.products.total = 1,
    v => v.answer.categories.state = 'unavailable', v => v.answer.groupOrder.pop(),
  ]) {
    const value = result();
    change(value);
    await assert.rejects(probe(value));
  }
});

test('rejects foreign config before any request and redirects or generic HTML before POST', async () => {
  let calls = 0;
  for (const bad of [{ ...config, projectId: 'other' }, { ...config, origins: { ...config.origins, shop: 'https://example.org' } }]) {
    await assert.rejects(verifyReference(bad, expectation, () => { calls++; }));
  }
  for (const bad of [undefined, {}, { productId, query: ' ' }, { productId: 'private', query: 'x' }]) {
    await assert.rejects(verifyReference(config, bad, () => { calls++; }));
  }
  assert.equal(calls, 0);
  for (const page of [response(html, 'text/html', 302), response('<main>Shop</main>', 'text/html'), response(html, 'text/plain')]) {
    await assert.rejects(verifyReference(config, expectation, async () => { calls++; return page; }));
  }
  assert.equal(calls, 3);
});

test('CLI fails closed without echoing untrusted arguments', () => {
  const run = spawnSync(process.execPath, ['ops/zerops-dev/reference-verify.mjs', '--url', 'private'], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8',
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.doesNotMatch(run.stderr, /private/u);
});
