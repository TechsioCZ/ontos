import { CartCurrentReadSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { TaxableSupplyUnitIdSchema } from '@app/tax-contracts/domain/tax-kernel/taxable-supply-unit';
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
  shippingTax?: string,
): CheckoutShippingPrice => {
  const price: CheckoutShippingPrice = {
    amount,
    amountBasis: displayMode === 'GROSS' ? 'GROSS' : 'NET',
    currencyCode: 'CZK',
    displayMode,
    sourceAmount: amount,
  };
  if (purchaseTaxTotal === undefined) {
    return price;
  }
  return shippingTax === undefined ? { ...price, purchaseTaxTotal } : { ...price, purchaseTaxTotal, shippingTax };
};

const netTax = (index: number, exactAmount: string) => ({
  exactAmount,
  taxableSupplyUnitId: TaxableSupplyUnitIdSchema.make(`unit-${index}`),
});

const grossShipping = (
  amount: string,
  purchaseTaxTotal: string,
  shippingTax: string,
  first: string,
  ...remaining: string[]
): CheckoutShippingPrice => ({
  ...shipping(amount, 'GROSS', purchaseTaxTotal, shippingTax),
  checkoutNetTax: [netTax(0, first), ...remaining.map((part, index) => netTax(index + 1, part))],
});

const line = (index: number, amount: string, quantity = '1') => ({
  amount,
  occurrenceId: occurrence(index),
  quantity,
  unitId,
});

describe('the payable of every launch buyer (#2133 H, #2284, #2397)', () => {
  it('shows a Guest of a VAT-payer seller the goods with VAT and adds the GROSS Delivery price once: 1 210 + 99 = 1 309', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '1000.00' }], tax: TAX('210.00') });
    expect(composeCheckoutTerms(cart, grossShipping('99.00', '227.18', '17.18', '210.00'))).toStrictEqual({
      currencyCode: 'CZK',
      displayMode: 'GROSS',
      goods: '1210.00',
      lines: [line(0, '1000.00')],
      payable: '1309.00',
      shipping: '99.00',
      tax: '227.18',
    });
  });

  it('does not subtract the Cart voucher a second time from already discounted merchandise', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '90.00' }], tax: TAX('18.90') });
    const delivery = grossShipping('121.00', '39.90', '21.00', '18.90');
    const expected = composeCheckoutTerms(cart, delivery);
    expect(expected).toMatchObject({ goods: '108.90', payable: '229.90' });
    if (cart.amounts === undefined) {
      throw new Error('Expected priced merchandise');
    }
    for (const discount of [
      { amount: '12.1', amountBasis: 'GROSS', currencyCode: 'CZK' },
      { amount: '10', amountBasis: 'NET_TAX_EXCLUSIVE', currencyCode: 'CZK' },
    ] as const) {
      const voucher = { discount, kind: 'APPLIED' } as const;
      expect(composeCheckoutTerms({ ...cart, amounts: { ...cart.amounts, voucher } }, delivery)).toStrictEqual(
        expected,
      );
    }
  });

  it('shows a Guest, a Retail customer or a company that is no VAT payer 1 210 + 121 = 1 331, with the VAT inside the prices', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '1000.00' }], tax: TAX('210.00') });
    expect(composeCheckoutTerms(cart, grossShipping('121.00', '231.00', '21.00', '210.00'))).toStrictEqual({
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
    expect(composeCheckoutTerms(cart, shipping('100.00', 'NET', '231.00', '21.00'))).toStrictEqual({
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
      grossShipping('99.00', '47.02', '14.02', '21.00', '12.00'),
    );
    expect(terms?.goods).toBe('233.00');
    expect(terms?.payable).toBe('332.00');
  });

  it('adds the VAT TAX stated for a NET Delivery price 99: 200 + 99 + 49.51 = 348.51', () => {
    const terms = composeCheckoutTerms(
      openCart({ displayMode: 'NET', held, tax: TAX('33.00') }),
      shipping('99.00', 'NET', '49.51', '16.51'),
    );
    expect(terms?.tax).toBe('49.51');
    expect(terms?.payable).toBe('348.51');
    expect(terms?.goods).toBe('200.00');
  });
});

