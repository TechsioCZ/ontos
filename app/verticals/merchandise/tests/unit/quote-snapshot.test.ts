// A storefront quote is answered from one unlocked statement, with the answer the order gets under the company's lock.
// Real Drizzle SQL against a scripted connection; quote-snapshot-postgres.test.ts proves it on PostgreSQL.
import { randomUUID } from 'node:crypto';

import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { loadModule, parseSync } from 'libpg-query';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import { PLAYGROUND_COMPANY, PLAYGROUND_TENANT } from '../../shared/domain/playground-catalog-bootstrap.ts';
import { MerchandisePersistenceUnavailable } from '../../shared/errors/merchandise-persistence-unavailable.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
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
}) {
  yield* Effect.promise(() => loadModule());
  const company = options.company ?? { legalEntityId: randomUUID(), tenantId: randomUUID() };
  const statements: string[] = [];
  const db = yield* makeTestDatabase((text) =>
    Effect.sync(() => {
      if (text.includes('set_config')) {
        return [{ legal_entity_id: company.legalEntityId, role: 'ontos_runtime', tenant_id: company.tenantId }];
      }
      if (!text.includes('demo_merchandise')) {
        return [];
      }
      parseSync(text);
      statements.push(text);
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
    lines: [{ expectedUnitPriceMinor: options.unitPrice, productId: 'p2', quantity: options.quantity ?? 2 }],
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
  return { outcome, statements };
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
