import { guestProductClassificationOperation } from '@app/catalog-selection-contracts/guest-product-classification';
import {
  ReadEvidencePersistenceError,
  ReadPermissionDenied,
  TrustedPrincipalContextSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { BoundAccessGate } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeScriptedBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { DateTime, Deferred, Effect, Fiber, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { sealSelectedWorkloadDecision } from '../../../../packages/core-runtime/src/access/enforcement/workload-admission.ts';
import {
  coreRelations,
  dataAccessEvents,
  legalEntities,
  principalAuthBindings,
  principals,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import { allowTenantPermissions } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { openModuleEntrypointGateway } from '../../../../packages/core-runtime/tests/support/open-module-entrypoint-gateway.ts';
import { grantSharedRuntimeRole, legacySharedEntries } from '../../../../scripts/postgres/runtime-role-bootstrap.mts';
import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { catalogSearchCurrentnessRead } from '../../src/api/catalog-search-currentness.read.ts';
import { discoveryClassificationsRead } from '../../src/api/discovery-classifications.read.ts';
import { guestProductClassificationRead } from '../../src/api/guest-product-classification.read.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { deriveActualCatalogCompositionSnapshot } from '../support/actual-catalog-composition.fixture.ts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const uuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const assortment = 'assortment';
const storefrontAppId = 'catalog-recovery-storefront';
const jobKey = 'commerce.search.run-search-projection-work';
const observeFence = 'OBSERVE_FENCE';
const unavailable = 'UNAVAILABLE';
const authMethod = 'api_key';
const namespace = STAFF_AUTHENTICATION_NAMESPACE_ID;
const inOrder = { concurrency: 1, discard: true } as const;

const buildAuthRef = (correlation: string) => `job:catalog-build:run:${correlation}`;
const clientAuthRef = (correlation: string) => `better-auth-api-key:${correlation}`;

it.live(
  'rolls back Catalog statement failures before committing the governed allowed-read evidence',
  () =>
    Effect.gen(function* governedRecovery() {
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        mode: 'empty',
        purpose: 'implementation-1692-catalog-product-inventory',
      });
      yield* isolated.migrateCoreSchema();
      const admin = yield* makeTestPgClient(isolated.connections.admin.connectionString);
      const migrationStatements = readMigrationFiles({
        migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname,
      })
        .flatMap(({ sql }) => sql)
        .filter((statement) => statement.trim().length > 0);
      yield* admin.withTransaction(
        Effect.forEach(migrationStatements, (statement) => admin.unsafe(statement), inOrder),
      );
      yield* Effect.forEach(legacySharedEntries, (entry) => grantSharedRuntimeRole(admin, entry), inOrder);
      const snapshot = yield* deriveActualCatalogCompositionSnapshot(new URL('../../../../', import.meta.url).pathname);
      const catalog = snapshot.composition.modules.find(
        ({ deployment }) => deployment.appId === ultramodernDeliveryUnit.appId,
      );
      const expectedDeployment = yield* catalog === undefined
        ? Effect.die('Expected the published Catalog deployment')
        : Effect.succeed(catalog.deployment);
      yield* isolated.publishInitialComposition(snapshot);
      const runtimeClient = yield* makeTestPgClient(isolated.connections.runtime.connectionString);
      const executor = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const adminDb = yield* makeTestDatabaseFromClient(admin, coreRelations);
      const [tenantId, legalEntityId, systemId, clientId, authBindingId, admissionInvocationId, runReference] =
        yield* Effect.all([uuid, uuid, uuid, uuid, uuid, uuid, uuid]);
      const { revision } = snapshot.composition;
      yield* adminDb.transaction(
        Effect.fn('CatalogReadRecovery.seed')(function* seed(tx) {
          yield* tx.insert(tenants).values({
            defaultLocale: 'cs',
            name: 'Catalog recovery',
            slug: `catalog-recovery-${tenantId}`,
            status: 'active',
            tenantId,
          });
          yield* tx.insert(legalEntities).values({
            legalEntityId,
            legalName: 'Catalog recovery seller',
            registrationCountry: 'CZ',
            registrationNumber: legalEntityId,
            status: 'active',
            tenantId,
          });
          yield* tx.insert(principals).values([
            {
              displayName: 'Catalog build principal',
              kind: 'system',
              principalId: systemId,
              status: 'active',
              systemWorkloadKey: 'commerce.catalog.fixture-build-job',
              tenantId,
            },
            {
              displayName: 'Catalog storefront principal',
              kind: 'integration',
              principalId: clientId,
              status: 'active',
              tenantId,
            },
          ]);
          yield* tx.insert(principalAuthBindings).values({
            authenticationNamespaceId: namespace,
            principalAuthBindingId: authBindingId,
            principalId: clientId,
            provider: 'better_auth',
            providerSubjectId: clientId,
            status: 'active',
            subjectType: authMethod,
            tenantId,
          });
        }),
      );
      yield* admin.unsafe(
        'insert into catalog.product_category_hierarchy_revisions (tenant_id, hierarchy_revision, assignment_revision) values ($1, 2, 1)',
        [tenantId],
      );

      const buildDescriptor = discoveryClassificationsRead.descriptor;
      const buildWorkload = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
        admissionInvocationId,
        bindingIncarnation: legalEntityId,
        declarationKey: 'commerce.catalog.discovery-classifications.read',
        entrypointKey: buildDescriptor.entrypoint.entrypointKey,
        jobKey,
        legalEntityId,
        legalEntityScope: 'required',
        originalOwnerBindingIncarnation: admissionInvocationId,
        originalPrincipalId: systemId,
        originalWorkloadBindingIncarnation: runReference,
        originalWorkloadKey: 'commerce.search.discovery-projection',
        runReference,
        schemaVersion: buildDescriptor.schemaVersion,
        sourceAppId: assortment,
        sourceBuildMarker: 'fixture-build',
        sourceMode: 'worker',
        workerKey: jobKey,
        workloadKey: 'commerce.assortment.discovery-build-facts',
      });
      const buildPrincipal = (correlation: string) =>
        trustVerifiedGatewayPrincipalContext(
          {
            authContextRef: buildAuthRef(correlation),
            authMethod: 'system',
            legalEntityId,
            principalId: systemId,
            tenantId,
          },
          revision,
          undefined,
          undefined,
          buildWorkload,
        );
      const clientPrincipal = (appId: string, correlation: string, seller: boolean) => {
        const identity = {
          authBindingId,
          authContextRef: clientAuthRef(correlation),
          authenticationNamespaceId: namespace,
          authMethod,
          principalId: clientId,
          tenantId,
        };
        const caller = seller ? { ...identity, legalEntityId, trustedStorefrontId: storefrontAppId } : identity;
        return trustVerifiedGatewayPrincipalContext(
          Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(caller),
          revision,
          undefined,
          { appId, buildMarker: 'fixture-build', principalId: clientId },
        );
      };
      // The live gate seals the enrolled `commerce.storefront-client` branch on the storefront client's allowed
      // decisions; the scripted gate does the same for this client and for nobody else.
      const scriptedGate = makeScriptedBoundAccessGate('allowed').bound;
      const storefrontClientGate: BoundAccessGate = {
        ...scriptedGate,
        decide: (input, transaction, operationAt) =>
          scriptedGate
            .decide(input, transaction, operationAt)
            .pipe(
              Effect.map((answer) =>
                input.scope.principalId === clientId
                  ? sealSelectedWorkloadDecision(answer, { carrier: input.carrier, scope: input.scope }, [
                      'commerce.storefront-client',
                    ])
                  : answer,
              ),
            ),
      };
      const runtime = makeReadRuntime(
        { executor },
        openModuleEntrypointGateway,
        testOperationalScopeResolver,
        allowTenantPermissions,
        {
          accessDecision: storefrontClientGate,
          applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
          databaseIdentities: defineDatabaseIdentityEnrollment([]),
          expectedDeployment,
          ownerAuthorizationOverlay: { authorize: () => Effect.succeed('allowed') },
          ownerRegistration: catalogRegistration,
        },
      );
      const buildRead = (correlationId: string) =>
        runtime.runRead({
          input: { _tag: observeFence },
          principal: buildPrincipal(correlationId),
          registration: discoveryClassificationsRead,
          transport: { correlationId },
        });
      const [retiredProduct, unchangedProduct, categorizedProduct, parentCategory, childCategory] = yield* Effect.all([
        uuid,
        uuid,
        uuid,
        uuid,
        uuid,
      ]);
      yield* admin.unsafe(
        `insert into catalog.products
          (tenant_id, product_id, name, lifecycle_state, created_by_action_invocation_id, created_by_principal_id)
         values ($1, $2, 'Will retire', 'ACTIVE', gen_random_uuid(), $4),
                ($1, $3, 'Unchanged', 'ACTIVE', gen_random_uuid(), $4),
                ($1, $5, 'Under a category', 'ACTIVE', gen_random_uuid(), $4)`,
        [tenantId, retiredProduct, unchangedProduct, clientId, categorizedProduct],
      );
      // A Category subtree: the Product is assigned to the child, so a change of the parent reaches it too.
      yield* admin.unsafe(
        `insert into catalog.product_categories
          (tenant_id, category_id, parent_category_id, name, created_by_action_invocation_id, created_by_principal_id)
         values ($1, $2, null, 'Parent', gen_random_uuid(), $4), ($1, $3, $2, 'Child', gen_random_uuid(), $4)`,
        [tenantId, parentCategory, childCategory, clientId],
      );
      yield* admin.unsafe(
        `insert into catalog.product_category_assignments
          (tenant_id, product_id, category_id, assigned_by_action_invocation_id, assigned_by_principal_id)
         values ($1, $2, $3, gen_random_uuid(), $4)`,
        [tenantId, categorizedProduct, childCategory, clientId],
      );
      const [seededBasis] = yield* admin.unsafe<{
        incarnation: string;
        inventoryEpoch: string;
        sourceEpoch: string;
      }>(
        `select source.incarnation::text as incarnation,
                coalesce(inventory.epoch, 0)::text as "inventoryEpoch",
                source.epoch::text as "sourceEpoch"
         from catalog.search_source_epochs source
         left join catalog.product_inventory_epochs inventory using (tenant_id)
         where source.tenant_id = $1`,
        [tenantId],
      );
      expect(seededBasis).toBeDefined();
      const expectedBasis = { ...seededBasis, locale: 'cs', schemaVersion: '1', tenantId };
      const guestFenceInput = () =>
        Schema.encodeSync(guestProductClassificationOperation.request)(
          Schema.decodeUnknownSync(guestProductClassificationOperation.request)({
            channel: 'B2C',
            request: {
              expectedBasis,
              operation: observeFence,
              productIds: [retiredProduct, unchangedProduct, categorizedProduct],
            },
            storefrontAppId,
          }),
        );
      const guestRead = (correlationId: string, appId = assortment) =>
        runtime.runRead({
          input: guestFenceInput(),
          principal: clientPrincipal(appId, correlationId, true),
          registration: guestProductClassificationRead,
          transport: { correlationId },
        });
      const currentnessRead = (correlationId: string) =>
        runtime.runRead({
          input: { expectedBasis },
          principal: clientPrincipal('commerce-search', correlationId, false),
          registration: catalogSearchCurrentnessRead,
          transport: { correlationId },
        });
      const assertEvidence = (authContextRef: string, policy: string) =>
        Effect.gen(function* committedEvidence() {
          // Core stores the auth context reference, not transport correlation. The fixture carries the same unique token in both.
          const rows = yield* adminDb.transaction((tx) =>
            tx
              .select({ outcome: dataAccessEvents.outcome, resultCount: dataAccessEvents.resultCount })
              .from(dataAccessEvents)
              .where(
                and(
                  eq(dataAccessEvents.tenantId, tenantId),
                  eq(dataAccessEvents.authContextRef, authContextRef),
                  eq(dataAccessEvents.evidencePolicyKey, policy),
                ),
              ),
          );
          expect(rows).toEqual([{ outcome: 'allowed', resultCount: 0 }]);
        });
      const basis = 'assignments:1;hierarchy:2';
      const healthyBuild = yield* buildRead(yield* uuid);
      const healthyGuest = yield* guestRead(yield* uuid);
      const healthyCurrentness = yield* currentnessRead(yield* uuid);
      expect({ healthyBuild }).toEqual({ healthyBuild: { _tag: 'FENCE_OBSERVED', classificationBasis: basis } });
      expect(healthyGuest).toEqual({
        classificationBasis: basis,
        operation: observeFence,
        searchBasis: 'CURRENT',
        status: 'OBSERVED',
      });
      expect({ healthyCurrentness }).toEqual({ healthyCurrentness: { _tag: 'CURRENT' } });
      yield* admin.unsafe(
        `update catalog.products set lifecycle_state = 'RETIRED', retired_reason = 'Regression fixture',
         retired_effective_at = clock_timestamp() - interval '1 second' where tenant_id = $1 and product_id = $2`,
        [tenantId, retiredProduct],
      );
      const retiredAt = yield* DateTime.now;
      const stale = yield* guestRead(yield* uuid);
      expect(stale).toMatchObject({ catchUp: { productIds: [retiredProduct] }, searchBasis: 'STALE' });
      // The unapplied change is dated by its own source transaction, which ran just before this read.
      const oldestImpactAt = 'catchUp' in stale ? stale.catchUp?.oldestImpactAt : undefined;
      expect(
        oldestImpactAt !== undefined &&
          Math.abs(DateTime.toEpochMillis(oldestImpactAt) - DateTime.toEpochMillis(retiredAt)) < 60_000,
      ).toBe(true);

      // A Catalog writer holds the fence row of an uncommitted classification change. The live Guest fence takes
      // no row lock, so it completes beside it and sees the last committed fence; the next read after the commit
      // sees the new one.
      const writerStarted = yield* Deferred.make<boolean>();
      const writerRelease = yield* Deferred.make<boolean>();
      const writer = yield* admin
        .withTransaction(
          Effect.gen(function* holdFence() {
            yield* admin.unsafe(
              'update catalog.product_category_hierarchy_revisions set assignment_revision = 2 where tenant_id = $1',
              [tenantId],
            );
            yield* Deferred.succeed(writerStarted, true);
            yield* Deferred.await(writerRelease);
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(writerStarted);
      // A locking read would wait for the writer, which is released only after this read: the test cannot pass.
      const besideWriter = yield* guestRead(yield* uuid);
      expect(besideWriter).toMatchObject({ classificationBasis: basis, status: 'OBSERVED' });
      yield* Deferred.succeed(writerRelease, true);
      yield* Fiber.join(writer);
      const afterCommit = yield* guestRead(yield* uuid);
      // The moved classification counters name no Product of their own: the suffix still catches up.
      expect(afterCommit).toMatchObject({
        catchUp: { productIds: [retiredProduct] },
        classificationBasis: 'assignments:2;hierarchy:2',
        status: 'OBSERVED',
      });
      // A shared Category rename names the Category: the Products anywhere under it are dropped, the others are not.
      yield* admin.unsafe(
        `update catalog.product_categories set name = 'Renamed parent', current_revision = current_revision + 1
         where tenant_id = $1 and category_id = $2`,
        [tenantId, parentCategory],
      );
      const [sharedImpact] = yield* admin.unsafe<{ sharedId: string; sharedKind: string }>(
        `select shared_kind as "sharedKind", shared_id::text as "sharedId" from catalog.search_source_impacts
         where tenant_id = $1 and family = 'CATEGORY_HIERARCHY' and shared_id is not null order by impact_seq desc limit 1`,
        [tenantId],
      );
      expect(sharedImpact).toEqual({ sharedId: parentCategory, sharedKind: 'CATEGORY' });
      const afterRename = yield* guestRead(yield* uuid);
      expect(afterRename).toMatchObject({ searchBasis: 'STALE', status: 'OBSERVED' });
      const renamedCatchUp = 'catchUp' in afterRename ? afterRename.catchUp?.productIds : undefined;
      expect([...(renamedCatchUp ?? [])].toSorted()).toEqual([categorizedProduct, retiredProduct].toSorted());

      // Rename only in this isolated fixture. The actual SELECT now fails with undefined_table,
      // aborting the owner transaction while leaving a separate evidence transaction healthy.
      yield* admin.unsafe('alter table catalog.product_category_hierarchy_revisions rename to recovery_hidden_fence');
      const [buildFailure, guestFailure, currentnessFailure] = yield* Effect.all([uuid, uuid, uuid]);
      const failedBuild = yield* buildRead(buildFailure);
      const failedGuest = yield* guestRead(guestFailure);
      expect({ failedBuild }).toEqual({ failedBuild: { _tag: unavailable } });
      expect(failedGuest).toEqual({ operation: observeFence, status: unavailable });
      yield* assertEvidence(buildAuthRef(buildFailure), buildDescriptor.evidencePolicy.policyKey);
      yield* assertEvidence(
        clientAuthRef(guestFailure),
        guestProductClassificationRead.descriptor.evidencePolicy.policyKey,
      );
      const denied = yield* guestRead(yield* uuid, 'commerce-search').pipe(Effect.flip);
      expect(denied).toBeInstanceOf(ReadPermissionDenied);

      yield* admin.unsafe('alter table catalog.product_inventory_epochs rename to recovery_hidden_inventory');
      const failedCurrentness = yield* currentnessRead(currentnessFailure);
      expect({ failedCurrentness }).toEqual({ failedCurrentness: { _tag: unavailable } });
      yield* assertEvidence(
        clientAuthRef(currentnessFailure),
        catalogSearchCurrentnessRead.descriptor.evidencePolicy.policyKey,
      );
      yield* admin.unsafe('alter table core.data_access_events rename to recovery_hidden_evidence');
      const evidenceFailure = yield* currentnessRead(yield* uuid).pipe(Effect.flip);
      expect(evidenceFailure).toBeInstanceOf(ReadEvidencePersistenceError);
    }).pipe(Effect.scoped, Effect.provide(services)),
  120_000,
);