describe('one payable for Checkout and Order (ADR-0029)', () => {
  // 99.00 GROSS at 21% always carries 17.18 of VAT, regardless of the merchandise rounding direction.
  for (const { amount, exact, goods, lineTaxSum, payable, tax } of [
    { amount: '100.03', exact: '21.0063', goods: '242.08', lineTaxSum: '42.02', payable: '341.08', tax: '59.20' },
    { amount: '100.02', exact: '21.0042', goods: '242.04', lineTaxSum: '42.00', payable: '341.04', tax: '59.18' },
  ]) {
    it(`preserves merchandise VAT per line for 2 × ${amount} plus 99 GROSS delivery, payable ${payable}`, () => {
      const cart = openCart({ displayMode: 'GROSS', held: [{ amount }, { amount }], tax: TAX(lineTaxSum) });
      expect(composeCheckoutTerms(cart, grossShipping('99.00', tax, '17.18', exact, exact))).toMatchObject({
        goods,
        payable,
        shipping: '99.00',
        tax,
      });
    });
  }

  for (const [amount, exact, count, tax, gross] of [
    ['100.03', '21.0063', 2, '42.02', '242.08'],
    ['100.02', '21.0042', 2, '42.00', '242.04'],
    ['100.03', '21.0063', 10, '210.10', '1210.40'],
    ['100.02', '21.0042', 10, '210.00', '1210.20'],
  ] as const) {
    it(`keeps goods unchanged with free NET and GROSS delivery for ${count} lines of ${amount}`, () => {
      const held = Array.from({ length: count }, () => ({ amount }));
      const cart = openCart({ displayMode: 'GROSS', held, tax: TAX(tax) });
      const grossPrice = grossShipping('0.00', tax, '0.00', exact, ...held.slice(1).map(() => exact));
      const netPrice = { ...shipping('0.00', 'GROSS', tax, '0.00'), amountBasis: 'NET' as const };
      for (const price of [grossPrice, netPrice]) {
        expect(composeCheckoutTerms(cart, price)).toMatchObject({
          goods: gross,
          payable: gross,
          shipping: '0.00',
          tax,
        });
      }
    });
  }

  it('requires the rounded shipping VAT and rejects a cent introduced by joint rounding', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '100.02' }], tax: TAX('21.00') });
    const delivery = grossShipping('99.00', '38.18', '17.18', '21.0042');
    expect(composeCheckoutTerms(cart, delivery)).toMatchObject({ goods: '121.02', payable: '220.02', tax: '38.18' });
    expect(composeCheckoutTerms(cart, { ...delivery, purchaseTaxTotal: '38.19' })).toBeUndefined();
    expect(composeCheckoutTerms(cart, { ...delivery, shippingTax: '17.181818' })).toBeUndefined();
    expect(
      composeCheckoutTerms(cart, { ...shipping('99.00', 'GROSS', '38.18'), checkoutNetTax: [netTax(0, '21.0042')] }),
    ).toBeUndefined();
  });

  it('requires exactly one exact NET contribution per supply for a GROSS charge', () => {
    const held = [{ amount: '100.03' }, { amount: '100.03' }];
    const cart = openCart({ displayMode: 'GROSS', held, tax: TAX('42.02') });
    const delivery = shipping('99.00', 'GROSS', '59.20', '17.18');
    const first = netTax(0, '21.0063');
    expect(composeCheckoutTerms(cart, delivery)).toBeUndefined();
    expect(composeCheckoutTerms(cart, { ...delivery, checkoutNetTax: [first] })).toBeUndefined();
    expect(composeCheckoutTerms(cart, { ...delivery, checkoutNetTax: [first, first] })).toBeUndefined();
  });

  it('rounds a half heller up and rejects an impossible VAT split instead of using the merchandise preview', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '100.50' }], tax: TAX('21.11') });
    const delivery = grossShipping('99.00', '38.29', '17.18', '21.105');
    expect(composeCheckoutTerms(cart, delivery)?.payable).toBe('220.61');
    for (const invalid of ['-1', '21e0', '21.108.0', '']) {
      expect(composeCheckoutTerms(cart, grossShipping('99.00', '38.29', '17.18', invalid))).toBeUndefined();
    }
    expect(composeCheckoutTerms(cart, { ...delivery, purchaseTaxTotal: '21.10' })).toBeUndefined();
    expect(composeCheckoutTerms(cart, { ...delivery, purchaseTaxTotal: '120.12' })).toBeUndefined();
    expect(composeCheckoutTerms(cart, { ...delivery, sourceAmount: '99.01' })).toBeUndefined();
  });

  it('adds rounded NET delivery VAT once and checks the converted display', () => {
    const held = [{ amount: '100.03' }, { amount: '100.03' }];
    const cart = openCart({ displayMode: 'GROSS', held, tax: TAX('42.02') });
    // Two units carry 42.02 VAT. Delivery at 21% on 99.00 NET adds 20.79.
    const delivery: CheckoutShippingPrice = {
      ...shipping('119.79', 'GROSS', '62.81', '20.79'),
      amountBasis: 'NET',
      sourceAmount: '99.00',
    };
    expect(composeCheckoutTerms(cart, delivery)).toMatchObject({ goods: '242.08', payable: '361.87' });
    expect(composeCheckoutTerms(cart, { ...delivery, amount: '119.80' })).toBeUndefined();
    expect(composeCheckoutTerms(cart, { ...delivery, checkoutNetTax: [netTax(0, '42.0126')] })).toBeUndefined();
  });

  it('uses the owner’s source basis for VAT while showing Delivery in the goods mode', () => {
    const goods = { held: [{ amount: '1000.00' }], tax: TAX('210.00') };
    const netCharge = shipping('100.00', 'NET', '231.00', '21.00');
    const grossCharge = grossShipping('121.00', '231.00', '21.00', '210.00');
    expect(
      composeCheckoutTerms(openCart({ ...goods, displayMode: 'GROSS' }), {
        ...netCharge,
        amount: '121.00',
        displayMode: 'GROSS',
      }),
    ).toMatchObject({ goods: '1210.00', payable: '1331.00', shipping: '121.00', tax: '231.00' });
    expect(
      composeCheckoutTerms(openCart({ ...goods, displayMode: 'NET' }), {
        ...grossCharge,
        amount: '100.00',
        displayMode: 'NET',
      }),
    ).toMatchObject({ goods: '1000.00', payable: '1331.00', shipping: '100.00', tax: '231.00' });
  });
});

