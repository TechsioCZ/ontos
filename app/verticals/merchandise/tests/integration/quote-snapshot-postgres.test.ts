// A storefront quote on PostgreSQL, through the owner's write path on the runtime role: it is answered while another
// transaction holds the company's head row and has uncommitted prices and stock, from the committed state, with exactly
// the answer the same command gets under the lock, and with the totals of the order placed afterwards.
// The governed quotes run the registered Action on the real runtime, repository and module state gate: what evidence a
// quote, a refusal, a retry and an interruption leave, and that none of them changes a row of the company.
import { randomUUID } from 'node:crypto';

import {
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { PrincipalRefSchema } from '@app/core-runtime/permissions/principal-ref';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq, getTableName, sql } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Fiber, Layer, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { HttpServerRequest } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import {
  actionInvocations,
  auditEvents,
  coreRelations,
  dataAccessEvents,
  domainEvents,
  legalEntities,
  outboxMessages,
  principalAuthBindings,
  principals,
  tenantModuleStates,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import { ActiveApplicationCompositionService } from '../../../../packages/core-runtime/src/modules/active-application-composition-service.ts';
import { makeModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { makeModuleStateGate } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import type { ModuleStateGateService } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../../../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import type { OperationalScopeResolverService } from '../../../../packages/core-runtime/src/operations/context.ts';
import { makeScriptedBoundAccessGate } from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  makeTestOperationOwner,
  openActionRuntimeOptions,
} from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { awaitSessionBlockedBy } from '../../../../packages/core-runtime/tests/support/paused-import.ts';
import {
  ApplyCommandResultSchema,
  MerchandiseCommandPayloadSchema,
  MerchandiseCommandSchema,
} from '../../shared/actions/apply-command.ts';
import { placeStorefrontOrderAction } from '../../src/actions/place-storefront-order.action.ts';
import {
  abandonedSubmissions,
  catalogHeads,
  categories,
  customerCarts,
  marketProductOffers,
  marketSettings,
  merchandiseRelations,
  orders,
  priceTiers,
  productVariants,
  products,
  sourcePriceObservations,
  stockMovements,
  withdrawals,
} from '../../src/database/schema.ts';
import { applyMarketCommand } from '../../src/services/market-commands.ts';
import { loadOrderMarketContext } from '../../src/services/market-store.ts';
import { loadHead, loadWorkingSet, persistChange, whereScope } from '../../src/services/merchandise-store.ts';
import {
  evolveMerchandiseState,
  persistenceService,
  workingSetRequestOf,
} from '../../src/services/persistence.service.ts';
import { CompanyTaxRatesSchema, refreshedTaxRateBook, TaxRateSource } from '../../src/services/tax-rates.ts';
import { unusedStaffWriters } from '../support/staff-search.ts';
import { TEST_FETCHED_TAX, TEST_RATES, TEST_TAX, TEST_TAX_BOOK } from '../support/tax-fixtures.ts';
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

/** A market of the company that sells everything in euro at half the price. */
const configureMarket = ({ db, scope }: MerchandiseFixture) =>
  db.transaction((transaction) =>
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

const quoteDuringImport = Effect.fn('QuoteSnapshotTest.quoteDuringImport')(function* quoteDuringImport(
  fixture: MerchandiseFixture,
) {
  const { db, scope } = fixture;
  yield* configureMarket(fixture);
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

const MODULE = 'demo.merchandise';
const BUSINESS_TABLES = [
  abandonedSubmissions,
  catalogHeads,
  categories,
  customerCarts,
  marketProductOffers,
  marketSettings,
  orders,
  priceTiers,
  productVariants,
  products,
  sourcePriceObservations,
  stockMovements,
  withdrawals,
];

/** The evidence of one idempotency key: its invocations, and the audit and data access events written for them. */
const ANSWERED = {
  accesses: 0,
  audits: [{ eventType: 'action.executed', outcome: 'succeeded', outcomeStage: 'execution' }],
  invocations: [{ completed: true, replySaved: true, status: 'succeeded' }],
};
const DENIED = {
  accesses: 0,
  audits: [{ eventType: 'action.rejected', outcome: 'denied', outcomeStage: 'authz' }],
  invocations: [{ completed: true, replySaved: false, status: 'rejected' }],
};
/** An attempt that rolled back: the key stays open for a retry, and nothing claims an outcome. */
const OPEN = { accesses: 0, audits: [], invocations: [{ completed: false, replySaved: false, status: 'received' }] };
const NO_EVIDENCE = { accesses: 0, audits: [], invocations: [] };

interface QuoteRequest {
  readonly acceptedCurrencies?: readonly string[];
  readonly access?: 'allowed' | 'denied';
  readonly idempotencyKey?: string;
  readonly legalEntityId?: string;
  /** Runs once the quote holds the Tenant row, with the id of its database session. */
  readonly whileHeld?: (quotePid: number) => Effect.Effect<void>;
}

/**
 * The registered storefront Action of the fixture's company on the production runtime, over Core rows of its own
 * random Tenant. The access answer alone is scripted; no staff writer is installed, so a quote that wrote one dies.
 */
const governedQuotes = Effect.fn('QuoteSnapshotTest.governedQuotes')(function* governedQuotes(
  store: MerchandiseFixture['scope'],
) {
  const { legalEntityId, tenantId } = store;
  const crypto = yield* SecureRandom.SecureRandom;
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.admin.connectionString),
    coreRelations,
  );
  const executor = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.runtime.connectionString, {
      // A quote that waits for a lock nobody will release fails here, before the test's own deadline.
      startupParameters: { lock_timeout: '15000ms', statement_timeout: '20000ms' },
    }),
    coreRelations,
  );
  // Registered after the clients and before any row or quote, so it runs once every quote has ended and while the
  // clients still work. The Tenant is this fixture's own random one; no access scope retains it, and the company's
  // merchandise rows, which reference no Core row, are deleted by `withMerchandise` afterwards.
  yield* Effect.addFinalizer(() =>
    admin
      .transaction((transaction) =>
        Effect.gen(function* deleteCoreRows() {
          for (const table of [
            outboxMessages,
            domainEvents,
            dataAccessEvents,
            auditEvents,
            tenantModuleStates,
            actionInvocations,
            principalAuthBindings,
            principals,
            legalEntities,
            tenants,
          ]) {
            yield* transaction.delete(table).where(eq(table.tenantId, tenantId));
          }
        }),
      )
      .pipe(Effect.orDie),
  );
  const [authBindingId, otherLegalEntityId, principalId] = [randomUUID(), randomUUID(), randomUUID()];
  yield* admin
    .insert(tenants)
    .values({ defaultLocale: 'cs', name: 'Quote', slug: `quote-${tenantId}`, status: 'active', tenantId });
  yield* admin.insert(legalEntities).values(
    [legalEntityId, otherLegalEntityId].map((id) => ({
      legalEntityId: id,
      legalName: 'Quote s.r.o.',
      registrationCountry: 'CZ',
      registrationNumber: id,
      status: 'active' as const,
      tenantId,
    })),
  );
  yield* admin.insert(tenantModuleStates).values({ moduleKey: MODULE, state: 'active', tenantId });
  yield* admin
    .insert(principals)
    .values({ displayName: 'Storefront', kind: 'integration', principalId, status: 'active', tenantId });
  yield* admin.insert(principalAuthBindings).values({
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    principalAuthBindingId: authBindingId,
    principalId,
    provider: 'better_auth',
    providerSubjectId: authBindingId,
    status: 'active',
    subjectType: 'api_key',
    tenantId,
  });
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: `better-auth-api-key:${principalId}`,
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    principalId,
    tenantId,
  });
  // A dry run never waits for Tax. Sync this company's book through the fixture source before measuring any
  // business effects, instead of relying on the first cold quote to refresh an expired confirmation in time.
  const { book, fetchedAt } = yield* refreshedTaxRateBook({ ...principal, correlationId: randomUUID(), legalEntityId });
  const taxRates = yield* Schema.encodeEffect(CompanyTaxRatesSchema)({ book, source: 'TAX', syncedAt: fetchedAt });
  yield* admin.update(catalogHeads).set({ taxRates }).where(whereScope(catalogHeads, store));
  const stateGate = makeModuleStateGate(makeTenantModuleStateService({ executor }));
  const { ownerRegistration } = makeTestOperationOwner({ actions: [placeStorefrontOrderAction], moduleId: MODULE });

  const submit = Effect.fn('QuoteSnapshotTest.submitGoverned')(function* submitGoverned(
    command: Checkout,
    request: QuoteRequest = {},
  ) {
    const { acceptedCurrencies, access = 'allowed', idempotencyKey, whileHeld } = request;
    const companyScope: OperationalScopeResolverService = {
      resolve: (input) =>
        testOperationalScopeResolver
          .resolve(input)
          .pipe(Effect.map((scope) => ({ ...scope, legalEntityId: request.legalEntityId ?? legalEntityId }))),
    };
    const moduleStateGate: ModuleStateGateService = {
      ...stateGate,
      recheckWrite: Effect.fnUntraced(function* recheckHeld(...input) {
        yield* stateGate.recheckWrite(...input);
        if (whileHeld !== undefined) {
          const [session] = yield* input[0]
            .execute<{ readonly pid: number }>(sql`select pg_backend_pid() as pid`, 'objects')
            .pipe(Effect.orDie);
          yield* whileHeld(session?.pid ?? 0);
        }
      }),
    };
    return yield* makeActionRuntime(
      { executor },
      makeActionRepository(crypto),
      { checkActionPermission: () => Effect.succeed('allowed' as const) },
      companyScope,
      {
        ...openActionRuntimeOptions,
        accessDecision: makeScriptedBoundAccessGate(access).bound,
        contextAccess: allowTenantPermissions,
        // The scripted gate has no authority rows to pin.
        lockAccessExecutionFence: () => Effect.void,
        moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
        moduleStateGate,
        ownerRegistration,
      },
    ).runAction({
      payload: {
        command,
        expectedRevision: 0,
        ...(acceptedCurrencies !== undefined && { acceptedCurrencies }),
      },
      principal,
      registration: placeStorefrontOrderAction,
      // What the Action HTTP runner asks for: the saved reply again, for a caller that lost it.
      savedReply: 'answer',
      transport: { correlationId: randomUUID(), ...(idempotencyKey !== undefined && { idempotencyKey }) },
    });
  });

  /** A quote stopped while it holds the Tenant row, until `release`. */
  const startHeld = Effect.fn('QuoteSnapshotTest.startHeld')(function* startHeld(
    command: Checkout,
    idempotencyKey: string,
  ) {
    const reached = yield* Deferred.make<number>();
    const release = yield* Deferred.make<null>();
    const fiber = yield* submit(command, {
      idempotencyKey,
      whileHeld: (pid) => Deferred.succeed(reached, pid).pipe(Effect.andThen(Deferred.await(release)), Effect.asVoid),
    }).pipe(Effect.forkScoped);
    yield* Effect.addFinalizer(() => Deferred.succeed(release, null));
    // A quote that ends before it holds the row reports that instead of never being reached.
    const pid = yield* Effect.raceFirst(
      Deferred.await(reached),
      Fiber.join(fiber).pipe(Effect.andThen(Effect.die('The quote ended before it held the Tenant row'))),
    );
    return { fiber, pid, release: Deferred.succeed(release, null) };
  });

  const evidenceOf = Effect.fn('QuoteSnapshotTest.evidenceOf')(function* evidenceOf(idempotencyKey: string) {
    const ofKey = and(eq(actionInvocations.tenantId, tenantId), eq(actionInvocations.idempotencyKey, idempotencyKey));
    const invocations = yield* admin
      .select({
        completed: sql<boolean>`${actionInvocations.completedAt} is not null`,
        replySaved: sql<boolean>`${actionInvocations.committedReplyJson} is not null`,
        status: actionInvocations.status,
      })
      .from(actionInvocations)
      .where(ofKey);
    const audits = yield* admin
      .select({
        eventType: auditEvents.eventType,
        outcome: auditEvents.outcome,
        outcomeStage: auditEvents.outcomeStage,
      })
      .from(auditEvents)
      .innerJoin(actionInvocations, eq(actionInvocations.actionInvocationId, auditEvents.actionInvocationId))
      .where(ofKey);
    const accesses = yield* admin
      .select({ id: dataAccessEvents.dataAccessEventId })
      .from(dataAccessEvents)
      .innerJoin(actionInvocations, eq(actionInvocations.actionInvocationId, dataAccessEvents.actionInvocationId))
      .where(ofKey);
    return { accesses: accesses.length, audits, invocations };
  });

  /**
   * Every stored row of the company with the transaction that last wrote it, so that a row written again with the
   * same values counts as a change, and every event and message published for the Tenant.
   */
  const effects = Effect.fn('QuoteSnapshotTest.effects')(function* effects() {
    const rows = yield* Effect.forEach(
      BUSINESS_TABLES,
      (table) =>
        admin.execute<{ readonly stored: string; readonly writtenBy: string }>(
          sql`select xmin::text as "writtenBy", to_jsonb(${sql.identifier(getTableName(table))})::text as stored
            from ${table} where ${whereScope(table, store)} order by stored`,
          'objects',
        ),
      { concurrency: 1 },
    );
    const events = yield* admin
      .select({ id: domainEvents.domainEventId })
      .from(domainEvents)
      .where(eq(domainEvents.tenantId, tenantId));
    const messages = yield* admin
      .select({ id: outboxMessages.outboxMessageId })
      .from(outboxMessages)
      .where(eq(outboxMessages.tenantId, tenantId));
    return { events, messages, rows };
  });

  /** Switches the module off as a state change does, under the Tenant row; `locked` runs before it commits. */
  const disableModule = (locked: (pid: number) => Effect.Effect<unknown> = () => Effect.void) =>
    admin.transaction((transaction) =>
      Effect.gen(function* disableUnderTenantRow() {
        yield* transaction
          .select({ tenantId: tenants.tenantId })
          .from(tenants)
          .where(eq(tenants.tenantId, tenantId))
          .for('update');
        yield* transaction
          .update(tenantModuleStates)
          .set({ state: 'inactive' })
          .where(and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, MODULE)));
        const [session] = yield* transaction.execute<{ readonly pid: number }>(
          sql`select pg_backend_pid() as pid`,
          'objects',
        );
        yield* locked(session?.pid ?? 0);
      }),
    );
  return { admin, disableModule, effects, evidenceOf, otherLegalEntityId, startHeld, submit };
});

