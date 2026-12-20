#!/usr/bin/env node
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { assertDevConfig } from './lifecycle.mjs';

const origin = 'https://ontos-shop.web-revolution.cz';
const media = 'application/vnd.ontos.search+json';
const audience = { company: null, market: null, signedIn: false };
const groups = ['CATEGORIES', 'CONTENT', 'PRODUCTS'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const selector = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);
const only = (value, keys) => value && Object.keys(value).every(key => keys.includes(key));
const match = value => {
  switch (value?.kind) {
    case 'code': return ['GTIN', 'SKU'].includes(value.code) && typeof value.historical === 'boolean';
    case 'filter': return ['ATTRIBUTE', 'BRAND', 'CATEGORY'].includes(value.filter);
    case 'text': return ['ATTRIBUTE', 'BRAND_NAME', 'CATEGORY_TITLE', 'PRODUCT_DESCRIPTION', 'PRODUCT_TITLE', 'VARIANT_AXIS_VALUE'].includes(value.field) &&
      ['DIRECT', 'EXACT_TITLE', 'MORPHOLOGY', 'PREFIX', 'SYNONYM', 'TYPO'].includes(value.mechanism);
    default: return false;
  }
};
const items = (value, valid) => Array.isArray(value) && value.length <= 24 && value.every(item =>
  text(item?.name) && valid(item) && ((item.link?.state === 'available' && text(item.link.url)) ||
    (item.link?.state === 'unavailable' && item.link.reason === 'NO_ROUTE')));
const group = (value, valid) => isDeepStrictEqual(value, { state: 'disabled' }) ||
  (value?.state === 'ready' && items(value.items, valid));

function classify(result, question, productId) {
  const answer = result?.answer;
  const page = answer?.products;
  if (!only(result, ['answer', 'identity', 'kind', 'outcome']) ||
      !only(answer, ['categories', 'content', 'groupOrder', 'products', 'state']) ||
      !only(page, ['items', 'total', 'nextCursor']) ||
      result?.outcome !== 'ANSWER' || result.kind !== 'full' || !isDeepStrictEqual(result.identity, { question, audience }) ||
      answer?.state !== 'results' || !Array.isArray(answer.groupOrder) ||
      !isDeepStrictEqual(answer.groupOrder.toSorted(), groups) ||
      !group(answer.categories, item => selector(item.categoryId)) ||
      !group(answer.content, item => text(item.contentId) && text(item.language) && text(item.useKey)) ||
      !items(page?.items, item => selector(item.productId) && Array.isArray(item.matches) && item.matches.every(match)) ||
      (page.total !== undefined && (!Number.isSafeInteger(page.total) || page.total < page.items.length)) ||
      (page.nextCursor !== undefined && (!text(page.nextCursor) || !page.items.length)) ||
      (!page.items.length && page.total > 0)) throw new Error('Invalid guest Search answer');
  if (!page.items.length && !answer.categories.items?.length && !answer.content.items?.length) return null;
  return expectedHit(page.items, productId);
}

function expectedHit(rows, productId) {
  const hits = rows.filter(row => row.productId === productId);
  if (hits.length !== 1 || hits[0].link?.state !== 'available') throw new Error('Missing reference product');
  const address = hits[0].link.url;
  const path = '/cs/cs-product/reference';
  if (address !== path && address !== origin + path) throw new Error('Invalid product address');
  return { path, row: hits[0] };
}

const positive = value => typeof value === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value) && /[1-9]/u.test(value);

