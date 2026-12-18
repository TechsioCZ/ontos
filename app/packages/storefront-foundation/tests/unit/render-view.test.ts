import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  changeQuantity,
  initialSelection,
  isSafeHref,
  openChoice,
  jsonForScript,
  publicRecordOf,
  purchaseStatus,
  receive,
  RenderPurchaseFactsSchema,
  seoTextOf,
  selectVariant,
} from '@app/storefront-foundation/render';
import type { PageView, RenderVariant } from '@app/storefront-foundation/render/view';

import type { WireValue } from './support/render-fixtures.ts';
import { contentWith } from './support/render-fixtures.ts';
import { content } from './support/routing-fixtures.ts';

// C2-F25: editorial text is data in every place this storefront writes a string of its own
it('writes script content so that no text can end the element or the line', () => {
  const hostile = {
    text: `</script><script>alert(1)</script><!-- &${String.fromCodePoint(0x20_28)}${String.fromCodePoint(0x20_29)}"`,
  };
  const written = jsonForScript(hostile);
  expect(written).not.toContain('<');
  expect(written).not.toContain('>');
  expect(written).not.toContain('&');
  expect(written).not.toContain(String.fromCodePoint(0x20_28));
  expect(JSON.parse(written)).toEqual(hostile);
});

it('lets only http, https and an absolute path of this storefront be a link', () => {
  for (const good of ['https://example.org/a?b=1', 'http://example.org', '/cs/o-nas']) {
    expect(isSafeHref(good)).toBe(true);
  }
  const bad = [
    ['java', 'script:alert(1)'].join(''),
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    '//evil.example',
    'https://user:pass@example.org',
    'https://example.org/a b',
    `/${String.fromCodePoint(92)}evil`,
    ' https://example.org',
    '',
  ];
  for (const href of bad) {
    expect(isSafeHref(href), href).toBe(false);
  }
});

const entry = (field: string, text: string): WireValue => ({ field, subjects: [], text });
const seoOf = (entries: readonly WireValue[]) => contentWith(40, { seo: { entries, publisher: { subjects: [] } } });

// C2-F05: one deterministic choice, never a guess
it('chooses an SEO text only when the owner has one clear answer for the field', () => {
  expect(seoTextOf(seoOf([entry('title', 'A')]), 'title')).toBe('A');
  expect(seoTextOf(seoOf([entry('title', 'A'), entry('title', 'A')]), 'title')).toBe('A');
  expect(seoTextOf(seoOf([entry('title', 'A'), entry('title', 'B')]), 'title')).toBeUndefined();
  expect(seoTextOf(seoOf([entry('title', 'A'), entry('title', 'B')].toReversed()), 'title')).toBeUndefined();
  expect(seoTextOf(seoOf([entry('description', 'D')]), 'title')).toBeUndefined();
  expect(seoTextOf(content(41), 'title')).toBeUndefined();
});

const variants: readonly RenderVariant[] = [
  { id: 'v1', label: 'Červená', unitId: 'u1' },
  { id: 'v2', label: 'Modrá', unitId: 'u2' },
  { id: 'v3', label: 'Bez jednotky' },
];
const SCOPE = 'PUBLIC:-';
const facts = (variantId: string, quantity = '1', unitId = 'u', scope = SCOPE) => ({
  availability: { kind: 'INDETERMINATE' as const },
  price: { kind: 'NO_PRICE' as const },
  quantity,
  scope,
  unitId,
  variantId,
});

// C2-F11..F14, B2-36: in place, newest answer only, every state apart
it('asks for the choice made and drops the answer of one that was left', () => {
  const start = initialSelection('1', SCOPE);
  expect(purchaseStatus(start, variants)).toBe('NO_CHOICE');
  const first = selectVariant(start, variants, 'v1');
  expect(first.ask).toEqual({ quantity: '1', request: 1, unitId: 'u1', variantId: 'v1' });
  expect(purchaseStatus(first.state, variants)).toBe('PENDING');
  const second = selectVariant(first.state, variants, 'v2');
  expect(second.ask?.request).toBe(2);
  // The late answer for the first ask is dropped; the second is still pending.
  const late = receive(second.state, 1, facts('v1', '1', 'u1'));
  expect(late).toBe(second.state);
  expect(purchaseStatus(late, variants)).toBe('PENDING');
  const answered = receive(second.state, 2, facts('v2', '1', 'u2'));
  expect(purchaseStatus(answered, variants)).toBe('ANSWERED');
  expect(answered.facts?.variantId).toBe('v2');
});