const quoteOf = (lines: Lines, inMarket = false) => checkout(lines, { dryRun: true, inMarket });

const evidenceWithoutEffects = Effect.fn('QuoteSnapshotTest.evidenceWithoutEffects')(function* evidenceWithoutEffects(
  fixture: MerchandiseFixture,
) {
  const { db, scope } = fixture;
  const { effects, evidenceOf, submit } = yield* governedQuotes(scope);
  const cases = [
    { input: quoteOf([bolt(2), washer(1), nut(50, 90)]), key: randomUUID(), outcome: 'VALID' },
    { input: quoteOf([bolt(6), washer(1, 49)]), key: randomUUID(), outcome: 'REJECTED' },
  ];
  const before = yield* effects();
  const answers = yield* Effect.forEach(
    cases,
    Effect.fnUntraced(function* quoteOnce({ input, key, outcome }) {
      const expected = yield* lockedAnswer(fixture, input);
      expect(expected?.outcome).toBe(outcome);
      const answer = yield* submit(input, { idempotencyKey: key });
      expect(answer).toEqual({ entityIds: [], revision: fixture.revision, storefrontOrder: expected });
      // A basket that cannot be ordered is an answer too, with the same evidence.
      expect(yield* evidenceOf(key)).toEqual(ANSWERED);
      return answer;
    }),
    { concurrency: 1 },
  );
  expect(yield* effects()).toEqual(before);

  // The catalog moves on. A retry gets the answer its first attempt committed, and is not run or recorded again.
  yield* db.transaction((importing) => importChanges(importing, scope));
  const moved = yield* effects();
  expect(moved).not.toEqual(before);
  for (const [index, { input, key }] of cases.entries()) {
    expect(yield* submit(input, { idempotencyKey: key })).toEqual(answers[index]);
    expect(yield* evidenceOf(key)).toEqual(ANSWERED);
  }
  // The key stands for that basket alone.
  const reused = yield* Effect.flip(submit(quoteOf([bolt(1)]), { idempotencyKey: cases[0]?.key ?? '' }));
  expect(Predicate.isTagged(reused, 'ActionRequestHashConflict')).toBe(true);
  expect(yield* evidenceOf(cases[0]?.key ?? '')).toEqual(ANSWERED);

  // A new quote sees the new price, and the order at the old quote's price is refused under the lock.
  const stale = [washer(1)];
  const requoted = yield* submit(quoteOf(stale), { idempotencyKey: randomUUID() });
  expect(requoted).toMatchObject({
    storefrontOrder: {
      issues: [{ code: 'PRICE_CHANGED', currentUnitPriceMinor: 70, expectedUnitPriceMinor: 50 }],
      outcome: 'REJECTED',
    },
  });
  expect(yield* lockedAnswer(fixture, checkout(stale, { dryRun: false }))).toMatchObject({
    issues: [{ code: 'PRICE_CHANGED' }],
    outcome: 'REJECTED',
  });
  expect(yield* effects()).toEqual(moved);
}, Effect.scoped);

