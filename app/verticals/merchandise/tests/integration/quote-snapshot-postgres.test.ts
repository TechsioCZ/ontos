// A storefront quote on PostgreSQL, through the owner's write path on the runtime role: it is answered while another
// transaction holds the company's head row and has uncommitted prices and stock, from the committed state, with exactly
// the answer the same command gets under the lock, and with the totals of the order placed afterwards.
import { randomUUID } from 'node:crypto';

import {
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { PrincipalRefSchema } from '@app/core-runtime/permissions/principal-ref';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  ApplyCommandResultSchema,
  MerchandiseCommandPayloadSchema,
  MerchandiseCommandSchema,
} from '../../shared/actions/apply-command.ts';
import { catalogHeads, merchandiseRelations, products } from '../../src/database/schema.ts';
import { applyMarketCommand } from '../../src/services/market-commands.ts';
import { loadOrderMarketContext } from '../../src/services/market-store.ts';
import { loadHead, loadWorkingSet, persistChange, whereScope } from '../../src/services/merchandise-store.ts';
import {
  evolveMerchandiseState,
  persistenceService,
  workingSetRequestOf,
} from '../../src/services/persistence.service.ts';
import { TEST_FETCHED_TAX, TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';
import { at, catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';
import type { MerchandiseDb } from '../../src/services/merchandise-store.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';

const MARKET_ID = Schema.decodeUnknownSync(MarketIdSchema)(randomUUID());
const now = DateTime.makeUnsafe('2026-11-01T10:00:00.000Z');
const actor = Schema.decodeUnknownSync(PrincipalRefSchema)({ principalId: randomUUID(), tenantId: randomUUID() });
const plain = {
  active: true,
  category: 'Šrouby',
  createdAt: at,
  currentPriceMinor: 40,
  lowStockThreshold: 0,
  priceHistory: [],
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
  updatedAt: at,
} as const;
/** A quote reads only the variants its lines name; these stand after two informational ones. */
const sized = {
  ...plain,
  id: 'sized',
  name: 'DIN 933',
  sku: 'DIN933',
  variants: [
    { attributes: '', name: 'Tabulka rozměrů' },
    { attributes: '', name: 'Pevnost' },
    ...Array.from({ length: 12 }, (_, size) => ({
      active: size !== 7,
      attributes: '',
      id: `size-${size}`,
      name: `M8 × ${size}`,
      priceMinor: 100 + size,
      priceTiers: [
        { minimumQuantity: 1, priceExcludingVatMinor: 100 + size, priceMinor: 121 + size },
        { minimumQuantity: 50, priceExcludingVatMinor: 80 + size, priceMinor: 97 + size },
      ],
      sku: `DIN933-${size}`,
    })),
  ],
};
/** Variants that only inform: the product sells as one unit. */
const informational = {
  ...plain,
  id: 'informational',
  name: 'Klíč',
  sku: 'KLIC',
  variants: [
    { attributes: '', name: 'Chrom' },
    { attributes: '', name: 'Nikl' },
    { attributes: '', name: 'Mosaz' },
  ],
};
const state = decodeState({
  ...catalogInput,
  movements: [
    ...catalogInput.movements,
    { at, delta: 2.5, id: 'receipt-p2', note: 'Naskladnění', productId: 'p2', reason: 'RECEIPT', reference: 'DL-1' },
    { at, delta: 200, id: 'receipt-p3', productId: 'p3', reason: 'RECEIPT' },
    ...[0, 5, 11].map((size) => ({
      at,
      delta: 100,
      id: `receipt-sized-${size}`,
      productId: 'sized',
      reason: 'RECEIPT' as const,
      variantId: `size-${size}`,
    })),
    { at, delta: 9, id: 'receipt-informational', productId: 'informational', reason: 'RECEIPT' },
  ],
  products: [
    ...catalogInput.products.map((product) =>
      product.id === 'p3'
        ? {
            ...product,
            currentPriceMinor: 100,
            priceTiers: [
              { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
              { minimumQuantity: 50, priceExcludingVatMinor: 90, priceMinor: 109 },
            ],
          }
        : product,
    ),
    sized,
    informational,
  ],
});

type Lines = readonly {
  readonly expectedUnitPriceMinor: number;
  readonly productId: string;
  readonly quantity: number;
  readonly variantId?: string;
}[];
const bolt = (quantity: number, price = 100) => ({
  expectedUnitPriceMinor: price,
  productId: 'p1',
  quantity,
  variantId: 'v1',
});
const washer = (quantity: number, price = 50) => ({ expectedUnitPriceMinor: price, productId: 'p2', quantity });
const size = (variantId: string | undefined, quantity: number, price: number) => ({
  expectedUnitPriceMinor: price,
  productId: 'sized',
  quantity,
  ...(variantId !== undefined && { variantId }),
});
const nut = (quantity: number, price: number) => ({ expectedUnitPriceMinor: price, productId: 'p3', quantity });

const checkout = (lines: Lines, options: { readonly dryRun: boolean; readonly inMarket?: boolean }) => {
  const order = {
    _tag: 'PlaceStorefrontOrder',
    clientRequestId: randomUUID(),
    contact: { email: 'buyer@example.invalid', name: 'Buyer' },
    deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Test 1' },
    dryRun: options.dryRun,
    lines,
    shippingMethod: 'OSOBNI_ODBER',
  } as const satisfies typeof MerchandiseCommandSchema.Encoded;
  return options.inMarket === true ? { ...order, marketId: MARKET_ID } : order;
};
type Checkout = ReturnType<typeof checkout>;

/** The shopper's own connection, as the runtime role, through the owner's write path. */
const shopperOf = Effect.fn('QuoteSnapshotTest.shopperOf')(function* shopperOf(company: MerchandiseFixture['scope']) {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 1 }),
    merchandiseRelations,
  );
  const scope: OperationalScope = {
    ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: randomUUID(),
      authContextRef: 'session:quote-snapshot',
      authMethod: 'session',
      ...company,
      principalId: randomUUID(),
    })),
    correlationId: 'quote-snapshot',
  };
  return Effect.fn('QuoteSnapshotTest.submit')(function* submit(input: Checkout) {
    const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({
      command: input,
      expectedRevision: 0,
    });
    const tax = { fetched: TEST_FETCHED_TAX, refused: false };
    const resourceId = randomUUID();
    return yield* runtime
      .transaction((tx) =>
        // A quote that waits for the company's lock fails here instead of hanging.
        tx.execute(sql`set local lock_timeout = '5s'`).pipe(
          Effect.andThen(installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]))),
          Effect.flatMap((scoped) =>
            persistenceService(scoped, { prepared: { actionInvocationId: resourceId, payload, tax }, scope }),
          ),
          Effect.flatMap((services) => services.apply(payload.command, 0, resourceId)),
        ),
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.toType(ApplyCommandResultSchema))));
  });
});

