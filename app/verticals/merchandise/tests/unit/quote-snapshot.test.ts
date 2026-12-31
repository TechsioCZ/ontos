// A storefront quote is answered from one unlocked statement, with the answer the order gets under the company's lock.
// Real Drizzle SQL against a scripted connection; quote-snapshot-postgres.test.ts proves it on PostgreSQL.
import { randomUUID } from 'node:crypto';

import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { loadModule } from 'libpg-query';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import { PLAYGROUND_COMPANY, PLAYGROUND_TENANT } from '../../shared/domain/playground-catalog-bootstrap.ts';
import { MerchandisePersistenceUnavailable } from '../../shared/errors/merchandise-persistence-unavailable.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { unresolvedNames } from '../support/sql-names.ts';
import { TEST_FETCHED_TAX } from '../support/tax-fixtures.ts';

const MARKET_ID = randomUUID();
const at = '2026-10-19T08:00:00+00:00';
const washer = {
  document: {
    active: true,
    category: 'Podložky',
    createdAt: at,
    currentPriceMinor: 5000,
    id: 'p2',
    lowStockThreshold: 0,
    name: 'Podložka',
    priceHistory: [],
    sku: 'P2',
    taxClassificationCode: 'cz.vat.standard',
    unit: 'ks',
    updatedAt: at,
  },
  // Stored without its gross: a quote charges net prices and does not wait for the fill.
  grossPriceMinor: null,
  id: 'p2',
  stockOnHand: 5,
};
const HEAD = {
  bootstrapCheckpoint: null,
  homepageFeaturedProductIds: [],
  revision: 7,
  storefrontCatalogSettings: {},
  taxRates: null,
};
const MARKET = {
  currency: 'EUR',
  exchangeRate: '0.50000000',
  marketCode: 'TEST-EU',
  marketId: MARKET_ID,
  offerMode: 'WHOLE_CATALOGUE',
  revision: 1,
  roundingMinor: 1,
  updatedAt: at,
};
const RECEIPT = {
  at,
  delta: 5,
  id: 'receipt',
  note: null,
  productId: 'p2',
  reason: 'RECEIPT',
  reference: null,
  variantId: null,
  wholeBarCount: null,
  wholeBarLengthMm: null,
};

const quote = Effect.fn('QuoteSnapshotTest.quote')(function* quote(options: {
  readonly acceptedCurrencies?: readonly string[];
  readonly company?: { readonly legalEntityId: string; readonly tenantId: string };
  readonly exceptions?: readonly { readonly offered: boolean; readonly productId: string }[];
  readonly head?: readonly object[];
  readonly marketId?: string;
  readonly quantity?: number;
  readonly unitPrice: number;
  readonly variantIds?: readonly string[];
}) {
  yield* Effect.promise(() => loadModule());
  const company = options.company ?? { legalEntityId: randomUUID(), tenantId: randomUUID() };
  const statements: string[] = [];
  const values: unknown[] = [];
  const db = yield* makeTestDatabase((text, params) =>
    Effect.sync(() => {
      if (text.includes('set_config')) {
        return [{ legal_entity_id: company.legalEntityId, role: 'ontos_runtime', tenant_id: company.tenantId }];
      }
      if (!text.includes('demo_merchandise')) {
        return [];
      }
      expect(unresolvedNames(text)).toEqual([]);
      statements.push(text);
      values.push(...params);
      return [
        [
          options.exceptions ?? [],
          options.head ?? [HEAD],
          options.marketId === undefined ? [] : [MARKET],
          [RECEIPT],
          [washer],
          false,
          [],
          [],
        ],
      ];
    }),
  );
  const scope: OperationalScope = {
    ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: randomUUID(),
      authContextRef: 'session:quote',
      authMethod: 'session',
      ...company,
      principalId: randomUUID(),
    })),
    correlationId: 'quote',
  };
  const checkout = {
    _tag: 'PlaceStorefrontOrder',
    clientRequestId: 'quote-request',
    dryRun: true,
    lines: (options.variantIds ?? [undefined]).map((variantId) => ({
      expectedUnitPriceMinor: options.unitPrice,
      productId: 'p2',
      quantity: options.quantity ?? 2,
      ...(variantId !== undefined && { variantId }),
    })),
    shippingMethod: 'OSOBNI_ODBER',
  } as const;
  const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({
    command: options.marketId === undefined ? checkout : { ...checkout, marketId: options.marketId },
    expectedRevision: 0,
  });
  const tax = { fetched: TEST_FETCHED_TAX, refused: false };
  const admitted =
    options.acceptedCurrencies === undefined ? payload : { ...payload, acceptedCurrencies: options.acceptedCurrencies };
  const outcome = yield* db
    .transaction((tx) =>
      installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((scoped) =>
          persistenceService(scoped, { prepared: { actionInvocationId: 'quote', payload: admitted, tax }, scope }),
        ),
        Effect.flatMap((services) => services.apply(payload.command, 0, 'quote')),
      ),
    )
    .pipe(Effect.result);
  return { outcome, statements, values };
});

