import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { HttpClient, HttpServerRequest } from 'effect/http';
import type { ActionRegistration } from '@app/core-runtime';
import { AccessDecisionGate, makeTestAccessDecision } from '@app/core-runtime/access/enforcement';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { Effect, Layer, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import type { MerchandiseCommandPayloadSchema, MerchandiseErrorSchema } from '../../shared/actions/apply-command.ts';
import { ApplyCommandResultSchema } from '../../shared/actions/apply-command.ts';
import { recordsCarrier } from '../../shared/access-declarations.ts';
import { AKROS_LEGAL_ENTITY_ID, ESHOP_LEGAL_ENTITY_ID } from '../../shared/actions/command-guard.ts';
import { RecordsRequestSchema } from '../../shared/apis/records.ts';
import { merchandiseRecordsGrants, merchandiseRecordsPreparation } from '../../src/services/persistence.service.ts';
import { applyCommandAction } from '../../src/actions/apply-command.action.ts';
import { manageCatalogAction } from '../../src/actions/manage-catalog.action.ts';
import { manageMarketsAction } from '../../src/actions/manage-markets.action.ts';
import { cleanupDemoAction } from '../../src/actions/cleanup-demo.action.ts';
import { changeProductImagesAction } from '../../src/actions/change-product-images.action.ts';
import { recordStockMovementAction } from '../../src/actions/record-stock-movement.action.ts';
import { changeOrderStatusAction } from '../../src/actions/change-order-status.action.ts';
import { placeStorefrontOrderAction } from '../../src/actions/place-storefront-order.action.ts';
import { proposeOrderChangesAction } from '../../src/actions/propose-order-changes.action.ts';
import { reviewOrderChangesAction } from '../../src/actions/review-order-changes.action.ts';
import { merchandiseRegistration } from '../../vertical.registration.ts';
import { TaxRateSource } from '../../src/services/tax-rates.ts';
import { noStaffWrites, unusedStaffWriters } from '../support/staff-search.ts';
import { TEST_TAX_BOOK } from '../support/tax-fixtures.ts';

const unusedRuntimeDependencies = Layer.mergeAll(
  unusedStaffWriters,
  Layer.mock(AccessDecisionGate, {}),
  Layer.succeed(TaxRateSource, { read: () => Effect.succeed(TEST_TAX_BOOK) }),
  Layer.succeed(
    ActiveApplicationCompositionService,
    makeActiveApplicationCompositionService(Effect.die('Unexpected active composition read')),
  ),
  Layer.mock(GatewayPrincipalVerifierConfiguration, {}),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die('Unexpected reference HTTP call')),
  ),
  Layer.succeed(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(new Request('http://merchandise.test/narrow-actions')),
  ),
);

const principal = {
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:merchandise-narrow-actions',
  authMethod: 'session' as const,
  legalEntityId: AKROS_LEGAL_ENTITY_ID,
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '10000000-0000-4000-8000-000000000001',
};
const scope = { ...principal, correlationId: 'narrow-actions' };
const decodedResult = Schema.decodeSync(ApplyCommandResultSchema)({ entityIds: ['product-1'], revision: 2 });
const result = { entityIds: [...decodedResult.entityIds], revision: decodedResult.revision };
const registrations = [
  applyCommandAction,
  manageCatalogAction,
  manageMarketsAction,
  cleanupDemoAction,
  changeProductImagesAction,
  recordStockMovementAction,
  changeOrderStatusAction,
  placeStorefrontOrderAction,
  proposeOrderChangesAction,
  reviewOrderChangesAction,
] as const;

const recordWrite =
  (command: typeof MerchandiseCommandPayloadSchema.Encoded.command, onWrite: () => void) =>
  (actual: typeof MerchandiseCommandPayloadSchema.Type.command, revision: number) =>
    Effect.sync(() => {
      expect(Predicate.isTagged(actual, command._tag)).toBe(true);
      expect(revision).toBe(1);
      onWrite();
      return result;
    });

