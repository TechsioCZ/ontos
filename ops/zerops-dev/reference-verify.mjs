#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { assertDevConfig } from './lifecycle.mjs';

const origin = 'https://ontos-shop.web-revolution.cz';
const media = 'application/vnd.ontos.search+json';
const question = { kind: 'full', language: 'cs', query: 'vrták' };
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

function classify(result) {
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
  if (page.items.length) return 'product-hit';
  if (answer.categories.items?.length || answer.content.items?.length) return 'non-product-hit';
  return 'empty';
}

export async function verifyReference(config, request = fetch) {
  if (assertDevConfig(config).origins.shop !== origin) throw new Error('Invalid DEV shop');
  const options = { credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000) };
  const get = async (path, accept, init) => {
    const response = await request(origin + path, { ...options, ...init, headers: { accept, ...init.headers } });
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
  if (!/<form\b[^>]*\baction="\/search"/iu.test(html) || !/<script\b[^>]*\bsrc="[^"]+"/iu.test(html) ||
      !html.includes(`<h1>Výsledky pro „${question.query}“</h1>`)) throw new Error('Missing reference Search page');
  const response = await get('/search', media, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify(question),
  });
  if (!response.headers.get('cache-control')?.split(',').some(value => value.trim() === 'no-store')) {
    throw new Error('Cacheable Search answer');
  }
  return classify(JSON.parse(response.body));
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { config: { type: 'string' } } });
    const config = JSON.parse(await readFile(values.config, 'utf8'));
    console.log(`DEV reference guest full Search: ${await verifyReference(config)}`);
  } catch {
    // Never log a response, config, CLI argument or nested network exception in public CI.
    console.error('DEV reference guest Search verification failed');
    process.exitCode = 1;
  }
}