const coherentRevision = Effect.fn('QuoteSnapshotTest.coherentRevision')(function* coherentRevision(
  fixture: MerchandiseFixture,
) {
  const { db, scope } = fixture;
  const { submit } = yield* governedQuotes(scope);
  const input = quoteOf([washer(2)]);
  const old = yield* lockedAnswer(fixture, input);
  expect(old?.outcome).toBe('VALID');
  // The import has written its price and its stock and holds the head row: the quote has neither, and does not wait.
  yield* db.transaction((importing) =>
    Effect.gen(function* quoteBesideImport() {
      yield* importChanges(importing, scope);
      expect(yield* submit(input, { idempotencyKey: randomUUID() })).toEqual({
        entityIds: [],
        revision: fixture.revision,
        storefrontOrder: old,
      });
    }),
  );
  // Committed: the quote has both, under the revision that carries them.
  const head = yield* loadHead(db, scope);
  expect(head?.revision).toBeGreaterThan(fixture.revision);
  const repriced = quoteOf([washer(1, 70), washer(1, 70)]);
  const expected = yield* lockedAnswer(fixture, repriced);
  expect(expected?.issues).toMatchObject([{ availableQuantity: 1.5, code: 'INSUFFICIENT_STOCK' }]);
  expect(yield* submit(repriced, { idempotencyKey: randomUUID() })).toEqual({
    entityIds: [],
    revision: head?.revision,
    storefrontOrder: expected,
  });
}, Effect.scoped);