describe('owner amounts exactly as stated (#2130, #2131, #2133 F1, #2134)', () => {
  it('keeps a line amount for three units as the amount of the whole line, never as a unit price', () => {
    const cart = openCart({ displayMode: 'NET', held: [{ amount: '120.00', quantity: '3' }], tax: TAX('25.20') });
    expect(composeCheckoutTerms(cart, shipping('0', 'NET', '25.20', '0.00'))?.lines).toStrictEqual([
      line(0, '120.00', '3'),
    ]);
  });

  it('uses the price Pricing stood behind, a valid Quotation of 900 included, and never another list price', () => {
    const cart = openCart({ displayMode: 'GROSS', held: [{ amount: '900.00' }], tax: TAX('189.00') });
    expect(composeCheckoutTerms(cart, grossShipping('99.00', '206.18', '17.18', '189.00'))).toMatchObject({
      goods: '1089.00',
      payable: '1188.00',
    });
  });

  it('adds an owner-stated free Delivery as zero and a lost one at its price: 1 000 → 1 000, 990 → 1 089', () => {
    const free = openCart({ displayMode: 'GROSS', held: [{ amount: '826.45' }], tax: TAX('173.55') });
    const paid = openCart({ displayMode: 'GROSS', held: [{ amount: '818.18' }], tax: TAX('171.82') });
    expect([
      composeCheckoutTerms(free, grossShipping('0.00', '173.55', '0.00', '173.5545'))?.goods,
      composeCheckoutTerms(paid, grossShipping('99.00', '189.00', '17.18', '171.8178'))?.goods,
    ]).toStrictEqual(['1000.00', '990.00']);
    expect(composeCheckoutTerms(free, grossShipping('0.00', '173.55', '0.00', '173.5545'))?.payable).toBe('1000.00');
    expect(composeCheckoutTerms(paid, grossShipping('99.00', '189.00', '17.18', '171.8178'))?.payable).toBe('1089.00');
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
    expect(composeCheckoutTerms(cart, shipping('0', 'NET', '3.26', '0.00'))?.lines).toStrictEqual([
      line(0, '10.00', '2'),
      line(1, '5.50', '1.5'),
    ]);
  });
});

