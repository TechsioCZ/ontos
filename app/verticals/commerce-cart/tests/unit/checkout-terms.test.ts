import { CartCurrentReadSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { composeCheckoutTerms } from '../../src/services/checkout-terms.ts';
import type { CheckoutShippingPrice } from '../../src/services/checkout-terms.ts';

/*
 * E33 #2130, #2131, #2132, #2133, #2397, ADR-0029: Checkout composes only what the owners stated, every amount once in
 * its own basis. The VAT of NET amounts is added; the VAT inside a GROSS amount is not. Goods and Delivery share the mode
 * TAX verified. Terms the statements do not prove are never composed.
 */

type OpenCart = Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>;

const tenantId = '11111111-1111-4111-8111-111111111111';
const unitId = '22222222-2222-4222-8222-222222222222';
const occurrence = (index: number) => `33333333-3333-4333-8333-${index.toString().padStart(12, '0')}`;
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

interface Held {
  readonly amount: string;
  readonly prepared?: boolean;
  readonly quantity?: string;
}

const heldOccurrence = ({ prepared = true, quantity = '1' }: Held, index: number) => {
  const unitRef = catalogRef('commerce.catalog.product-unit', unitId);
  const base = {
    occurrenceId: occurrence(index),
    requested: { amount: quantity, unitRef },
    selection: {
      productRef: catalogRef(
        'commerce.catalog.product',
        `44444444-4444-4444-8444-${index.toString().padStart(12, '0')}`,
      ),
      variantRef: catalogRef(
        'commerce.catalog.variant',
        `55555555-5555-4555-8555-${index.toString().padStart(12, '0')}`,
      ),
    },
  };
  return prepared
    ? {
        ...base,
        preparation: {
          changed: false,
          equivalentSelectionKey: `catalog:equivalent:${index}`,
          notice: null,
          ownerRevision: 'catalog:revision:1',
          purpose: 'CART_VALIDATION',
          requestedAmount: quantity,
          resultingAmount: quantity,
          rounding: 'HALF_UP',
          step: '1',
          unitRef,
          unitRuleRevision: 1,
        },
      }
    : base;
};

const TAX = (amount: string, currencyCode = 'CZK') => ({ amount, currencyCode, kind: 'TAX_AMOUNT' });
const NOT_PAYER = { kind: 'SELLER_NOT_VAT_PAYER' };

interface CartInput {
  readonly displayMode?: 'GROSS' | 'NET' | 'NO_TAX_ADDED';
  readonly held: readonly Held[];
  readonly lines?: readonly { readonly amount: string; readonly occurrenceId: string }[];
  readonly tax?: unknown;
  readonly total?: string;
}

const sumOf = (amounts: readonly string[]) =>
  (amounts.reduce((sum, amount) => sum + Math.round(Number(amount) * 100), 0) / 100).toFixed(2);

const openCart = ({ displayMode, held, lines, tax, total }: CartInput): OpenCart => {
  const pricedLines = lines ?? held.map(({ amount }, index) => ({ amount, occurrenceId: occurrence(index) }));
  const priced = {
    currencyCode: 'CZK',
    lines: pricedLines,
    termsRef: `pricing:terms:${'a'.repeat(64)}`,
    total: total ?? sumOf(held.map(({ amount }) => amount)),
  };
  const moded = displayMode === undefined ? priced : { ...priced, displayMode };
  const amounts = tax === undefined ? moded : { ...moded, tax };
  const read = Schema.decodeUnknownSync(CartCurrentReadSchema)({
    amounts,
    cartRef: {
      moduleId: 'commerce.cart',
      resourceId: '66666666-6666-4666-8666-666666666666',
      resourceType: 'commerce.cart.cart',
      tenantId,
    },
    occurrences: held.map(heldOccurrence),
    readiness: { blockers: [], revision: 3, state: 'READY' },
    revision: 3,
    state: 'OPEN_CART',
  });
  if (read.state !== 'OPEN_CART') {
    throw new Error('fixture must be an open Cart');
  }
  return read;
};

const shipping = (
  amount: string,
  displayMode: CheckoutShippingPrice['displayMode'],
  purchaseTaxTotal?: string,
): CheckoutShippingPrice => {
  const price = { amount, currencyCode: 'CZK', displayMode };
  return purchaseTaxTotal === undefined ? price : { ...price, purchaseTaxTotal };
};

const line = (index: number, amount: string, quantity = '1') => ({
  amount,
  occurrenceId: occurrence(index),
  quantity,
  unitId,
});

describe('the payable of every launch buyer (#2133 H, #2284, #2397)', () => {
  it('shows a Guest of a VAT-payer seller the goods with VAT and adds the GROSS Delivery price once: 1 210 + 99 = 1 309', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '1000.00' }], tax: TAX('210.00') });
    expect(composeCheckoutTerms(cart, shipping('99.00', 'GROSS', '227.18'))).toStrictEqual({
      currencyCode: 'CZK',
      displayMode: 'GROSS',
      goods: '1210.00',
      lines: [line(0, '1000.00')],
      payable: '1309.00',
      shipping: '99.00',
      tax: '227.18',
    });
  });

  it('shows a Guest, a Retail customer or a company that is no VAT payer 1 210 + 121 = 1 331, with the VAT inside the prices', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '1000.00' }], tax: TAX('210.00') });
    expect(composeCheckoutTerms(cart, shipping('121.00', 'GROSS', '231.00'))).toStrictEqual({
      currencyCode: 'CZK',
      displayMode: 'GROSS',
      goods: '1210.00',
      lines: [line(0, '1000.00')],
      payable: '1331.00',
      shipping: '121.00',
      tax: '231.00',
    });
  });

  it('shows a VAT-payer company 1 000 + 100 NET with Tax 231 and the same payable 1 331, Tax counted once', () => {
    const cart = openCart({ displayMode: 'NET', held: [{ amount: '1000.00' }], tax: TAX('210.00') });
    expect(composeCheckoutTerms(cart, shipping('100.00', 'NET', '231.00'))).toStrictEqual({
      currencyCode: 'CZK',
      displayMode: 'NET',
      goods: '1000.00',
      lines: [line(0, '1000.00')],
      payable: '1331.00',
      shipping: '100.00',
      tax: '231.00',
    });
  });

  it('charges a seller that is no VAT payer 1 000 + 99 = 1 099 without any Tax or 0 % claim', () => {
    const cart = openCart({ displayMode: 'NO_TAX_ADDED', held: [{ amount: '1000.00' }], tax: NOT_PAYER });
    const terms = composeCheckoutTerms(cart, shipping('99.00', 'NO_TAX_ADDED'));
    expect(terms).toStrictEqual({
      currencyCode: 'CZK',
      displayMode: 'NO_TAX_ADDED',
      goods: '1000.00',
      lines: [line(0, '1000.00')],
      payable: '1099.00',
      shipping: '99.00',
    });
    expect(terms).not.toHaveProperty('tax');
  });
});