/** The same command decided under the head lock from the working set of a real order. */
const lockedAnswer = ({ db, scope }: MerchandiseFixture, input: Checkout) =>
  db.transaction((transaction) =>
    Effect.gen(function* decideUnderLock() {
      const command = yield* Schema.decodeEffect(MerchandiseCommandSchema)(input);
      const head = yield* loadHead(transaction, scope, { lock: true });
      if (head === undefined || !Predicate.isTagged(command, 'PlaceStorefrontOrder')) {
        return yield* Effect.die('This fixture only quotes orders of a stored company');
      }
      const working = yield* loadWorkingSet(transaction, scope, head, workingSetRequestOf(command, randomUUID()));
      const context = { actor, now, resourceId: randomUUID(), tax: TEST_TAX };
      const market =
        command.marketId === undefined
          ? {}
          : {
              market: yield* loadOrderMarketContext(
                transaction,
                scope,
                command.marketId,
                command.lines.map((line) => line.productId),
              ),
            };
      const change = yield* evolveMerchandiseState(working.state, command, { ...context, ...market });
      return change.storefrontOrder;
    }),
  );

/** What an import writes while it holds the company's head row: a new price and less stock of the washer. */
const importChanges = Effect.fn('QuoteSnapshotTest.importChanges')(function* importChanges(
  db: MerchandiseDb,
  scope: MerchandiseFixture['scope'],
) {
  for (const input of [
    { _tag: 'ChangePrice', id: 'p2', priceMinor: 70 },
    { _tag: 'RecordStockMovement', delta: -1, productId: 'p2', reason: 'ISSUE' },
  ] as const) {
    const command = yield* Schema.decodeEffect(MerchandiseCommandSchema)(input);
    const head = yield* loadHead(db, scope, { lock: true });
    if (
      head === undefined ||
      (!Predicate.isTagged(command, 'ChangePrice') && !Predicate.isTagged(command, 'RecordStockMovement'))
    ) {
      return yield* Effect.die('This import only reprices and moves stock of a stored company');
    }
    const resourceId = randomUUID();
    const working = yield* loadWorkingSet(db, scope, head, workingSetRequestOf(command, resourceId));
    const change = yield* evolveMerchandiseState(working.state, command, { actor, now, resourceId, tax: TEST_TAX });
    yield* persistChange(db, scope, working, change.state, now, TEST_RATES, {});
  }
  return yield* Effect.void;
});