it('keeps no price of a choice that was left, nor of a Variant that cannot be asked about', () => {
  const answered = receive(
    selectVariant(initialSelection('1', SCOPE), variants, 'v1').state,
    1,
    facts('v1', '1', 'u1'),
  );
  const none = selectVariant(answered, variants, 'v3');
  expect(none.ask).toBeUndefined();
  expect(none.state.facts).toBeUndefined();
  expect(purchaseStatus(none.state, variants)).toBe('CANNOT_BE_ASKED');
  expect(purchaseStatus(initialSelection('1', SCOPE), [])).toBe('EMPTY');
});

it('does not take an answer for another quantity or Variant as the answer to the ask', () => {
  const pending = selectVariant(initialSelection('1', SCOPE), variants, 'v1').state;
  expect(purchaseStatus(receive(pending, 1, facts('v2', '1', 'u1')), variants)).toBe('UNAVAILABLE');
  expect(purchaseStatus(receive(pending, 1, facts('v1', '2', 'u1')), variants)).toBe('UNAVAILABLE');
  expect(purchaseStatus(receive(pending, 1, facts('v1', '1', 'u2')), variants)).toBe('UNAVAILABLE');
  expect(purchaseStatus(receive(pending, 1, facts('v1', '1', 'u1')), variants)).toBe('ANSWERED');
  expect(purchaseStatus(receive(pending, 1), variants)).toBe('UNAVAILABLE');
});

it('asks again when the quantity changes and keeps it as the text it was typed as', () => {
  const answered = receive(
    selectVariant(initialSelection('1', SCOPE), variants, 'v1').state,
    1,
    facts('v1', '1', 'u1'),
  );
  const changed = changeQuantity(answered, variants, '2.50');
  expect(changed.ask).toEqual({ quantity: '2.50', request: 2, unitId: 'u1', variantId: 'v1' });
  expect(changeQuantity(changed.state, variants, '2.50').ask).toBeUndefined();
});

const view = (head: Partial<PageView['head']>): PageView => ({
  breadcrumb: [],
  contents: [],
  head: { alternates: [], jsonLd: [], language: 'cs-CZ', robots: 'index,follow', title: 'T', ...head },
  heading: 'T',
  kind: 'CONTENT',
  language: 'cs-CZ',
  revision: 3,
});

// D27 seam: a publication states only what the page itself declared
it('lists a page for a publication only with the address and alternates the page declares, and never one that is not indexed', () => {
  const alternates = [{ href: 'https://shop.example.test/cs/a', hreflang: 'cs-CZ' }];
  const record = publicRecordOf(view({ alternates, canonical: 'https://shop.example.test/cs/a' }));
  expect(Option.getOrThrow(record)).toMatchObject({
    alternates,
    canonical: 'https://shop.example.test/cs/a',
    revision: 3,
  });
  expect(Option.isNone(publicRecordOf(view({})))).toBe(true);
  expect(
    Option.isNone(publicRecordOf(view({ canonical: 'https://shop.example.test/cs/a', robots: 'noindex,nofollow' }))),
  ).toBe(true);
});