describe('two rates and the basis of the Delivery price (#2133 BDD, ADR-0029)', () => {
  const held = [{ amount: '100.00' }, { amount: '100.00' }];

  it('adds the GROSS Delivery price 99 as it is: 200 + 33 + 99 = 332, never the 14.02 inside it again', () => {
    const terms = composeCheckoutTerms(
      openCart({ displayMode: 'GROSS', held, tax: TAX('33.00') }),
      shipping('99.00', 'GROSS', '47.02'),
    );
    expect(terms?.goods).toBe('233.00');
    expect(terms?.payable).toBe('332.00');
  });

  it('adds the VAT TAX stated for a NET Delivery price 99: 200 + 99 + 49.51 = 348.51', () => {
    const terms = composeCheckoutTerms(
      openCart({ displayMode: 'NET', held, tax: TAX('33.00') }),
      shipping('99.00', 'NET', '49.51'),
    );
    expect(terms?.tax).toBe('49.51');
    expect(terms?.payable).toBe('348.51');
    expect(terms?.goods).toBe('200.00');
  });
});

describe('owner amounts exactly as stated (#2130, #2131, #2133 F1, #2134)', () => {
  it('keeps a line amount for three units as the amount of the whole line, never as a unit price', () => {
    const cart = openCart({ displayMode: 'NET', held: [{ amount: '120.00', quantity: '3' }], tax: TAX('25.20') });
    expect(composeCheckoutTerms(cart, shipping('0', 'NET', '25.20'))?.lines).toStrictEqual([line(0, '120.00', '3')]);
  });

  it('uses the price Pricing stood behind, a valid Quotation of 900 included, and never another list price', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '900.00' }], tax: TAX('189.00') });
    expect(composeCheckoutTerms(cart, shipping('99.00', 'GROSS', '206.18'))).toMatchObject({
      goods: '1089.00',
      payable: '1188.00',
    });
  });

  it('adds an owner-stated free Delivery as zero and a lost one at its price: 1 000 → 1 000, 990 → 1 089', () => {
    const free = openCart({ displayMode: 'GROSS', held: [{ amount: '826.45' }], tax: TAX('173.55') });
    const paid = openCart({ displayMode: 'GROSS', held: [{ amount: '818.18' }], tax: TAX('171.82') });
    expect([
      composeCheckoutTerms(free, shipping('0.00', 'GROSS', '173.55'))?.goods,
      composeCheckoutTerms(paid, shipping('99.00', 'GROSS', '189.00'))?.goods,
    ]).toStrictEqual(['1000.00', '990.00']);
    expect(composeCheckoutTerms(free, shipping('0.00', 'GROSS', '173.55'))?.payable).toBe('1000.00');
    expect(composeCheckoutTerms(paid, shipping('99.00', 'GROSS', '189.00'))?.payable).toBe('1089.00');
  });

  it('keeps every component when the payable stays the same: 1 000 + 99 and 950 + 149 are different terms', () => {
    const before = composeCheckoutTerms(
      openCart({ displayMode: 'NO_TAX_ADDED', held: [{ amount: '1000.00' }], tax: NOT_PAYER }),
      shipping('99.00', 'NO_TAX_ADDED'),
    );
    const after = composeCheckoutTerms(
      openCart({ displayMode: 'NO_TAX_ADDED', held: [{ amount: '950.00' }], tax: NOT_PAYER }),
      shipping('149.00', 'NO_TAX_ADDED'),
    );
    expect(before?.payable).toBe(after?.payable);
    expect([before?.goods, before?.shipping]).toStrictEqual(['1000.00', '99.00']);
    expect([after?.goods, after?.shipping]).toStrictEqual(['950.00', '149.00']);
  });

  it('adds cents exactly, without binary rounding: 999.99 + 0.01 and 0.10 + 0.20', () => {
    const cart = openCart({ displayMode: 'NO_TAX_ADDED', held: [{ amount: '999.99' }], tax: NOT_PAYER });
    expect(composeCheckoutTerms(cart, shipping('0.01', 'NO_TAX_ADDED'))?.payable).toBe('1000.00');
    const small = openCart({
      displayMode: 'NO_TAX_ADDED',
      held: [{ amount: '0.10' }, { amount: '0.20' }],
      tax: NOT_PAYER,
      total: '0.30',
    });
    expect(composeCheckoutTerms(small, shipping('0', 'NO_TAX_ADDED'))?.payable).toBe('0.30');
  });

  it('states the lines in the Cart order, each with the quantity Catalog prepared and Pricing priced', () => {
    const cart = openCart({
      displayMode: 'NET',
      held: [
        { amount: '10.00', quantity: '2' },
        { amount: '5.50', quantity: '1.5' },
      ],
      lines: [
        { amount: '5.50', occurrenceId: occurrence(1) },
        { amount: '10.00', occurrenceId: occurrence(0) },
      ],
      tax: TAX('3.26'),
    });
    expect(composeCheckoutTerms(cart, shipping('0', 'NET', '3.26'))?.lines).toStrictEqual([
      line(0, '10.00', '2'),
      line(1, '5.50', '1.5'),
    ]);
  });
});

