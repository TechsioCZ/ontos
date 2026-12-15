import { generateKeyPairSync, sign } from 'node:crypto';

import { GatewayAssertionRedemptionService, makeActiveApplicationCompositionService } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { eq, sql } from 'drizzle-orm';
import { ConfigProvider, Context, DateTime, Deferred, Effect, Fiber, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { correctExternalStockCorrelationActionApiLive } from '../../api/correct-external-stock-correlation-action-server.ts';
import { endExternalStockCorrelationActionApiLive } from '../../api/end-external-stock-correlation-action-server.ts';
import { importSourceAssertionActionApiLive } from '../../api/import-source-assertion-action-server.ts';
import { selectInventoryBackendActionApiLive } from '../../api/select-inventory-backend-action-server.ts';
import { inventoryApi } from '../../shared/api.ts';
import { SelectInventoryBackendActionIneligibleProblemSchema } from '../../shared/apis/select-inventory-backend-action.ts';
import {
  CorrectExternalStockCorrelationPayloadSchema,
  CorrectExternalStockCorrelationResultSchema,
} from '../../shared/actions/correct-external-stock-correlation.ts';
import {
  EndExternalStockCorrelationPayloadSchema,
  EndExternalStockCorrelationResultSchema,
} from '../../shared/actions/end-external-stock-correlation.ts';
import { ImportSourceAssertionResultSchema } from '../../shared/actions/import-source-assertion.ts';
import { ExternalStockCorrelationSchema } from '../../shared/domain/external-stock-correlation.ts';
import type { InventoryBackendSelectionSchema } from '../../shared/domain/inventory-backend-configuration.ts';
import {
  InventoryBackendConfigurationSchema,
  SelectInventoryBackendPayloadSchema,
  SelectInventoryBackendResultSchema,
} from '../../shared/domain/inventory-backend-configuration.ts';
import { InventorySourceAssertionProposalSchema } from '../../shared/domain/inventory-source-assertion.ts';
import { StockItemSchema } from '../../shared/domain/stock-item.ts';
import { StockLocationSchema } from '../../shared/domain/stock-location.ts';
import { StockPositionSchema } from '../../shared/domain/stock-position.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { inventoryRegistration } from '../../vertical.registration.ts';
import { correctExternalStockCorrelationAction } from '../../src/actions/correct-external-stock-correlation.action.ts';
import { endExternalStockCorrelationAction } from '../../src/actions/end-external-stock-correlation.action.ts';
import { importSourceAssertionAction } from '../../src/actions/import-source-assertion.action.ts';
import { selectInventoryBackendAction } from '../../src/actions/select-inventory-backend.action.ts';
import { executeCorrectExternalStockCorrelationWithAuthorization } from '../../src/api/correct-external-stock-correlation-action-client.ts';
import { executeEndExternalStockCorrelationWithAuthorization } from '../../src/api/end-external-stock-correlation-action-client.ts';
import { executeImportSourceAssertionWithAuthorization } from '../../src/api/import-source-assertion-action-client.ts';
import { executeSelectInventoryBackendWithAuthorization } from '../../src/api/select-inventory-backend-action-client.ts';
import { inventorySourceAssertions, inventorySourceImportLedger } from '../../src/database/schema.ts';
import { externalStockCorrelationPersistenceForScope } from '../../src/persistence/external-stock-correlation-repository.ts';
import { importSourceAssertionOwnerAuthorizationOverlayLive } from '../../src/persistence/import-source-assertion-owner-authorization.ts';
import { inventoryBackendConfigurationPersistenceForScope } from '../../src/persistence/inventory-backend-configuration-repository.ts';
import { makeDrizzleStockItemRepository } from '../../src/persistence/stock-item-repository.ts';
import { stockLocationPersistenceForScope } from '../../src/persistence/stock-location-repository.ts';
import { stockPositionPersistenceForScope } from '../../src/persistence/stock-position-repository.ts';
import { TenantAccessBootstrap, TenantAccessBootstrapLive } from '@app/core-runtime/access/bootstrap';
import { AccessChangesStoreLive } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { AccessCatalogSnapshotWriterLive } from '@app/core-runtime/access/intent/catalog-snapshot-writer';
import { AccessMembershipStoreLive } from '@app/core-runtime/access/intent/memberships';
import { AccessProjectionCompiler } from '@app/core-runtime/access/intent/projection-compiler';
import { AccessProjectionWriterLive } from '@app/core-runtime/access/intent/projection-writer';
import { TenantIntentLoaderLive } from '@app/core-runtime/access/intent/tenant-intent-loader';
import { AccessWriteJournalStoreLive } from '@app/core-runtime/access/lifecycle/persistence/journal-store';
import { AccessDecisionLive, AccessEnforcementPortsLive } from '@app/core-runtime/actions/runtime-wiring';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { bindLiveAccessGate } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { requireExecutionResult } from '../support/action-execution-result.ts';
import { sourceImportCompositionFixture } from '../support/source-import-composition.fixture.ts';

const accessLayers = Effect.fn('InventoryTest.accessLayers')(function* accessLayers(connectionString: string) {
  const database = yield* makeTestDatabaseFromClient(yield* makeTestPgClient(connectionString), coreRelations);
  const configuration = yield* loadSpiceDbConfig();
  const platform = Layer.mergeAll(
    Layer.succeed(CoreDatabase, { executor: database }),
    Layer.succeed(AccessProjectionCompiler, makeAccessProjectionCompiler(makeAccessProjectionTransport(configuration))),
  );
  const stores = Layer.mergeAll(
    TenantIntentLoaderLive,
    AccessWriteJournalStoreLive,
    AccessChangesStoreLive,
    AccessMembershipStoreLive,
  ).pipe(Layer.provideMerge(platform));
  const writers = Layer.mergeAll(AccessCatalogSnapshotWriterLive, AccessProjectionWriterLive).pipe(
    Layer.provideMerge(stores),
  );
  return yield* Layer.build(
    Layer.mergeAll(
      TenantAccessBootstrapLive,
      AccessDecisionLive.pipe(Layer.provideMerge(AccessEnforcementPortsLive)),
    ).pipe(Layer.provideMerge(writers)),
  );
});

/**
 * The production Core access layers over the case's own database and the integration SpiceDB: the gate decides
 * with the runtime role, and the tenant is bootstrapped with the administrative one.
 */
const realAccessGate = Effect.fn('InventoryTest.realAccessGate')(function* realAccessGate(connections: {
  readonly admin: { readonly connectionString: string };
  readonly runtime: { readonly connectionString: string };
}) {
  const runtime = yield* accessLayers(connections.runtime.connectionString);
  const admin = yield* accessLayers(connections.admin.connectionString);
  return {
    accessDecision: yield* bindLiveAccessGate.pipe(Effect.provideContext(runtime)),
    bootstrap: Context.get(admin, TenantAccessBootstrap),
  };
});

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());
const selectedAt = '2026-09-24T09:00:00.000Z';
const beforeObservation = '2026-09-24T09:30:00.000Z';
const observedAt = '2026-09-24T10:00:00.000Z';
const afterObservation = '2026-09-24T10:30:00.000Z';
const laterObservedAt = '2026-09-24T11:00:00.000Z';
const baseUrl = 'https://inventory.ontos.test';