it.layer(unusedRuntimeDependencies)((suite) => {
  const commandTests = <Payload extends Schema.ConstraintDecoder<unknown>, Owner extends string>(
    registration: ActionRegistration<
      Payload,
      typeof ApplyCommandResultSchema,
      typeof MerchandiseErrorSchema,
      typeof applyCommandAction.descriptor.domainEvents,
      Owner,
      NonNullable<typeof applyCommandAction._services>,
      NonNullable<typeof applyCommandAction._handlerRequirements>
    >,
    command: (typeof MerchandiseCommandPayloadSchema.Encoded)['command'],
  ) => {
    const key = Schema.decodeUnknownSync(Schema.String)(registration.descriptor.accessDeclaration?.key);
    const executeUnderRegisteredAuthority = Effect.gen(function* narrowCommand() {
      const gate = makeTestBoundAccessGate({
        answers: { [key]: { outcome: 'ALLOWED' } },
        defaultAnswer: { outcome: 'DENIED' },
      });
      let writes = 0;
      const harness = yield* makeActionTestHarness({
        accessDecision: gate.bound,
        ownerRegistration: merchandiseRegistration,
        services: [
          bindActionTestServices(registration, {
            apply: recordWrite(command, () => {
              writes += 1;
            }),
            orderErpDocument: () => Effect.die('A command must not read documents'),
            productImage: () => Effect.die('A command must not read media'),
            records: () => Effect.die('A command must not read the catalog'),
            ...noStaffWrites,
          }),
        ],
      });
      const actual = yield* harness.runtime.runAction({
        payload: { command, expectedRevision: 1 },
        principal,
        registration,
        transport: { correlationId: 'narrow-command', idempotencyKey: registration.descriptor.actionKey },
      });
      expect(actual.revision).toBe(2);
      expect(writes).toBe(1);
      expect(harness.snapshot().committed).toHaveLength(1);
      expect(gate.accessDecision.askedDecisions.every(({ carrier }) => carrier.accessDeclaration?.key === key)).toBe(
        true,
      );
    });
    suite.effect(
      `${registration.descriptor.actionKey} executes only under its own registered authority`,
      () => executeUnderRegisteredAuthority,
    );
    suite.effect(`${registration.descriptor.actionKey} does not commit on approval-only authority`, () =>
      Effect.gen(function* approvalOnly() {
        const harness = yield* makeActionTestHarness({
          access: 'needs_approval',
          ownerRegistration: merchandiseRegistration,
        });
        const failure = yield* harness.runtime
          .runAction({
            payload: { command, expectedRevision: 1 },
            principal,
            registration,
            transport: { correlationId: 'approval-only', idempotencyKey: registration.descriptor.actionKey },
          })
          .pipe(Effect.flip);
        expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
        expect(harness.snapshot().committed).toEqual([]);
        expect(harness.snapshot().transactionCount).toBe(0);
      }),
    );
    if (registration.descriptor.actionKey !== manageCatalogAction.descriptor.actionKey) {
      suite.effect(`catalog management cannot substitute for ${registration.descriptor.actionKey}`, () =>
        Effect.gen(function* noBroadSubstitute() {
          const harness = yield* makeActionTestHarness({
            access: { 'demo.merchandise.catalog.manage': 'allowed' },
            ownerRegistration: merchandiseRegistration,
          });
          const failure = yield* harness.runtime
            .runAction({
              payload: { command, expectedRevision: 1 },
              principal,
              registration,
              transport: { correlationId: 'no-broad-grant', idempotencyKey: registration.descriptor.actionKey },
            })
            .pipe(Effect.flip);
          expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
          expect(harness.snapshot().committed).toEqual([]);
          expect(harness.snapshot().transactionCount).toBe(0);
        }),
      );
    }
    if (!Predicate.isTagged(command, 'CreateProduct')) {
      suite.effect(`the original dispatcher cannot bypass ${registration.descriptor.actionKey}`, () =>
        Effect.gen(function* noDispatcherBypass() {
          const harness = yield* makeActionTestHarness({
            access: 'allowed',
            ownerRegistration: merchandiseRegistration,
          });
          const failure = yield* harness.runtime
            .runAction({
              payload: { command, expectedRevision: 1 },
              principal,
              registration: applyCommandAction,
              transport: { correlationId: 'no-bypass', idempotencyKey: registration.descriptor.actionKey },
            })
            .pipe(Effect.flip);
          expect(Predicate.isTagged(failure, 'ActionPayloadValidationError')).toBe(true);
          expect(harness.snapshot().committed).toEqual([]);
          expect(harness.snapshot().transactionCount).toBe(0);
        }),
      );
    }
  };
  commandTests(applyCommandAction, {
    _tag: 'CreateProduct',
    active: true,
    category: 'Hardware',
    lowStockThreshold: 0,
    name: 'Bolt',
    priceMinor: 100,
    sku: 'BOLT',
    taxClassificationCode: 'cz.vat.standard',
    unit: 'ks',
  });
  commandTests(manageCatalogAction, { _tag: 'UpdateProduct', id: 'product-1', patch: { name: 'Bolt' } });
  commandTests(manageCatalogAction, {
    _tag: 'ConfigureFeed',
    access: 'a'.repeat(64),
    feed: 'google.xml',
    storefrontAppId: 'akros-storefront',
  });
  const feedTarget = {
    feed: 'google.xml',
    marketId: '50000000-0000-4000-8000-000000000001',
    storefrontAppId: 'akros-storefront',
  } as const;
  commandTests(manageCatalogAction, { _tag: 'ConfigureFeedSettings', ...feedTarget, settings: { active: false } });
  commandTests(manageCatalogAction, { _tag: 'RequestFeedRun', ...feedTarget });
  commandTests(manageCatalogAction, {
    _tag: 'ConfigureStorefrontCatalog',
    mainSourceProductsOnly: false,
    storefrontAppId: 'akros-storefront',
  });
  suite.effect('a records-only staff member cannot change feed access', () =>
    Effect.gen(function* noFeedWrite() {
      const harness = yield* makeActionTestHarness({
        access: { [recordsCarrier.accessDeclaration.key]: 'allowed' },
        ownerRegistration: merchandiseRegistration,
      });
      const failure = yield* harness.runtime
        .runAction({
          payload: {
            command: {
              _tag: 'ConfigureFeed',
              access: 'public',
              feed: 'google.xml',
              storefrontAppId: 'akros-storefront',
            },
            expectedRevision: 1,
          },
          principal,
          registration: manageCatalogAction,
          transport: { correlationId: 'no-feed-grant', idempotencyKey: 'no-feed-grant' },
        })
        .pipe(Effect.flip);
      expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
      expect(harness.snapshot().transactionCount).toBe(0);
    }),
  );
  commandTests(manageMarketsAction, { _tag: 'RemoveMarket', marketId: '50000000-0000-4000-8000-000000000001' });
  commandTests(cleanupDemoAction, { _tag: 'RemoveDemoOrder', id: 'order-1', reason: 'Remove demo fixture' });
  commandTests(manageCatalogAction, { _tag: 'ArchiveProduct', id: 'product-1', reason: 'Remove demo fixture' });
  commandTests(manageCatalogAction, { _tag: 'RestoreProduct', id: 'product-1' });
  commandTests(manageCatalogAction, { _tag: 'DeleteCategory', id: 'category-1' });
  // Archiving and deleting a category are catalogue work: the owner-only cleanup no longer takes an archive, and the
  // catalogue grant every shop operator holds never takes the demo reset.
  const refusesCommand = <Payload extends Schema.ConstraintDecoder<unknown>, Owner extends string>(
    registration: ActionRegistration<
      Payload,
      typeof ApplyCommandResultSchema,
      typeof MerchandiseErrorSchema,
      typeof applyCommandAction.descriptor.domainEvents,
      Owner,
      NonNullable<typeof applyCommandAction._services>,
      NonNullable<typeof applyCommandAction._handlerRequirements>
    >,
    command: (typeof MerchandiseCommandPayloadSchema.Encoded)['command'],
  ) =>
    suite.effect(`${registration.descriptor.actionKey} refuses ${command._tag} before any write`, () =>
      Effect.gen(function* wrongOwnerCommand() {
        const harness = yield* makeActionTestHarness({ access: 'allowed', ownerRegistration: merchandiseRegistration });
        const failure = yield* harness.runtime
          .runAction({
            payload: { command, expectedRevision: 1 },
            principal,
            registration,
            transport: { correlationId: 'wrong-owner', idempotencyKey: `wrong-owner-${command._tag}` },
          })
          .pipe(Effect.flip);
        expect(Predicate.isTagged(failure, 'ActionPayloadValidationError')).toBe(true);
        expect(harness.snapshot().committed).toEqual([]);
        expect(harness.snapshot().transactionCount).toBe(0);
      }),
    );
  refusesCommand(cleanupDemoAction, { _tag: 'ArchiveProduct', id: 'product-1', reason: 'Remove demo fixture' });
  refusesCommand(cleanupDemoAction, { _tag: 'DeleteCategory', id: 'category-1' });
  refusesCommand(manageCatalogAction, { _tag: 'ResetDemoData', confirmation: 'OBNOVIT', reason: 'Obnovit demo data' });
  refusesCommand(manageCatalogAction, { _tag: 'RemoveDemoOrder', id: 'order-1', reason: 'Remove demo fixture' });
  commandTests(changeProductImagesAction, {
    _tag: 'ChangeProductImages',
    change: { _tag: 'Reorder', images: [] },
    id: 'product-1',
  });
  commandTests(recordStockMovementAction, {
    _tag: 'RecordStockMovement',
    delta: 1,
    productId: 'product-1',
    reason: 'RECEIPT',
  });
  commandTests(changeOrderStatusAction, { _tag: 'ChangeOrderStatus', id: 'order-1', status: 'CONFIRMED' });
  commandTests(placeStorefrontOrderAction, {
    _tag: 'PlaceStorefrontOrder',
    clientRequestId: 'order-request-1',
    lines: [{ expectedUnitPriceMinor: 121, productId: 'product-1', quantity: 1 }],
    shippingMethod: 'OSOBNI_ODBER',
  });
  commandTests(proposeOrderChangesAction, {
    _tag: 'AiProposeChanges',
    changes: [
      { operation: { _tag: 'ChangeOrderStatus', id: 'order-1', status: 'CONFIRMED' }, reason: 'Customer confirmed' },
    ],
    instruction: 'Confirm the order',
  });
  commandTests(reviewOrderChangesAction, { _tag: 'AiDecideChanges', changeIds: ['change-1'], decision: 'approve' });
});

