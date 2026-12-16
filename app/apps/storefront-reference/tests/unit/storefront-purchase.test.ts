import head from '@modern-js/runtime/head';
import type { PageView, RenderAvailabilityFact, RenderPriceFact } from '@app/storefront-foundation/render/view';
import { expect, it } from 'effect-rstest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

import { labelsOf } from '../../src/storefront/labels.ts';
import { StorefrontPage } from '../../src/storefront/storefront-page.tsx';
import { productView, SCOPE } from '../support/page-fixtures.ts';

const render = (view: PageView): string =>
  renderToString(createElement(head.HelmetProvider, {}, createElement(StorefrontPage, { view })));

const withFacts = (
  facts: {
    readonly availability?: RenderAvailabilityFact;
    readonly price?: RenderPriceFact;
    readonly quantity?: string;
  },
  language = 'cs-CZ',
): PageView => {
  const view = productView({ language });
  const { product } = view;
  const purchase = product?.purchase;
  if (product === undefined || purchase === undefined) {
    throw new Error('The fixture has purchase facts');
  }
  return { ...view, product: { ...product, purchase: { ...purchase, ...facts } } };
};

/** The text between the tags of some markup. */
const textOf = (markup: string): string =>
  markup
    .split('>')
    .map((part) => part.split('<')[0])
    .join(' ');

// Acceptance delta, scenario "Price total is not a unit price": 120 CZK is the total for 3 pieces before tax
it('presents PRICED 120 CZK for 3 pieces as the total before tax for that quantity, and no unit price', () => {
  const html = render(withFacts({ price: { amount: '120', currencyCode: 'CZK', kind: 'PRICED' }, quantity: '3' }));
  expect(html).toContain('120');
  expect(html).toContain('Celkem bez daně');
  expect(html).toContain('za 3 ks');
  // 120 / 3 = 40: nothing was divided.
  expect(html).not.toMatch(/\b40\b/u);
  const english = render(
    withFacts({ price: { amount: '120', currencyCode: 'CZK', kind: 'PRICED' }, quantity: '3' }, 'en-GB'),
  );
  expect(english).toContain('Total before tax');
  expect(english).toContain('for 3 ks');
});

it('shows the quantity as the exact decimal it was asked as', () => {
  const html = render(withFacts({ price: { amount: '1', currencyCode: 'CZK', kind: 'PRICED' }, quantity: '2.50' }));
  expect(html).toContain('za 2.50 ks');
});

it('shows on the page every fraction digit of a priced amount', () => {
  const html = render(withFacts({ price: { amount: '0.125', currencyCode: 'EUR', kind: 'PRICED' } }));
  expect(html).toContain('0,125');
  expect(html).not.toContain('0,13');
});

// The unit is the Catalog's text: nothing in it is read as a pattern of the sentence it is put into
it('writes a unit label into the sentence as it is, whatever it holds', () => {
  const view = withFacts({ price: { amount: '1', currencyCode: 'CZK', kind: 'PRICED' }, quantity: '3' });
  const { product } = view;
  if (product === undefined) {
    throw new Error('The fixture has a Product');
  }
  const variants = product.variants.map((variant) => ({ ...variant, unitLabel: "$& $' $$" }));
  const html = render({ ...view, product: { ...product, variants } });
  expect(html).toContain('za 3 $&amp; $&#x27; $$');
});

// P7 in the markup: a failed read is not the state of a price that is on request
it('marks a failed price read apart from an unpriced outcome', () => {
  const unpriced = render(withFacts({ price: { kind: 'NO_PRICE' } }));
  const failed = render(withFacts({ price: { kind: 'NOT_READ', reason: 'OUTAGE' } }));
  expect(unpriced).toContain('data-state="on-request"');
  expect(unpriced).not.toContain('data-state="not-read"');
  expect(failed).toContain('data-state="not-read"');
  expect(failed).not.toContain('data-state="on-request"');
});

