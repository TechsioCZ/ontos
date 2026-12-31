import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { expect, it, rstest } from 'effect-rstest';
import { MerchandiseCommandSchema, merchandiseMarketCommandSchemas } from '../../shared/actions/apply-command.ts';
import { assertCommandAllowed } from '../../shared/actions/command-guard.ts';
import { RecordsResponseSchema, RecordsViewSchema } from '../../shared/apis/records.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import {
  ExchangeRateSchema,
  MarketIdSchema,
  convertGrossMinor,
  czkBoundsForMarket,
  formatMarketMoney,
  isMarketException,
  isOfferedInMarket,
  marketGrossMinor,
  marketNetMinor,
  normalizeExchangeRate,
} from '@app/merchandise-storefront-contracts/market-offers';
import type { MarketPricing, OrderMarket } from '@app/merchandise-storefront-contracts/market-offers';
import {
  grossUnitPriceMinor,
  orderCurrency,
  SearchMatchSchema,
  SearchVariantOfferSchema,
  VariantRecordSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { blockedReasonOf } from '../../src/api/agent-review.ts';
import { isMarketCommand, isStaleProductOffer, planConfigureMarket } from '../../src/services/market-commands.ts';
import {
  productShownGross,
  productInMarketCurrency,
  searchVariantOffer,
  unconfiguredStorefrontMarket,
} from '../../src/services/market-pricing.ts';
import type { StoredMarket } from '../../src/services/market-store.ts';
import { describeLines, evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { stockLevelsOf, toProductRecord } from '../../src/services/stock-levels.ts';
import type { SellableVariantRecord } from '../../src/services/market-pricing.ts';
import { TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';
import { orderAmountsOf } from '../../shared/domain/order-totals.ts';

const MARKET_ID = Schema.decodeUnknownSync(MarketIdSchema)('6a000000-0000-4000-8000-0000000000a1');
const decodeCommand = Schema.decodeUnknownSync(MerchandiseCommandSchema);
type CommandInput = typeof MerchandiseCommandSchema.Encoded;

const eur: MarketPricing = { currency: 'EUR', exchangeRate: '0.04', roundingMinor: 10 };
const pln: MarketPricing = { currency: 'PLN', exchangeRate: '0.17', roundingMinor: 100 };
const czk: MarketPricing = { currency: 'CZK', exchangeRate: '1', roundingMinor: 1 };
const orderMarket: OrderMarket = {
  currency: 'EUR',
  exchangeRate: '0.04',
  marketCode: 'AKROS-SK',
  marketId: MARKET_ID,
  roundingMinor: 10,
};

it('maps major-unit rates to the same half-step boundaries across currency precisions', () => {
  // Each rate gives 5 target minor units per Kč, so 1.50 Kč and 2.50 Kč are exact ties.
  for (const pricing of [
    { currency: 'JPY', exchangeRate: '5', roundingMinor: 5 },
    { currency: 'EUR', exchangeRate: '0.05', roundingMinor: 5 },
    { currency: 'KWD', exchangeRate: '0.005', roundingMinor: 5 },
  ]) {
    expect([0, 1, 149, 150, 249, 250].map((gross) => convertGrossMinor(gross, pricing))).toEqual([0, 5, 5, 10, 10, 15]);
    expect(czkBoundsForMarket({ maxMinor: 14, minMinor: 6 }, pricing)).toEqual({ maxMinor: 249, minMinor: 150 });
    expect(czkBoundsForMarket({ maxMinor: 5, minMinor: 1 }, pricing)).toEqual({ maxMinor: 149, minMinor: 1 });
    expect(marketNetMinor(1000, pricing, 20)).toBe(50);
    expect(marketGrossMinor(1000, pricing, 20)).toBe(60);
  }
});

it('converts prices without building a currency formatter for each of them', () => {
  // The first conversion asks for the digits of every currency; no later one does.
  marketNetMinor(10_000, czk, 21);
  const formatted = rstest.spyOn(Intl.NumberFormat.prototype, 'formatToParts');
  try {
    for (const pricing of [eur, pln, czk]) {
      expect(marketGrossMinor(10_000, pricing, 21)).toBeGreaterThan(0);
    }
    expect(formatted).not.toHaveBeenCalled();
  } finally {
    formatted.mockRestore();
  }
});

it('still refuses a currency code that is not one', () => {
  expect(() => marketNetMinor(100, { ...czk, currency: 'KORUNA' }, 21)).toThrow(RangeError);
});

it('converts gross CZK into market minor units, rounded half-up to the rounding step', () => {
  const jpy = { currency: 'JPY', exchangeRate: '1', roundingMinor: 1 };
  const kwd = { currency: 'KWD', exchangeRate: '1', roundingMinor: 1 };
  expect(convertGrossMinor(100, jpy)).toBe(1);
  expect(convertGrossMinor(100, kwd)).toBe(1000);
  expect(marketNetMinor(100, jpy, 0)).toBe(1);
  expect(marketNetMinor(100, kwd, 0)).toBe(1000);
  expect(formatMarketMoney(123, 'JPY')).toBe('123 ¥');
  expect(formatMarketMoney(123, 'KWD')).toBe('0,123 KWD');
  expect(convertGrossMinor(28_900, czk)).toBe(28_900);
  // 289 Kč × 0.04 = 11.56 € → 11.60 €
  expect(convertGrossMinor(28_900, eur)).toBe(1160);
  // exactly half a step rounds up: 288.75 Kč × 0.04 = 11.55 € → 11.60 €; just below rounds down
  expect(convertGrossMinor(28_875, eur)).toBe(1160);
  expect(convertGrossMinor(28_874, eur)).toBe(1150);
  // 289 Kč × 0.17 = 49.13 zł → 49 zł
  expect(convertGrossMinor(28_900, pln)).toBe(4900);
  expect(convertGrossMinor(0, eur)).toBe(0);
  // A positive catalogue price never becomes zero in the market currency: one minor step is the floor.
  expect(convertGrossMinor(11, { currency: 'EUR', exchangeRate: '0.04', roundingMinor: 1 })).toBe(1);
  expect(convertGrossMinor(1, { currency: 'EUR', exchangeRate: '0.04', roundingMinor: 10 })).toBe(10);
  // 1 290 Kč × 0.92 = 1 186.80 Kč → 1 187 Kč (B2B price list in CZK)
  expect(convertGrossMinor(129_000, { currency: 'EUR', exchangeRate: '0.92', roundingMinor: 100 })).toBe(118_700);
  // exact decimal math, no binary floating point drift: 0.041 has no exact double
  expect(convertGrossMinor(100_000, { currency: 'EUR', exchangeRate: '0.041', roundingMinor: 1 })).toBe(4100);
});

it('roundingMinor is the step of the unit price with VAT: the market net is the net whose gross lands on it', () => {
  const sroubShopEur = { currency: 'EUR', exchangeRate: '0.04', roundingMinor: 10 };
  const akrosEur = { currency: 'EUR', exchangeRate: '0.04', roundingMinor: 1 };
  const czkMarket = { currency: 'CZK', exchangeRate: '1', roundingMinor: 1 };
  // ŠroubShop EUR, 21 %: a 1,20 Kč net is 0,0581 € with VAT, below half a step: it sells at one step (net 0,08 € +
  // VAT 0,02 € = 0,10 €), never at 0,00 €.
  expect(marketNetMinor(120, sroubShopEur, 21)).toBe(8);
  expect(marketGrossMinor(120, sroubShopEur, 21)).toBe(10);
  // 100 Kč net = 4,84 € with VAT → 4,80 €, charged as the net 3,97 € (3,97 + 0,83 VAT = 4,80 €).
  expect(marketNetMinor(10_000, sroubShopEur, 21)).toBe(397);
  expect(marketGrossMinor(10_000, sroubShopEur, 21)).toBe(480);
  // AKROS EUR on whole cents: 100 Kč net = 4,00 € net, 4,84 € with VAT; 1,20 Kč net = 0,05 € net, 0,06 € with VAT.
  expect([marketNetMinor(10_000, akrosEur, 21), marketGrossMinor(10_000, akrosEur, 21)]).toEqual([400, 484]);
  expect([marketNetMinor(120, akrosEur, 21), marketGrossMinor(120, akrosEur, 21)]).toEqual([5, 6]);
  // CZK at rate 1 and step 1 is the identity: 1,14 Kč net stays, its gross is 1,38 Kč.
  for (const net of [1, 114, 25_804, 88_304, 123_457]) {
    expect(marketNetMinor(net, czkMarket, 21)).toBe(net);
    expect(marketGrossMinor(net, czkMarket, 21)).toBe(grossUnitPriceMinor(net, 21));
  }
  // No price stays no price.
  expect(marketNetMinor(0, sroubShopEur, 21)).toBe(0);
  // Every positive net sells at a positive price on the step wherever a whole-cent net reaches it.
  for (let net = 1; net <= 5000; net += 7) {
    const gross = marketGrossMinor(net, sroubShopEur, 21);
    expect(gross).toBeGreaterThanOrEqual(10);
    expect(gross).toBe(grossUnitPriceMinor(marketNetMinor(net, sroubShopEur, 21), 21));
  }
});

it('a struck-through original price is derived like the current one and shown only while higher', () => {
  const sroubShop: MarketPricing = { currency: 'EUR', exchangeRate: '0.04', roundingMinor: 10 };
  const cheap = Schema.decodeUnknownSync(VariantRecordSchema)({
    active: true,
    attributes: '',
    availability: 'IN_STOCK',
    grossPriceMinor: 145,
    id: 'cheap',
    name: 'Podložka',
    // 1,45 Kč with VAT; „was“ 1,50 Kč with VAT, both of them one 0,10 € step in the market.
    originalPriceMinor: 150,
    priceHistory: [],
    priceMinor: 120,
    sku: 'PODLOZKA',
    stockOnHand: 1000,
  });
  const offer = searchVariantOffer({ ...cheap, grossPriceMinor: 145 }, Option.some(sroubShop), 21);
  expect([offer.priceMinor, offer.grossPriceMinor, offer.originalPriceMinor]).toEqual([8, 10, undefined]);
  const discounted = searchVariantOffer(
    { ...cheap, grossPriceMinor: 145, originalPriceMinor: 12_100 },
    Option.some(sroubShop),
    21,
  );
  // 121 Kč with VAT = 100 Kč net → 4,80 € with VAT, derived like the current price.
  expect(discounted.originalPriceMinor).toBe(480);
});

it('normalizes and validates the exchange rate as a positive decimal string', () => {
  expect(normalizeExchangeRate('0.0400')).toBe('0.04');
  expect(normalizeExchangeRate('001.50')).toBe('1.5');
  expect(normalizeExchangeRate('1.000')).toBe('1');
  expect(normalizeExchangeRate('25')).toBe('25');
  const valid = Schema.is(ExchangeRateSchema);
  for (const rate of ['0.04', '0.041', '1', '25.5', '0.00000001']) {
    expect(valid(rate)).toBe(true);
  }
  for (const rate of ['0', '0.000', '-1', '1e3', 'abc', '.5', '1.123456789', '']) {
    expect(valid(rate)).toBe(false);
  }
});

it('translates market-currency price bounds into exact CZK bounds', () => {
  for (const pricing of [eur, pln, czk, { currency: 'EUR', exchangeRate: '0.92', roundingMinor: 100 }]) {
    for (const minMinor of [0, 1, 150, 1155, 1160, 4900]) {
      for (const maxMinor of [0, 1150, 1160, 4950, 30_000]) {
        const bounds = czkBoundsForMarket({ maxMinor, minMinor }, pricing);
        for (let gross = 0; gross <= 40_000; gross += 37) {
          const converted = convertGrossMinor(gross, pricing);
          expect(gross >= (bounds.minMinor ?? 0)).toBe(converted >= minMinor);
          expect(gross <= (bounds.maxMinor ?? Number.POSITIVE_INFINITY)).toBe(converted <= maxMinor);
        }
      }
    }
  }
  expect(czkBoundsForMarket({}, eur)).toEqual({});
});

it('offers a product by its exception, else by the market mode default', () => {
  expect(isOfferedInMarket('WHOLE_CATALOGUE', Option.none())).toBe(true);
  expect(isOfferedInMarket('WHOLE_CATALOGUE', Option.some(false))).toBe(false);
  expect(isOfferedInMarket('SELECTED_PRODUCTS', Option.none())).toBe(false);
  expect(isOfferedInMarket('SELECTED_PRODUCTS', Option.some(true))).toBe(true);
  expect(isMarketException('WHOLE_CATALOGUE', true)).toBe(false);
  expect(isMarketException('WHOLE_CATALOGUE', false)).toBe(true);
  expect(isMarketException('SELECTED_PRODUCTS', true)).toBe(true);
  expect(isMarketException('SELECTED_PRODUCTS', false)).toBe(false);
});

const stored = (overrides: Partial<StoredMarket> = {}): StoredMarket => ({
  currency: 'EUR',
  exchangeRate: '0.04',
  marketCode: 'AKROS-SK',
  marketId: MARKET_ID,
  offerMode: 'WHOLE_CATALOGUE',
  revision: 3,
  roundingMinor: 10,
  updatedAt: DateTime.makeUnsafe('2026-10-30T10:00:00Z'),
  ...overrides,
});
const decodeConfigure = Schema.decodeUnknownSync(merchandiseMarketCommandSchemas[0]);
/** A decoded ConfigureMarket for the AKROS-SK price list; `overrides` may hold invalid values. */
const configureBase = {
  _tag: 'ConfigureMarket',
  currency: 'EUR',
  exchangeRate: '0.0400',
  marketCode: 'AKROS-SK',
  marketId: MARKET_ID,
  offerMode: 'WHOLE_CATALOGUE',
  roundingMinor: 10,
};
const configure = (overrides: Partial<(typeof merchandiseMarketCommandSchemas)[0]['Encoded']> = {}) =>
  decodeConfigure({ ...configureBase, ...overrides });

it('plans ConfigureMarket against the stored market revision', () => {
  expect(planConfigureMarket(Option.none(), configure({ expectedRevision: 0 }))).toEqual({
    dropExceptions: Option.none(),
    kind: 'write',
    revision: 1,
  });
  expect(planConfigureMarket(Option.none(), configure())).toMatchObject({ kind: 'write', revision: 1 });
  expect(planConfigureMarket(Option.none(), configure({ expectedRevision: 2 }))).toEqual({ kind: 'conflict' });
  expect(planConfigureMarket(Option.some(stored()), configure({ expectedRevision: 2 }))).toEqual({ kind: 'conflict' });
  // "0.0400" equals the stored "0.04": nothing to write
  expect(planConfigureMarket(Option.some(stored()), configure({ expectedRevision: 3 }))).toEqual({
    kind: 'unchanged',
    revision: 3,
  });
  expect(planConfigureMarket(Option.some(stored()), configure({ exchangeRate: '0.041' }))).toEqual({
    dropExceptions: Option.none(),
    kind: 'write',
    revision: 4,
  });
  // Switching to SELECTED_PRODUCTS makes `offered: false` the default: those exceptions are dropped.
  expect(planConfigureMarket(Option.some(stored()), configure({ offerMode: 'SELECTED_PRODUCTS' }))).toEqual({
    dropExceptions: Option.some(false),
    kind: 'write',
    revision: 4,
  });
  expect(planConfigureMarket(Option.some(stored({ offerMode: 'SELECTED_PRODUCTS' })), configure())).toMatchObject({
    dropExceptions: Option.some(true),
    kind: 'write',
  });
});

it('decodes the market commands with their bounds', () => {
  const offers = (count: number) => ({
    _tag: 'SetMarketProductOffers',
    marketId: MARKET_ID,
    offered: false,
    productIds: Array.from({ length: count }, (_, index) => `product-${index}`),
  });
  expect(isMarketCommand(decodeCommand(offers(250)))).toBe(true);
  expect(() => decodeCommand(offers(251))).toThrow();
  expect(() => decodeCommand(offers(0))).toThrow();
  expect(() => decodeCommand({ _tag: 'RemoveMarket', marketId: 'not-a-uuid' })).toThrow();
  expect(() => configure({ roundingMinor: 0 })).toThrow();
  expect(() => configure({ exchangeRate: '0' })).toThrow();
  expect(decodeConfigure({ ...configureBase, currency: 'USD' }).currency).toBe('USD');
  expect(() => decodeConfigure({ ...configureBase, currency: 'ZZZ' })).toThrow();
  expect(() => decodeConfigure({ ...configureBase, currency: 'usd' })).toThrow();
  expect(configure().exchangeRate).toBe('0.0400');
  expect(
    isMarketCommand(
      decodeCommand({ _tag: 'SetProductMarketOffer', marketId: MARKET_ID, offered: true, productId: 'p1' }),
    ),
  ).toBe(true);
  expect(isMarketCommand(decodeCommand({ _tag: 'RemoveMarket', marketId: MARKET_ID }))).toBe(true);
});

it('refuses a product offer only when the offer it was read from changed since', () => {
  const offer = { _tag: 'SetProductMarketOffer', marketId: MARKET_ID, offered: false, productId: 'p1' };
  const withRead = decodeCommand({ ...offer, expectedOffered: true });
  const withoutRead = decodeCommand(offer);
  expect(Predicate.isTagged(withRead, 'SetProductMarketOffer') && withRead.expectedOffered).toBe(true);
  expect(Predicate.isTagged(withoutRead, 'SetProductMarketOffer') && 'expectedOffered' in withoutRead).toBe(false);
  // Read as offered and still offered: accepted.
  expect(isStaleProductOffer(true, { expectedOffered: true })).toBe(false);
  // Someone withdrew it after the read: refused.
  expect(isStaleProductOffer(false, { expectedOffered: true })).toBe(true);
  expect(isStaleProductOffer(true, { expectedOffered: false })).toBe(true);
  // Existing callers that name no read offer are never refused.
  expect(isStaleProductOffer(true, {})).toBe(false);
  expect(isStaleProductOffer(false, {})).toBe(false);
});

it.effect('guards market commands like other catalog and money changes', () =>
  Effect.gen(function* guard() {
    for (const tag of ['ConfigureMarket', 'RemoveMarket', 'SetMarketProductOffers']) {
      yield* assertCommandAllowed('non_human', tag).pipe(Effect.flip);
      yield* assertCommandAllowed('human', tag);
    }
    // One product's offer is an ordinary catalog edit an agent key may run (human approval for bulk changes).
    yield* assertCommandAllowed('non_human', 'SetProductMarketOffer');
    for (const tag of ['ConfigureMarket', 'RemoveMarket', 'SetMarketProductOffers', 'SetProductMarketOffer']) {
      expect(
        blockedReasonOf({ _tag: tag }, { canManageCatalog: true, canManageMarkets: false, canWrite: true }),
      ).toBeDefined();
      expect(
        blockedReasonOf({ _tag: tag }, { canManageCatalog: false, canManageMarkets: true, canWrite: true }),
      ).toBeUndefined();
    }
  }),
);

it('accepts the market views and response shapes', () => {
  const view = Schema.decodeUnknownSync(RecordsViewSchema);
  expect(view({ marketExceptions: { limit: 250, marketId: MARKET_ID }, markets: true }).markets).toBe(true);
  expect(() => view({ marketExceptions: { limit: 251, marketId: MARKET_ID } })).toThrow();
  expect(view({ storefront: true, storefrontCatalog: { marketId: MARKET_ID } }).storefrontCatalog?.marketId).toBe(
    MARKET_ID,
  );
  expect(() => view({ storefrontCatalog: { marketId: 'AKROS-SK' } })).toThrow();
  const response = Schema.decodeUnknownSync(RecordsResponseSchema)({
    actorPrincipalRef: {
      principalId: '20000000-0000-4000-8000-000000000002',
      tenantId: '20000000-0000-4000-8000-000000000001',
    },
    canWrite: true,
    indicators: { lowStockCount: 0, openOrderValueMinor: 0, orderCount: 0, productCount: 0, stockValueMinor: 0 },
    market: { configured: true, currency: 'EUR', marketCode: 'AKROS-SK', marketId: MARKET_ID },
    marketExceptions: {
      items: [{ name: 'Etiopie', offered: false, productId: 'p1', sku: 'ETH' }],
      marketId: MARKET_ID,
      total: 1,
    },
    markets: [
      {
        currency: 'EUR',
        exceptionCounts: { notOffered: 1, offered: 0 },
        exchangeRate: '0.04',
        marketCode: 'AKROS-SK',
        marketId: MARKET_ID,
        offerMode: 'WHOLE_CATALOGUE',
        revision: 1,
        roundingMinor: 10,
        updatedAt: '2026-10-30T10:00:00.000Z',
      },
    ],
    movements: [],
    orders: [],
    productMarkets: [
      { currency: 'EUR', grossPriceMinor: 1160, marketCode: 'AKROS-SK', marketId: MARKET_ID, offered: true },
    ],
    products: [],
    revision: 1,
  });
  expect(response.markets?.[0]?.exceptionCounts.notOffered).toBe(1);
  expect(unconfiguredStorefrontMarket(MARKET_ID)).toEqual({ configured: false, currency: 'CZK', marketId: MARKET_ID });
});

it('formats order amounts in the order currency', () => {
  expect(formatMarketMoney(28_900)).toBe('289 Kč');
  expect(formatMarketMoney(1160, 'EUR')).toBe('11,60 €');
  expect(formatMarketMoney(4900, 'PLN')).toBe('49 zł');
  expect(orderCurrency({})).toBe('CZK');
  expect(orderCurrency({ market: { ...orderMarket } })).toBe('EUR');
});

// ------------------------------------------------------------------------------------------------ storefront orders

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const t0 = DateTime.makeUnsafe('2026-10-19T10:00:00Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };

const apply = (
  state: MerchandiseState,
  command: CommandInput,
  resourceId: string,
  market?: Parameters<typeof evolveMerchandiseState>[2]['market'],
) =>
  evolveMerchandiseState(
    state,
    decodeCommand(command),
    market === undefined
      ? { actor, now: t0, resourceId, tax: TEST_TAX }
      : { actor, market, now: t0, resourceId, tax: TEST_TAX },
  );

/** Coffee (12 % VAT) with two real variants: 250 g at gross 289 Kč (11.60 €) and 1 kg at 989 Kč (39.60 €). */
const seeded = Effect.gen(function* seedCoffee() {
  const created = yield* apply(
    empty,
    {
      _tag: 'CreateProduct',
      active: true,
      category: 'Zrnková káva',
      lowStockThreshold: 3,
      name: 'Etiopie',
      priceMinor: 25_804,
      sku: 'ETH',
      taxClassificationCode: 'cz.vat.reduced',
      unit: 'ks',
    },
    'p1',
  );
  const withVariants = yield* apply(
    created.state,
    {
      _tag: 'UpdateProduct',
      id: 'p1',
      patch: {
        variants: [
          { attributes: '250 g', name: '250 g / zrnková', priceMinor: 25_804, sku: 'ETH-250' },
          { attributes: '1 kg', name: '1 kg / zrnková', priceMinor: 88_304, sku: 'ETH-1KG' },
        ],
      },
    },
    'u1',
  );
  const stocked = yield* apply(
    withVariants.state,
    { _tag: 'RecordStockMovement', delta: 10, productId: 'p1', reason: 'RECEIPT', variantId: 'u1-v1' },
    'm1',
  );
  return stocked.state;
});

const guestOrder = (overrides: Partial<Extract<CommandInput, { _tag: 'PlaceStorefrontOrder' }>> = {}) =>
  ({
    _tag: 'PlaceStorefrontOrder',
    clientRequestId: 'client-request-market-1',
    contact: { email: 'tereza@example.cz', name: 'Tereza Ukázková' },
    deliveryAddress: { city: 'Bratislava', postalCode: '811 01', street: 'Ukážková 12' },
    lines: [{ expectedUnitPriceMinor: 1036, productId: 'p1', quantity: 2, variantId: 'u1-v1' }],
    marketId: MARKET_ID,
    partyId: 'test-customer-party',
    shippingMethod: 'PPL',
    ...overrides,
  }) satisfies CommandInput;

const offeredContext = { market: Option.some(orderMarket), marketId: MARKET_ID, offeredProductIds: new Set(['p1']) };

/** A missing fixture value fails the test before its fields are read. */
const requireFixture = <T>(value: T | undefined): T => {
  if (value === undefined) {
    expect.unreachable('The fixture must be present before its fields are read');
  }
  return value;
};

it.effect('converts every storefront price of a product into the market currency', () =>
  Effect.gen(function* marketRecord() {
    const state = yield* seeded;
    const product = requireFixture(state.products[0]);
    // A storefront record carries the rate its prices include.
    const record = {
      ...toProductRecord(product, stockLevelsOf(state.movements, product.id), TEST_RATES, {}),
      vatRate: 12,
    };
    const converted = productInMarketCurrency(record, orderMarket);
    // Net first on the 10-cent step of the price with VAT: 258,04 Kč net × 0.04 × 1.12 = 11,56 € → 11,60 €, charged as
    // the net 10,36 € (10,36 + 12 % = 11,60 €).
    expect(converted.grossPriceMinor).toBe(1160);
    expect(converted.variantRecords?.map((variant) => variant.grossPriceMinor)).toEqual([1160, 3960]);
    expect(converted.variantRecords?.map((variant) => variant.priceMinor)).toEqual([1036, 3536]);
    expect(productShownGross(record)).toEqual(Option.some(28_900));
    const { grossPriceMinor: _gross, ...variantsOnly } = record;
    // 250 g is the lowest active variant price
    expect(productShownGross(variantsOnly)).toEqual(Option.some(28_900));
    expect(productShownGross({ ...variantsOnly, variantRecords: [] })).toEqual(Option.none());
    expect(productInMarketCurrency(record, czk)).toEqual(record);
  }),
);

const searchLeafRecord = Schema.decodeUnknownSync(VariantRecordSchema)({
  active: true,
  attributes: 'Private attributes',
  availability: 'UNKNOWN',
  grossPriceMinor: 121,
  id: 'search-leaf',
  imageSrc: 'media:leaf-photo',
  minimumQuantity: 3,
  name: 'Selected leaf',
  packageQuantity: 2,
  parameters: [{ label: 'Private label', unit: '', value: 'Private value' }],
  priceHistory: [{ effectiveFrom: '2026-11-01T00:00:00Z', priceMinor: 90 }],
  priceMinor: 100,
  priceTiers: [
    { minimumQuantity: 1, priceExcludingVatMinor: 91, priceMinor: 121 },
    { minimumQuantity: 1, priceExcludingVatMinor: 70, priceMinor: 122 },
    { minimumQuantity: 2, priceExcludingVatMinor: 50, priceMinor: 124 },
  ],
  sku: 'SEARCH-LEAF',
  sourceUnit: 'm',
  stockOnHand: 47,
  unit: 'm',
});
/** A sellable leaf: the storefront only ever offers variants with a gross price. */
const searchLeaf: SellableVariantRecord = {
  ...searchLeafRecord,
  grossPriceMinor: searchLeafRecord.grossPriceMinor ?? 0,
};

it('projects only compact current singleton presentation, preserving unknown stock and raw quantity constraints', () => {
  const offer = searchVariantOffer(searchLeaf, Option.none(), 21);
  expect(offer).toEqual({
    availability: 'UNKNOWN',
    currency: 'CZK',
    displayPriceExcludingVatMinor: 100,
    grossPriceMinor: 121,
    id: 'search-leaf',
    imageSrc: 'media:leaf-photo',
    minimumQuantity: 3,
    name: 'Selected leaf',
    packageQuantity: 2,
    priceMinor: 100,
    sku: 'SEARCH-LEAF',
    sourceUnit: 'm',
    stockOnHand: 47,
    unit: 'm',
  });
  expect(Schema.is(SearchVariantOfferSchema)(offer)).toBe(true);
  for (const field of ['priceTiers', 'priceHistory', 'parameters', 'attributes', 'variants']) {
    expect(field in offer).toBe(false);
  }
});

it('pairs the gross of a stepped first order with its reached net, never with the base net', () => {
  const offer = searchVariantOffer(
    {
      ...searchLeaf,
      grossPriceMinor: 110,
      minimumQuantity: 30,
      orderQuantityMode: 'MINIMUM_MULTIPLE',
      priceTiers: [{ minimumQuantity: 20, priceExcludingVatMinor: 91, priceMinor: 110 }],
      sourceOrderMultiple: 20,
    },
    Option.none(),
    21,
  );
  expect(offer).toMatchObject({ displayPriceExcludingVatMinor: 91, minimumQuantity: 40 });
});

it('carries the explicit quantity rule into compact search offers', () => {
  const offer = searchVariantOffer({ ...searchLeaf, orderQuantityMode: 'MINIMUM_MULTIPLE' }, Option.none(), 21);
  expect(offer).toMatchObject({ minimumQuantity: 3, orderQuantityMode: 'MINIMUM_MULTIPLE', packageQuantity: 2 });
  expect(Schema.is(SearchVariantOfferSchema)(offer)).toBe(true);
});

it('converts singleton nets exactly once, net first, and selects the display net after rounding and dedup', () => {
  const pricing: MarketPricing = { currency: 'EUR', exchangeRate: '0.5', roundingMinor: 10 };
  const offer = searchVariantOffer(searchLeaf, Option.some(pricing), 21);
  expect(offer).toMatchObject({
    currency: 'EUR',
    displayPriceExcludingVatMinor: 25,
    grossPriceMinor: 30,
    priceMinor: 50,
  });
  // Net first: the first orderable quantity (4) reaches the minimum-2 tier, net 50 CZK -> 25 EUR cents, plus 21 % =
  // 30,25 -> the 10-cent step 30, which the net 25 gives exactly (25 + 5 VAT); never a converted CZK gross (121 -> 60).
  expect(searchVariantOffer(searchLeaf, Option.none(), 21).displayPriceExcludingVatMinor).toBe(100);
  expect(offer.grossPriceMinor).toBe(grossUnitPriceMinor(marketNetMinor(50, pricing, 21), 21));
  expect(offer.priceMinor).toBe(marketNetMinor(searchLeaf.priceMinor, pricing, 21));
});

it('keeps zero-priced leaves identifiable without inventing a sellable price or display net', () => {
  const offer = searchVariantOffer({ ...searchLeaf, grossPriceMinor: 0, priceMinor: 0 }, Option.some(eur), 21);
  expect(offer).toMatchObject({ currency: 'EUR', grossPriceMinor: 0, id: 'search-leaf', priceMinor: 0 });
  expect(offer.displayPriceExcludingVatMinor).toBeUndefined();
});

it('validates compact single/multiple/known-empty branches and never uses count one for multiple matches', () => {
  const variant = searchVariantOffer(searchLeaf, Option.none(), 21);
  const valid = Schema.is(SearchMatchSchema);
  expect(valid({ kind: 'single', variant })).toBe(true);
  expect(valid({ count: 2, kind: 'multiple' })).toBe(true);
  expect(valid({ kind: 'product', onlyVariant: variant })).toBe(true);
  expect(valid({ kind: 'unattributed' })).toBe(true);
  expect(valid({ count: 1, kind: 'multiple' })).toBe(false);
  expect(valid({ kind: 'single' })).toBe(false);
  expect(valid({ kind: 'single', variant: { ...variant, currency: 'USD' } })).toBe(true);
  expect(valid({ kind: 'single', variant: { ...variant, currency: 'ZZZ' } })).toBe(false);
});

it.effect('PlaceStorefrontOrder reprices, totals and stores the order in the market currency', () =>
  Effect.gen(function* placedInMarket() {
    const state = yield* seeded;
    const placed = yield* apply(state, guestOrder(), 'inv-market-1', offeredContext);
    const result = placed.storefrontOrder;
    expect(result?.outcome).toBe('PLACED');
    // shipping 129 Kč × 0.04 = 5.16 € → 5.20 €
    expect(result?.shippingPriceMinor).toBe(520);
    // Net first in EUR: 2 × 10,36 € at 12 % (VAT 2,4864 → 2,49) = 23,21 €; the 5,20 € tariff contains 4,30 € net
    // (5,20 / 1,21 = 4,2975), whose 21 % VAT is 0,90: 23,21 + 4,30 + 0,90 = 28,41 €.
    expect(result?.totalMinor).toBe(2841);
    expect(result?.market).toEqual({ configured: true, currency: 'EUR', marketCode: 'AKROS-SK', marketId: MARKET_ID });
    const [order] = placed.state.orders;
    expect(order?.market).toEqual(orderMarket);
    expect(order?.lines[0]?.unitPriceMinor).toBe(1036);
    expect(order?.pricesIncludeVat).toBe(false);
    expect(order === undefined ? '' : describeLines(order)).toContain('10,36 € bez DPH');
    const replay = yield* apply(placed.state, guestOrder(), 'inv-market-2', offeredContext);
    expect(replay.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(replay.storefrontOrder?.market?.currency).toBe('EUR');
  }),
);

// The storefront half of this agreement (product page, cart line, recap) is akros-storefront's
// tests/unit/market-price-agreement.test.ts, which reads the record this test pins (net 10,36 €, gross 11,60 €).
it.effect('a card without its variants and a tier without a price convert net first too', () =>
  Effect.gen(function* marketCardAndZeroTier() {
    const state = yield* seeded;
    const product = requireFixture(state.products[0]);
    const record = {
      ...toProductRecord(product, stockLevelsOf(state.movements, product.id), TEST_RATES, {}),
      vatRate: 12,
    };
    const { variantRecords: _variants, ...card } = record;
    const summary = {
      count: 2,
      firstOrderableQuantity: Option.some(1),
      minGrossPriceMinor: Option.some(28_900),
      minNetPriceMinor: Option.some(25_804),
      stockOnHand: 10,
      units: ['ks'],
    };
    // A card prices its lowest variant from the summary's net at the first orderable quantity: the variant's 11,60 €.
    const converted = productInMarketCurrency({ ...card, variantSummary: summary }, orderMarket);
    expect(converted.grossPriceMinor).toBe(1160);
    expect(converted.variantSummary?.minGrossPriceMinor).toEqual(Option.some(1160));
    // A tier without a price (zero gross) stays without one; its net is converted.
    const { variantRecords: _v, variantSummary: _s, ...plain } = record;
    const tiered = productInMarketCurrency(
      {
        ...plain,
        priceTiers: [
          { minimumQuantity: 1, priceExcludingVatMinor: 25_804, priceMinor: 28_900 },
          { minimumQuantity: 10, priceExcludingVatMinor: 20_000, priceMinor: 0 },
        ],
      },
      orderMarket,
    );
    expect(tiered.priceTiers).toEqual([
      { minimumQuantity: 1, priceExcludingVatMinor: 1036, priceMinor: 1160 },
      { minimumQuantity: 10, priceExcludingVatMinor: 804, priceMinor: 0 },
    ]);
  }),
);

it.effect('an EUR shopper is charged exactly the gross the market shows: product page, cart, recap, stored order', () =>
  Effect.gen(function* shownIsCharged() {
    const state = yield* seeded;
    const product = requireFixture(state.products[0]);
    const record = {
      ...toProductRecord(product, stockLevelsOf(state.movements, product.id), TEST_RATES, {}),
      vatRate: 12,
    };
    // What the product page and the cart line show: the market net and the gross derived from it.
    const shown = requireFixture(productInMarketCurrency(record, orderMarket).variantRecords?.[0]);
    expect([shown.priceMinor, shown.grossPriceMinor]).toEqual([1036, 1160]);
    expect(shown.grossPriceMinor).toBe(grossUnitPriceMinor(shown.priceMinor, 12));
    for (const quantity of [1, 2, 7]) {
      const shipping = 520;
      // The recap's total: the shown net and the shipping net, net first through the shared rule.
      const recapTotal = orderAmountsOf({
        lines: [{ quantity, unitPriceMinor: shown.priceMinor, vatRate: 12 }],
        shipping: { priceMinor: shipping, vatRate: 21 },
      }).totalMinor;
      const placed = yield* apply(
        state,
        guestOrder({
          clientRequestId: `client-request-shown-${quantity}`,
          expectedShippingPriceMinor: shipping,
          expectedTotalMinor: recapTotal,
          lines: [{ expectedUnitPriceMinor: shown.priceMinor, productId: 'p1', quantity, variantId: 'u1-v1' }],
        }),
        `inv-market-shown-${quantity}`,
        offeredContext,
      );
      expect(placed.storefrontOrder?.outcome).toBe('PLACED');
      const [order] = placed.state.orders;
      expect(order?.lines[0]?.unitPriceMinor).toBe(shown.priceMinor);
      expect([order?.totalMinor, placed.storefrontOrder?.totalMinor]).toEqual([recapTotal, recapTotal]);
      if (quantity === 1) {
        // One piece costs exactly the gross the product page showed; the 5,20 € tariff is 4,30 € net + 0,90 € VAT.
        expect(placed.storefrontOrder?.lines[0]?.lineTotalMinor).toBe(shown.grossPriceMinor);
        expect(recapTotal).toBe(1160 + 430 + 90);
      }
    }
  }),
);

it.effect('a replay returns the placed order although the shown shipping price no longer holds', () =>
  Effect.gen(function* replayAfterRateEdit() {
    const state = yield* seeded;
    const shown = guestOrder({ expectedPaymentPriceMinor: 0, expectedShippingPriceMinor: 520 });
    const placed = yield* apply(state, shown, 'inv-market-shown', offeredContext);
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    // The market rate is edited: shipping is now 129 Kč × 0.05 = 6.45 € → 6.50 €, not the 5.20 € the shopper saw.
    const edited = { ...offeredContext, market: Option.some({ ...orderMarket, exchangeRate: '0.05' }) };
    const replay = yield* apply(placed.state, shown, 'inv-market-retry', edited);
    expect(replay.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(replay.storefrontOrder?.orderNumber).toBe(placed.storefrontOrder?.orderNumber);
    expect(replay.state.orders).toHaveLength(1);
    const fresh = yield* apply(
      placed.state,
      guestOrder({ clientRequestId: 'client-request-market-2', expectedShippingPriceMinor: 520 }),
      'inv-market-new',
      edited,
    );
    expect(fresh.storefrontOrder?.outcome).toBe('REJECTED');
    expect(fresh.storefrontOrder?.issues).toContainEqual(
      expect.objectContaining({
        code: 'SHIPPING_PRICE_CHANGED',
        currentUnitPriceMinor: 650,
        expectedUnitPriceMinor: 520,
      }),
    );
    expect(fresh.state.orders).toHaveLength(1);
  }),
);

it.effect('a new order expecting another payment fee is refused with PAYMENT_PRICE_CHANGED', () =>
  Effect.gen(function* stalePaymentFee() {
    const state = yield* seeded;
    const rejected = yield* apply(
      state,
      guestOrder({ expectedPaymentPriceMinor: 4900, paymentMethod: 'CASH_ON_DELIVERY' }),
      'inv-market-fee',
      offeredContext,
    );
    expect(rejected.storefrontOrder?.outcome).toBe('REJECTED');
    expect(rejected.storefrontOrder?.issues).toEqual([
      expect.objectContaining({
        code: 'PAYMENT_PRICE_CHANGED',
        currentUnitPriceMinor: 0,
        expectedUnitPriceMinor: 4900,
      }),
    ]);
    expect(rejected.state.orders).toHaveLength(0);
    const accepted = yield* apply(
      state,
      guestOrder({ expectedPaymentPriceMinor: 0, paymentMethod: 'CASH_ON_DELIVERY' }),
      'inv-market-fee-ok',
      offeredContext,
    );
    expect(accepted.storefrontOrder?.outcome).toBe('PLACED');
  }),
);

it.effect('PlaceStorefrontOrder reports CZK expectations as a changed market price', () =>
  Effect.gen(function* staleCurrency() {
    const state = yield* seeded;
    const rejected = yield* apply(
      state,
      guestOrder({ lines: [{ expectedUnitPriceMinor: 28_900, productId: 'p1', quantity: 1, variantId: 'u1-v1' }] }),
      'inv-market-3',
      offeredContext,
    );
    expect(rejected.storefrontOrder?.outcome).toBe('REJECTED');
    expect(rejected.storefrontOrder?.issues[0]).toMatchObject({ code: 'PRICE_CHANGED', currentUnitPriceMinor: 1036 });
    expect(rejected.state.orders).toHaveLength(0);
  }),
);

it.effect('PlaceStorefrontOrder rejects products the market does not offer and unconfigured markets', () =>
  Effect.gen(function* notOffered() {
    const state = yield* seeded;
    const withdrawn = yield* apply(state, guestOrder(), 'inv-market-4', {
      ...offeredContext,
      offeredProductIds: new Set<string>(),
    });
    expect(withdrawn.storefrontOrder?.outcome).toBe('REJECTED');
    expect(withdrawn.storefrontOrder?.issues).toEqual([
      expect.objectContaining({ code: 'NOT_OFFERED_IN_MARKET', productId: 'p1', variantId: 'u1-v1' }),
    ]);
    expect(withdrawn.state.orders).toHaveLength(0);
    const unknown = yield* apply(state, guestOrder(), 'inv-market-5', {
      market: Option.none(),
      marketId: MARKET_ID,
      offeredProductIds: new Set<string>(),
    });
    expect(unknown.storefrontOrder?.outcome).toBe('REJECTED');
    expect(unknown.storefrontOrder?.issues[0]?.code).toBe('MARKET_UNAVAILABLE');
    expect(unknown.storefrontOrder?.market?.configured).toBe(false);
    // No resolved market context at all (persistence did not resolve it) is the same unavailable market.
    const unresolved = yield* apply(state, guestOrder(), 'inv-market-6');
    expect(unresolved.storefrontOrder?.issues[0]?.code).toBe('MARKET_UNAVAILABLE');
  }),
);

it.effect('PlaceStorefrontOrder without a market stays in CZK', () =>
  Effect.gen(function* czkOrder() {
    const state = yield* seeded;
    const { marketId: _market, ...withoutMarket } = guestOrder({
      lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 1, variantId: 'u1-v1' }],
    });
    const placed = yield* apply(state, withoutMarket, 'inv-czk-1');
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    expect(placed.storefrontOrder?.market).toBeUndefined();
    expect(placed.state.orders[0]?.market).toBeUndefined();
    // 258,04 net at 12 % (VAT 30,96) and PPL 129 Kč gross (106,61 net + 22,39 VAT): 418,00 Kč.
    expect(placed.storefrontOrder?.totalMinor).toBe(41_800);
  }),
);