describe('terms the owners do not prove are not composed', () => {
  const goods = { held: [{ amount: '1000.00' }] };
  const gross = { ...goods, displayMode: 'GROSS' as const, tax: TAX('210.00') };

  it('withholds GROSS terms without the whole-purchase VAT amount, including for free delivery', () => {
    expect(composeCheckoutTerms(openCart(gross), shipping('99.00', 'GROSS'))).toBeUndefined();
    expect(composeCheckoutTerms(openCart(gross), shipping('0.00', 'GROSS'))).toBeUndefined();
  });

  it('composes nothing without verified Pricing amounts', () => {
    const { amounts: _amounts, ...withoutAmounts } = openCart(gross);
    expect(composeCheckoutTerms(withoutAmounts, shipping('99.00', 'GROSS', '227.18'))).toBeUndefined();
  });

  it('composes nothing when TAX verified no display mode or no merchandise Tax for these terms', () => {
    expect(
      composeCheckoutTerms(openCart({ ...goods, tax: TAX('210.00') }), shipping('99.00', 'GROSS', '227.18')),
    ).toBeUndefined();
    expect(
      composeCheckoutTerms(openCart({ ...goods, displayMode: 'GROSS' }), shipping('99.00', 'GROSS', '227.18')),
    ).toBeUndefined();
  });

  it('never switches the Delivery price into another mode than the goods (#2397: no second switch)', () => {
    expect(composeCheckoutTerms(openCart(gross), shipping('100.00', 'NET', '231.00'))).toBeUndefined();
    const net = openCart({ ...gross, displayMode: 'NET' });
    expect(composeCheckoutTerms(net, shipping('121.00', 'GROSS', '231.00'))).toBeUndefined();
  });

  it('composes nothing for a NET Delivery price without the VAT TAX stated for it', () => {
    expect(composeCheckoutTerms(openCart({ ...gross, displayMode: 'NET' }), shipping('100.00', 'NET'))).toBeUndefined();
  });

  it('never adds a Tax to a seller that is no VAT payer, nor treats a display mode against TAX’s Tax kind as proven', () => {
    const notPayer = openCart({ displayMode: 'NO_TAX_ADDED', held: [{ amount: '1000.00' }], tax: NOT_PAYER });
    expect(composeCheckoutTerms(notPayer, shipping('99.00', 'NO_TAX_ADDED', '0'))).toBeUndefined();
    expect(
      composeCheckoutTerms(openCart({ ...gross, displayMode: 'NO_TAX_ADDED' }), shipping('99.00', 'NO_TAX_ADDED')),
    ).toBeUndefined();
    expect(
      composeCheckoutTerms(openCart({ ...gross, tax: NOT_PAYER }), shipping('99.00', 'GROSS', '227.18')),
    ).toBeUndefined();
  });

  it('composes nothing across currencies', () => {
    expect(
      composeCheckoutTerms(openCart(gross), { ...shipping('99.00', 'GROSS', '227.18'), currencyCode: 'EUR' }),
    ).toBeUndefined();
    expect(
      composeCheckoutTerms(openCart({ ...gross, tax: TAX('210.00', 'EUR') }), shipping('99.00', 'GROSS', '227.18')),
    ).toBeUndefined();
  });

  it('composes nothing when the priced lines are not exactly the held occurrences or do not sum to Pricing’s total', () => {
    const held = [{ amount: '600.00' }, { amount: '400.00' }];
    const missing = openCart({
      ...gross,
      held,
      lines: [{ amount: '600.00', occurrenceId: occurrence(0) }],
      total: '600.00',
    });
    const doubled = openCart({
      ...gross,
      held,
      lines: [
        { amount: '600.00', occurrenceId: occurrence(0) },
        { amount: '400.00', occurrenceId: occurrence(0) },
      ],
    });
    const foreign = openCart({
      ...gross,
      held,
      lines: [
        { amount: '600.00', occurrenceId: occurrence(0) },
        { amount: '400.00', occurrenceId: occurrence(7) },
      ],
    });
    const unbalanced = openCart({ ...gross, held, total: '1000.01' });
    for (const cart of [missing, doubled, foreign, unbalanced]) {
      expect(composeCheckoutTerms(cart, shipping('99.00', 'GROSS', '227.18'))).toBeUndefined();
    }
  });

  it('composes nothing for an occurrence without the Catalog quantity Pricing priced, or for an empty Cart', () => {
    const unprepared = openCart({ ...gross, held: [{ amount: '1000.00', prepared: false }] });
    expect(composeCheckoutTerms(unprepared, shipping('99.00', 'GROSS', '227.18'))).toBeUndefined();
    const empty = openCart({ ...gross, held: [], lines: [], total: '0' });
    expect(composeCheckoutTerms(empty, shipping('0', 'GROSS', '210.00'))).toBeUndefined();
  });

  it('takes no Delivery amount or Tax that is not an exact non-negative decimal', () => {
    for (const amount of ['', '-1.00', '1e3', '99,00', ' 99', '01']) {
      expect(composeCheckoutTerms(openCart(gross), shipping(amount, 'GROSS', '227.18'))).toBeUndefined();
    }
    expect(composeCheckoutTerms(openCart(gross), shipping('99.00', 'GROSS', '-1'))).toBeUndefined();
  });
});
