// The copies of Pricing's prices, run through `persistenceService.apply` on PostgreSQL as the Action runs them. What the
// shop took of each Catalog variant is kept with the write and judges the next one:
// - of two copies the one that read Pricing earlier changes nothing, although it writes later;
// - a check that finds the same price writes nothing;
// - only the end of the very price the shop took takes the product off sale;
// - another company sees none of it.
import { randomUUID } from 'node:crypto';

import { defineDatabaseIdentityEnrollment, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { ScopedTransactionExecutor, TrustedPrincipalContext } from '@app/core-runtime';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { makeNativeReadTestContext, NativeReadTestOwnerRegistration } from '@app/core-runtime/testing/native-reads';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema, SourceUpsertResultSchema } from '../../shared/actions/apply-command.ts';
import type { ApplyUpsertSourceProductCommandSchema } from '../../shared/actions/apply-command.ts';
import {
  catalogHeads,
  categories,
  merchandiseRelations,
  orders,
  priceTiers,
  productVariants,
  products,
  sourcePriceObservations,
  stockMovements,
} from '../../src/database/schema.ts';
import { replaceSnapshot, whereScope } from '../../src/services/merchandise-store.ts';
import type { StoreScope } from '../../src/services/merchandise-store.ts';
import { persistenceService, prepareCommandTax } from '../../src/services/persistence.service.ts';
import { CompanyTaxRatesSchema, TaxRateSource } from '../../src/services/tax-rates.ts';
import { merchandiseRegistration } from '../../vertical.registration.ts';
import { TEST_PRICING, TEST_TAX_BOOK } from '../support/tax-fixtures.ts';
import { catalogState } from './support/merchandise-database.ts';

const nativeMerchandise = makeNativeReadTestContext({
  accessDecision: makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } }).bound,
  contextPermissions: [],
  moduleId: 'demo.merchandise',
  ownerFixtureRetention: 'retain-complete-context',
}).pipe(Effect.provideService(NativeReadTestOwnerRegistration, merchandiseRegistration));

const companyOf = ({ legalEntityId, tenantId }: TrustedPrincipalContext): Effect.Effect<StoreScope> =>
  legalEntityId === undefined
    ? Effect.die('The native fixture principal names no company')
    : Effect.succeed({ legalEntityId, tenantId });

type Variant = (typeof ApplyUpsertSourceProductCommandSchema.Encoded)['variants'][number];
const catalogVariantId = 'catalog-variant-ordered';
const [priceA, priceB] = [randomUUID(), randomUUID()];
const from = (observedAt: string, revision: number, priceId = priceA) => ({
  priceSource: { observedAt, priceId, priceKey: 'CZ|B2C|CZK|unit|1', revision },
});
const [first, second, third, fourth] = [
  '2026-12-31T05:00:00.000Z',
  '2026-12-31T05:00:00.500Z',
  '2026-12-31T05:01:00.000Z',
  '2026-12-31T05:02:00.000Z',
];
const [fifth, sixth, seventh] = ['2026-12-31T05:03:00.000Z', '2026-12-31T05:04:00.000Z', '2026-12-31T05:05:00.000Z'];

const AnswerSchema = Schema.toType(Schema.Struct({ sourceUpsert: SourceUpsertResultSchema }));
const StoredSchema = Schema.Struct({
  currentPriceMinor: Schema.Number,
  minimumQuantity: Schema.optionalKey(Schema.Number),
  published: Schema.optionalKey(Schema.Boolean),
});

const sourceVariant = (stated: Partial<Variant>): Variant => ({
  catalogVariantId,
  sku: 'ORDERED',
  stockOnHand: 1,
  ...stated,
});