it('accepts only the purchase facts of the server\u2019s own shape in a browser', () => {
  const decode = Schema.decodeUnknownOption(RenderPurchaseFactsSchema);
  const stated = {
    availability: { kind: 'INDETERMINATE' },
    price: { amount: '1', currencyCode: 'CZK', kind: 'PRICED' },
    quantity: '1',
    scope: SCOPE,
    unitId: 'u',
    variantId: 'v',
  };
  expect(Option.isSome(decode(stated))).toBe(true);
  expect(Option.isNone(decode({ ...stated, availability: { kind: 'MAYBE' } }))).toBe(true);
  expect(Option.isNone(decode({ ...stated, availability: 'AVAILABLE' }))).toBe(true);
  expect(Option.isNone(decode({ ...stated, price: { kind: 'PRICED' } }))).toBe(true);
  expect(Option.isNone(decode({ ...stated, price: { kind: 'NOT_READ', reason: 'BROKEN' } }))).toBe(true);
  for (const kind of ['NO_PRICE', 'INDETERMINATE', 'STALE', 'CONFIGURATION_ERROR', 'CONFLICT']) {
    expect(Option.isSome(decode({ ...stated, price: { kind } })), kind).toBe(true);
  }
  // A price that has no amount cannot be given one, and nothing else may ride along.
  expect(Option.isSome(decode({ ...stated, price: { amount: '1', kind: 'STALE' } }))).toBe(true);
  expect(
    JSON.stringify(
      Schema.decodeUnknownSync(RenderPurchaseFactsSchema)({ ...stated, price: { amount: '1', kind: 'STALE' } }).price,
    ),
  ).toBe('{"kind":"STALE"}');
});

// Acceptance delta: a change of actor, Variant, quantity, unit or Market rejects the answer that was on the way
it('drops the answer of an ask whose actor, Market, unit, quantity or Variant is no longer the one asked', () => {
  const pending = selectVariant(initialSelection('1', SCOPE), variants, 'v1').state;
  // Another audience or Market than the page's: a visitor who signed in or out, or chose another Market, meanwhile.
  expect(purchaseStatus(receive(pending, 1, facts('v1', '1', 'u1', 'RETAIL:-')), variants)).toBe('UNAVAILABLE');
  expect(purchaseStatus(receive(pending, 1, facts('v1', '1', 'u1', 'PUBLIC:m:s')), variants)).toBe('UNAVAILABLE');
  const changedQuantity = changeQuantity(pending, variants, '3');
  expect(changedQuantity.ask).toEqual({ quantity: '3', request: 2, unitId: 'u1', variantId: 'v1' });
  // The answer of the ask that was overtaken is dropped whatever it holds, and the new one is still waited for.
  expect(receive(changedQuantity.state, 1, facts('v1', '1', 'u1'))).toBe(changedQuantity.state);
  expect(receive(changedQuantity.state, 2, facts('v1', '1', 'u1')).phase).toBe('FAILED');
  expect(receive(changedQuantity.state, 2, facts('v1', '3', 'u1')).facts?.quantity).toBe('3');
  // An answer arriving twice, or after the state settled, changes nothing.
  const settled = receive(changedQuantity.state, 2, facts('v1', '3', 'u1'));
  expect(receive(settled, 2, facts('v1', '3', 'u1'))).toBe(settled);
});

it('asks nothing of a Product with no Variants or of a Variant with no unit, and keeps no price of an ask that was left', () => {
  expect(selectVariant(initialSelection('1', SCOPE), [], 'v1').ask).toBeUndefined();
  expect(selectVariant(initialSelection('1', SCOPE), variants, 'v3').ask).toBeUndefined();
  const pending = selectVariant(initialSelection('1', SCOPE), variants, 'v1').state;
  const left = selectVariant(pending, variants, 'v3');
  expect(left.state.asked).toBeUndefined();
  expect(receive(left.state, 1, facts('v1', '1', 'u1'))).toBe(left.state);
});

it('leaves the choice open again: nothing is asked, the Variant left keeps no price, and its late answer is dropped', () => {
  const pending = selectVariant(initialSelection('1', SCOPE), variants, 'v1').state;
  const open = openChoice(pending, variants);
  expect(open.ask).toBeUndefined();
  expect(open.state.selectedVariantId).toBeUndefined();
  expect(purchaseStatus(open.state, variants)).toBe('NO_CHOICE');
  expect(receive(open.state, 1, facts('v1', '1', 'u1'))).toBe(open.state);
  expect(openChoice(receive(pending, 1, facts('v1', '1', 'u1')), variants).state.facts).toBeUndefined();
  // Nothing was chosen, so leaving the choice open changes nothing.
  expect(openChoice(open.state, variants).state).toBe(open.state);
});