const refusedQuotes = Effect.fn('QuoteSnapshotTest.refusedQuotes')(function* refusedQuotes(
  fixture: MerchandiseFixture,
) {
  yield* configureMarket(fixture);
  const { admin, disableModule, effects, evidenceOf, otherLegalEntityId, submit } = yield* governedQuotes(
    fixture.scope,
  );
  const input = quoteOf([bolt(1)]);
  const before = yield* effects();

  expect(Predicate.isTagged(yield* Effect.flip(submit(input)), 'ActionIdempotencyKeyRequired')).toBe(true);
  expect(
    yield* admin
      .select({ id: actionInvocations.actionInvocationId })
      .from(actionInvocations)
      .where(eq(actionInvocations.tenantId, fixture.scope.tenantId)),
  ).toEqual([]);

  // A denial is recorded once. The same key stays refused even after access is granted.
  const denied = randomUUID();
  for (const access of ['denied', 'denied', 'allowed'] as const) {
    const refusal = yield* Effect.flip(submit(input, { access, idempotencyKey: denied }));
    expect(Predicate.isTagged(refusal, 'ActionPermissionDenied')).toBe(true);
    expect(yield* evidenceOf(denied)).toEqual(DENIED);
  }

  // A refusal inside the transaction rolls its evidence back and leaves the key open for the retry that succeeds.
  const inMarket = quoteOf([bolt(1, 50)], true);
  const currency = randomUUID();
  const refusedCurrency = yield* Effect.flip(
    submit(inMarket, { acceptedCurrencies: ['CZK'], idempotencyKey: currency }),
  );
  expect(Predicate.isTagged(refusedCurrency, 'MerchandisePersistenceUnavailable')).toBe(true);
  expect(yield* evidenceOf(currency)).toEqual(OPEN);
  expect(yield* submit(inMarket, { acceptedCurrencies: ['EUR'], idempotencyKey: currency })).toMatchObject({
    storefrontOrder: { market: { currency: 'EUR' }, outcome: 'VALID' },
  });
  expect(yield* evidenceOf(currency)).toEqual(ANSWERED);

  // Another company of the same Tenant is quoted from its own, empty catalog.
  expect(yield* submit(input, { idempotencyKey: randomUUID(), legalEntityId: otherLegalEntityId })).toMatchObject({
    revision: 0,
    storefrontOrder: { outcome: 'REJECTED' },
  });

  yield* disableModule();
  const disabled = randomUUID();
  // The module state decides before a saved reply does.
  for (const [idempotencyKey, evidence] of [
    [disabled, NO_EVIDENCE],
    [currency, ANSWERED],
  ] as const) {
    const quote = idempotencyKey === currency ? inMarket : input;
    const refusal = yield* Effect.flip(submit(quote, { idempotencyKey }));
    expect(Predicate.isTagged(refusal, 'ModuleStateDeniedError')).toBe(true);
    expect(yield* evidenceOf(idempotencyKey)).toEqual(evidence);
  }
  expect(yield* effects()).toEqual(before);
}, Effect.scoped);