for (const registration of registrations) {
  it.effect(`${registration.descriptor.actionKey} cannot grant another operation's UI capability`, () =>
    Effect.gen(function* independentCapabilities() {
      const key = yield* Schema.decodeUnknownEffect(Schema.String)(registration.descriptor.accessDeclaration?.key);
      const gate = makeTestAccessDecision({
        answers: {
          [key]: { outcome: 'ALLOWED' },
          [recordsCarrier.accessDeclaration.key]: { outcome: 'ALLOWED' },
        },
        defaultAnswer: { outcome: 'DENIED' },
      });
      const grants = yield* merchandiseRecordsGrants(scope, {}).pipe(Effect.provideService(AccessDecisionGate, gate));
      const capabilities = [
        [grants.catalog, manageCatalogAction],
        [grants.cleanup, cleanupDemoAction],
        [grants.createProduct, applyCommandAction],
        [grants.images, changeProductImagesAction],
        [grants.markets, manageMarketsAction],
        [grants.proposeOrderChanges, proposeOrderChangesAction],
        [grants.reviewOrderChanges, reviewOrderChangesAction],
        [grants.status, changeOrderStatusAction],
        [grants.stock, recordStockMovementAction],
        [grants.storefrontOrder, placeStorefrontOrderAction],
      ] as const;
      for (const [allowed, owner] of capabilities) {
        expect(allowed).toBe(owner === registration);
      }
      expect(grants.writeAll).toBe(registration !== proposeOrderChangesAction);
      expect(gate.askedLists).toEqual([]);
      expect(gate.askedDecisions.map(({ carrier }) => carrier.accessDeclaration?.key)).toEqual([
        recordsCarrier.accessDeclaration.key,
        ...registrations.map(({ descriptor }) => descriptor.accessDeclaration?.key),
      ]);
    }),
  );
}
it.effect('records authority alone does not become a catalog write or typed proposal authority', () =>
  Effect.gen(function* readOnly() {
    const gate = makeTestAccessDecision({
      answers: { [recordsCarrier.accessDeclaration.key]: { outcome: 'ALLOWED' } },
      defaultAnswer: { outcome: 'DENIED' },
    });
    const grants = yield* merchandiseRecordsGrants(scope, {}).pipe(Effect.provideService(AccessDecisionGate, gate));
    expect(grants.readAll).toBe(true);
    expect(grants.writeAll).toBe(false);
    expect(grants.proposeOrderChanges).toBe(false);
  }),
);
it.effect('price-list links are an identity-only staff read: no Tax lookup, storefront or write authority', () =>
  Effect.gen(function* linkPreparation() {
    const view = {
      limit: 0,
      ordersLimit: 0,
      priceListItems: [
        {
          catalogProductId: '00000000-0000-4000-8000-000000000001',
          catalogVariantId: '00000000-0000-4000-8000-000000000002',
          skus: ['0007'],
        },
      ],
      totals: [],
    };
    const request = yield* Schema.decodeUnknownEffect(RecordsRequestSchema)({ view });
    const staff = makeTestAccessDecision({
      answers: { [recordsCarrier.accessDeclaration.key]: { outcome: 'ALLOWED' } },
      defaultAnswer: { outcome: 'DENIED' },
    });
    const prepare = merchandiseRecordsPreparation(scope, request).pipe(
      Effect.provideService(TaxRateSource, { read: () => Effect.die('Unexpected Tax request for product identities') }),
    );
    const prepared = yield* prepare.pipe(Effect.provideService(AccessDecisionGate, staff));
    expect(prepared.grants).toMatchObject({ catalog: false, readAll: true, writeAll: false });
    expect(prepared).not.toHaveProperty('tax');
    const relayed = makeTestAccessDecision({
      defaultAnswer: { outcome: 'ALLOWED', reasons: ['allow.actor_identity'] },
    });
    expect(yield* prepare.pipe(Effect.provideService(AccessDecisionGate, relayed), Effect.flip)).toMatchObject({
      code: 'merchandise_permission_denied',
    });
    expect(Schema.is(RecordsRequestSchema)({ view: { ...request.view, storefront: true } })).toBe(false);
  }),
);
it.effect('a saved cart requires the relayed account but does not refresh Tax until a catalogue is requested', () =>
  Effect.gen(function* cartPreparation() {
    const view = {
      storefront: true,
      storefrontCustomerCarts: {
        customerAccountId: '20000000-0000-4000-8000-000000000001',
        marketId: '30000000-0000-4000-8000-000000000001',
      },
    };
    const relayed = makeTestAccessDecision({
      defaultAnswer: { outcome: 'ALLOWED', reasons: ['allow.actor_identity'] },
    });
    const direct = makeTestAccessDecision({ defaultAnswer: { outcome: 'ALLOWED', reasons: ['allow.workload'] } });
    const cart = yield* Schema.decodeUnknownEffect(RecordsRequestSchema)({ view });
    const prepared = yield* merchandiseRecordsPreparation(scope, cart).pipe(
      Effect.provideService(AccessDecisionGate, relayed),
      Effect.provideService(TaxRateSource, { read: () => Effect.die('Unexpected Tax request for a saved cart') }),
    );
    expect(relayed.askedDecisions).toHaveLength(1);
    expect(prepared).not.toHaveProperty('tax');
    expect(
      yield* merchandiseRecordsPreparation(scope, cart).pipe(
        Effect.provideService(AccessDecisionGate, direct),
        Effect.provideService(TaxRateSource, { read: () => Effect.die('Unexpected Tax request before refusal') }),
        Effect.flip,
      ),
    ).toMatchObject({ code: 'merchandise_permission_denied' });
    const combined = yield* Schema.decodeUnknownEffect(RecordsRequestSchema)({
      view: { ...view, storefrontCatalog: { fields: 'card' } },
    });
    expect(
      yield* merchandiseRecordsPreparation(scope, combined).pipe(
        Effect.provideService(AccessDecisionGate, relayed),
        Effect.provideService(TaxRateSource, { read: () => Effect.succeed(TEST_TAX_BOOK) }),
      ),
    ).toHaveProperty('tax');
  }),
);