/** One external ITEM+LOCATION key pair per scenario, so a transition in one never feeds another. */
const scenarios = [
  'importFirst',
  'endFirst',
  'correctionFirst',
  'laterCorrection',
  'otherLocation',
  'current',
  'lostReply',
] as const;
type Scenario = (typeof scenarios)[number];

it.live(
  'public Source Assertion import and Inventory policy changes serialize, and the effect reads current owner authority',
  () =>
    Effect.gen(function* nativeCurrentnessFence() {
      const composition = yield* sourceImportCompositionFixture;
      const { connections } = yield* makeIsolatedNativeDatabaseFixture({
        compositionSnapshot: composition,
        mode: 'schema-only',
        purpose: 'implementation-1134-inventory-source-import-receipt',
      });
      const now = Math.floor(DateTime.toEpochMillis(composition.observedAt) / 1000);
      const access = yield* realAccessGate(connections);
      const actions = [
        correctExternalStockCorrelationAction,
        endExternalStockCorrelationAction,
        importSourceAssertionAction,
        selectInventoryBackendAction,
      ];
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          // The real gate decides from the manager's assignments; no answer is scripted.
          accessDecision: access.accessDecision,
          actionKeys: actions.map((action) => action.descriptor.actionKey),
          adminConnectionString: Redacted.make(connections.admin.connectionString),
          allowedAudiences: ['inventory'],
          applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(composition)),
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: composition.composition.revision,
          expectedDeployment: ultramodernApiMarker,
          moduleKeys: ['commerce.inventory'],
          ownerRegistration: inventoryRegistration,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        }),
        (value) => value.close().pipe(Effect.orDie),
      );
      const adminServices = yield* Layer.build(
        PgClient.layer({ url: Redacted.make(connections.admin.connectionString) }).pipe(
          Layer.provideMerge(Reactivity.layer),
        ),
      );
      const admin = yield* testCoreDatabase.pipe(Effect.provide(adminServices));
      const ownerRuntimeLayer = fixture.layer.pipe(Layer.provide(importSourceAssertionOwnerAuthorizationOverlayLive));
      const { tenantId } = fixture;
      yield* access.bootstrap.bootstrapTenantAccess({
        legalEntityIds: [LegalEntityIdSchema.make(fixture.legalEntityId)],
        modules: [{ descriptors: actions.map((action) => action.descriptor), moduleId: 'commerce.inventory' }],
        scope: { ...fixture.manager, correlationId: 'source-import-access-bootstrap' },
      });
      const [configurationId, itemId, locationId, otherLocationId, positionId, unitId] = yield* Effect.all(
        Array.from({ length: 6 }, () => nextId),
        { concurrency: 1 },
      );
      assert(
        configurationId !== undefined &&
          itemId !== undefined &&
          locationId !== undefined &&
          otherLocationId !== undefined &&
          positionId !== undefined &&
          unitId !== undefined,
      );
      const customerConfigurationId = `currentness-${configurationId}`;
      const ref = <ResourceType extends string>(resourceType: ResourceType, resourceId: string) => ({
        moduleId: 'commerce.inventory' as const,
        resourceId,
        resourceType,
        tenantId,
      });
      const unitRef = {
        moduleId: 'commerce.catalog',
        resourceId: unitId,
        resourceType: 'commerce.catalog.product-unit',
        tenantId,
      };
      const itemRef = ref('commerce.inventory.stock-item', itemId);
      const locationRef = ref('commerce.inventory.stock-location', locationId);
      const otherLocationRef = ref('commerce.inventory.stock-location', otherLocationId);
      const configurationRef = ref('commerce.inventory.inventory-backend-configuration', configurationId);
      const positionRef: typeof InventorySourceAssertionProposalSchema.Type.positionRef =
        yield* Schema.decodeUnknownEffect(InventorySourceAssertionProposalSchema.fields.positionRef)(
          ref('commerce.inventory.stock-position', positionId),
        );
      const issuer = { backendId: 'erp-currentness', backendKind: 'external_business_system' } as const;
      const selection = {
        backend: 'external_business_system',
        backendId: issuer.backendId,
        exactReservationCapability: 'SUPPORTED',
        stockCorrectionCapability: 'UNSUPPORTED',
      } as const;
      const externalKey = (identifierKind: 'ITEM' | 'LOCATION', scenario: Scenario) => ({
        customerConfigurationId,
        externalScope: 'warehouse:currentness',
        externalValue: `${identifierKind}-${scenario}`,
        identifierKind,
        issuer,
        namespace: 'inventory',
        tenantId,
      });
      const correlationRefs = new Map<
        string,
        ReturnType<typeof ref<'commerce.inventory.external-stock-correlation'>>
      >();
      for (const scenario of scenarios) {
        for (const kind of ['ITEM', 'LOCATION'] as const) {
          correlationRefs.set(
            `${kind}-${scenario}`,
            ref('commerce.inventory.external-stock-correlation', yield* nextId),
          );
        }
      }
      const correlationRef = (kind: 'ITEM' | 'LOCATION', scenario: Scenario) => {
        const value = correlationRefs.get(`${kind}-${scenario}`);
        assert(value !== undefined);
        return value;
      };

      yield* fixture
        .prepareOwner((transaction, scope) =>
          Effect.gen(function* produceInventorySetup() {
            yield* inventoryBackendConfigurationPersistenceForScope(transaction, scope).insertInitial(
              yield* Schema.decodeUnknownEffect(InventoryBackendConfigurationSchema)({
                configurationId,
                customerConfigurationId,
                revision: 1,
                selectedAt,
                selection,
                tenantId,
              }),
            );
            yield* makeDrizzleStockItemRepository(transaction).insert(
              yield* Schema.decodeUnknownEffect(StockItemSchema)({
                createdAt: selectedAt,
                exactSelectionMeaning: { id: `catalog-selection:${itemId}`, kind: 'PRODUCT_VARIANT' },
                lifecycle: 'CURRENT',
                retiredAt: null,
                revision: 1,
                stockItemRef: itemRef,
                unitRef,
              }),
            );
            for (const target of [locationRef, otherLocationRef]) {
              yield* stockLocationPersistenceForScope(transaction, scope).create(
                yield* Schema.decodeUnknownEffect(StockLocationSchema)({
                  displayName: 'Currentness fixture',
                  lifecycle: { _tag: 'ACTIVE' },
                  operationalScope: { _tag: 'LOGICAL_AGGREGATE', physicalSiteKeys: [] },
                  ref: target,
                  revision: 1,
                }),
              );
            }
            yield* stockPositionPersistenceForScope(transaction, scope).create(
              yield* Schema.decodeUnknownEffect(StockPositionSchema)({
                createdAt: selectedAt,
                endedAt: null,
                lifecycle: 'CURRENT',
                onHand: { _tag: 'UNKNOWN', meaning: 'ON_HAND', ownerConfigurationRef: configurationRef, unitRef },
                ref: positionRef,
                revision: 1,
                scope: { customerConfigurationId, stockItemRef: itemRef, stockLocationRef: locationRef, unitRef },
              }),
            );
            const correlations = externalStockCorrelationPersistenceForScope(transaction, scope);
            for (const scenario of scenarios) {
              for (const kind of ['ITEM', 'LOCATION'] as const) {
                const location = scenario === 'otherLocation' ? otherLocationRef : locationRef;
                yield* correlations.insertCurrent(
                  yield* Schema.decodeUnknownEffect(ExternalStockCorrelationSchema)({
                    confirmedAt: selectedAt,
                    correlationRef: correlationRef(kind, scenario),
                    effectivePeriod: { from: selectedAt, to: null },
                    externalKey: externalKey(kind, scenario),
                    lifecycle: 'CURRENT',
                    ownerEvidenceRef: 'erp:correlation',
                    revision: 1,
                    target:
                      kind === 'ITEM'
                        ? { _tag: 'STOCK_ITEM', ref: itemRef }
                        : { _tag: 'STOCK_LOCATION', ref: location },
                  }),
                );
              }
            }
          }),
        )
        .pipe(Effect.provide(ownerRuntimeLayer));

      const keyPair = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
      const kid = 'inventory-currentness';
      const tokenIssuer = 'https://disposable-shell.ontos.test';
      const jwks = JSON.stringify({
        keys: [{ ...keyPair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
      });
      const authorization = Effect.fn('CurrentnessTest.authorization')(function* authorization(
        actor: typeof fixture.manager & { readonly legalEntityId?: string } = fixture.manager,
      ) {
        const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid, typ: 'JWT' })).toString('base64url');
        const payload = Buffer.from(
          JSON.stringify({
            aud: 'inventory',
            compositionRevision: composition.composition.revision,
            exp: now + 300,
            iat: now,
            iss: tokenIssuer,
            jti: yield* nextId,
            principal: actor,
            sub: actor.principalId,
            targetBuildMarker: ultramodernApiMarker.buildMarker,
            ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
          }),
        ).toString('base64url');
        const content = `${header}.${payload}`;
        return `Bearer ${content}.${sign(null, Buffer.from(content), keyPair.privateKey).toString('base64url')}`;
      });
      const api = HttpApi.make('InventoryApi')
        .add(inventoryApi.groups.correctExternalStockCorrelationAction)
        .add(inventoryApi.groups.endExternalStockCorrelationAction)
        .add(inventoryApi.groups.importSourceAssertionAction)
        .add(inventoryApi.groups.selectInventoryBackendAction);
      const handlers = Layer.mergeAll(
        correctExternalStockCorrelationActionApiLive,
        endExternalStockCorrelationActionApiLive,
        importSourceAssertionActionApiLive,
        selectInventoryBackendActionApiLive,
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            ActionPrincipalVerifierLive,
            makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
          ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
        ),
        // Only redemption storage is substituted; replay of an assertion is not under test here.
        Layer.provide(Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void })),
        Layer.provide(ownerRuntimeLayer),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ ONTOS_GATEWAY_ISSUER: tokenIssuer, ONTOS_GATEWAY_PUBLIC_JWKS: jwks }),
          ),
        ),
      );
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(api).pipe(
              Layer.provide(handlers),
              Layer.provideMerge(ownerRuntimeLayer),
              Layer.provide(HttpServer.layerServices),
              Layer.provide(NodeCrypto.layer),
            ),
            { disableLogger: true },
          ),
        ),
        (value) => Effect.promise(value.dispose.bind(value)).pipe(Effect.orDie),
      );
      const nativeFetch: typeof fetch = (input, init) => app.handler(new Request(input, init), emptyContext);
      const transport = (idempotencyKey: string) => ({
        baseUrl,
        compositionRevision: composition.composition.revision,
        idempotencyKey,
      });

      let revision = 0;
      const proposal = Effect.fn('CurrentnessTest.proposal')(function* proposal(
        scenario: Scenario,
        overrides: Partial<Pick<typeof InventorySourceAssertionProposalSchema.Encoded, 'businessObservedAt'>> & {
          readonly amount?: string;
          readonly unitId?: string;
        } = {},
      ) {
        revision += 1;
        return yield* Schema.decodeUnknownEffect(InventorySourceAssertionProposalSchema)({
          assertionId: yield* nextId,
          businessObservedAt: overrides.businessObservedAt ?? observedAt,
          coverage: [],
          customerConfigurationId,
          factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
          issuer,
          itemExternalKey: externalKey('ITEM', scenario),
          locationExternalKey: externalKey('LOCATION', scenario),
          orderingEvidence: { _tag: 'SOURCE_REVISION', revision: String(revision) },
          ownerEvidenceRef: `erp:snapshot:${revision}`,
          positionRef,
          quantity: {
            amount: overrides.amount ?? '8',
            unitRef: { ...unitRef, resourceId: overrides.unitId ?? unitId },
          },
          receivedAt: '2026-09-24T12:00:00.000Z',
          sourceReference: `erp:snapshot:${revision}`,
        });
      });
      const importItems = Effect.fn('CurrentnessTest.importItems')(function* importItems(
        items: readonly (typeof InventorySourceAssertionProposalSchema.Type)[],
        options: { readonly actor?: Parameters<typeof authorization>[0]; readonly key?: string } = {},
      ) {
        return yield* requireExecutionResult(
          ImportSourceAssertionResultSchema,
          executeImportSourceAssertionWithAuthorization(
            { authorizationTargetRef: items[0]?.positionRef ?? positionRef, items },
            yield* authorization(options.actor),
            yield* nextId,
            transport(options.key ?? (yield* nextId)),
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch)),
        );
      });
      const endCorrelation = Effect.fn('CurrentnessTest.end')(function* endCorrelation(
        kind: 'ITEM' | 'LOCATION',
        scenario: Scenario,
        endedAt: string,
      ) {
        return yield* requireExecutionResult(
          EndExternalStockCorrelationResultSchema,
          executeEndExternalStockCorrelationWithAuthorization(
            yield* Schema.decodeUnknownEffect(EndExternalStockCorrelationPayloadSchema)({
              correlationRef: correlationRef(kind, scenario),
              endedAt,
              externalKey: externalKey(kind, scenario),
            }),
            yield* authorization(),
            yield* nextId,
            transport(yield* nextId),
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch)),
        );
      });
      const retargetLocation = Effect.fn('CurrentnessTest.correct')(function* retargetLocation(
        scenario: Scenario,
        correctedAt: string,
      ) {
        return yield* requireExecutionResult(
          CorrectExternalStockCorrelationResultSchema,
          executeCorrectExternalStockCorrelationWithAuthorization(
            yield* Schema.decodeUnknownEffect(CorrectExternalStockCorrelationPayloadSchema)({
              correctedAt,
              externalKey: externalKey('LOCATION', scenario),
              ownerEvidenceRef: 'erp:location-correction',
              replacementCorrelationRef: ref('commerce.inventory.external-stock-correlation', yield* nextId),
              target: { _tag: 'STOCK_LOCATION', ref: otherLocationRef },
            }),
            yield* authorization(),
            yield* nextId,
            transport(yield* nextId),
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch)),
        );
      });
      const selectBackend = Effect.fn('CurrentnessTest.select')(function* selectBackend(
        attempted: typeof InventoryBackendSelectionSchema.Encoded,
      ) {
        return yield* requireExecutionResult(
          SelectInventoryBackendResultSchema,
          executeSelectInventoryBackendWithAuthorization(
            yield* Schema.decodeUnknownEffect(SelectInventoryBackendPayloadSchema)({
              authorizationTargetRef: configurationRef,
              customerConfigurationId,
              selection: attempted,
            }),
            yield* authorization(),
            yield* nextId,
            transport(yield* nextId),
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch)),
        );
      });
      const observe = () =>
        fixture
          .prepareOwner((transaction, scope) =>
            Effect.all(
              {
                assertions: transaction
                  .select()
                  .from(inventorySourceAssertions)
                  .where(eq(inventorySourceAssertions.tenantId, tenantId)),
                configuration: inventoryBackendConfigurationPersistenceForScope(transaction, scope).findCurrent(
                  customerConfigurationId,
                ),
                ledger: transaction
                  .select()
                  .from(inventorySourceImportLedger)
                  .where(eq(inventorySourceImportLedger.tenantId, tenantId)),
                position: stockPositionPersistenceForScope(transaction, scope).read(positionRef),
              },
              { concurrency: 1 },
            ),
          )
          .pipe(Effect.provide(ownerRuntimeLayer));

      /** PostgreSQL's own view of who waits for whom, restricted to this disposable database. */
      const waitingBackend = (predicate: ReturnType<typeof sql>) =>
        Effect.gen(function* findWaiting() {
          for (let attempt = 0; attempt < 400; attempt += 1) {
            const rows = yield* admin.execute<{ readonly pid: number }>(
              sql`select pid from pg_catalog.pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock' and ${predicate}`,
              'objects',
            );
            if (rows[0] !== undefined) {
              return rows[0].pid;
            }
            yield* Effect.sleep('25 millis');
          }
          return yield* Effect.die('The expected backend never waited');
        });
      /**
       * Stops `first` at its write to `blockedTable`, after every owner read it acts on, then starts `second`
       * and requires it to queue on Core's Tenant row lock behind that very backend.
       */
      const ordered = <First, FirstFailure, FirstRequirements, Second, SecondFailure, SecondRequirements>(input: {
        readonly blockedStatement: string;
        readonly blockedTable: string;
        readonly first: Effect.Effect<First, FirstFailure, FirstRequirements>;
        readonly second: Effect.Effect<Second, SecondFailure, SecondRequirements>;
      }) =>
        Effect.gen(function* orderedRoutes() {
          const held = yield* Deferred.make<boolean>();
          const release = yield* Deferred.make<boolean>();
          const holder = yield* admin
            .transaction((transaction) =>
              transaction
                .execute(sql`lock table ${sql.raw(input.blockedTable)} in share mode`)
                .pipe(Effect.andThen(Deferred.succeed(held, true)), Effect.andThen(Deferred.await(release))),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(held);
          return yield* Effect.gen(function* contend() {
            const first = yield* input.first.pipe(Effect.forkScoped);
            const statement = `%${input.blockedStatement}%`;
            const firstPid = yield* waitingBackend(sql`query ilike ${statement}`);
            const second = yield* input.second.pipe(Effect.forkScoped);
            yield* waitingBackend(
              sql`${firstPid} = any(pg_catalog.pg_blocking_pids(pid))
                    and query ilike '%"tenants"%for no key update%'`,
            );
            yield* Deferred.succeed(release, true);
            yield* Fiber.join(holder);
            return { first: yield* Fiber.join(first), second: yield* Fiber.join(second) };
          }).pipe(Effect.ensuring(Deferred.succeed(release, true)));
        });

      // 1. The import is first: it accepts, and the backdated end waits for its commit.
      const original = yield* proposal('importFirst');
      const originalKey = yield* nextId;
      const importFirst = yield* ordered({
        blockedStatement: 'insert into "inventory"."source_assertions"',
        blockedTable: 'inventory.source_assertions',
        first: importItems([original], { key: originalKey }),
        second: endCorrelation('ITEM', 'importFirst', beforeObservation),
      });
      expect(importFirst.first.items).toMatchObject([{ status: 'ACCEPTED' }]);
      expect(importFirst.second.correlation.lifecycle).toBe('ENDED');
      const afterOriginal = yield* observe();
      // The admitted original keeps its meaning: neither replay evaluates the ended correlation.
      expect(yield* importItems([original], { key: originalKey })).toEqual(importFirst.first);
      expect((yield* observe()).ledger).toEqual(afterOriginal.ledger);
      expect((yield* importItems([original])).items).toMatchObject([
        { duplicateOfAssertionId: original.assertionId, status: 'DUPLICATE' },
      ]);
      expect((yield* observe()).assertions).toEqual(afterOriginal.assertions);
      // A new observation under the ended correlation is refused.
      expect((yield* importItems([yield* proposal('importFirst')])).items).toMatchObject([
        { reason: 'CORRELATION_NOT_FOUND', status: 'REJECTED' },
      ]);

      // 2. The end is first: the import waits, then reads the committed end.
      const endedBeforeImport = yield* proposal('endFirst');
      const endFirst = yield* ordered({
        blockedStatement: 'update "inventory"."external_stock_correlations"',
        blockedTable: 'inventory.external_stock_correlations',
        first: endCorrelation('ITEM', 'endFirst', beforeObservation),
        second: importItems([endedBeforeImport]),
      });
      expect(endFirst.second.items).toMatchObject([{ reason: 'CORRELATION_NOT_FOUND', status: 'REJECTED' }]);

      // 3. A correction is first: the waiting import resolves the replacement Location.
      const correctedBeforeImport = yield* proposal('correctionFirst');
      const correctionFirst = yield* ordered({
        blockedStatement: 'update "inventory"."external_stock_correlations"',
        blockedTable: 'inventory.external_stock_correlations',
        first: retargetLocation('correctionFirst', beforeObservation),
        second: importItems([correctedBeforeImport]),
      });
      expect(correctionFirst.second.items).toMatchObject([{ reason: 'POSITION_SCOPE_MISMATCH', status: 'REJECTED' }]);

      // 4. As-of meaning: a correction after the observation does not rewrite it, only later observations.
      const preparedBeforeCorrection = yield* proposal('laterCorrection');
      yield* retargetLocation('laterCorrection', afterObservation);
      const observedAfterCorrection = yield* proposal('laterCorrection', { businessObservedAt: laterObservedAt });
      // One admitted batch reports each item on its own.
      expect((yield* importItems([preparedBeforeCorrection, observedAfterCorrection])).items).toMatchObject([
        { status: 'ACCEPTED' },
        { reason: 'POSITION_SCOPE_MISMATCH', status: 'REJECTED' },
      ]);

      // 5. Unit and Location of the Position are checked at the effect.
      expect((yield* importItems([yield* proposal('current', { unitId: yield* nextId })])).items).toMatchObject([
        { reason: 'POSITION_SCOPE_MISMATCH', status: 'REJECTED' },
      ]);
      expect((yield* importItems([yield* proposal('otherLocation')])).items).toMatchObject([
        { reason: 'POSITION_SCOPE_MISMATCH', status: 'REJECTED' },
      ]);

      // 6. The public route cannot replace the selected backend; the original authority stays current.
      const preparedBeforeSelection = yield* proposal('current');
      const sameKind = yield* selectBackend({ ...selection, backendId: 'erp-replacement' }).pipe(Effect.flip);
      expect(Schema.is(SelectInventoryBackendActionIneligibleProblemSchema)(sameKind)).toBe(true);
      const otherKind = yield* selectBackend({
        backend: 'ontos_wms',
        backendId: 'wms-replacement',
        exactReservationCapability: 'SUPPORTED',
        stockCorrectionCapability: 'SUPPORTED',
      });
      expect(otherKind.outcome).toBe('BACKEND_CONFIGURATION_CONFLICT');
      expect(otherKind.configuration.selection).toEqual(selection);
      expect((yield* importItems([preparedBeforeSelection])).items).toMatchObject([{ status: 'ACCEPTED' }]);
      // A stated zero is a quantity of its own.
      expect((yield* importItems([yield* proposal('current', { amount: '0' })])).items).toMatchObject([
        { postEffectOnHand: { amount: '0' }, status: 'ACCEPTED' },
      ]);

      // 7. A reply lost after commit is recovered with the original key, also after a later end.
      const lost = yield* proposal('lostReply');
      const lostKey = yield* nextId;
      fixture.faultNextTransaction('lost-ack');
      expect(yield* importItems([lost], { key: lostKey }).pipe(Effect.flip)).toMatchObject({ status: 503 });
      const committed = yield* observe();
      expect(committed.assertions.filter(({ assertionId }) => assertionId === lost.assertionId)).toHaveLength(1);
      yield* endCorrelation('ITEM', 'lostReply', beforeObservation);
      expect((yield* importItems([lost], { key: lostKey })).items).toMatchObject([{ status: 'ACCEPTED' }]);
      expect((yield* observe()).ledger).toEqual(committed.ledger);

      // 8. A selected company is no authority here: the Action is Tenant-wide, so Core drops it and imports.
      const withCompany = yield* importItems([yield* proposal('current')], {
        actor: { ...fixture.manager, legalEntityId: fixture.legalEntityId },
      });
      expect(withCompany.items).toMatchObject([{ status: 'ACCEPTED' }]);

      // Wrong Tenant and unknown target Position add nothing.
      const beforeRefusals = yield* observe();
      const probe = yield* proposal('current');
      const foreignTenant = yield* nextId;
      const foreignProbe = yield* Schema.decodeUnknownEffect(InventorySourceAssertionProposalSchema)({
        ...probe,
        itemExternalKey: { ...probe.itemExternalKey, tenantId: foreignTenant },
        locationExternalKey: { ...probe.locationExternalKey, tenantId: foreignTenant },
        positionRef: { ...positionRef, tenantId: foreignTenant },
        quantity: { ...probe.quantity, unitRef: { ...probe.quantity.unitRef, tenantId: foreignTenant } },
      });
      const wrongTenant = yield* importItems([foreignProbe]).pipe(Effect.flip);
      expect(wrongTenant).toMatchObject({ status: 403 });
      const unknownPosition = yield* importItems([
        { ...probe, positionRef: { ...positionRef, resourceId: yield* nextId } },
      ]).pipe(Effect.flip);
      expect(unknownPosition).toMatchObject({ status: 503 });
      expect(yield* observe()).toEqual(beforeRefusals);

      // 9. A disabled Principal gets no new effect and no replay.
      const setPrincipalStatus = (status: 'active' | 'disabled') =>
        admin.execute(
          sql`update core.principals set status = ${status} where principal_id = ${fixture.manager.principalId}`,
        );
      yield* setPrincipalStatus('disabled');
      const revoked = yield* importItems([probe]).pipe(Effect.flip);
      expect(revoked).toMatchObject({ status: 403 });
      const revokedReplay = yield* importItems([original], { key: originalKey }).pipe(Effect.flip);
      expect(revokedReplay).toMatchObject({ status: 403 });
      yield* setPrincipalStatus('active');

      // 10. A revoked grant stops the same Principal: no new effect and no saved reply of its own original.
      expect((yield* importItems([original], { key: originalKey })).items).toMatchObject([{ status: 'ACCEPTED' }]);
      yield* admin.execute(
        sql`update core.access_assignments set status = 'revoked' where principal_id = ${fixture.manager.principalId}`,
      );
      expect(yield* importItems([probe]).pipe(Effect.flip)).toMatchObject({ status: 403 });
      // The replay learns only that the original committed; the saved reply is not returned.
      const replayAfterRevocation = yield* importItems([original], { key: originalKey }).pipe(Effect.flip);
      expect(replayAfterRevocation).toMatchObject({ code: 'action_already_committed', status: 409 });
      expect(replayAfterRevocation).not.toHaveProperty('items');
      const final = yield* observe();
      expect(final).toEqual(beforeRefusals);
      // Imports are source evidence: the never-measured Position stays UNKNOWN, not zero.
      assert(Option.isSome(final.position));
      expect(Schema.is(Schema.TaggedStruct('UNKNOWN', {}))(final.position.value.onHand)).toBe(true);
    }).pipe(Effect.provide(NodeCrypto.layer), Effect.provide(NodeServices.layer)),
);