const orderScenario = Effect.gen(function* priceOrder() {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 }),
    merchandiseRelations,
  );
  const runtime = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 1 }),
    merchandiseRelations,
  );
  const { principal } = yield* nativeMerchandise;
  const company = yield* companyOf(principal);
  yield* Effect.addFinalizer(() =>
    Effect.all(
      [
        products,
        productVariants,
        priceTiers,
        sourcePriceObservations,
        stockMovements,
        orders,
        categories,
        catalogHeads,
      ].map((table) => admin.delete(table).where(whereScope(table, company))),
      { concurrency: 1 },
    ).pipe(Effect.orDie),
  );
  yield* admin.transaction((tx) => replaceSnapshot(tx, company, catalogState, TEST_PRICING));
  const taxRates = yield* Schema.encodeEffect(CompanyTaxRatesSchema)({
    book: TEST_TAX_BOOK,
    source: 'TAX',
    syncedAt: yield* DateTime.now,
  });
  yield* admin.update(catalogHeads).set({ taxRates }).where(whereScope(catalogHeads, company));

  const scopeOf = (entity: string) => ({ ...principal, correlationId: randomUUID(), legalEntityId: entity });
  const inScope = <A, E, R>(
    use: (tx: ScopedTransactionExecutor) => Effect.Effect<A, E, R>,
    scope: Parameters<typeof installOperationalScope>[1],
  ) =>
    runtime.transaction((tx) =>
      installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(use)),
    );
  const copy = Effect.fn('SourcePriceOrder.copy')(function* copy(stated: Partial<Variant>) {
    const [head] = yield* admin.select().from(catalogHeads).where(whereScope(catalogHeads, company));
    const expectedRevision = head?.revision ?? 0;
    const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({
      command: {
        _tag: 'UpsertSourceProduct',
        catalogProductId: 'catalog-product-ordered',
        erpCode: 'ORDERED',
        lifecycle: 'ACTIVE',
        name: 'Ordered price',
        sourceRecordId: 'product:erpId:ORDERED',
        variants: [sourceVariant(stated)],
      },
      expectedRevision,
    });
    const scope = { ...principal, correlationId: randomUUID() };
    const tax = yield* prepareCommandTax(payload.command, scope, (use) => inScope(use, scope).pipe(Effect.orDie)).pipe(
      Effect.provideService(TaxRateSource, { read: () => Effect.succeed(TEST_TAX_BOOK) }),
    );
    const answer = yield* inScope(
      (tx) =>
        persistenceService(tx, { prepared: { actionInvocationId: scope.correlationId, payload, tax }, scope }).pipe(
          Effect.flatMap((services) => services.apply(payload.command, expectedRevision, scope.correlationId)),
        ),
      scope,
    );
    return (yield* Schema.decodeUnknownEffect(AnswerSchema)(answer)).sourceUpsert;
  });
  const stored = admin
    .select()
    .from(products)
    .where(and(whereScope(products, company), eq(products.sku, 'ORDERED')))
    .pipe(Effect.map(([row]) => Schema.decodeUnknownSync(StoredSchema)(row?.document)));
  const taken = admin.select().from(sourcePriceObservations).where(whereScope(sourcePriceObservations, company));

  expect(yield* copy({ priceNetMinor: 20_000, ...from(second, 2), termsStatedAt: first })).toMatchObject({
    outcome: 'CREATED',
    stockTaken: [catalogVariantId],
  });
  const [record] = yield* taken;
  expect(record).toMatchObject({ catalogVariantId, priceId: priceA, priceMinor: 20_000, removed: false, revision: 2 });
  expect(record?.observedAt?.toISOString()).toBe(second);
  expect(record?.termsStatedAt?.toISOString()).toBe(first);

  // The copy that read earlier writes later: its price does not come back.
  expect(yield* copy({ priceNetMinor: 10_000, ...from(first, 1) })).toMatchObject({
    notApplied: [{ catalogVariantId, figure: 'PRICE', reason: 'OLDER' }],
    outcome: 'UNCHANGED',
  });
  expect(yield* stored).toMatchObject({ currentPriceMinor: 20_000 });
  // The daily check finds the same price: not even the time of the record is written.
  yield* copy({ priceNetMinor: 20_000, ...from(third, 2) });
  expect(yield* taken).toEqual([record]);

  // Another price of the variant ended, and then the very one the shop sells at.
  expect(yield* copy({ priceRemoved: true, ...from(third, 1, priceB) })).toMatchObject({ priceEndsUnknown: 1 });
  expect((yield* stored).published).not.toBe(false);
  expect(yield* copy({ priceRemoved: true, ...from(third, 2) })).toMatchObject({ outcome: 'UPDATED' });
  expect(yield* stored).toMatchObject({ currentPriceMinor: 20_000, published: false });
  expect(yield* taken).toMatchObject([{ priceMinor: 20_000, removed: true, revision: 2 }]);
  // An older release writes without times: it neither brings the ended price back nor changes the record.
  expect(yield* copy({ minimumQuantity: 9, priceNetMinor: 20_000 })).toMatchObject({
    notApplied: [
      { catalogVariantId, figure: 'TERMS', reason: 'UNDATED' },
      { catalogVariantId, figure: 'PRICE', reason: 'UNDATED' },
    ],
    outcome: 'UNCHANGED',
  });
  expect(yield* stored).toMatchObject({ currentPriceMinor: 20_000, published: false });
  expect(yield* taken).toMatchObject([{ priceMinor: 20_000, removed: true, revision: 2 }]);
  yield* copy({ priceNetMinor: 30_000, ...from(fourth, 1, priceB) });
  expect(yield* stored).toMatchObject({ currentPriceMinor: 30_000, published: true });
  expect(yield* taken).toMatchObject([{ priceId: priceB, priceMinor: 30_000, removed: false, revision: 1 }]);

  // The first news of a row without a record is an end: only its time is kept, and an older price stays out.
  yield* admin.delete(sourcePriceObservations).where(whereScope(sourcePriceObservations, company));
  expect(yield* copy({ priceRemoved: true, ...from(sixth, 2) })).toMatchObject({ priceEndsUnknown: 1 });
  const [fence] = yield* taken;
  expect(fence).toMatchObject({ priceId: null, priceMinor: null, removed: false, revision: null });
  expect(fence?.observedAt?.toISOString()).toBe(sixth);
  yield* copy({ minimumQuantity: 3, priceNetMinor: 20_000, ...from(fifth, 2), termsStatedAt: seventh });
  expect(yield* stored).toMatchObject({ currentPriceMinor: 30_000, minimumQuantity: 3, published: true });
  yield* copy({ priceNetMinor: 40_000, ...from(seventh, 3) });
  expect(yield* stored).toMatchObject({ currentPriceMinor: 40_000 });
  expect(yield* taken).toMatchObject([{ priceId: priceA, priceMinor: 40_000, revision: 3 }]);

  const foreign = yield* inScope((tx) => tx.select().from(sourcePriceObservations), scopeOf(randomUUID()));
  expect(foreign).toEqual([]);
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('judges a price by the one the shop took last, whichever copy writes last', () =>
    Effect.scoped(orderScenario),
  );
});