it.effect('the checkout offers never wait for Tax, unless products or categories are read beside them', () =>
  Effect.gen(function* checkoutPreparation() {
    const relayed = makeTestAccessDecision({
      defaultAnswer: { outcome: 'ALLOWED', reasons: ['allow.actor_identity'] },
    });
    const prepare = Effect.fn('RegisteredCommandAccessTest.prepare')(function* prepare(
      storefrontCatalog: Exclude<typeof RecordsRequestSchema.Encoded.view, undefined>['storefrontCatalog'],
    ) {
      const request = yield* Schema.decodeUnknownEffect(RecordsRequestSchema)({
        view: { storefront: true, storefrontCatalog, storefrontCheckout: true },
      });
      return yield* merchandiseRecordsPreparation(scope, request).pipe(
        Effect.provideService(AccessDecisionGate, relayed),
        Effect.provideService(TaxRateSource, { read: () => Effect.succeed(TEST_TAX_BOOK) }),
      );
    });
    const market = { marketId: '30000000-0000-4000-8000-000000000001', mode: 'categories' as const };
    expect(yield* prepare({ ...market, includeCategories: false })).not.toHaveProperty('tax');
    expect(yield* prepare(market)).toHaveProperty('tax');
    expect(yield* prepare({ fields: 'card' })).toHaveProperty('tax');
  }),
);