const overlappingQuotes = Effect.fn('QuoteSnapshotTest.overlappingQuotes')(function* overlappingQuotes(
  fixture: MerchandiseFixture,
) {
  const { admin, effects, evidenceOf, startHeld, submit } = yield* governedQuotes(fixture.scope);
  const input = quoteOf([bolt(2), nut(50, 90)]);
  const expected = {
    entityIds: [],
    revision: fixture.revision,
    storefrontOrder: yield* lockedAnswer(fixture, input),
  };
  const before = yield* effects();

  // The same request again, while its first attempt is still running: one execution answers both.
  const key = randomUUID();
  const first = yield* startHeld(input, key);
  const second = yield* submit(input, { idempotencyKey: key }).pipe(Effect.forkScoped);
  expect(yield* awaitSessionBlockedBy(admin, first.pid)).toBe(true);
  expect(yield* evidenceOf(key)).toEqual(OPEN);
  yield* first.release;
  expect(yield* Fiber.join(first.fiber)).toEqual(expected);
  expect(yield* Fiber.join(second)).toEqual(expected);
  expect(yield* evidenceOf(key)).toEqual(ANSWERED);

  // A shopper who leaves: the attempt rolls back, its session is given back and the Tenant row is free again.
  const left = randomUUID();
  const interrupted = yield* startHeld(input, left);
  yield* Fiber.interrupt(interrupted.fiber);
  const [session] = yield* admin.execute<{ readonly open: number }>(
    sql`select count(*)::integer as open from pg_stat_activity
      where pid = ${interrupted.pid}::integer and xact_start is not null`,
    'objects',
  );
  expect(session?.open).toBe(0);
  expect(yield* evidenceOf(left)).toEqual(OPEN);
  expect(yield* submit(input, { idempotencyKey: left })).toEqual(expected);
  expect(yield* evidenceOf(left)).toEqual(ANSWERED);
  expect(yield* effects()).toEqual(before);
}, Effect.scoped);