describe('terms the owners do not prove are not composed', () => {
  const goods = { held: [{ amount: '1000.00' }] };
  const gross = { ...goods, displayMode: 'GROSS' as const, tax: TAX('210.00') };

  it('withholds GROSS terms without the whole-purchase VAT amount, including for free delivery', () => {
    for (const amount of ['99.00', '0.00']) {
      const delivery: CheckoutShippingPrice = { ...shipping(amount, 'GROSS'), checkoutNetTax: [netTax(0, '210.00')] };
      expect(composeCheckoutTerms(openCart(gross), delivery)).toBeUndefined();
    }
  });

  it('composes nothing without verified Pricing amounts', () => {
    const { amounts: _amounts, ...withoutAmounts } = openCart(gross);
    expect(composeCheckoutTerms(withoutAmounts, grossShipping('99.00', '227.18', '17.18', '210.00'))).toBeUndefined();
  });

  it('composes nothing when TAX verified no display mode or no merchandise Tax for these terms', () => {
    expect(
      composeCheckoutTerms(
        openCart({ ...goods, tax: TAX('210.00') }),
        grossShipping('99.00', '227.18', '17.18', '210.00'),
      ),
    ).toBeUndefined();
    expect(
      composeCheckoutTerms(
        openCart({ ...goods, displayMode: 'GROSS' }),
        grossShipping('99.00', '227.18', '17.18', '210.00'),
      ),
    ).toBeUndefined();
  });

  it('never switches the Delivery price into another mode than the goods (#2397: no second switch)', () => {
    expect(composeCheckoutTerms(openCart(gross), shipping('100.00', 'NET', '231.00', '21.00'))).toBeUndefined();
    const net = openCart({ ...gross, displayMode: 'NET' });
    expect(composeCheckoutTerms(net, grossShipping('121.00', '231.00', '21.00', '210.00'))).toBeUndefined();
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
      composeCheckoutTerms(openCart({ ...gross, tax: NOT_PAYER }), grossShipping('99.00', '227.18', '17.18', '210.00')),
    ).toBeUndefined();
  });

  it('composes nothing across currencies', () => {
    expect(
      composeCheckoutTerms(openCart(gross), {
        ...grossShipping('99.00', '227.18', '17.18', '210.00'),
        currencyCode: 'EUR',
      }),
    ).toBeUndefined();
    expect(
      composeCheckoutTerms(
        openCart({ ...gross, tax: TAX('210.00', 'EUR') }),
        grossShipping('99.00', '227.18', '17.18', '210.00'),
      ),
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
      expect(composeCheckoutTerms(cart, grossShipping('99.00', '227.18', '17.18', '126.00', '84.00'))).toBeUndefined();
    }
  });

  it('composes nothing for an occurrence without the Catalog quantity Pricing priced, or for an empty Cart', () => {
    const unprepared = openCart({ ...gross, held: [{ amount: '1000.00', prepared: false }] });
    expect(composeCheckoutTerms(unprepared, grossShipping('99.00', '227.18', '17.18', '210.00'))).toBeUndefined();
    const empty = openCart({ ...gross, held: [], lines: [], total: '0' });
    expect(composeCheckoutTerms(empty, grossShipping('0', '210.00', '0.00', '210.00'))).toBeUndefined();
  });

  it('takes no Delivery amount or Tax that is not an exact non-negative decimal', () => {
    for (const amount of ['', '-1.00', '1e3', '99,00', ' 99', '01']) {
      expect(composeCheckoutTerms(openCart(gross), grossShipping(amount, '227.18', '17.18', '210.00'))).toBeUndefined();
    }
    expect(composeCheckoutTerms(openCart(gross), grossShipping('99.00', '-1', '17.18', '210.00'))).toBeUndefined();
  });
});