it.effect('a storefront view receives no staff write capabilities even if its gate could grant them', () =>
  Effect.gen(function* storefront() {
    const gate = makeTestAccessDecision({ defaultAnswer: { outcome: 'ALLOWED' } });
    const grants = yield* merchandiseRecordsGrants(
      { ...scope, authMethod: 'api_key', legalEntityId: ESHOP_LEGAL_ENTITY_ID },
      { view: { storefront: true } },
    ).pipe(Effect.provideService(AccessDecisionGate, gate));
    expect(grants.writeAll).toBe(false);
    expect(grants.catalog).toBe(false);
    expect(grants.cleanup).toBe(false);
    expect(gate.askedDecisions).toHaveLength(1);
  }),
);

const answerOf = (code: 'allow.actor_identity' | 'allow.granted') =>
  ({ evidence: [], outcome: 'ALLOWED', reasons: [{ code }], selectors: [] }) as const;

it.effect('a records read never asks the gate again for the answer Core already took for it', () =>
  Effect.gen(function* ownAnswer() {
    const own = answerOf('allow.actor_identity');
    const granted = answerOf('allow.granted');
    const gate = makeTestAccessDecision({ defaultAnswer: { outcome: 'DENIED' } });
    const ask = (request: Parameters<typeof merchandiseRecordsGrants>[1], answer: ReturnType<typeof answerOf>) =>
      merchandiseRecordsGrants(scope, request, answer).pipe(Effect.provideService(AccessDecisionGate, gate));
    const catalog = { view: { storefront: true, storefrontCatalog: { fields: 'card' as const } } };
    expect((yield* ask(catalog, own)).readAll).toBe(true);
    expect(gate.askedDecisions).toHaveLength(0);
    // The relayed storefront is still no staff member.
    expect(yield* ask({}, own).pipe(Effect.isFailure)).toBe(true);
    const asked = gate.askedDecisions.length;
    expect(yield* ask({}, granted)).toMatchObject({ readAll: true, writeAll: false });
    expect(gate.askedDecisions.slice(asked).map(({ carrier }) => carrier.accessDeclaration?.key)).not.toContain(
      recordsCarrier.accessDeclaration.key,
    );
  }),
);