const quoteBeforeDisable = Effect.fn('QuoteSnapshotTest.quoteBeforeDisable')(function* quoteBeforeDisable(
  fixture: MerchandiseFixture,
) {
  const { admin, disableModule, effects, evidenceOf, startHeld, submit } = yield* governedQuotes(fixture.scope);
  const input = quoteOf([bolt(2)]);
  const before = yield* effects();
  const key = randomUUID();
  const quote = yield* startHeld(input, key);
  const disabling = yield* disableModule().pipe(Effect.forkScoped);
  expect(yield* awaitSessionBlockedBy(admin, quote.pid)).toBe(true);
  yield* quote.release;
  expect(yield* Fiber.join(quote.fiber)).toMatchObject({ storefrontOrder: { outcome: 'VALID' } });
  yield* Fiber.join(disabling);
  expect(yield* evidenceOf(key)).toEqual(ANSWERED);
  const late = randomUUID();
  const refusal = yield* Effect.flip(submit(input, { idempotencyKey: late }));
  expect(Predicate.isTagged(refusal, 'ModuleStateDeniedError')).toBe(true);
  expect(yield* evidenceOf(late)).toEqual(NO_EVIDENCE);
  expect(yield* effects()).toEqual(before);
}, Effect.scoped);

const disableBeforeQuote = Effect.fn('QuoteSnapshotTest.disableBeforeQuote')(function* disableBeforeQuote(
  fixture: MerchandiseFixture,
) {
  const { admin, disableModule, effects, evidenceOf, submit } = yield* governedQuotes(fixture.scope);
  const before = yield* effects();
  const held = yield* Deferred.make<number>();
  const release = yield* Deferred.make<null>();
  const disabling = yield* disableModule((pid) =>
    Deferred.succeed(held, pid).pipe(Effect.andThen(Deferred.await(release))),
  ).pipe(Effect.forkScoped);
  yield* Effect.addFinalizer(() => Deferred.succeed(release, null));
  const disablingPid = yield* Effect.raceFirst(
    Deferred.await(held),
    Fiber.join(disabling).pipe(Effect.andThen(Effect.die('The module was disabled before its barrier'))),
  );
  // The quote passed the first module check on the committed state and now waits for the Tenant row, already to record
  // its invocation. The check under the row is the one that refuses it.
  const key = randomUUID();
  const quote = yield* Effect.flip(submit(quoteOf([bolt(2)]), { idempotencyKey: key })).pipe(Effect.forkScoped);
  expect(yield* awaitSessionBlockedBy(admin, disablingPid)).toBe(true);
  yield* Deferred.succeed(release, null);
  yield* Fiber.join(disabling);
  expect(Predicate.isTagged(yield* Fiber.join(quote), 'ModuleStateDeniedError')).toBe(true);
  expect(yield* evidenceOf(key)).toEqual(OPEN);
  expect(yield* effects()).toEqual(before);
}, Effect.scoped);