// P6: every unpriced outcome and every failed read has its own words, and none has an amount or a zero
it('says each unpriced outcome and each failed read in its own words, with no amount', () => {
  const labels = labelsOf('cs-CZ').product.price;
  const facts: readonly RenderPriceFact[] = [
    ...(['NO_PRICE', 'INDETERMINATE', 'STALE', 'CONFIGURATION_ERROR', 'CONFLICT'] as const).map((kind) => ({ kind })),
    ...(['OUTAGE', 'RATE_LIMITED', 'REFUSED', 'SESSION_REFUSED'] as const).map((reason) => ({
      kind: 'NOT_READ' as const,
      reason,
    })),
  ];
  const wordsOf = (fact: RenderPriceFact): string => {
    if (fact.kind === 'PRICED') {
      throw new Error('Priced');
    }
    return fact.kind === 'NOT_READ' ? labels.notRead[fact.reason] : labels.outcome[fact.kind];
  };
  const seen = new Set<string>();
  for (const fact of facts) {
    const page = render(withFacts({ price: fact }));
    // The words of the facts region only: the markup and the rest of the page carry numbers of their own.
    const html = textOf(page.slice(page.indexOf('aria-live="polite"')));
    const words = wordsOf(fact);
    expect(html, fact.kind).toContain(words);
    expect(html).not.toContain('Celkem bez daně');
    expect(html).not.toMatch(/\d/u);
    expect(html).not.toContain('CZK');
    expect(html).not.toContain('Kč');
    seen.add(words);
  }
  expect(seen.size).toBe(facts.length);
});

it('keeps a failed price from hiding the availability and a failed availability from hiding the price', () => {
  const priceFailed = render(
    withFacts({ availability: { kind: 'AVAILABLE' }, price: { kind: 'NOT_READ', reason: 'OUTAGE' } }),
  );
  expect(priceFailed).toContain('Dostupné');
  expect(priceFailed).toContain(labelsOf('cs-CZ').product.price.notRead.OUTAGE);
  const availabilityFailed = render(
    withFacts({
      availability: { kind: 'NOT_READ', reason: 'OUTAGE' },
      price: { amount: '120', currencyCode: 'CZK', kind: 'PRICED' },
    }),
  );
  expect(availabilityFailed).toContain('120');
  expect(availabilityFailed).toContain(labelsOf('cs-CZ').product.availability.notRead.OUTAGE);
});

// P5: INDETERMINATE is neither in stock nor out of stock; the answer reserves nothing
it('keeps INDETERMINATE availability from being said as either stock state, and says it reserves nothing', () => {
  const words = labelsOf('cs-CZ').product.availability;
  const indeterminate = render(withFacts({ availability: { kind: 'INDETERMINATE' } }));
  expect(indeterminate).toContain(words.INDETERMINATE);
  expect(indeterminate).not.toContain(`>${words.AVAILABLE}<`);
  expect(indeterminate).not.toContain(`>${words.UNAVAILABLE}<`);
  expect(indeterminate).toContain(words.informational);
  const available = render(withFacts({ availability: { kind: 'AVAILABLE' } }));
  const unavailable = render(withFacts({ availability: { kind: 'UNAVAILABLE' } }));
  expect(available).toContain(`>${words.AVAILABLE}<`);
  expect(unavailable).toContain(`>${words.UNAVAILABLE}<`);
  expect(unavailable).not.toContain(`>${words.AVAILABLE}<`);
  const english = render(withFacts({ availability: { kind: 'INDETERMINATE' } }, 'en-GB'));
  expect(english).not.toMatch(/in stock|out of stock/iu);
});

it('writes no Offer, price or availability into the structured data of a priced page', () => {
  const html = render(withFacts({ price: { amount: '120', currencyCode: 'CZK', kind: 'PRICED' } }));
  const written = html.slice(0, html.indexOf('<main'));
  expect(written).not.toMatch(/Offer|offers|"price"|InStock|OutOfStock/u);
  expect(SCOPE).toBeDefined();
});
