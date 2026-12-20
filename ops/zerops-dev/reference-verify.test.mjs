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
const probe = value => verifyReference(config, async (_, init) => init.method === 'GET'
  ? response(html, 'text/html') : response(JSON.stringify(value), media));

test('loads the Czech reference route then asks the same full question without credentials', async () => {
  const calls = [];
  const outcome = await verifyReference(config, async (url, init) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    if (calls.length === 1) {
      assert.equal(init.method, 'GET');
      assert.deepEqual(init.headers, { accept: 'text/html' });
      return response(html, 'text/html');
    }
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, { accept: media, 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin' });
    assert.deepEqual(JSON.parse(init.body), question);
    return response(JSON.stringify(result()), media);
  });
  assert.deepEqual(calls, [`${origin}/search?q=vrt%C3%A1k&lang=cs`, `${origin}/search`]);
  assert.equal(outcome, 'empty');
});

test('only actual rows prove hits; no result details escape', async () => {
  const value = result();
  const row = { name: 'private', link: { state: 'available', url: '/private' } };
  const id = 'a54d3074-26ab-4bd0-9f06-6e994b4a8607';
  value.answer.categories.items.push({ ...row, categoryId: id });
  assert.equal(await probe(value), 'non-product-hit');
  value.answer.products = { items: [{ ...row, productId: id, matches: [] }] };
  assert.equal(await probe(value), 'product-hit');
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
    await assert.rejects(verifyReference(bad, () => { calls++; }));
  }
  assert.equal(calls, 0);
  for (const page of [response(html, 'text/html', 302), response('<main>Shop</main>', 'text/html'), response(html, 'text/plain')]) {
    await assert.rejects(verifyReference(config, async () => { calls++; return page; }));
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