for (const outcome of ['DENIED', 'UNAVAILABLE', 'NEEDS_APPROVAL'] as const) {
  it.effect(`records ${outcome} never becomes a staff read or catalog authority`, () =>
    Effect.gen(function* readDenied() {
      const gate = makeTestAccessDecision({ defaultAnswer: { outcome } });
      expect(
        yield* merchandiseRecordsGrants(scope, {}).pipe(
          Effect.provideService(AccessDecisionGate, gate),
          Effect.isFailure,
        ),
      ).toBe(true);
      // A staff read asks its right and its capabilities in one round; the read right decides alone.
      expect(gate.askedDecisions[0]?.carrier.accessDeclaration?.key).toBe(recordsCarrier.accessDeclaration.key);
      expect(gate.askedLists).toEqual([]);
    }),
  );
}
it.effect('Core-admitted storefront workloads in a fresh company can read only the storefront view', () =>
  Effect.gen(function* workloadProtocol() {
    const gate = makeTestAccessDecision({ defaultAnswer: { outcome: 'ALLOWED', reasons: ['allow.workload'] } });
    const freshScope = {
      ...scope,
      authMethod: 'api_key' as const,
      legalEntityId: '30000000-0000-4000-8000-000000000001',
    };
    expect(
      yield* merchandiseRecordsGrants(freshScope, {}).pipe(
        Effect.provideService(AccessDecisionGate, gate),
        Effect.isFailure,
      ),
    ).toBe(true);
    const grants = yield* merchandiseRecordsGrants(freshScope, { view: { storefront: true } }).pipe(
      Effect.provideService(AccessDecisionGate, gate),
    );
    expect(grants.readAll).toBe(true);
    expect(grants.writeAll).toBe(false);
    expect(grants.catalog).toBe(false);
  }),
);
it.effect('a non-storefront key follows its own grants instead of the storefront protocol', () =>
  Effect.gen(function* personalKeyGrants() {
    const gate = makeTestAccessDecision({ defaultAnswer: { outcome: 'ALLOWED', reasons: ['allow.granted'] } });
    const grants = yield* merchandiseRecordsGrants(
      { ...scope, authMethod: 'api_key', legalEntityId: ESHOP_LEGAL_ENTITY_ID },
      {},
    ).pipe(Effect.provideService(AccessDecisionGate, gate));
    expect(grants.readAll).toBe(true);
    expect(grants.writeAll).toBe(true);
    expect(grants.catalog).toBe(true);
    expect(gate.askedDecisions.length).toBeGreaterThan(1);
  }),
);