/** What the Action's other commands ask for, and Tax; a quote never waits for Tax. */
const quoteServices = Layer.mergeAll(
  NodeCrypto.layer,
  Reactivity.layer,
  Layer.mock(AccessDecisionGate, {}),
  Layer.mock(GatewayPrincipalVerifierConfiguration, {}),
  Layer.succeed(
    ActiveApplicationCompositionService,
    makeTestOperationOwner({ moduleId: MODULE }).applicationComposition,
  ),
  Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request('http://quote.test'))),
  Layer.succeed(TaxRateSource, { read: () => Effect.succeed(TEST_TAX_BOOK) }),
  unusedStaffWriters,
);

/** The stored company of a test that runs the Action, with the services the suite provides. */
const withGovernedMerchandise = <A, E>(
  run: (fixture: MerchandiseFixture) => Effect.Effect<A, E, Layer.Success<typeof quoteServices>>,
) =>
  Effect.context<Layer.Success<typeof quoteServices>>().pipe(
    Effect.flatMap((services) =>
      withMerchandise(state, (fixture) => run(fixture).pipe(Effect.provideContext(services))),
    ),
  );

it.layer(quoteServices, { excludeTestServices: true })('governed quotes', (suite) => {
  suite.effect('leaves the evidence of its answer and no business effect, and a retry is not run again', () =>
    withGovernedMerchandise(evidenceWithoutEffects),
  );
  suite.effect('answers from one revision, before and after an import commits', () =>
    withGovernedMerchandise(coherentRevision),
  );
  suite.effect('a refused quote keeps exactly the evidence of its refusal and changes nothing', () =>
    withGovernedMerchandise(refusedQuotes),
  );
  suite.effect('overlapping attempts of one key run once, and an interrupted one leaves the key open', () =>
    withGovernedMerchandise(overlappingQuotes),
  );
  suite.effect('a quote that holds the Tenant row is answered before the module is switched off', () =>
    withGovernedMerchandise(quoteBeforeDisable),
  );
  suite.effect('a quote that waits behind the module being switched off is refused', () =>
    withGovernedMerchandise(disableBeforeQuote),
  );
});