const quoteDuringImport = Effect.fn('QuoteSnapshotTest.quoteDuringImport')(function* quoteDuringImport(
  fixture: MerchandiseFixture,
) {
  const { db, scope } = fixture;
  yield* db.transaction((transaction) =>
    applyMarketCommand(
      transaction,
      scope,
      {
        _tag: 'ConfigureMarket',
        currency: 'EUR',
        exchangeRate: '0.5',
        marketCode: 'TEST-EU',
        marketId: MARKET_ID,
        offerMode: 'WHOLE_CATALOGUE',
        roundingMinor: 1,
      },
      now,
    ),
  );
  // Stored without its gross: the locked path used to fill it before pricing, and it changes no answer.
  yield* db
    .update(products)
    .set({ grossPriceMinor: null })
    .where(and(whereScope(products, scope), eq(products.id, 'p2')));
  const submit = yield* shopperOf(scope);
  const quoted = (lines: Lines, inMarket = false) => checkout(lines, { dryRun: true, inMarket });
  const cases = [
    { input: quoted([bolt(2), washer(2.5), nut(50, 90)]), outcome: 'VALID' },
    { input: quoted([bolt(2, 50), nut(50, 45)], true), outcome: 'VALID' },
    { input: quoted([bolt(6), washer(3)]), outcome: 'REJECTED' },
    { input: quoted([size('size-11', 50, 91), size('size-5', 2, 105), size('size-0', 1, 100)]), outcome: 'VALID' },
    { input: quoted([size('size-11', 51, 111)]), outcome: 'REJECTED' },
    // No variant named, an unknown one, an inactive one and one without stock.
    { input: quoted([size(undefined, 1, 100), size('gone', 1, 100)]), outcome: 'REJECTED' },
    { input: quoted([size('size-7', 1, 107), size('size-3', 1, 103)]), outcome: 'REJECTED' },
    {
      input: quoted([{ expectedUnitPriceMinor: 40, productId: 'informational', quantity: 2 }]),
      outcome: 'VALID',
    },
    { input: quoted([bolt(1, 99), { ...washer(1), productId: 'missing' }]), outcome: 'REJECTED' },
  ];
  const expected = yield* Effect.forEach(cases, ({ input }) => lockedAnswer(fixture, input), { concurrency: 1 });
  expect(expected.map((answer) => answer?.outcome)).toEqual(cases.map(({ outcome }) => outcome));
  const before = yield* loadHead(db, scope);

  // An import: it holds the head row and has already written a new price and stock it did not commit.
  yield* db.transaction((importing) =>
    Effect.gen(function* holdTheCompany() {
      yield* importChanges(importing, scope);
      for (const [index, { input }] of cases.entries()) {
        const answer = yield* submit(input);
        expect(answer).toEqual({ entityIds: [], revision: before?.revision, storefrontOrder: expected[index] });
      }
    }),
  );

  // The import is committed: the next quote and the locked path both answer from what it wrote.
  // 1.5 m are left: still orderable, so asking for 2 m is a shortage and not a product out of stock.
  const after = quoted([washer(2)]);
  const repriced = yield* submit(after);
  expect(repriced.storefrontOrder).toMatchObject({
    issues: [{ availableQuantity: 1.5, code: 'INSUFFICIENT_STOCK' }],
  });
  expect(repriced.storefrontOrder).toEqual(yield* lockedAnswer(fixture, after));

  // The order placed at the quoted prices takes the lock and charges what the quote said.
  const basket = [bolt(2), nut(50, 90)];
  const { storefrontOrder: quote } = yield* submit(quoted(basket));
  const { storefrontOrder: placed } = yield* submit(checkout(basket, { dryRun: false }));
  expect([quote?.outcome, placed?.outcome]).toEqual(['VALID', 'PLACED']);
  expect([placed?.totalMinor, placed?.totalVatMinor]).toEqual([quote?.totalMinor, quote?.totalVatMinor]);
  const [stored] = yield* db
    .select({ revision: catalogHeads.revision })
    .from(catalogHeads)
    .where(whereScope(catalogHeads, scope));
  expect(stored?.revision).toBeGreaterThan(before?.revision ?? 0);
}, Effect.scoped);

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'a quote is answered while an import holds the company, as the locked path answers the committed state',
    () => withMerchandise(state, quoteDuringImport),
  );
});