/** The deployed AKROS storefront as the owner sees it: its own API key, in the AKROS company. */
const akrosStorefrontKey = {
  ...principal,
  authContextRef: 'better-auth-api-key:akros-storefront',
  authMethod: 'api_key' as const,
};
const startPayment = {
  _tag: 'StartStorefrontPayment' as const,
  clientRequestId: 'sf-12345678-1234-4234-8234-123456789abc',
  orderId: 'order-1',
};

it.layer(unusedRuntimeDependencies)((suite) => {
  suite.effect(
    'the AKROS storefront key opens a payment through the storefront order Action, not the guest receipt',
    () =>
      Effect.gen(function* storefrontStartsPayment() {
        const key = yield* Schema.decodeUnknownEffect(Schema.String)(
          placeStorefrontOrderAction.descriptor.accessDeclaration?.key,
        );
        const gate = makeTestBoundAccessGate({
          answers: { [key]: { outcome: 'ALLOWED' } },
          defaultAnswer: { outcome: 'DENIED' },
        });
        const applied: string[] = [];
        const harness = yield* makeActionTestHarness({
          accessDecision: gate.bound,
          ownerRegistration: merchandiseRegistration,
          services: [
            bindActionTestServices(placeStorefrontOrderAction, {
              apply: (command) =>
                Effect.sync(() => {
                  applied.push(command._tag);
                  return { entityIds: [], revision: 1 };
                }),
              orderErpDocument: () => Effect.die('Opening a payment must not read documents'),
              productImage: () => Effect.die('Opening a payment must not read media'),
              records: () => Effect.die('Opening a payment must not read the records'),
              ...noStaffWrites,
            }),
          ],
        });
        yield* harness.runtime.runAction({
          payload: { command: startPayment, expectedRevision: 0 },
          principal: akrosStorefrontKey,
          registration: placeStorefrontOrderAction,
          transport: { correlationId: 'start-payment', idempotencyKey: 'sf-pay-start-1' },
        });
        expect(applied).toEqual(['StartStorefrontPayment']);
        // A staff session never opens a shopper's payment: the command is the storefront relay's own.
        const staff = yield* harness.runtime
          .runAction({
            payload: { command: startPayment, expectedRevision: 0 },
            principal,
            registration: placeStorefrontOrderAction,
            transport: { correlationId: 'start-payment-staff', idempotencyKey: 'sf-pay-start-2' },
          })
          .pipe(Effect.flip);
        expect(Predicate.isTagged(staff, 'MerchandisePermissionDenied')).toBe(true);
        expect(applied).toEqual(['StartStorefrontPayment']);
        const change = { ...startPayment, _tag: 'ChangeStorefrontPayment' } as const;
        const payload = { command: change, expectedRevision: 0 };
        yield* harness.runtime.runAction({
          payload,
          principal: akrosStorefrontKey,
          registration: placeStorefrontOrderAction,
          transport: { correlationId: 'change-payment', idempotencyKey: 'sf-pay-change-1' },
        });
        const denied = yield* harness.runtime
          .runAction({
            payload,
            principal,
            registration: placeStorefrontOrderAction,
            transport: { correlationId: 'change-payment-staff', idempotencyKey: 'sf-pay-change-2' },
          })
          .pipe(Effect.flip);
        expect(Predicate.isTagged(denied, 'MerchandisePermissionDenied')).toBe(true);
        expect(applied).toEqual(['StartStorefrontPayment', 'ChangeStorefrontPayment']);
      }),
  );
});