it.live('a quote is one read without a lock or a write, at the prices, stock and VAT it found', () =>
  Effect.gen(function* oneStatement() {
    const { outcome, statements } = yield* quote({ unitPrice: 5000 });
    expect(outcome).toMatchObject({
      success: {
        entityIds: [],
        revision: 7,
        storefrontOrder: { issues: [], outcome: 'VALID', totalMinor: 12_100, totalVatMinor: 2100 },
      },
    });
    expect(statements).toHaveLength(1);
    expect(statements[0]).not.toMatch(/for update|for no key|insert into|update "/iu);

    const short = yield* quote({ quantity: 6, unitPrice: 5000 });
    expect(short.outcome).toMatchObject({
      success: {
        storefrontOrder: { issues: [{ availableQuantity: 5, code: 'INSUFFICIENT_STOCK' }], outcome: 'REJECTED' },
      },
    });
  }),
);

it.live('a quote of 20 variants is the same one statement as a quote of one, and names the variants it needs', () =>
  Effect.gen(function* manyLines() {
    const variantIds = Array.from({ length: 20 }, (_, index) => `variant-${index}`);
    for (const named of [variantIds.slice(0, 1), variantIds]) {
      const { statements, values } = yield* quote({ unitPrice: 5000, variantIds: named });
      expect(statements).toHaveLength(1);
      expect(values).toEqual(expect.arrayContaining(named));
    }
  }),
);

it.live('a quote in a market is priced at its exact rate, for the products it offers and the currencies accepted', () =>
  Effect.gen(function* inMarket() {
    const { outcome, statements } = yield* quote({ marketId: MARKET_ID, unitPrice: 2500 });
    expect(outcome).toMatchObject({
      success: { storefrontOrder: { market: { currency: 'EUR' }, outcome: 'VALID' } },
    });
    expect(statements).toHaveLength(1);

    const withheld = yield* quote({
      exceptions: [{ offered: false, productId: 'p2' }],
      marketId: MARKET_ID,
      unitPrice: 2500,
    });
    expect(withheld.outcome).toMatchObject({ success: { storefrontOrder: { outcome: 'REJECTED' } } });

    const refused = yield* quote({ acceptedCurrencies: ['CZK'], marketId: MARKET_ID, unitPrice: 2500 });
    expect(Result.isFailure(refused.outcome)).toBe(true);
  }),
);

it.live('a catalog that is not ready answers no quote', () =>
  Effect.gen(function* notReady() {
    const importing = yield* quote({
      head: [{ ...HEAD, bootstrapCheckpoint: { status: 'IMPORTING' } }],
      unitPrice: 5000,
    });
    const playground = yield* quote({
      company: { legalEntityId: PLAYGROUND_COMPANY, tenantId: PLAYGROUND_TENANT },
      head: [],
      unitPrice: 5000,
    });
    for (const { outcome } of [importing, playground]) {
      expect(Schema.is(MerchandisePersistenceUnavailable)(yield* Effect.flip(Effect.fromResult(outcome)))).toBe(true);
    }
    // A company that never wrote a head is quoted at revision 0, as its first write would find it.
    expect((yield* quote({ head: [], unitPrice: 5000 })).outcome).toMatchObject({ success: { revision: 0 } });
  }),
);

it.live('the name check finds a table, an alias and a column that do not exist', () =>
  Effect.gen(function* missingNames() {
    yield* Effect.promise(() => loadModule());
    const products = 'demo_merchandise.products';
    // The quote's own fault: a raw statement that named only the alias.
    expect(unresolvedNames('select min(first_variant.position) from first_variant')).toContain('table first_variant');
    expect(unresolvedNames('select 1 from demo_merchandise.product')).toEqual(['table demo_merchandise.product']);
    expect(unresolvedNames(`select other.id from ${products}`)).toEqual(['column other.id']);
    expect(unresolvedNames(`select products.nothing from ${products}`)).toEqual(['column products.nothing']);
    expect(
      unresolvedNames(`select p.id from ${products} p where exists (select 1 from ${products} q where q.id = p.id)`),
    ).toEqual([]);
  }),
);