export async function verifyReference(config, expectation, request = fetch, wait = delay) {
  if (!only(expectation, ['productId', 'query']) || !selector(expectation.productId) || !text(expectation.query) ||
      expectation.query.length > 200 || !expectation.query.isWellFormed() || /[\x00-\x1f]/u.test(expectation.query)) {
    throw new Error('Invalid owner receipt');
  }
  const { productId, query } = expectation;
  const question = { kind: 'full', language: 'cs', query };
  if (assertDevConfig(config).origins.shop !== origin) throw new Error('Invalid DEV shop');
  const options = { credentials: 'omit', redirect: 'error', cache: 'no-store' };
  const get = async (path, accept, init) => {
    const response = await request(origin + path, { ...options, ...init, signal: AbortSignal.timeout(20_000), headers: { accept, ...init.headers } });
    if (response.status !== 200 || response.redirected || (response.url && response.url !== origin + path) ||
        response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== accept) {
      throw new Error('Unexpected DEV response');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 1_000_000) throw new Error('Oversized DEV response');
      chunks.push(chunk);
    }
    return { headers: response.headers, body: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) };
  };
  const { body: html } = await get(`/search?${new URLSearchParams({ q: question.query, lang: question.language })}`, 'text/html', { method: 'GET' });
  const escaped = query.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#x27;');
  if (!/<form\b[^>]*\baction="\/search"/iu.test(html) || !/<script\b[^>]*\bsrc="[^"]+"/iu.test(html) ||
      !html.includes(`<h1>Výsledky pro „${escaped}“</h1>`)) throw new Error('Missing reference Search page');
  const json = async (path, accept, init) => {
    const response = await get(path, accept, init);
    if (!response.headers.get('cache-control')?.split(',').some(value => value.trim() === 'no-store')) {
      throw new Error('Cacheable answer');
    }
    return JSON.parse(response.body);
  };
  const search = asked => json('/search', media, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify(asked),
  });
  // Only a valid, completely empty publication can still be catching up.
  let hit = classify(await search(question), question, productId);
  for (let retry = 0; !hit && retry < 3; retry++) {
    await wait(3000);
    hit = classify(await search(question), question, productId);
  }
  if (!hit) throw new Error('Reference product not published');
  // Guest list exposes stock, not retail pricing. Ask the linked product for public one-unit facts.
  const list = { ...question, kind: 'list', filters: {} };
  const result = await search(list);
  const page = result?.answer;
  if (!only(result, ['answer', 'identity', 'kind', 'outcome']) || result.outcome !== 'ANSWER' || result.kind !== 'list' ||
      !isDeepStrictEqual(result.identity, { question: list, audience }) || page?.state !== 'results' ||
      page.sort !== 'RELEVANCE' || page.stock !== undefined || page.pricing !== undefined ||
      !items(page.items, item => selector(item.productId) && Array.isArray(item.matches) && item.matches.every(match))) {
    throw new Error('Invalid guest listing');
  }
  const { path, row } = expectedHit(page.items, productId);
  const variant = Array.isArray(row.stock?.variants) && row.stock.variants.find(item =>
    item?.state === 'IN_STOCK' && selector(item.variantId) && positive(item.available?.amount) && selector(item.available.unitId));
  if (path !== hit.path || row.stock?.state !== 'IN_STOCK' || !variant) throw new Error('Missing reference stock');
  const { purchase } = await json(`${path}?variant=${variant.variantId}`, 'application/vnd.ontos.purchase+json', {
    method: 'GET', headers: { 'storefront-quantity': '1' },
  });
  if (purchase?.variantId !== variant.variantId || purchase.unitId !== variant.available.unitId ||
      purchase.quantity !== '1' || !text(purchase.scope) || purchase.availability?.kind !== 'AVAILABLE' ||
      purchase.price?.kind !== 'PRICED' || !positive(purchase.price.amount) ||
      !text(purchase.price.currencyCode) || !/^[A-Z]{3}$/u.test(purchase.price.currencyCode)) throw new Error('Invalid reference purchase');
  return 'product-hit';
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { config: { type: 'string' }, expectation: { type: 'string' } } });
    const config = JSON.parse(await readFile(values.config, 'utf8'));
    const expectation = JSON.parse(await readFile(values.expectation, 'utf8'));
    console.log(`DEV reference guest full Search: ${await verifyReference(config, expectation)}`);
  } catch {
    // Never log a response, config, CLI argument or nested network exception in public CI.
    console.error('DEV reference guest Search verification failed');
    process.exitCode = 1;
  }
}
