import { OutboxWake, OutboxWorkerTenantScope, OutboxWorkerTenantScopeError } from '@app/core-runtime/outbox/worker';
import { trustResolvedSystemPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { FetchHttpClient } from 'effect/http';
import { SymmyJobNotification } from '../../src/services/symmy-job-notification.service.ts';
import { SymmyJobNotificationStore } from '../../src/services/symmy-job-notification-store.ts';
import {
  makeSymmyJobWorker,
  SymmyEffectAdapters,
  SymmyWorkerIdentity,
  SymmyJobExecutionPersistence,
} from '../../src/services/symmy-job-worker.service.ts';
import {
  TrustedPrincipalContextSchema,
  ScopedRoutineInvocationError,
  defineAction,
  defineTenantModuleEntrypoint,
  findPostgresFailure,
  loadDatabaseConnectionPair,
  runAction,
} from '@app/core-runtime';
import type { ActionHandlerContext, OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { OrganizationBusinessSourceStatement } from '@app/party-registry/apis/organization-record-facts';
import {
  SymmyPartyCommerceIntentSchema,
  SymmyPartyCommerceOwnerReceiptSchema,
} from '../../shared/domain/symmy-party-commerce-intents.ts';
import { ProvisionSourceStockItemPayloadSchema } from '@app/inventory/source-provisioning';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Exit, Layer, Option, Redacted, Result, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import type { SymmyPinnedEffect } from '../../shared/domain/symmy-job-execution.ts';
import {
  SymmyExecutionEffectStateSchema,
  SymmyFixtureExecutionPlanSchema,
  SymmyOwnerCallSchema,
  SymmyPinnedEffectSchema,
  SymmyPinnedJobPlanSchema,
} from '../../shared/domain/symmy-job-execution.ts';
import { SymmyStockPositionFactsSchema, SymmyStockRowsSchema } from '../../shared/domain/symmy-stock-batch.ts';
import { AdmitSymmySyncPayloadSchema, AdmitSymmySyncResultSchema } from '../../shared/actions/admit-symmy-sync.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRoutes,
  symmyRouteRetentionPolicies,
  symmySyncAdmissionAttempts,
  symmySyncAdmissions,
} from '../../src/db/schema.ts';
import { symmyImportsServices } from '../../src/api/symmy-imports.read.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { SymmyJobStoreError, symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import {
  readSymmyRetentionPolicies,
  writeSymmyRetentionPolicy,
} from '../../src/persistence/symmy-route-settings-store.ts';
import { SymmyJobRetentionPolicySchema } from '../../shared/domain/symmy-job-retention.ts';
import { makeTestOperationOwner } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { buildSymmyStockPlan, stockOperation } from '../../src/persistence/symmy-stock-plan.ts';
import { encodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import { SymmyCatalogPricingInventoryReceiptSchema } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import { AdmitSymmyJobPayloadSchema, AdmitSymmyJobResultSchema } from '../../shared/domain/symmy-job-admission.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
const makeScope = (tenantId: string, principalId: string, legalEntityId?: string): OperationalScope => {
  const identity = {
    authBindingId: crypto.randomUUID(),
    authContextRef: 'better-auth-api-key:internal-ledger-fixture',
    authMethod: 'api_key',
    principalId,
    tenantId,
  };
  return {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(
      legalEntityId === undefined ? identity : { ...identity, legalEntityId },
    ),
    audience: 'symmy-integration',
    correlationId: 'durable-execution-ledger-fixture',
  };
};
const inventoryRefFor = (tenantId: string) => (kind: string) => ({
  moduleId: 'commerce.inventory',
  resourceId: crypto.randomUUID(),
  resourceType: `commerce.inventory.${kind}`,
  tenantId,
});
const sha256Digest = (value: string) =>
  Effect.promise(async () =>
    Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))).toString('hex'),
  );

/** The pinned effect with another command and, when given, the target it was resolved onto. */
const pinnedWith = (effect: SymmyPinnedEffect, intent: Schema.Json, originalTarget: Schema.Json | null) => {
  const encoded = Schema.encodeSync(SymmyPinnedEffectSchema)(effect);
  const ref = originalTarget === null ? encoded.ref : { ...encoded.ref, originalTarget };
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({ ...encoded, intent, ref });
};

type DatabaseClient = Effect.Success<ReturnType<typeof openDatabase>>;
type ExecutionStore = ReturnType<typeof symmyJobExecutionStore>;
type AdmissionStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

const retiredReceiptProbeKey = 'integration.symmy.stock-receipt.probe';
const domainEvents = {};
const retiredReceiptProbe = defineAction(
  {
    accessDeclaration: {
      key: retiredReceiptProbeKey,
      kind: 'action',
      modes: ['run'],
      placement: { group: 'native-fixture', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${retiredReceiptProbeKey}.access.v1` },
    actionKey: retiredReceiptProbeKey,
    auditProfile: 'standard',
    domainErrorSchema: SymmyJobStoreError,
    domainEvents,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: retiredReceiptProbeKey,
      moduleKey: 'integration.symmy',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'integration.symmy',
    payloadSchema: AdmitSymmySyncPayloadSchema,
    policies: [],
    resultSchema: AdmitSymmySyncResultSchema,
    schemaVersion: '1',
  },
  (
    payload: typeof AdmitSymmySyncPayloadSchema.Type,
    context: ActionHandlerContext<typeof domainEvents, AdmissionStore>,
  ) => context.services.admitSync(payload, context.actionInvocationId),
  symmyJobStoreFactory,
);

const gtinAdmissionProbeKey = 'integration.symmy.gtin-resolution.admission-probe';
const gtinAdmissionProbePayload = Schema.Struct({
  fixtureId: Schema.requiredKey(AdmitSymmyJobPayloadSchema.fields.fixtureId),
  idempotencyKey: AdmitSymmyJobPayloadSchema.fields.idempotencyKey,
  routeKey: Schema.Literal('productsBatch'),
});
const gtinAdmissionProbe = defineAction(
  {
    accessDeclaration: {
      key: gtinAdmissionProbeKey,
      kind: 'action',
      modes: ['run'],
      placement: { group: 'native-fixture', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${gtinAdmissionProbeKey}.access.v1` },
    actionKey: gtinAdmissionProbeKey,
    auditProfile: 'standard',
    domainErrorSchema: SymmyJobStoreError,
    domainEvents,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: gtinAdmissionProbeKey,
      moduleKey: 'integration.symmy',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'integration.symmy',
    payloadSchema: gtinAdmissionProbePayload,
    policies: [],
    resultSchema: AdmitSymmyJobResultSchema,
    schemaVersion: '1',
  },
  (
    payload: typeof gtinAdmissionProbePayload.Type,
    context: ActionHandlerContext<typeof domainEvents, AdmissionStore>,
  ) =>
    context.services
      .admit(payload, context.actionInvocationId)
      .pipe(
        Effect.flatMap(({ jobId, phase }) =>
          Schema.decodeUnknownEffect(AdmitSymmyJobResultSchema)({ jobId, phase }).pipe(
            Effect.mapError((cause) =>
              Object.defineProperty(new SymmyJobStoreError({ code: 'unavailable' }), 'cause', { value: cause }),
            ),
          ),
        ),
      ),
  symmyJobStoreFactory,
);
const gtinCatalogOperation = (key: string, version = '1') => ({
  entrypointKey: `commerce.catalog.${key}`,
  moduleId: 'commerce.catalog',
  schemaVersion: version,
});

const encodeGtinSqlJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const recordGtinResolutionSql = (input: {
  readonly database: DatabaseClient;
  readonly effectId: string;
  readonly jobId: string;
  readonly resolutionJson: string;
  readonly scope: OperationalScope;
  readonly token: string;
  readonly version: number | null;
}) =>
  Effect.gen(function* nativeSqlGuard() {
    const rows = yield* input.database.transaction((transaction) =>
      Effect.gen(function* scopedSqlGuard() {
        yield* installOperationalScope(transaction, input.scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
        return yield* transaction.execute(
          sql`select * from symmy_integration.record_symmy_resolved_effect(
      ${input.scope.tenantId}::uuid, ${input.jobId}::uuid, ${input.effectId}::uuid, ${input.token}::uuid,
      ${input.version}::integer, ${input.resolutionJson}::jsonb)`,
          'objects',
        );
      }),
    );
    const [result] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ applied: Schema.Boolean })]))(
      rows,
    );
    return result.applied;
  });

const withScopedStores = <A, E>(
  database: DatabaseClient,
  caller: OperationalScope,
  run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>,
) =>
  database.transaction((transaction) =>
    Effect.gen(function* transactionStores() {
      const executor = yield* installOperationalScope(transaction, caller, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const admission = yield* symmyJobStoreFactory(executor, caller);
      return yield* run(admission, symmyJobExecutionStore(executor));
    }),
  );

it.layer(Layer.merge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  suite.effect('persists only the exact admitted GTIN on its declared settled Product and Variant receipts', () =>
    Effect.gen(function* nativeGtinResolution() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const owner = makeTestOperationOwner({ actions: [gtinAdmissionProbe], moduleId: 'integration.symmy' });
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [gtinAdmissionProbeKey],
          adminConnectionString: Redacted.make(connections.admin.connectionString),
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authenticationSubjectTypes: ['user', 'api_key'],
          compositionRevision: 'c'.repeat(64),
          managerAuthenticationMethod: 'api_key',
          moduleKeys: ['integration.symmy'],
          ownerRegistration: owner.ownerRegistration,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        }),
        (value) => value.close().pipe(Effect.orDie),
      );
      const { tenantId } = fixture;
      yield* admin.execute(
        sql`select trust.register_source_execution_gated_action(${gtinAdmissionProbeKey},'integration.symmy')`,
        'objects',
      );
      const scope: OperationalScope = {
        ...fixture.manager,
        audience: 'symmy-integration',
        correlationId: 'native-gtin-resolution',
      };
      const authContextRef = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(scope.authContextRef);
      const routeId = crypto.randomUUID();
      const lifecyclePolicy = { policyId: 'native-gtin-resolution-retention', revision: 'v1' };
      const retentionPolicy = yield* Schema.decodeUnknownEffect(SymmyJobRetentionPolicySchema)({
        ...lifecyclePolicy,
        governanceLegalEntityId: fixture.legalEntityId,
        retentionMs: 86_400_000,
        routeId,
        targetLegalEntityId: null,
        tenantId,
      });
      const runtime = yield* openDatabase(connections.runtime.connectionString);
      const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
        withScopedStores(runtime, scope, run);
      const candidateJson = yield* encodeSymmyGtinCandidate('4006381333931');
      const productRef = {
        moduleId: 'commerce.catalog',
        resourceId: crypto.randomUUID(),
        resourceType: 'commerce.catalog.product',
        tenantId,
      };
      const initialVariantRef = {
        ...productRef,
        resourceId: crypto.randomUUID(),
        resourceType: 'commerce.catalog.variant',
      };
      const furtherVariantRef = { ...initialVariantRef, resourceId: crypto.randomUUID() };
      const facts = {
        attributionEvidenceRef: 'native-gtin-fixture',
        effectiveAt: '2026-01-01T00:00:00.000Z',
        reason: 'Native exact GTIN candidate',
      };
      yield* Effect.addFinalizer(() =>
        admin
          .delete(symmyJobEffects)
          .where(eq(symmyJobEffects.tenantId, tenantId))
          .pipe(
            Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
            Effect.andThen(
              admin.delete(symmyRouteRetentionPolicies).where(eq(symmyRouteRetentionPolicies.tenantId, tenantId)),
            ),
            Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
            Effect.orDie,
          ),
      );
      for (const mode of [
        'initial',
        'additional',
        'undeclared',
        'wrong-operation',
        'wrong-module',
        'wrong-version',
        'wrong-kind',
      ]) {
        const extra = mode === 'additional';
        const selectedVariant = extra ? furtherVariantRef : initialVariantRef;
        const parent = { effectKey: 'product-create', itemKey: 'product-0' };
        const variantParent = { effectKey: 'variant-create', itemKey: 'variant-0' };
        const fixtureId = `native-gtin-${mode}`;
        const dependentIntent = {
          _tag: 'CatalogProductDependentEffect',
          parent,
          request: { _tag: 'ConfirmVariantGtin', payload: { ...facts, candidateJson } },
        };
        if (extra) {
          Object.assign(dependentIntent, { variantParent });
        }
        const childOperation = gtinCatalogOperation('confirm-gtin');
        if (mode === 'wrong-operation') {
          childOperation.entrypointKey = 'commerce.catalog.retire-gtin';
        }
        if (mode === 'wrong-module') {
          childOperation.moduleId = 'commerce.pricing';
        }
        if (mode === 'wrong-version') {
          childOperation.schemaVersion = '2';
        }
        const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
          items: [
            {
              effects: [{ effectKey: parent.effectKey, operation: gtinCatalogOperation('create-product', '2') }],
              itemKey: parent.itemKey,
              source: {
                entityKind: 'PRODUCT',
                issuerId: 'fixture',
                sourceNamespace: 'catalog',
                sourceRecordId: 'product',
              },
            },
            ...(extra
              ? [
                  {
                    effects: [
                      { effectKey: variantParent.effectKey, operation: gtinCatalogOperation('create-variant', '2') },
                    ],
                    itemKey: variantParent.itemKey,
                    source: {
                      entityKind: 'VARIANT',
                      issuerId: 'fixture',
                      sourceNamespace: 'catalog',
                      sourceRecordId: 'variant',
                    },
                  },
                ]
              : []),
            {
              effects: [
                {
                  dependsOn: mode === 'undeclared' ? [] : [parent, ...(extra ? [variantParent] : [])],
                  effectKey: 'variant-gtin',
                  intent: dependentIntent,
                  operation: childOperation,
                },
              ],
              itemKey: 'gtin-0',
              source: {
                entityKind: mode === 'wrong-kind' ? 'PRODUCT' : 'VARIANT',
                issuerId: 'fixture',
                sourceNamespace: 'catalog',
                sourceRecordId: 'gtin',
              },
            },
          ],
        });
        yield* admin
          .insert(symmyJobRoutes)
          .values({
            active: true,
            fixtureIds: [fixtureId],
            fixturePlan,
            lifecyclePolicy,
            mappingVersion: 'gtin-mapping',
            principalId: scope.principalId,
            routeId,
            routeKey: 'productsBatch',
            routeRevision: 'gtin-r1',
            tenantId,
          })
          .onConflictDoUpdate({
            set: { fixtureIds: [fixtureId], fixturePlan },
            target: [symmyJobRoutes.tenantId, symmyJobRoutes.routeId],
          });
        // Demo admission reads tenant route data, not Main's process-local retention configuration.
        // Enroll and read back the exact policy through the same scoped production store before admitting private work.
        yield* runtime.transaction((transaction) =>
          Effect.gen(function* configureRouteRetention() {
            const executor = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
            expect(yield* writeSymmyRetentionPolicy(executor, retentionPolicy)).toBe(true);
            expect(yield* readSymmyRetentionPolicies(executor, { routeId, tenantId })).toEqual([retentionPolicy]);
          }),
        );
        const admitted = yield* Effect.gen(function* admitGtin() {
          return yield* runAction({
            payload: { fixtureId, idempotencyKey: fixtureId, routeKey: 'productsBatch' },
            principal: fixture.manager,
            registration: gtinAdmissionProbe,
            transport: {
              correlationId: crypto.randomUUID(),
              idempotencyKey: fixtureId,
              targetModuleKey: 'integration.symmy',
            },
          }).pipe(Effect.provideContext(yield* Layer.build(fixture.layer)));
        }).pipe(
          Effect.scoped,
          Effect.tapError((error) =>
            Effect.logError('Native GTIN fixture admission failed', {
              mode,
              stage: 'admission',
              storeCode: Schema.is(SymmyJobStoreError)(error) ? error.code : 'other',
            }),
          ),
        );
        const [actualAdmission] = yield* admin.execute<{ action_key: string; actor: string; status: string }>(
          sql`
        select invocation.action_key,invocation.status,invocation.principal_id::text as actor
        from symmy_integration.import_jobs job join core.action_invocations invocation
          on invocation.tenant_id=job.tenant_id and invocation.action_invocation_id=job.admission_invocation_id
        where job.tenant_id=${tenantId} and job.job_id=${admitted.jobId}`,
          'objects',
        );
        expect(actualAdmission).toEqual({
          action_key: gtinAdmissionProbeKey,
          actor: fixture.manager.principalId,
          status: 'succeeded',
        });
        const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
        const parents = job.plan.items
          .flatMap(({ effects }) => effects)
          .filter(({ effectKey }) => effectKey !== 'variant-gtin');
        for (const effect of parents) {
          const token = crypto.randomUUID();
          const claim = yield* scoped((_admission, execution) =>
            execution.claim(job.jobId, effect.ref.effectId, token),
          );
          yield* scoped((_admission, execution) =>
            execution.recordOwnerRequest(job.jobId, effect.ref.effectId, token, claim.version, {
              authContextRef,
              executorPrincipalId: scope.principalId,
              requestHash: 'a'.repeat(64),
            }),
          );
          const receipt = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema)(
            effect.effectKey === 'product-create'
              ? { _tag: 'ProductCreated', actionInvocationId: crypto.randomUUID(), initialVariantRef, productRef }
              : { _tag: 'VariantCreated', productRef, variantRef: furtherVariantRef },
          );
          expect(
            yield* scoped((_admission, execution) =>
              execution.recordOwnerReceipt(job.jobId, effect.ref.effectId, token, claim.version, receipt),
            ),
          ).toBe(true);
          yield* scoped((_admission, execution) =>
            execution.settle(
              job.jobId,
              effect.ref.effectId,
              token,
              claim.version,
              Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
                effectId: effect.ref.effectId,
                owner: 'commerce.catalog',
                status: 'accepted_change',
              }),
            ),
          );
        }
        const gtin = job.plan.items
          .flatMap(({ effects }) => effects)
          .find(({ effectKey }) => effectKey === 'variant-gtin');
        assert.isDefined(gtin);
        const token = crypto.randomUUID();
        const claim = yield* scoped((_admission, execution) => execution.claim(job.jobId, gtin.ref.effectId, token));
        const payload = {
          ...facts,
          code: '4006381333931',
          expectedRevision: 0,
          target: { kind: 'VARIANT', tenantId, variantId: selectedVariant.resourceId },
        };
        const native = { _tag: 'CatalogConfirmGtin', payload, productRef };
        const originalEncoded = yield* Schema.encodeEffect(SymmyPinnedEffectSchema)(gtin);
        const recordNativeSql = (resolutionJson: string, version: number | null) =>
          recordGtinResolutionSql({
            database: runtime,
            effectId: gtin.ref.effectId,
            jobId: job.jobId,
            resolutionJson,
            scope,
            token,
            version,
          });
        if (mode === 'wrong-module') {
          // Admission is governed and committed above. The native target/ref codec rejects this module mismatch;
          // test the independent SQL defense through the real runtime scope, without forging admission state.
          const wrongModuleResolution = {
            ...originalEncoded,
            intent: native,
            ref: { ...originalEncoded.ref, originalTarget: selectedVariant },
          };
          expect(wrongModuleResolution.ref.originalTarget).toEqual(selectedVariant);
          expect(wrongModuleResolution.ref.operation).toEqual({
            ...gtinCatalogOperation('confirm-gtin'),
            moduleId: 'commerce.pricing',
          });
          const error = yield* recordNativeSql(
            yield* encodeGtinSqlJson(yield* Schema.decodeUnknownEffect(Schema.Json)(wrongModuleResolution)),
            claim.version,
          ).pipe(Effect.flip);
          expect(Option.getOrThrow(findPostgresFailure(error))).toMatchObject({ code: '22023' });
          continue;
        }
        const resolved = pinnedWith(gtin, native, selectedVariant);
        const record = (version = claim.version, claimToken = token) =>
          scoped((_admission, execution) =>
            execution.recordResolvedEffect(job.jobId, gtin.ref.effectId, claimToken, version, resolved),
          );
        if (mode === 'undeclared' || mode === 'wrong-operation' || mode === 'wrong-version' || mode === 'wrong-kind') {
          const routineFailure = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ cause: Schema.toType(ScopedRoutineInvocationError) }),
          )(yield* record().pipe(Effect.flip));
          expect(routineFailure.cause).toMatchObject({
            code: 'scoped_routine_invocation_failed',
            ownerModuleKey: 'integration.symmy',
            postgresCode: Option.some('22023'),
            routineKey: 'symmy-job.record-resolved-effect',
          });
        } else {
          expect(yield* record(claim.version + 1)).toBe(false);
          expect(yield* record(claim.version, crypto.randomUUID())).toBe(false);
          const resolvedJson = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPinnedEffectSchema))(resolved);
          expect(yield* recordNativeSql(resolvedJson, null)).toBe(false);
          for (const intent of [
            { ...native, payload: { ...payload, code: '96385074' } },
            { ...native, payload: { ...payload, target: { ...payload.target, tenantId: crypto.randomUUID() } } },
            { ...native, payload: { ...payload, target: { ...payload.target, variantId: crypto.randomUUID() } } },
            { ...native, payload: { ...payload, reason: 'Changed admitted reason' } },
            { ...native, payload: { ...payload, effectiveAt: '2026-02-01T00:00:00.000Z' } },
            { ...native, productRef: { ...productRef, resourceId: crypto.randomUUID() } },
          ]) {
            const tampered = pinnedWith(gtin, intent, selectedVariant);
            const error = yield* scoped((_admission, execution) =>
              execution.recordResolvedEffect(job.jobId, gtin.ref.effectId, token, claim.version, tampered),
            ).pipe(Effect.flip);
            const routineFailure = yield* Schema.decodeUnknownEffect(
              Schema.Struct({ cause: Schema.toType(ScopedRoutineInvocationError) }),
            )(error);
            expect(routineFailure.cause).toMatchObject({
              code: 'scoped_routine_invocation_failed',
              ownerModuleKey: 'integration.symmy',
              postgresCode: Option.some('22023'),
              routineKey: 'symmy-job.record-resolved-effect',
            });
          }
          // Revision 1 is intentionally not a valid native DTO (Literal(0)); exercise the SQL guard
          // using the real runtime connection and Core's verified scope installer, never admin SET context.
          const encoded = yield* Schema.encodeEffect(SymmyPinnedEffectSchema)(resolved);
          const malformedRevision = { ...encoded, intent: { ...native, payload: { ...payload, expectedRevision: 1 } } };
          const revisionError = yield* recordNativeSql(
            yield* encodeGtinSqlJson(yield* Schema.decodeUnknownEffect(Schema.Json)(malformedRevision)),
            claim.version,
          ).pipe(Effect.flip);
          expect(Option.getOrThrow(findPostgresFailure(revisionError))).toMatchObject({ code: '22023' });
          expect(yield* record()).toBe(true);
          expect(yield* record()).toBe(true);
          const [stored] = yield* admin
            .select({ resolved: symmyJobEffects.resolvedEffect })
            .from(symmyJobEffects)
            .where(eq(symmyJobEffects.effectId, gtin.ref.effectId));
          expect(stored?.resolved).toEqual(resolved);
        }
      }
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );
});

const partyNameOperation = (key: string) => ({
  entrypointKey: `party.registry.${key}`,
  moduleId: 'party.registry',
  schemaVersion: '1',
});

const organizationNameReferences = (tenantId: string) => ({
  partyRef: {
    moduleId: 'party.registry',
    resourceId: crypto.randomUUID(),
    resourceType: 'party.registry.party',
    tenantId,
  },
  selector: { assertionId: crypto.randomUUID(), assertionRevision: 'a'.repeat(64) },
});

const organizationNameFixture = (
  mode: string,
  routeId: string,
  { partyRef, selector }: ReturnType<typeof organizationNameReferences>,
) =>
  Effect.gen(function* buildOrganizationNameFixture() {
    const parentOccurrence = crypto.randomUUID();
    const nameOccurrence = mode === 'reused-occurrence' ? parentOccurrence : crypto.randomUUID();
    const parentSource = {
      issuer: 'native-fixture',
      namespace: 'company-records',
      recordType: 'CUSTOMER',
      routeRef: routeId,
    };
    const nameSource = {
      ...parentSource,
      namespace: mode === 'wrong-source' ? 'another-company-source' : parentSource.namespace,
    };
    const parentReference = { effectKey: 'party-source', itemKey: 'customer-0' };
    const assertion = {
      kind: 'CLIENT_SOURCE_ASSERTION',
      observedSubject: 'ORGANIZATION',
      occurrenceId: parentOccurrence,
      recordId: 'company-fixture',
      source: parentSource,
      sourceObservedAt: '2026-01-01T00:00:00.000Z',
      statement: OrganizationBusinessSourceStatement,
      subjectKey: 'company-fixture',
    };
    const payload = {
      businessName: 'Company name fixture',
      provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
      provenanceSource: routeId,
      subjectEvidence: [{ ...assertion, occurrenceId: nameOccurrence, source: nameSource }],
      validFrom: '2026-01-01T00:00:00.000Z',
    };
    const admittedPayload: typeof payload & {
      expectedRevision?: number;
      expectedSourceNameAssertion?: typeof selector;
      firstName?: string;
      partyRef?: typeof partyRef;
    } = { ...payload };
    if (mode === 'preselected-target') {
      admittedPayload.partyRef = partyRef;
    }
    if (mode === 'preselected-revision') {
      admittedPayload.expectedRevision = 7;
    }
    if (mode === 'preselected-selector') {
      admittedPayload.expectedSourceNameAssertion = selector;
    }
    if (mode === 'extra-personal-field') {
      admittedPayload.firstName = 'Not a company-name field';
    }
    const dependent = {
      _tag: mode === 'unknown-pending' ? 'UnknownCompanyUpdate' : 'UpdateOrganizationNameFromParty',
      fromPartyEffect: parentReference,
      payload: admittedPayload,
    };
    const malformedPending = [
      'unknown-pending',
      'preselected-target',
      'preselected-revision',
      'preselected-selector',
      'extra-personal-field',
    ].includes(mode);
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(SymmyPartyCommerceIntentSchema, { onExcessProperty: 'error' })(dependent),
      ),
    ).toBe(malformedPending);
    // Admit the actual owner contract. Invalid pending commands belong to the separate stored-data SQL probe below,
    // not to a fixture-plan decode (which rejects unknown tags and forbidden selector/personal fields first).
    const pendingIntent = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceIntentSchema, {
      onExcessProperty: 'error',
    })({ _tag: 'UpdateOrganizationNameFromParty', fromPartyEffect: parentReference, payload });
    const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      items: [
        {
          effects: [
            {
              effectKey: parentReference.effectKey,
              intent: {
                _tag: mode === 'match-action' ? 'PartyMatch' : 'PartyCreate',
                payload: {
                  candidate: {
                    businessName: 'Company before source change',
                    evidenceRefs: [],
                    officialIdentifiers: [],
                    partyType: mode === 'wrong-parent' ? 'PERSON' : 'ORGANIZATION',
                    provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: routeId },
                    subjectEvidence: [assertion],
                    validFrom: payload.validFrom,
                  },
                },
              },
              operation: partyNameOperation(mode === 'match-action' ? 'match-party' : 'create-party'),
            },
          ],
          itemKey: parentReference.itemKey,
          source: {
            entityKind: parentSource.recordType,
            issuerId: parentSource.issuer,
            sourceNamespace: parentSource.namespace,
            sourceRecordId: assertion.recordId,
          },
          sourceOccurrenceId: parentOccurrence,
        },
        {
          effects: [
            {
              dependsOn: mode === 'undeclared' ? [] : [parentReference],
              effectKey: 'organization-name-update',
              intent: pendingIntent,
              operation: partyNameOperation(mode === 'wrong-operation' ? 'correct-party-fact' : 'update-party'),
            },
          ],
          itemKey: 'customer-name-0',
          source: {
            entityKind: nameSource.recordType,
            issuerId: nameSource.issuer,
            sourceNamespace: nameSource.namespace,
            sourceRecordId: assertion.recordId,
          },
          sourceOccurrenceId: nameOccurrence,
        },
      ],
    });
    return { dependent, fixturePlan, malformedPending, nameSource, parentReference, payload };
  });

const organizationNameParentReceipt = (
  mode: string,
  partyRef: ReturnType<typeof organizationNameReferences>['partyRef'],
) => {
  const receipt = {
    _tag: mode === 'matched' || mode === 'match-action' ? 'PartyMatched' : 'PartyCreated',
    partyRef,
  };
  return Schema.decodeUnknownEffect(SymmyPartyCommerceOwnerReceiptSchema)(
    mode === 'wrong-receipt-invocation' ? { ...receipt, actionInvocationId: crypto.randomUUID() } : receipt,
  );
};

const makeResolutionFixture = (correlationId: string) =>
  Effect.gen(function* resolutionFixture() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* openDatabase(connections.admin.connectionString);
    const owner = makeTestOperationOwner({ actions: [gtinAdmissionProbe], moduleId: 'integration.symmy' });
    const fixture = yield* Effect.acquireRelease(
      makeLiveOperationFixture({
        access: 'allowed',
        actionKeys: [gtinAdmissionProbeKey],
        adminConnectionString: Redacted.make(connections.admin.connectionString),
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authenticationSubjectTypes: ['user', 'api_key'],
        compositionRevision: 'c'.repeat(64),
        managerAuthenticationMethod: 'api_key',
        moduleKeys: ['integration.symmy'],
        ownerRegistration: owner.ownerRegistration,
        runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
      }),
      (value) => value.close().pipe(Effect.orDie),
    );
    const { tenantId } = fixture;
    yield* admin.execute(
      sql`select trust.register_source_execution_gated_action(${gtinAdmissionProbeKey},'integration.symmy')`,
      'objects',
    );
    const scope: OperationalScope = {
      ...fixture.manager,
      audience: 'symmy-integration',
      correlationId,
    };
    const routeId = crypto.randomUUID();
    const lifecyclePolicy = { policyId: `${correlationId}-retention`, revision: 'v1' };
    const retentionPolicy = yield* Schema.decodeUnknownEffect(SymmyJobRetentionPolicySchema)({
      ...lifecyclePolicy,
      governanceLegalEntityId: fixture.legalEntityId,
      retentionMs: 86_400_000,
      routeId,
      targetLegalEntityId: null,
      tenantId,
    });
    const runtime = yield* openDatabase(connections.runtime.connectionString);
    const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
      withScopedStores(runtime, scope, run);
    yield* Effect.addFinalizer(() =>
      admin
        .delete(symmyJobEffects)
        .where(eq(symmyJobEffects.tenantId, tenantId))
        .pipe(
          Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
          Effect.andThen(
            admin.delete(symmyRouteRetentionPolicies).where(eq(symmyRouteRetentionPolicies.tenantId, tenantId)),
          ),
          Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
          Effect.orDie,
        ),
    );
    const installRetention = runtime.transaction((transaction) =>
      Effect.gen(function* storeRetention() {
        const executor = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
        expect(yield* writeSymmyRetentionPolicy(executor, retentionPolicy)).toBe(true);
      }),
    );
    const admit = (fixtureId: string) =>
      Effect.gen(function* admitFixture() {
        yield* installRetention;
        return yield* runAction({
          payload: { fixtureId, idempotencyKey: fixtureId, routeKey: 'productsBatch' },
          principal: fixture.manager,
          registration: gtinAdmissionProbe,
          transport: {
            correlationId: crypto.randomUUID(),
            idempotencyKey: fixtureId,
            targetModuleKey: 'integration.symmy',
          },
        }).pipe(Effect.provideContext(yield* Layer.build(fixture.layer)));
      }).pipe(Effect.scoped);
    return { admin, admit, lifecyclePolicy, routeId, runtime, scope, scoped, tenantId };
  });

it.layer(Layer.merge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  suite.effect('pins only the exact source-company name transition on its acknowledged Party dependency', () =>
    Effect.gen(function* nativeOrganizationNameResolution() {
      const { admin, admit, lifecyclePolicy, routeId, runtime, scope, scoped, tenantId } =
        yield* makeResolutionFixture('native-name-resolution');
      const authContextRef = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(scope.authContextRef);
      const { partyRef, selector } = organizationNameReferences(tenantId);
      for (const mode of [
        'created',
        'matched',
        'match-action',
        'undeclared',
        'wrong-source',
        'reused-occurrence',
        'wrong-parent',
        'wrong-operation',
        'unknown-pending',
        'preselected-target',
        'preselected-revision',
        'preselected-selector',
        'extra-personal-field',
        'missing-parent-invocation',
        'wrong-receipt-invocation',
        'owner-already-pinned',
      ]) {
        const positive = mode === 'created' || mode === 'matched' || mode === 'match-action';
        const { dependent, fixturePlan, malformedPending, nameSource, parentReference, payload } =
          yield* organizationNameFixture(mode, routeId, { partyRef, selector });
        const fixtureId = `native-name-${mode}`;
        yield* admin
          .insert(symmyJobRoutes)
          .values({
            active: true,
            fixtureIds: [fixtureId],
            fixturePlan,
            lifecyclePolicy,
            mappingVersion: 'name-mapping',
            principalId: scope.principalId,
            routeId,
            routeKey: 'productsBatch',
            routeRevision: 'name-r1',
            tenantId,
          })
          .onConflictDoUpdate({
            set: { fixtureIds: [fixtureId], fixturePlan },
            target: [symmyJobRoutes.tenantId, symmyJobRoutes.routeId],
          });
        const admitted = yield* admit(fixtureId);
        const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
        const parent = job.plan.items
          .flatMap((item) => item.effects)
          .find((effect) => effect.effectKey === parentReference.effectKey);
        const child = job.plan.items
          .flatMap((item) => item.effects)
          .find((effect) => effect.effectKey === 'organization-name-update');
        assert.isDefined(parent);
        assert.isDefined(child);
        const parentToken = crypto.randomUUID();
        const parentClaim = yield* scoped((_admission, execution) =>
          execution.claim(job.jobId, parent.ref.effectId, parentToken),
        );
        yield* scoped((_admission, execution) =>
          execution.recordOwnerRequest(job.jobId, parent.ref.effectId, parentToken, parentClaim.version, {
            authContextRef,
            executorPrincipalId: scope.principalId,
            requestHash: 'b'.repeat(64),
          }),
        );
        const parentInvocation = crypto.randomUUID();
        if (mode !== 'missing-parent-invocation') {
          yield* scoped((_admission, execution) =>
            execution.recordInvocation(
              job.jobId,
              parent.ref.effectId,
              parentToken,
              parentClaim.version,
              parentInvocation,
            ),
          );
        }
        const receipt = yield* organizationNameParentReceipt(mode, partyRef);
        expect(
          yield* scoped((_admission, execution) =>
            execution.recordOwnerReceipt(job.jobId, parent.ref.effectId, parentToken, parentClaim.version, receipt),
          ),
        ).toBe(true);
        expect(
          yield* scoped((_admission, execution) =>
            execution.settle(
              job.jobId,
              parent.ref.effectId,
              parentToken,
              parentClaim.version,
              Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
                effectId: parent.ref.effectId,
                owner: 'party.registry',
                status: 'accepted_change',
              }),
            ),
          ),
        ).toBe(true);
        const token = crypto.randomUUID();
        const claim = yield* scoped((_admission, execution) => execution.claim(job.jobId, child.ref.effectId, token));
        if (malformedPending) {
          // Negative-only storage corruption: admission and the normal worker claim above remain genuine. Change only
          // the pending intent, never the claim, executor, invocation or receipt authority, to reach the SQL defense.
          yield* admin.execute(
            sql`update symmy_integration.job_effects
            set effect = jsonb_set(effect, '{intent}', ${JSON.stringify(dependent)}::jsonb)
            where tenant_id = ${tenantId}::uuid and job_id = ${job.jobId}::uuid
              and effect_id = ${child.ref.effectId}::uuid`,
            'objects',
          );
        }
        const native = {
          _tag: 'PartyUpdate',
          payload: { ...payload, expectedRevision: 7, expectedSourceNameAssertion: selector, partyRef },
        };
        const resolved = pinnedWith(child, native, partyRef);
        const resolvedJson = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPinnedEffectSchema))(resolved);
        const rawRecord = (json: string, version: number | null = claim.version, claimToken = token) =>
          recordGtinResolutionSql({
            database: runtime,
            effectId: child.ref.effectId,
            jobId: job.jobId,
            resolutionJson: json,
            scope,
            token: claimToken,
            version,
          });
        const record = (effect: SymmyPinnedEffect = resolved) =>
          scoped((_admission, execution) =>
            execution.recordResolvedEffect(job.jobId, child.ref.effectId, token, claim.version, effect),
          );
        if (!positive) {
          if (mode === 'owner-already-pinned') {
            yield* scoped((_admission, execution) =>
              execution.recordOwnerRequest(job.jobId, child.ref.effectId, token, claim.version, {
                authContextRef,
                executorPrincipalId: scope.principalId,
                requestHash: 'c'.repeat(64),
              }),
            );
            expect(yield* record()).toBe(false);
          } else {
            const error = yield* rawRecord(resolvedJson).pipe(Effect.flip);
            expect(Option.getOrThrow(findPostgresFailure(error))).toMatchObject({ code: '22023' });
          }
          continue;
        }
        expect(yield* rawRecord(resolvedJson, claim.version + 1)).toBe(false);
        expect(yield* rawRecord(resolvedJson, claim.version, crypto.randomUUID())).toBe(false);
        expect(yield* rawRecord(resolvedJson, null)).toBe(false);
        const encoded = yield* Schema.encodeEffect(SymmyPinnedEffectSchema)(resolved);
        const malformed = [
          { ...encoded, intent: { _tag: 'PartyUpdate', payload: { ...payload, expectedRevision: 7, partyRef } } },
          {
            ...encoded,
            intent: { _tag: 'PartyUpdate', payload: { ...payload, expectedSourceNameAssertion: selector, partyRef } },
          },
          { ...encoded, ref: { ...encoded.ref, originalTarget: { ...partyRef, resourceId: crypto.randomUUID() } } },
          { ...encoded, ref: { ...encoded.ref, originalTarget: { ...partyRef, tenantId: crypto.randomUUID() } } },
          {
            ...encoded,
            intent: {
              ...native,
              payload: { ...native.payload, partyRef: { ...partyRef, resourceId: crypto.randomUUID() } },
            },
          },
          {
            ...encoded,
            intent: { ...native, payload: { ...native.payload, businessName: 'Changed after admission' } },
          },
          {
            ...encoded,
            intent: {
              ...native,
              payload: {
                ...native.payload,
                subjectEvidence: [
                  { ...payload.subjectEvidence[0], source: { ...nameSource, namespace: 'wrong-source' } },
                ],
              },
            },
          },
          {
            ...encoded,
            intent: {
              ...native,
              payload: {
                ...native.payload,
                subjectEvidence: [{ ...payload.subjectEvidence[0], occurrenceId: 'wrong-occurrence' }],
              },
            },
          },
          { ...encoded, intent: { ...native, payload: { ...native.payload, firstName: 'Personal field' } } },
          ...[0, -1, 1.5, null, '7'].map((expectedRevision) => ({
            ...encoded,
            intent: { ...native, payload: { ...native.payload, expectedRevision } },
          })),
          ...[
            null,
            {},
            { ...selector, assertionId: 'not-a-uuid' },
            { ...selector, assertionRevision: 'not-a-row-revision' },
            { ...selector, permission: true },
          ].map((expectedSourceNameAssertion) => ({
            ...encoded,
            intent: { ...native, payload: { ...native.payload, expectedSourceNameAssertion } },
          })),
        ];
        for (const candidate of malformed) {
          const json = yield* encodeGtinSqlJson(yield* Schema.decodeUnknownEffect(Schema.Json)(candidate));
          const error = yield* rawRecord(json).pipe(Effect.flip);
          expect(Option.getOrThrow(findPostgresFailure(error))).toMatchObject({ code: '22023' });
        }
        expect(yield* record()).toBe(true);
        expect(yield* record()).toBe(true);
        for (const changed of [
          { ...native, payload: { ...native.payload, expectedRevision: 8 } },
          {
            ...native,
            payload: {
              ...native.payload,
              expectedSourceNameAssertion: { ...selector, assertionId: crypto.randomUUID() },
            },
          },
          {
            ...native,
            payload: {
              ...native.payload,
              expectedSourceNameAssertion: { ...selector, assertionRevision: 'd'.repeat(64) },
            },
          },
        ]) {
          expect(yield* record(pinnedWith(child, changed, partyRef))).toBe(false);
        }
        yield* scoped((_admission, execution) =>
          execution.recordOwnerRequest(job.jobId, child.ref.effectId, token, claim.version, {
            authContextRef,
            executorPrincipalId: scope.principalId,
            requestHash: 'c'.repeat(64),
          }),
        );
        expect(yield* record()).toBe(true);
        const [stored] = yield* admin
          .select({ resolved: symmyJobEffects.resolvedEffect })
          .from(symmyJobEffects)
          .where(eq(symmyJobEffects.effectId, child.ref.effectId));
        expect(stored?.resolved).toEqual(resolved);
      }
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );
});

const verifyLedgerScenario = Effect.gen(function* verifyLedger() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const tenantId = crypto.randomUUID();
  const scope = makeScope(tenantId, crypto.randomUUID());
  const routeId = crypto.randomUUID();
  const targetId = crypto.randomUUID();
  yield* Effect.addFinalizer(() =>
    admin
      .delete(symmyJobEffects)
      .where(eq(symmyJobEffects.tenantId, tenantId))
      .pipe(
        Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
        Effect.orDie,
      ),
  );
  const fixtureEffect = (effectKey: string) => ({
    effectKey,
    operation: {
      entrypointKey: 'integration.symmy.fixture-effect',
      moduleId: 'integration.symmy',
      schemaVersion: '1',
    },
    originalTarget: {
      moduleId: 'integration.symmy',
      resourceId: targetId,
      resourceType: 'integration.symmy.fixture-target',
      tenantId,
    },
  });
  const source = {
    entityKind: 'product',
    issuerId: 'internal-issuer',
    sourceNamespace: 'internal-fixtures',
    sourceRecordId: 'same-record',
  };
  const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: [
      { effects: [fixtureEffect('first'), fixtureEffect('uncertain')], itemKey: 'first-occurrence', source },
      { effects: [fixtureEffect('pending')], itemKey: 'second-occurrence', source },
    ],
  });
  yield* admin.insert(symmyJobRoutes).values({
    active: true,
    fixtureIds: ['internal-ledger'],
    fixturePlan,
    mappingVersion: 'mapping-original',
    principalId: scope.principalId,
    routeId,
    routeKey: 'productsBatch',
    routeRevision: 'route-original',
    tenantId,
  });
  const scoped = <A, E>(
    run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>,
    caller = scope,
  ) => withScopedStores(runtime, caller, run);
  const request = {
    fixtureId: 'internal-ledger',
    idempotencyKey: 'internal-ledger-key',
    routeKey: 'productsBatch' as const,
  };
  const admitted = yield* scoped((admission) => admission.admit(request));
  expect(admitted).toMatchObject({ executionReady: true, inserted: true });
  const sleScope = makeScope(tenantId, scope.principalId, crypto.randomUUID());
  yield* admin.insert(symmyJobRoutes).values({
    active: true,
    fixtureIds: ['internal-ledger'],
    fixturePlan,
    legalEntityId: sleScope.legalEntityId,
    mappingVersion: 'mapping-original',
    principalId: scope.principalId,
    routeKey: 'productsBatch',
    routeRevision: 'route-original',
    tenantId,
  });
  const scopedAdmission = yield* scoped(
    (admission) => admission.admit({ ...request, idempotencyKey: 'supported-sle' }),
    sleScope,
  );
  expect(scopedAdmission).toMatchObject({ executionReady: true, inserted: true });
  const imports = (caller: OperationalScope, state: 'unfinished' | 'completed', pageNumber = 1) =>
    runtime.transaction((transaction) =>
      Effect.gen(function* listImports() {
        const executor = yield* installOperationalScope(transaction, caller, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
        const services = yield* symmyImportsServices(executor, caller);
        return yield* services.list({ page: pageNumber, route: 'productsBatch', state });
      }),
    );
  const page = yield* imports(sleScope, 'unfinished');
  expect(page.jobs).toHaveLength(1);
  expect(page.jobs[0]).toMatchObject({
    jobId: scopedAdmission.jobId,
    route: 'productsBatch',
    status: 'admitted',
  });
  expect((yield* imports(sleScope, 'completed')).jobs).toEqual([]);
  expect((yield* imports(makeScope(tenantId, scope.principalId, crypto.randomUUID()), 'unfinished')).jobs).toEqual([]);
  const scopedJob = yield* scoped((_admission, execution) => execution.load(scopedAdmission.jobId), sleScope);
  expect(Option.getOrUndefined(Option.getOrUndefined(scopedJob)?.legalEntityId ?? Option.none())).toBe(
    sleScope.legalEntityId,
  );
  const tenantPoll = yield* scoped((admission) => admission.poll(scopedAdmission.jobId));
  expect(Option.getOrUndefined(tenantPoll)?.jobId).toBe(scopedAdmission.jobId);
  expect(JSON.stringify(tenantPoll)).not.toContain(sleScope.legalEntityId);
  expect(JSON.stringify(tenantPoll)).not.toContain(targetId);
  expect(JSON.stringify(tenantPoll)).not.toContain('same-record');
  expect(
    yield* scoped((admission) => admission.poll(scopedAdmission.jobId), makeScope(tenantId, crypto.randomUUID())),
  ).toEqual(Option.none());
  expect(
    yield* scoped(
      (admission) => admission.poll(scopedAdmission.jobId),
      makeScope(crypto.randomUUID(), scope.principalId),
    ),
  ).toEqual(Option.none());
  expect(
    yield* scoped(
      (admission) => admission.poll(scopedAdmission.jobId),
      makeScope(tenantId, scope.principalId, crypto.randomUUID()),
    ),
  ).toEqual(Option.none());
  const admittedJobs = yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
  expect(admittedJobs).toHaveLength(2);
  const seed = admittedJobs.find((row) => row.jobId === scopedAdmission.jobId);
  assert.isDefined(seed);
  const older = Array.from({ length: 25 }, (_, index) => ({
    ...seed,
    admittedAt: new Date(0),
    executionPlan: null,
    idempotencyDigest: index.toString(16).padStart(64, '0'),
    jobId: crypto.randomUUID(),
  }));
  yield* admin.insert(symmyImportJobs).values(older);
  const firstPage = yield* imports(sleScope, 'unfinished');
  const lastPage = yield* imports(sleScope, 'unfinished', 2);
  expect([firstPage.hasMore, firstPage.jobs.length, lastPage.hasMore, lastPage.jobs.length]).toEqual([
    true,
    25,
    false,
    1,
  ]);
  expect([...firstPage.jobs, ...lastPage.jobs].map((row) => row.jobId)).toEqual([
    scopedAdmission.jobId,
    ...older
      .map((row) => row.jobId)
      .toSorted()
      .toReversed(),
  ]);
  expect(lastPage.jobs[0]).toMatchObject({ status: 'blocked' });
  expect(yield* imports(sleScope, 'unfinished', 3)).toEqual({ hasMore: false, jobs: [] });
  expect(
    yield* imports(makeScope(crypto.randomUUID(), scope.principalId, sleScope.legalEntityId), 'unfinished'),
  ).toEqual({ hasMore: false, jobs: [] });

  // Compare the visible company's projection with the protected staff routine. The tenant-only job below stays hidden.
  const checkStatus = Effect.fn('SymmyImports.checkStatus')(function* checkStatus(
    id: string,
    state: 'unfinished' | 'completed',
    expected: string,
  ) {
    const facts = yield* scoped((_admission, execution) => execution.readStaffFacts(id), sleScope);
    expect(Option.getOrUndefined(facts)?.status).toBe(expected);
    const listed = (yield* imports(sleScope, state)).jobs.find((row) => row.jobId === id);
    expect(listed?.status).toBe(expected);
  });
  const visibleId = scopedAdmission.jobId;
  yield* checkStatus(visibleId, 'unfinished', 'admitted');
  yield* admin.execute(
    sql`update symmy_integration.job_effects set state = 'indeterminate',
    outcome = jsonb_build_object('status', 'unavailable', 'effectId', effect_id, 'owner', 'integration.symmy')
    where job_id = ${visibleId} and effect_key = 'uncertain'`,
    'objects',
  );
  yield* checkStatus(visibleId, 'unfinished', 'running');
  yield* admin.execute(
    sql`update symmy_integration.job_effects set state = 'blocked',
    outcome = jsonb_build_object('status', 'denied', 'effectId', effect_id, 'owner', 'integration.symmy')
    where job_id = ${visibleId} and effect_key = 'pending'`,
    'objects',
  );
  yield* checkStatus(visibleId, 'unfinished', 'blocked');
  yield* admin.execute(
    sql`update symmy_integration.job_effects set state = 'attempting',
    claim_token = gen_random_uuid(), lease_until = 'epoch', outcome = null
    where job_id = ${visibleId} and effect_key = 'uncertain'`,
    'objects',
  );
  yield* checkStatus(visibleId, 'unfinished', 'indeterminate');
  yield* admin.execute(
    sql`update symmy_integration.job_effects set state = 'settled',
    claim_token = null, lease_until = null, outcome = jsonb_build_object('effectId', effect_id,
    'owner', 'integration.symmy', 'status', case when effect_key = 'pending' then 'denied' else 'accepted_change' end)
    where job_id = ${visibleId}`,
    'objects',
  );
  yield* checkStatus(visibleId, 'completed', 'completed_partial');
  yield* admin.execute(
    sql`update symmy_integration.job_effects set outcome = jsonb_build_object('effectId', effect_id,
    'owner', 'integration.symmy', 'status', 'duplicate', 'originalStatus', 'accepted_change')
    where job_id = ${visibleId} and effect_key = 'pending'`,
    'objects',
  );
  yield* checkStatus(visibleId, 'completed', 'completed_all');
  yield* admin.execute(
    sql`update symmy_integration.import_jobs set execution_plan = jsonb_set(execution_plan,
      '{items,0,unsupportedBranches}', jsonb_build_array(jsonb_build_object('branchId', gen_random_uuid(),
        'branchKey', 'unpriced', 'kind', 'PriceHint')))
    where job_id = ${visibleId}`,
    'objects',
  );
  yield* checkStatus(visibleId, 'completed', 'completed_partial');
  const [refused, unsupported] = older;
  assert.isDefined(refused);
  assert.isDefined(unsupported);
  yield* admin.execute(
    sql`update symmy_integration.import_jobs set request_digest = idempotency_digest,
    request_part = 0, request_parts = 2, refused_items = 1, refusal = '{"status":"invalid"}'::jsonb
    where job_id = ${refused.jobId}`,
    'objects',
  );
  // Refusals have no plan and so remain under the existing unfinished filter, despite their terminal status.
  yield* checkStatus(refused.jobId, 'unfinished', 'completed_none');
  const exactPage = yield* imports(sleScope, 'unfinished');
  expect(exactPage.hasMore).toBe(false);
  expect(exactPage.jobs).toHaveLength(25);
  // Retention leaves unsupported branches, even on a plan with no effects. No accepted effect means no partial success.
  yield* admin.execute(
    sql`update symmy_integration.import_jobs set execution_plan = symmy_integration.erase_symmy_plan_payload(jsonb_build_object('items', jsonb_build_array(
      jsonb_build_object('itemId', gen_random_uuid(), 'effects', '[]'::jsonb, 'unsupportedBranches',
        jsonb_build_array(jsonb_build_object('branchId', gen_random_uuid(), 'kind', 'CustomerHint'))))))
    where job_id = ${unsupported.jobId}`,
    'objects',
  );
  yield* checkStatus(unsupported.jobId, 'completed', 'completed_none');
  expect((yield* imports(sleScope, 'completed')).jobs).toHaveLength(2);
  const maybeJob = yield* scoped((_admission, execution) => execution.load(admitted.jobId));
  if (Option.isNone(maybeJob)) {
    return yield* Effect.die('admitted execution must exist');
  }
  const job = maybeJob.value;
  const [firstItem, secondItem] = job.plan.items;
  const [first, uncertain] = firstItem.effects;
  assert.isDefined(first);
  const pending = secondItem?.effects[0];
  if (uncertain === undefined || pending === undefined) {
    return yield* Effect.die('bounded sibling fixture missing');
  }
  expect(first.ref.effectId).not.toBe(uncertain.ref.effectId);
  expect(first.ref.occurrence).toEqual(uncertain.ref.occurrence);
  expect(first.ref.occurrence.occurrenceId).not.toBe(pending.ref.occurrence.occurrenceId);
  expect(first.ref.occurrence.record).toEqual(pending.ref.occurrence.record);
  expect(first.itemId).not.toBe(pending.itemId);
  expect(first.ref.originalTarget?.resourceId).toBe(targetId);

  const firstToken = crypto.randomUUID();
  const firstClaim = yield* scoped((_admission, execution) =>
    execution.claim(job.jobId, first.ref.effectId, firstToken),
  );
  expect(firstClaim.mode).toBe('execute');
  const accepted = yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)({
    effectId: first.ref.effectId,
    owner: 'integration.symmy',
    status: 'accepted_change',
  });
  expect(
    yield* scoped((_admission, execution) =>
      execution.settle(job.jobId, first.ref.effectId, firstToken, firstClaim.version, accepted),
    ),
  ).toBe(true);
  expect(
    yield* scoped((_admission, execution) =>
      execution.settle(job.jobId, first.ref.effectId, firstToken, firstClaim.version, accepted),
    ),
  ).toBe(false);

  const competingRuntime = yield* openDatabase(connections.runtime.connectionString);
  const claimants = [
    { database: runtime, token: crypto.randomUUID() },
    { database: competingRuntime, token: crypto.randomUUID() },
  ];
  const sessionIds = yield* Effect.all(
    claimants.map(({ database }) =>
      database.execute(sql`select pg_backend_pid() as "sessionId"`, 'objects').pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ sessionId: Schema.Int })]))),
        Effect.map(([row]) => row.sessionId),
      ),
    ),
    { concurrency: 2 },
  );
  expect(new Set(sessionIds).size).toBe(2);
  const tokens = claimants.map(({ token }) => token);
  const claims = yield* Effect.all(
    claimants.map(({ database, token }) =>
      withScopedStores(database, scope, (_admission, execution) =>
        execution.claim(job.jobId, uncertain.ref.effectId, token),
      ),
    ),
    { concurrency: 2 },
  );
  expect(claims.filter(({ mode }) => mode === 'execute')).toHaveLength(1);
  expect(claims.filter(({ mode }) => mode === 'busy')).toHaveLength(1);
  const winner = claims.findIndex(({ mode }) => mode === 'execute');
  const winnerClaim = claims[winner];
  const winnerToken = tokens[winner];
  if (winnerClaim === undefined || winnerToken === undefined) {
    return yield* Effect.die('one claim must win');
  }
  const attempt = {
    authContextRef: 'fixture-source-owner-request',
    executorPrincipalId: crypto.randomUUID(),
    requestHash: 'a'.repeat(64),
  };
  const invalidPin = yield* scoped((_admission, execution) =>
    execution.recordOwnerRequest(job.jobId, uncertain.ref.effectId, winnerToken, winnerClaim.version, {
      ...attempt,
      requestHash: 'invalid-hash',
    }),
  ).pipe(Effect.flip);
  expect(invalidPin).toMatchObject({ code: 'unavailable' });
  const afterPinRollback = yield* scoped((_admission, execution) => execution.load(job.jobId));
  expect(
    Option.getOrUndefined(afterPinRollback)?.effects.find(
      ({ effect }) => effect.ref.effectId === uncertain.ref.effectId,
    ),
  ).toMatchObject({
    ownerAuthContextRef: Option.none(),
    ownerExecutorPrincipalId: Option.none(),
    ownerRequestHash: Option.none(),
  });
  // An older worker could have committed only the executor before losing its lease.
  expect(
    yield* scoped((_admission, execution) =>
      execution.recordExecutor(
        job.jobId,
        uncertain.ref.effectId,
        winnerToken,
        winnerClaim.version,
        attempt.executorPrincipalId,
      ),
    ),
  ).toBe(true);
  expect(
    yield* scoped((_admission, execution) =>
      execution.markIndeterminate(job.jobId, uncertain.ref.effectId, winnerToken, winnerClaim.version, 'unavailable'),
    ),
  ).toBe(true);
  expect(
    yield* scoped((_admission, execution) =>
      execution.markIndeterminate(job.jobId, uncertain.ref.effectId, winnerToken, winnerClaim.version),
    ),
  ).toBe(false);
  const unavailablePoll = Option.getOrUndefined(yield* scoped((admission) => admission.poll(job.jobId)));
  expect(unavailablePoll?.items.flatMap(({ effects }) => effects)).toContainEqual({
    effectId: uncertain.ref.effectId,
    owner: uncertain.ref.operation.moduleId,
    status: 'unavailable',
  });
  const recoveryToken = crypto.randomUUID();
  const recovery = yield* scoped((_admission, execution) =>
    execution.claim(job.jobId, uncertain.ref.effectId, recoveryToken),
  );
  expect(recovery.mode).toBe('recover');
  yield* scoped((_admission, execution) =>
    execution.recordOwnerRequest(job.jobId, uncertain.ref.effectId, recoveryToken, recovery.version, attempt),
  );
  const conflictingPin = yield* scoped((_admission, execution) =>
    execution.recordOwnerRequest(job.jobId, uncertain.ref.effectId, recoveryToken, recovery.version, {
      ...attempt,
      requestHash: 'b'.repeat(64),
    }),
  ).pipe(Effect.flip);
  expect(conflictingPin).toMatchObject({ code: 'unavailable' });
  const pinnedJob = yield* scoped((_admission, execution) => execution.load(job.jobId));
  expect(
    Option.getOrUndefined(pinnedJob)?.effects.find(({ effect }) => effect.ref.effectId === uncertain.ref.effectId),
  ).toMatchObject({
    ownerAuthContextRef: Option.some(attempt.authContextRef),
    ownerExecutorPrincipalId: Option.some(attempt.executorPrincipalId),
    ownerRequestHash: Option.some(attempt.requestHash),
  });
  yield* admin
    .update(symmyJobEffects)
    .set({ leaseUntil: new Date(0) })
    .where(eq(symmyJobEffects.effectId, uncertain.ref.effectId));
  yield* admin
    .update(symmyJobRoutes)
    .set({ active: false, fixturePlan: null, mappingVersion: 'mapping-new', routeRevision: 'route-new' })
    .where(eq(symmyJobRoutes.routeId, routeId));
  const expired = yield* scoped((_admission, execution) => execution.load(job.jobId));
  expect(
    Option.getOrUndefined(expired)?.effects.find(({ effect }) => effect.ref.effectId === uncertain.ref.effectId)?.state,
  ).toBe('indeterminate');
  const originalToken = crypto.randomUUID();
  const original = yield* scoped((_admission, execution) =>
    execution.claim(job.jobId, uncertain.ref.effectId, originalToken),
  );
  expect(original.mode).toBe('recover');
  expect(Option.getOrUndefined(original.effect)).toEqual(uncertain);
  expect(original.version).toBeGreaterThan(recovery.version);
  expect(
    yield* scoped((_admission, execution) =>
      execution.canExecute(job.jobId, uncertain.ref.effectId, originalToken, original.version),
    ),
  ).toBe(false);
  expect(
    (yield* scoped((_admission, execution) => execution.claim(job.jobId, pending.ref.effectId, crypto.randomUUID())))
      .mode,
  ).toBe('blocked');
  const recovered = yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)({
    effectId: uncertain.ref.effectId,
    owner: 'integration.symmy',
    status: 'accepted_change',
  });
  expect(
    yield* scoped((_admission, execution) =>
      execution.settle(job.jobId, uncertain.ref.effectId, recoveryToken, recovery.version, recovered),
    ),
  ).toBe(false);
  expect(
    yield* scoped((_admission, execution) =>
      execution.settle(job.jobId, uncertain.ref.effectId, originalToken, original.version, recovered),
    ),
  ).toBe(true);
  expect(
    (yield* scoped((_admission, execution) => execution.claim(job.jobId, first.ref.effectId, crypto.randomUUID())))
      .mode,
  ).toBe('settled');
  const poll = yield* scoped((admission) => admission.poll(job.jobId));
  expect(Option.getOrUndefined(poll)?.phase).toBe('blocked');
  expect(JSON.stringify(poll)).not.toContain('same-record');
  expect(JSON.stringify(poll)).not.toContain(targetId);
  const foreignScope = makeScope(crypto.randomUUID(), scope.principalId);
  expect(yield* scoped((_admission, execution) => execution.load(job.jobId), foreignScope)).toEqual(Option.none());
  expect(
    (yield* scoped(
      (_admission, execution) => execution.claim(job.jobId, pending.ref.effectId, crypto.randomUUID()),
      foreignScope,
    )).mode,
  ).toBe('blocked');

  // Legacy admissions cannot acquire today's plan, even after the operator enrolls one later.
  yield* admin.update(symmyJobRoutes).set({ active: true }).where(eq(symmyJobRoutes.routeId, routeId));
  const legacy = yield* scoped((admission) => admission.admit({ ...request, idempotencyKey: 'legacy-no-plan' }));
  expect(legacy.executionReady).toBe(false);
  yield* admin.update(symmyJobRoutes).set({ fixturePlan }).where(eq(symmyJobRoutes.routeId, routeId));
  const unavailable = yield* scoped((_admission, execution) => execution.load(legacy.jobId)).pipe(Effect.flip);
  expect(unavailable).toMatchObject({ code: 'unavailable' });
  expect(yield* scoped((admission) => admission.poll(legacy.jobId))).toEqual(
    Option.some({
      items: [],
      jobId: legacy.jobId,
      phase: 'blocked',
    }),
  );
  expect(
    (yield* scoped((_admission, execution) => execution.claim(job.jobId, pending.ref.effectId, crypto.randomUUID())))
      .mode,
  ).toBe('blocked');
  yield* admin
    .update(symmyJobRoutes)
    .set({ mappingVersion: 'mapping-original', routeRevision: 'route-original' })
    .where(eq(symmyJobRoutes.routeId, routeId));
  const pendingToken = crypto.randomUUID();
  const pendingClaim = yield* scoped((_admission, execution) =>
    execution.claim(job.jobId, pending.ref.effectId, pendingToken),
  );
  expect(pendingClaim.mode).toBe('execute');
  expect(
    yield* scoped((_admission, execution) =>
      execution.canExecute(job.jobId, pending.ref.effectId, pendingToken, pendingClaim.version),
    ),
  ).toBe(true);
  expect(
    yield* scoped((_admission, execution) =>
      execution.markBlocked(job.jobId, pending.ref.effectId, pendingToken, pendingClaim.version),
    ),
  ).toBe(true);
  expect(
    yield* scoped((_admission, execution) =>
      execution.markBlocked(job.jobId, pending.ref.effectId, pendingToken, pendingClaim.version),
    ),
  ).toBe(false);
  expect(Option.getOrUndefined(yield* scoped((admission) => admission.poll(job.jobId)))?.phase).toBe('blocked');
  const resumedToken = crypto.randomUUID();
  const resumed = yield* scoped((_admission, execution) =>
    execution.claim(job.jobId, pending.ref.effectId, resumedToken),
  );
  expect(resumed.mode).toBe('execute');
  expect(Option.getOrUndefined(resumed.effect)).toEqual(pending);
  const pendingInvalid = yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)({
    effectId: pending.ref.effectId,
    owner: 'integration.symmy',
    status: 'invalid',
  });
  expect(
    yield* scoped((_admission, execution) =>
      execution.settle(job.jobId, pending.ref.effectId, resumedToken, resumed.version, pendingInvalid),
    ),
  ).toBe(true);
  const terminalPoll = Option.getOrUndefined(yield* scoped((admission) => admission.poll(job.jobId)));
  expect(terminalPoll?.phase).toBe('completed_partial');
  expect(terminalPoll?.items.flatMap(({ effects }) => effects)).toContainEqual(pendingInvalid);
  return yield* Effect.void;
});

const verifyRequestOrderScenario = Effect.gen(function* verifyRequestOrder() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const tenantId = crypto.randomUUID();
  const scope = makeScope(tenantId, crypto.randomUUID());
  const routeId = crypto.randomUUID();
  yield* Effect.addFinalizer(() =>
    admin
      .delete(symmyJobEffects)
      .where(eq(symmyJobEffects.tenantId, tenantId))
      .pipe(
        Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
        Effect.orDie,
      ),
  );
  const planItem = (itemKey: string, effectKey: string) => ({
    effects: [
      {
        effectKey,
        operation: {
          entrypointKey: 'integration.symmy.fixture-effect',
          moduleId: 'integration.symmy',
          schemaVersion: '1',
        },
        originalTarget: {
          moduleId: 'integration.symmy',
          resourceId: crypto.randomUUID(),
          resourceType: 'integration.symmy.fixture-target',
          tenantId,
        },
      },
    ],
    itemKey,
    source: {
      entityKind: 'customer',
      issuerId: 'internal-issuer',
      sourceNamespace: 'internal-fixtures',
      sourceRecordId: itemKey,
    },
  });
  // Two customers, the first with a contact: the plan has three items, the request has two.
  const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: [
      planItem('customer-0', 'party-create'),
      planItem('contact-0-0', 'contact-add'),
      planItem('customer-1', 'party-create'),
    ],
  });
  yield* admin.insert(symmyJobRoutes).values({
    active: true,
    fixtureIds: ['internal-order'],
    fixturePlan,
    mappingVersion: 'mapping-original',
    principalId: scope.principalId,
    routeId,
    routeKey: 'productsBatch',
    routeRevision: 'route-original',
    tenantId,
  });
  const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
    withScopedStores(runtime, scope, run);
  const admitted = yield* scoped((admission) =>
    admission.admit({
      fixtureId: 'internal-order',
      idempotencyKey: 'internal-order-key',
      routeKey: 'productsBatch',
    }),
  );
  const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
  const [customer, contact, second] = job.plan.items;
  if (customer === undefined || contact === undefined || second === undefined) {
    return yield* Effect.die('the three plan items must exist');
  }
  const waiting = Option.getOrThrow(yield* scoped((admission) => admission.poll(admitted.jobId)));
  expect(waiting.items.map(({ itemId }) => itemId)).toEqual([customer.itemId, second.itemId]);
  expect(waiting.items.map(({ effects }) => effects.map(({ status }) => status))).toEqual([
    ['waiting', 'waiting'],
    ['waiting'],
  ]);
  const settle = (effectId: string, status: 'accepted_change' | 'denied' | 'unavailable') =>
    Effect.gen(function* settleEffect() {
      const token = crypto.randomUUID();
      const claim = yield* scoped((_admission, execution) => execution.claim(job.jobId, effectId, token));
      const outcome = yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)(
        status === 'denied' ? { owner: 'integration.symmy', status } : { effectId, owner: 'integration.symmy', status },
      );
      expect(
        yield* scoped((_admission, execution) => execution.settle(job.jobId, effectId, token, claim.version, outcome)),
      ).toBe(true);
    });
  const [customerEffect] = customer.effects;
  const [contactEffect] = contact.effects;
  const [secondEffect] = second.effects;
  if (customerEffect === undefined || contactEffect === undefined || secondEffect === undefined) {
    return yield* Effect.die('every plan item has an effect');
  }
  yield* settle(customerEffect.ref.effectId, 'accepted_change');
  yield* settle(contactEffect.ref.effectId, 'denied');
  // The last attempt must persist an unavailable owner without leaving this job running.
  yield* settle(secondEffect.ref.effectId, 'unavailable');
  const settled = Option.getOrThrow(yield* scoped((admission) => admission.poll(admitted.jobId)));
  expect(settled.phase).toBe('completed_partial');
  expect(settled.items.map(({ itemId }) => itemId)).toEqual([customer.itemId, second.itemId]);
  expect(settled.items.map(({ effects }) => effects.map(({ status }) => status))).toEqual([
    ['accepted_change', 'denied'],
    ['unavailable'],
  ]);
  // The status reads a stored pin only where it is not the plan's. One that is at fault is still found and refused.
  const { effectId } = customerEffect.ref;
  for (const [path, value] of [
    ['{ref,originalTarget,tenantId}', crypto.randomUUID()],
    ['{ref,mappingVersion}', ''],
  ] as const) {
    yield* admin.execute(
      sql`update symmy_integration.job_effects set effect = jsonb_set(effect, ${path}::text[], to_jsonb(${value}::text))
        where tenant_id = ${tenantId}::uuid and effect_id = ${effectId}::uuid`,
      'objects',
    );
    const refused = yield* scoped((admission) => admission.poll(admitted.jobId)).pipe(Effect.flip);
    expect(refused).toMatchObject({ code: 'unavailable' });
    yield* admin.execute(
      sql`update symmy_integration.job_effects e set effect = pin.value
        from symmy_integration.import_jobs j cross join lateral jsonb_array_elements(j.execution_plan->'items') item
          cross join lateral jsonb_array_elements(item.value->'effects') pin
        where e.tenant_id = ${tenantId}::uuid and e.effect_id = ${effectId}::uuid and j.tenant_id = e.tenant_id
          and j.job_id = e.job_id and pin.value#>>'{ref,effectId}' = e.effect_id::text`,
      'objects',
    );
    expect(Option.getOrThrow(yield* scoped((admission) => admission.poll(admitted.jobId)))).toEqual(settled);
  }
  return yield* Effect.void;
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'pins bounded plans and fences every original effect across leases, concurrent sessions, and route changes',
    () => verifyLedgerScenario.pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('polls items[n] as request item n when a customer plans a contact item of its own', () =>
    verifyRequestOrderScenario.pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );
});

const callOf = (effectIds: readonly string[]) =>
  Schema.decodeUnknownSync(SymmyOwnerCallSchema)({ effectIds, idempotencyKey: crypto.randomUUID() });
it.layer(NodeServices.layer)((suite) => {
  suite.effect('pins one bulk owner call on its effects, and an effect its owner rolled back leaves it', () =>
    Effect.gen(function* verifyOwnerCall() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const runtime = yield* openDatabase(connections.runtime.connectionString);
      const tenantId = crypto.randomUUID();
      const scope = makeScope(tenantId, crypto.randomUUID());
      yield* Effect.addFinalizer(() =>
        admin
          .delete(symmyJobEffects)
          .where(eq(symmyJobEffects.tenantId, tenantId))
          .pipe(
            Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
            Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
            Effect.orDie,
          ),
      );
      const planItem = (itemKey: string, entrypointKey: string) => ({
        effects: [
          {
            effectKey: 'party-create',
            operation: { entrypointKey, moduleId: 'integration.symmy', schemaVersion: '1' },
            originalTarget: {
              moduleId: 'integration.symmy',
              resourceId: crypto.randomUUID(),
              resourceType: 'integration.symmy.fixture-target',
              tenantId,
            },
          },
        ],
        itemKey,
        source: {
          entityKind: 'customer',
          issuerId: 'internal-issuer',
          sourceNamespace: 'internal-fixtures',
          sourceRecordId: itemKey,
        },
      });
      const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        items: [
          planItem('customer-0', 'integration.symmy.fixture-effect'),
          planItem('customer-1', 'integration.symmy.fixture-effect'),
          planItem('customer-2', 'integration.symmy.other-effect'),
          ...['product-1', 'product-2', 'product-3'].map((itemKey) => ({
            effects: [{ effectKey: 'product-create', operation: gtinCatalogOperation('create-product', '2') }],
            itemKey,
            source: { entityKind: 'PRODUCT', issuerId: 'fixture', sourceNamespace: 'catalog', sourceRecordId: itemKey },
          })),
        ],
      });
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['internal-call'],
        fixturePlan,
        mappingVersion: 'mapping-original',
        principalId: scope.principalId,
        routeKey: 'productsBatch',
        routeRevision: 'route-original',
        tenantId,
      });
      const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
        withScopedStores(runtime, scope, run);
      const { jobId } = yield* scoped((admission) =>
        admission.admit({ fixtureId: 'internal-call', idempotencyKey: 'internal-call-key', routeKey: 'productsBatch' }),
      );
      const { effects } = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(jobId)));
      const idOf = (sourceRecordId: string) =>
        Option.getOrThrow(
          Option.fromUndefinedOr(
            effects.find(({ effect }) => effect.ref.occurrence.record.sourceRecordId === sourceRecordId),
          ),
        ).effect.ref.effectId;
      const [first, second, other] = [idOf('customer-0'), idOf('customer-1'), idOf('customer-2')];
      const identity = {
        authContextRef: 'fixture-source-owner-request',
        executorPrincipalId: crypto.randomUUID(),
        requestHash: 'a'.repeat(64),
      };
      const claim = (effectId: string) => {
        const token = crypto.randomUUID();
        return scoped((_admission, execution) => execution.claim(jobId, effectId, token)).pipe(
          Effect.map(({ mode, version }) => ({ effectId, mode, token, version })),
        );
      };
      type Claimed = Effect.Success<ReturnType<typeof claim>>;
      const pin = ({ effectId, token, version }: Claimed, ownerCall: ReturnType<typeof callOf>) =>
        scoped((_admission, execution) =>
          execution.recordOwnerRequest(jobId, effectId, token, version, { ...identity, ownerCall }),
        );
      const release = ({ effectId, token, version }: Claimed) =>
        scoped((_admission, execution) => execution.releaseOwnerCall(jobId, effectId, token, version));
      const read = (effectId: string) =>
        scoped((_admission, execution) => execution.readEffect(jobId, effectId)).pipe(Effect.map(Option.getOrThrow));

      // Request order is deliberately the opposite of the row lock order. Every pin must succeed or none do.
      const a = idOf('product-1');
      const b = idOf('product-2');
      const last = idOf('product-3');
      const [high, low] = a > b ? ([a, b] as const) : ([b, a] as const);
      const ids = [high, low, last];
      const token = crypto.randomUUID();
      const claimMany = (requested: readonly string[], key = token, caller = scope) =>
        withScopedStores(runtime, caller, (_admission, execution) => execution.claimCall(jobId, requested, key));
      const foreign = makeScope(crypto.randomUUID(), scope.principalId);
      expect(yield* claimMany(ids, token, foreign).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect(yield* claimMany([high, high]).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      const expire = (effectIds: readonly string[]) =>
        admin
          .update(symmyJobEffects)
          .set({ leaseUntil: new Date(0) })
          .where(and(eq(symmyJobEffects.tenantId, tenantId), inArray(symmyJobEffects.effectId, [...effectIds])));
      // Even if all versions and tokens still match, expiry of one claim must roll the entire pin back.
      const expiredToken = crypto.randomUUID();
      const expired = yield* claimMany(ids, expiredToken);
      const expiredPins = ids.map((effectId) => ({
        effectId,
        resolved: Option.none(),
        version: Option.getOrThrow(expired.get(effectId)?.saved ?? Option.none()).version,
      }));
      const pinned = { ...identity, ownerCall: callOf(ids) };
      const pinMany = (members: typeof expiredPins, key = token, caller = scope) =>
        withScopedStores(runtime, caller, (_admission, execution) => execution.pinCall(jobId, key, pinned, members));
      yield* expire([low]);
      expect(yield* pinMany(expiredPins, expiredToken).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect((yield* read(high)).ownerCall).toEqual(Option.none());
      yield* expire([high, last]);
      const held = yield* claimMany(ids);
      const pins = ids.map((effectId) => {
        expect(expired.get(effectId)?.mode).toBe('execute');
        expect(held.get(effectId)?.mode).toBe('recover');
        const saved = Option.getOrThrow(held.get(effectId)?.saved ?? Option.none());
        expect(saved.effect.ref.effectId).toBe(effectId);
        return { effectId, resolved: Option.none(), version: saved.version };
      });
      expect((yield* claimMany(ids, crypto.randomUUID())).get(low)?.mode).toBe('busy');
      expect(yield* pinMany(pins, token, foreign).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect(yield* pinMany(pins.toReversed()).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect(yield* pinMany(pins.slice(1)).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      const stale = pins.map((member) =>
        member.effectId === low ? { ...member, version: member.version + 1 } : member,
      );
      expect(yield* pinMany(stale).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect((yield* read(high)).ownerExecutorPrincipalId).toEqual(Option.none());
      yield* pinMany(pins);
      yield* pinMany(pins);
      const proof = {
        authContextRef: identity.authContextRef,
        idempotencyKey: pinned.ownerCall.idempotencyKey,
        originalPrincipalId: identity.executorPrincipalId,
        requestHash: identity.requestHash,
      };
      const invocationId = crypto.randomUUID();
      const productRef = {
        moduleId: 'commerce.catalog',
        resourceId: crypto.randomUUID(),
        resourceType: 'commerce.catalog.product',
        tenantId,
      };
      const receipt = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema)({
        _tag: 'ProductCreated',
        actionInvocationId: invocationId,
        initialVariantRef: { ...productRef, resourceId: crypto.randomUUID(), resourceType: 'commerce.catalog.variant' },
        productRef,
      });
      const invocation = yield* Schema.decodeUnknownEffect(SymmyExecutionEffectStateSchema.fields.ownerInvocationId)(
        invocationId,
      );
      const complete = (effectId: string, version: number) => ({
        effectId,
        invocationId: invocation,
        outcome: Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
          effectId,
          owner: 'commerce.catalog',
          status: 'accepted_change',
        }),
        receipt: Option.some(receipt),
        release: false as const,
        version,
      });
      const answerMany = (answers: Parameters<ExecutionStore['answerCall']>[3], key = token, caller = scope) =>
        withScopedStores(runtime, caller, (_admission, execution) => execution.answerCall(jobId, key, proof, answers));
      const success = complete(high, (yield* read(high)).version);
      const rolledBack = { effectId: low, release: true as const, version: (yield* read(low)).version };
      expect(yield* answerMany([success], token, foreign).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect(yield* answerMany([success, success]).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect(yield* answerMany([success, { ...rolledBack, version: 0 }]).pipe(Effect.flip)).toMatchObject({
        code: 'unavailable',
      });
      expect(yield* read(high)).toMatchObject({
        ownerCall: Option.some(pinned.ownerCall),
        ownerInvocationId: Option.none(),
        state: 'attempting',
      });
      // A lost reply leaves the pins. Reclaim one expired lease while its sibling is still busy. The old token
      // cannot settle it, and even a valid sibling release in the same statement must then roll back.
      yield* expire([high]);
      const renewedToken = crypto.randomUUID();
      const renewed = yield* claimMany(ids, renewedToken);
      expect(renewed.get(low)?.mode).toBe('busy');
      expect(renewed.get(high)?.mode).toBe('recover');
      const current = Option.getOrThrow(renewed.get(high)?.saved ?? Option.none());
      expect(current.version).toBe(success.version + 1);
      expect(current.ownerCall).toEqual(Option.some(pinned.ownerCall));
      expect(yield* answerMany([rolledBack, success]).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect((yield* read(low)).ownerCall).toEqual(Option.some(pinned.ownerCall));
      yield* pinMany([{ effectId: high, resolved: Option.none(), version: current.version }], renewedToken);
      yield* answerMany([complete(high, current.version)], renewedToken);
      // The final delivery has exhausted retries. A rolled-back answer now settles unavailable, with no receipt.
      const unavailable = yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)({
        effectId: last,
        owner: 'commerce.catalog',
        status: 'unavailable',
      });
      yield* answerMany([
        rolledBack,
        {
          effectId: last,
          invocationId: Option.none(),
          outcome: unavailable,
          receipt: Option.none(),
          release: false,
          version: (yield* read(last)).version,
        },
      ]);
      expect(yield* read(last)).toMatchObject({
        outcome: Option.some(unavailable),
        ownerCall: Option.some(pinned.ownerCall),
        ownerInvocationId: Option.none(),
        ownerReceipt: Option.none(),
        state: 'settled',
      });
      expect(yield* read(high)).toMatchObject({
        ownerCall: Option.some(pinned.ownerCall),
        ownerInvocationId: Option.some(invocationId),
        ownerReceipt: Option.some(receipt),
        state: 'settled',
      });
      expect(yield* read(low)).toMatchObject({
        ownerCall: Option.none(),
        ownerRequestHash: Option.none(),
        state: 'indeterminate',
      });

      const claimed = yield* claim(first);
      // The call names this effect, only effects of the job, and only effects of the same owner operation.
      for (const effectIds of [[second], [first, crypto.randomUUID()], [first, other]]) {
        expect(yield* pin(claimed, callOf(effectIds)).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      }
      const call = callOf([second, first]);
      yield* pin(claimed, call);
      yield* pin(claimed, call);
      expect(yield* pin(claimed, callOf([first])).pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
      expect(yield* read(first)).toMatchObject({
        ownerCall: Option.some(call),
        ownerRequestHash: Option.some(identity.requestHash),
      });

      expect(yield* release(claimed)).toBe(true);
      expect(yield* release(claimed)).toBe(false);
      expect(yield* read(first)).toMatchObject({
        outcome: Option.some({ effectId: first, owner: 'integration.symmy', status: 'unavailable' }),
        ownerCall: Option.none(),
        ownerExecutorPrincipalId: Option.none(),
        ownerRequestHash: Option.none(),
        state: 'indeterminate',
      });
      const again = yield* claim(first);
      expect(again.version).toBeGreaterThan(claimed.version);
      const next = callOf([first]);
      yield* pin(again, next);
      expect(yield* read(first)).toMatchObject({ ownerCall: Option.some(next), state: 'attempting' });

      // An effect sent alone holds no call to leave.
      const alone = yield* claim(second);
      yield* scoped((_admission, execution) =>
        execution.recordOwnerRequest(jobId, second, alone.token, alone.version, identity),
      );
      expect(yield* release(alone)).toBe(false);
      expect(yield* read(second)).toMatchObject({ ownerRequestHash: Option.some(identity.requestHash) });
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('assigns a price class only to the profile and revision the profile effect of its item returned', () =>
    Effect.gen(function* verifyPriceClassResolution() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const runtime = yield* openDatabase(connections.runtime.connectionString);
      const tenantId = crypto.randomUUID();
      const scope = makeScope(tenantId, crypto.randomUUID());
      yield* Effect.addFinalizer(() =>
        admin
          .delete(symmyJobEffects)
          .where(eq(symmyJobEffects.tenantId, tenantId))
          .pipe(
            Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
            Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
            Effect.orDie,
          ),
      );
      const commerce = 'commerce.customer-context';
      const ref = (moduleId: string, kind: string) => ({
        moduleId,
        resourceId: crypto.randomUUID(),
        resourceType: `${moduleId}.${kind}`,
        tenantId,
      });
      const profileRef = ref(commerce, 'counterparty-purchasing-profile');
      const counterpartyRef = ref('party.registry', 'counterparty');
      const operation = (name: string) => ({
        entrypointKey: `${commerce}.${name}`,
        moduleId: commerce,
        schemaVersion: '1',
      });
      const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        items: [
          {
            effects: [
              { effectKey: 'counterparty-profile', operation: operation('create-counterparty-purchasing-profile') },
              {
                dependsOn: ['counterparty-profile'],
                effectKey: 'price-group-assign',
                operation: operation('assign-counterparty-price-group'),
              },
            ],
            itemKey: 'customer-0',
            source: {
              entityKind: 'customer',
              issuerId: 'internal-issuer',
              sourceNamespace: 'internal-fixtures',
              sourceRecordId: 'customer-0',
            },
          },
        ],
      });
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['internal-class'],
        fixturePlan,
        mappingVersion: 'mapping-original',
        principalId: scope.principalId,
        routeId: crypto.randomUUID(),
        routeKey: 'productsBatch',
        routeRevision: 'route-original',
        tenantId,
      });
      const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
        withScopedStores(runtime, scope, run);
      const { jobId } = yield* scoped((admission) =>
        admission.admit({
          fixtureId: 'internal-class',
          idempotencyKey: 'internal-class-key',
          routeKey: 'productsBatch',
        }),
      );
      const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(jobId)));
      const [profile, assign] = job.plan.items[0]?.effects ?? [];
      assert(
        profile !== undefined && assign !== undefined,
        'the customer item must plan the profile and its price class',
      );
      const profileToken = crypto.randomUUID();
      const profileClaim = yield* scoped((_admission, execution) =>
        execution.claim(jobId, profile.ref.effectId, profileToken),
      );
      const outcome = yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)({
        effectId: profile.ref.effectId,
        owner: commerce,
        status: 'accepted_no_change',
      });
      yield* scoped((_admission, execution) =>
        execution.settle(jobId, profile.ref.effectId, profileToken, profileClaim.version, outcome),
      );
      yield* admin.execute(
        sql`update symmy_integration.job_effects set owner_receipt = ${JSON.stringify({
          _tag: 'CounterpartyProfileCreated',
          counterpartyRef,
          profileRef,
          revision: 2,
        })}::jsonb where effect_id = ${profile.ref.effectId}::uuid`,
      );
      const token = crypto.randomUUID();
      const claim = yield* scoped((_admission, execution) => execution.claim(jobId, assign.ref.effectId, token));
      const payload = {
        priceGroupRef: ref('pricing.price-group-catalog', 'price-group'),
        reason: 'ERP price class',
        source: {
          effectId: assign.ref.effectId,
          issuer: 'internal-issuer',
          mappingRevision: 'mapping-original',
          namespace: 'internal-fixtures',
          occurrenceId: 'occurrence-1',
          order: 1,
          recordId: 'customer-0',
          recordType: 'customer',
          revision: 'source-1',
          route: { id: 'route', revision: 'route-original' },
        },
      };
      const dependent = {
        _tag: 'AssignCounterpartyPriceGroupFromProfileEffect',
        fromProfileEffect: { effectKey: 'counterparty-profile', itemKey: 'customer-0' },
        payload,
      };
      yield* admin
        .update(symmyJobEffects)
        .set({ effect: pinnedWith(assign, dependent, null) })
        .where(eq(symmyJobEffects.effectId, assign.ref.effectId));
      const resolvedAt = (revision: number, target: typeof profileRef) =>
        pinnedWith(
          assign,
          {
            _tag: 'AssignCounterpartyPriceGroup',
            authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
            payload: {
              ...payload,
              counterpartyRef,
              expectedProfileRevision: revision,
              profile: { ...target, kind: 'COUNTERPARTY' },
            },
          },
          target,
        );
      const record = (effect: ReturnType<typeof resolvedAt>) =>
        scoped((_admission, execution) =>
          execution.recordResolvedEffect(jobId, assign.ref.effectId, token, claim.version, effect),
        );
      const another = { ...profileRef, resourceId: crypto.randomUUID() };
      for (const foreign of [resolvedAt(1, profileRef), resolvedAt(2, another)]) {
        expect(Exit.isFailure(yield* Effect.exit(record(foreign)))).toBe(true);
      }
      expect(yield* record(resolvedAt(2, profileRef))).toBe(true);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'records the company ICO resolved onto the profile of its own item, and refuses any other resolution',
    () =>
      Effect.gen(function* verifyIcoResolution() {
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const admin = yield* openDatabase(connections.admin.connectionString);
        const runtime = yield* openDatabase(connections.runtime.connectionString);
        const tenantId = crypto.randomUUID();
        const scope = makeScope(tenantId, crypto.randomUUID());
        yield* Effect.addFinalizer(() =>
          admin
            .delete(symmyJobEffects)
            .where(eq(symmyJobEffects.tenantId, tenantId))
            .pipe(
              Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
              Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
              Effect.orDie,
            ),
        );
        const commerce = 'commerce.customer-context';
        const profileRef = {
          moduleId: commerce,
          resourceId: crypto.randomUUID(),
          resourceType: `${commerce}.counterparty-purchasing-profile`,
          tenantId,
        };
        const sourceReference = {
          occurrenceId: crypto.randomUUID(),
          recordId: 'customer-0',
          source: {
            issuer: 'internal-issuer',
            namespace: 'internal-fixtures',
            recordType: 'customer',
            routeRef: 'route',
          },
        };
        const dependent = {
          _tag: 'OrganizationCustomerProfileIcoFromProfileEffect',
          fromProfileEffect: { effectKey: 'counterparty-profile', itemKey: 'customer-0' },
          payload: {
            countryCode: 'CZ',
            effectiveAt: '2026-11-16T10:00:00.000Z',
            expectedRevision: 0,
            identifier: { identifierType: 'ICO', value: '27074358' },
            operation: 'SET',
            originalInput: '27074358',
          },
          sourceReference,
        };
        const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
          items: [
            {
              effects: [
                {
                  effectKey: 'counterparty-profile',
                  operation: {
                    entrypointKey: `${commerce}.create-counterparty-purchasing-profile`,
                    moduleId: commerce,
                    schemaVersion: '1',
                  },
                },
                {
                  dependsOn: ['counterparty-profile'],
                  effectKey: 'ico-set',
                  operation: {
                    entrypointKey: `${commerce}.change-organization-customer-profile-ico`,
                    moduleId: commerce,
                    schemaVersion: '1',
                  },
                },
              ],
              itemKey: 'customer-0',
              source: {
                entityKind: 'customer',
                issuerId: 'internal-issuer',
                sourceNamespace: 'internal-fixtures',
                sourceRecordId: 'customer-0',
              },
            },
          ],
        });
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: ['internal-ico'],
          fixturePlan,
          mappingVersion: 'mapping-original',
          principalId: scope.principalId,
          routeId: crypto.randomUUID(),
          routeKey: 'productsBatch',
          routeRevision: 'route-original',
          tenantId,
        });
        const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
          withScopedStores(runtime, scope, run);
        const admitted = yield* scoped((admission) =>
          admission.admit({ fixtureId: 'internal-ico', idempotencyKey: 'internal-ico-key', routeKey: 'productsBatch' }),
        );
        const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
        const [profile, ico] = job.plan.items[0]?.effects ?? [];
        if (profile === undefined || ico === undefined) {
          return yield* Effect.die('the customer item must plan the profile and its ICO');
        }
        const profileToken = crypto.randomUUID();
        const profileClaim = yield* scoped((_admission, execution) =>
          execution.claim(job.jobId, profile.ref.effectId, profileToken),
        );
        expect(
          yield* scoped((_admission, execution) =>
            execution.settle(
              job.jobId,
              profile.ref.effectId,
              profileToken,
              profileClaim.version,
              Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
                effectId: profile.ref.effectId,
                owner: commerce,
                status: 'accepted_change',
              }),
            ),
          ),
        ).toBe(true);
        const token = crypto.randomUUID();
        const claim = yield* scoped((_admission, execution) => execution.claim(job.jobId, ico.ref.effectId, token));
        // Fixture admission pins no intent, so the dependent command is grafted onto the claimed effect, as a real admission
        // of the customer plan stores it (a claim needs the stored effect to equal the pinned one, so it follows the claim).
        yield* admin
          .update(symmyJobEffects)
          .set({ effect: pinnedWith(ico, dependent, null) })
          .where(eq(symmyJobEffects.effectId, ico.ref.effectId));
        const resolution = {
          intent: {
            _tag: 'OrganizationCustomerProfileIco',
            payload: { ...dependent.payload, effectId: ico.ref.effectId, profileRef },
            sourceReference,
          },
          originalTarget: profileRef,
        };
        const resolved = pinnedWith(ico, resolution.intent, resolution.originalTarget);
        const resolvedJson = yield* Schema.encodeEffect(SymmyPinnedEffectSchema)(resolved);
        for (const malformedIntent of [
          undefined,
          {},
          { _tag: null },
          null,
          'not-an-object',
          { _tag: 'UnknownIntent' },
        ]) {
          const bad = { ...resolvedJson, intent: malformedIntent };
          const failure = yield* admin
            .transaction((transaction) =>
              Effect.gen(function* malformedResolution() {
                yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
                return yield* transaction.execute(
                  sql`select * from symmy_integration.record_symmy_resolved_effect(
                ${tenantId}::uuid, ${job.jobId}::uuid, ${ico.ref.effectId}::uuid,
                ${token}::uuid, ${claim.version}::integer, ${JSON.stringify(bad)}::jsonb)`,
                  'objects',
                );
              }),
            )
            .pipe(Effect.flip);
          expect(Option.getOrThrow(findPostgresFailure(failure))).toMatchObject({ code: '22023' });
        }
        for (const malformedIntent of [{}, { _tag: null }, null, 'not-an-object', { _tag: 'UnknownIntent' }]) {
          const failure = yield* admin
            .transaction((transaction) =>
              Effect.gen(function* malformedOriginal() {
                yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
                yield* transaction.execute(
                  sql`update symmy_integration.job_effects
                set effect = jsonb_set(effect, '{intent}', ${JSON.stringify(malformedIntent)}::jsonb)
                where tenant_id = ${tenantId}::uuid and effect_id = ${ico.ref.effectId}::uuid`,
                  'objects',
                );
                return yield* transaction.execute(
                  sql`select * from symmy_integration.record_symmy_resolved_effect(
                ${tenantId}::uuid, ${job.jobId}::uuid, ${ico.ref.effectId}::uuid,
                ${token}::uuid, ${claim.version}::integer, ${JSON.stringify(resolvedJson)}::jsonb)`,
                  'objects',
                );
              }),
            )
            .pipe(Effect.flip);
          expect(Option.getOrThrow(findPostgresFailure(failure))).toMatchObject({ code: '22023' });
        }
        const record = (effect: SymmyPinnedEffect) =>
          scoped((_admission, execution) =>
            execution.recordResolvedEffect(job.jobId, ico.ref.effectId, token, claim.version, effect),
          ).pipe(Effect.result);
        // The unresolved command again is no resolution of the ICO. A target of another Tenant or module cannot even be
        // pinned: the effect schema refuses it before the routine is asked.
        expect(Result.isFailure(yield* record(pinnedWith(ico, dependent, profileRef)))).toBe(true);
        expect(() => pinnedWith(ico, resolution.intent, { ...profileRef, tenantId: crypto.randomUUID() })).toThrow();
        expect(() => pinnedWith(ico, resolution.intent, { ...profileRef, moduleId: 'party.registry' })).toThrow();
        const [none] = yield* admin
          .select({ resolved: symmyJobEffects.resolvedEffect })
          .from(symmyJobEffects)
          .where(eq(symmyJobEffects.effectId, ico.ref.effectId));
        expect(none?.resolved).toBeNull();
        expect(Result.getOrNull(yield* record(resolved))).toBe(true);
        const [stored] = yield* admin
          .select({ resolved: symmyJobEffects.resolvedEffect })
          .from(symmyJobEffects)
          .where(eq(symmyJobEffects.effectId, ico.ref.effectId));
        expect(stored?.resolved).toMatchObject({
          intent: { _tag: 'OrganizationCustomerProfileIco' },
          ref: { originalTarget: { resourceId: profileRef.resourceId } },
        });
        // The same resolution is recorded once: asking again for it answers the same, another one is not applied.
        expect(Result.getOrNull(yield* record(resolved))).toBe(true);
        return yield* Effect.void;
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );
});

const provisionAuthority = {
  completionPublisher: { publish: () => Effect.die('Unexpected publication') },
  readOriginalActionInvocation: () => Effect.succeedNone,
  readWorkloadPrincipalEligibility: () => Effect.succeed(true),
};
const provisionTenantScope = (
  runtime: DatabaseClient,
  scope: OperationalScope,
): OutboxWorkerTenantScope['Service'] => ({
  run: (_context, observe) =>
    runtime
      .transaction((transaction) =>
        Effect.gen(function* scopedWorker() {
          const routineInvoker = yield* installOperationalScope(
            transaction,
            scope,
            FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
          );
          yield* observe({
            ...provisionAuthority,
            routineInvoker,
            tenantId: scope.tenantId,
          });
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new OutboxWorkerTenantScopeError({
              cause,
              code: 'outbox_worker_tenant_scope_unavailable',
              reason: 'Fixture transaction failed',
              retryable: true,
            }),
        ),
      ),
});

// Use the worker's real claim, deferred resolution and settlement transactions. Only the owner reply is synthetic.
const deliverProvision = (
  runtime: DatabaseClient,
  scope: OperationalScope,
  jobId: string,
  resolved: SymmyPinnedEffect,
) =>
  Effect.gen(function* deliverProvisionEffect() {
    const { tenantId } = scope;
    const worker = yield* makeSymmyJobWorker;
    const context = attestOutboxWorkerHandlerContext({
      actorPrincipalId: scope.principalId,
      attemptNumber: 1,
      claimId: 'owner:claim',
      compositionRevision: 'c'.repeat(64),
      consumerModuleKey: 'integration.symmy',
      deliveryId: crypto.randomUUID(),
      domainEventId: crypto.randomUUID(),
      legalEntityScope: 'forbidden',
      messageId: crypto.randomUUID(),
      originatorInvocationId: crypto.randomUUID(),
      producerModuleKey: 'integration.symmy',
      tenantId,
      tenantSequenceNo: 1n,
      topic: 'integration.symmy.job-admitted.v1',
      workerKey: 'integration.symmy.execute-symmy-job',
    });
    return yield* worker.execute({ jobId }, context).pipe(
      Effect.provideService(SymmyEffectAdapters, {
        adapters: [
          {
            execute: ({ recordResolvedEffect }) =>
              recordResolvedEffect(resolved).pipe(
                Effect.as({
                  effectId: resolved.ref.effectId,
                  owner: resolved.ref.operation.moduleId,
                  status: 'accepted_change' as const,
                }),
              ),
            operation: resolved.ref.operation,
            recover: () => Effect.die('Unexpected recovery'),
          },
        ],
      }),
      Effect.provideService(SymmyWorkerIdentity, {
        resolve: () =>
          Effect.succeed(
            trustResolvedSystemPrincipalContext({
              authContextRef: 'job:fixture:run:1',
              authMethod: 'system',
              principalId: crypto.randomUUID(),
              tenantId,
            }),
          ),
      }),
      Effect.provideService(SymmyJobExecutionPersistence, {
        refreshStaffFor: () => Effect.void,
        storeFor: symmyJobExecutionStore,
      }),
      Effect.provideService(OutboxWorkerTenantScope, provisionTenantScope(runtime, scope)),
      Effect.provideService(OutboxWake, { advance: () => Effect.die('No job is called before its time') }),
      Effect.provideService(SymmyJobNotification, { deliver: () => Effect.die('Unexpected delivery') }),
      Effect.provideService(SymmyJobNotificationStore, {
        claim: () => Effect.die('Unexpected callback'),
        settle: () => Effect.die('Unexpected callback'),
      }),
      Effect.provideService(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
    );
  });

const provisionServices = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  FetchHttpClient.layer,
  standInDatabaseClock,
);
it.layer(provisionServices, { excludeTestServices: true })((suite) => {
  for (const scenario of ['legacy', 'pieces', 'metre', 'unenrolled', 'resume']) {
    suite.effect(`pins only admitted Inventory units and resumes the exact target: ${scenario}`, () =>
      Effect.gen(function* provisionResolution() {
        const { admin, admit, lifecyclePolicy, routeId, runtime, scope, scoped, tenantId } =
          yield* makeResolutionFixture('provisioning-resolution');
        const inventoryRef = inventoryRefFor(tenantId);
        const policyRef = inventoryRef('source-provisioning-policy');
        const metre = {
          moduleId: 'commerce.catalog',
          resourceId: crypto.randomUUID(),
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        };
        const selected = scenario === 'unenrolled' ? { ...metre, resourceId: crypto.randomUUID() } : metre;
        const explicit = scenario === 'metre' || scenario === 'unenrolled' ? { unitRef: selected } : {};
        const enrollment =
          scenario === 'legacy' ? {} : { additionalUnits: [{ code: 'm', divisible: true, unitRef: metre }] };
        const source = {
          ...enrollment,
          customerConfigurationId: 'provisioning-fixture',
          externalScope: 'source-scope',
          issuer: { backendId: 'fixture-backend', backendKind: 'external_business_system' },
          locations: [
            { locationKey: 'warehouse', stockLocationRef: inventoryRef('stock-location') },
            { locationKey: 'outlet', stockLocationRef: inventoryRef('stock-location') },
          ],
          namespace: 'fixture-namespace',
          policyRef,
          unitRef: {
            moduleId: 'commerce.catalog',
            resourceId: crypto.randomUUID(),
            resourceType: 'commerce.catalog.product-unit',
            tenantId,
          },
        };
        const productRef = {
          moduleId: 'commerce.catalog',
          resourceId: crypto.randomUUID(),
          resourceType: 'commerce.catalog.product',
          tenantId,
        };
        const variantRef = {
          moduleId: 'commerce.catalog',
          resourceId: crypto.randomUUID(),
          resourceType: 'commerce.catalog.variant',
          tenantId,
        };
        const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
          inventoryBackendId: source.issuer.backendId,
          inventorySource: source,
          items: [
            {
              effects: [
                {
                  effectKey: 'product-create',
                  operation: {
                    entrypointKey: 'commerce.catalog.create-product',
                    moduleId: 'commerce.catalog',
                    schemaVersion: '2',
                  },
                },
                {
                  dependsOn: ['product-create'],
                  effectKey: 'inventory-provision',
                  intent: {
                    _tag: 'CatalogProductDependentEffect',
                    parent: { effectKey: 'product-create', itemKey: 'product-0' },
                    request: {
                      _tag: 'ProvisionSourceStockItem',
                      itemKey: 'unseen-SKU',
                      source,
                      ...explicit,
                    },
                  },
                  operation: {
                    entrypointKey: 'commerce.inventory.provision-source-stock-item',
                    moduleId: 'commerce.inventory',
                    schemaVersion: '1',
                  },
                },
              ],
              itemKey: 'product-0',
              source: {
                entityKind: 'PRODUCT',
                issuerId: 'fixture',
                sourceNamespace: 'fixture',
                sourceRecordId: 'sku',
              },
            },
          ],
        });
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: ['provisioning-resolution'],
          fixturePlan,
          lifecyclePolicy,
          mappingVersion: 'mapping-1',
          principalId: scope.principalId,
          routeId,
          routeKey: 'productsBatch',
          routeRevision: 'r1',
          tenantId,
        });
        const admitted = yield* admit('provisioning-resolution');
        const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
        const [parent, provision] = job.plan.items[0]?.effects ?? [];
        assert.isDefined(parent);
        assert.isDefined(provision);
        const parentToken = crypto.randomUUID();
        const parentClaim = yield* scoped((_admission, execution) =>
          execution.claim(job.jobId, parent.ref.effectId, parentToken),
        );
        // A release between claim and settlement must not repin the running job or split its request key.
        const units = [{ code: 'm', divisible: true, unitRef: { ...source.unitRef, resourceId: crypto.randomUUID() } }];
        yield* admin.execute(sql`update symmy_integration.job_routes set fixture_plan=jsonb_set(fixture_plan,
          '{inventorySource,additionalUnits}', ${JSON.stringify(units)}::jsonb) where route_id=${routeId}::uuid`);
        const replay = yield* scoped((admission) =>
          admission.admit({
            fixtureId: 'provisioning-resolution',
            idempotencyKey: 'provisioning-resolution',
            routeKey: 'productsBatch',
          }),
        );
        expect(replay).toMatchObject({ inserted: false, jobId: job.jobId });
        const resumed = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(job.jobId)));
        expect(resumed.plan).toEqual(job.plan);
        yield* scoped((_admission, execution) =>
          execution.settle(
            job.jobId,
            parent.ref.effectId,
            parentToken,
            parentClaim.version,
            Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
              effectId: parent.ref.effectId,
              owner: 'commerce.catalog',
              status: 'accepted_change',
            }),
          ),
        );
        const token = crypto.randomUUID();
        if (scenario !== 'legacy') {
          yield* admin.transaction((transaction) =>
            Effect.gen(function* oldWorkerClaim() {
              yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
              const previous = yield* transaction.execute(
                sql`select mode, version from symmy_integration.claim_symmy_job_effect(
              ${tenantId}::uuid, ${job.jobId}::uuid, ${provision.ref.effectId}::uuid, ${token}::uuid, 1)`,
                'objects',
              );
              expect(previous).toEqual([{ mode: 'waiting', version: 0 }]);
            }),
          );
        }
        const native = {
          _tag: 'InventoryProvision',
          payload: yield* Schema.encodeEffect(ProvisionSourceStockItemPayloadSchema)(
            yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
              catalogSelection: { productRef, variantRef },
              exactSelectionMeaning: { id: `catalog-variant:${variantRef.resourceId}`, kind: 'PRODUCT_VARIANT' },
              expectedPolicy: {
                customerConfigurationId: source.customerConfigurationId,
                externalScope: source.externalScope,
                issuer: source.issuer,
                locations: source.locations,
                namespace: source.namespace,
                unitRef: explicit.unitRef ?? source.unitRef,
              },
              itemKey: 'unseen-SKU',
              policyRef,
            }),
          ),
          source,
        };
        expect(source.locations.map(({ locationKey }) => locationKey)).toEqual(['warehouse', 'outlet']);
        expect(native.payload.expectedPolicy.locations.map(({ locationKey }) => locationKey)).toEqual([
          'outlet',
          'warehouse',
        ]);
        const resolved = pinnedWith(provision, native, policyRef);
        if (scenario !== 'resume') {
          const result = yield* Effect.result(deliverProvision(runtime, scope, job.jobId, resolved));
          const after = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(job.jobId)));
          const saved = after.effects.find(({ effect }) => effect.ref.effectId === provision.ref.effectId);
          expect(Result.isSuccess(result)).toBe(scenario !== 'unenrolled');
          if (scenario === 'unenrolled') {
            expect(saved?.resolvedEffect).toEqual(Option.none());
            expect(saved?.state).not.toBe('settled');
          } else {
            expect(saved?.state).toBe('settled');
            expect(saved?.resolvedEffect).toEqual(Option.some(resolved));
          }
          return;
        }
        const claim = yield* scoped((_admission, execution) =>
          execution.claim(job.jobId, provision.ref.effectId, token),
        );
        const resolvedJson = yield* Schema.encodeEffect(SymmyPinnedEffectSchema)(resolved);
        const record = (effect: SymmyPinnedEffect) =>
          scoped((_admission, execution) =>
            execution.recordResolvedEffect(job.jobId, provision.ref.effectId, token, claim.version, effect),
          );
        for (const locations of [
          native.payload.expectedPolicy.locations.slice(1),
          native.payload.expectedPolicy.locations.flatMap((location, index) =>
            index === 0 ? [location, location] : [location],
          ),
          native.payload.expectedPolicy.locations.map((location, index) =>
            index === 0 ? { ...location, stockLocationRef: inventoryRef('stock-location') } : location,
          ),
        ]) {
          // Malformed inputs deliberately cross the SQL boundary without the public codec rejecting them first.
          const bad = {
            ...resolvedJson,
            intent: {
              ...native,
              payload: { ...native.payload, expectedPolicy: { ...native.payload.expectedPolicy, locations } },
            },
          };
          const failure = yield* admin
            .transaction((transaction) =>
              Effect.gen(function* malformedProvisioningResolution() {
                yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
                return yield* transaction.execute(
                  sql`select * from symmy_integration.record_symmy_resolved_effect(
                  ${tenantId}::uuid, ${job.jobId}::uuid, ${provision.ref.effectId}::uuid,
                  ${token}::uuid, ${claim.version}::integer, ${JSON.stringify(bad)}::jsonb)`,
                  'objects',
                );
              }),
            )
            .pipe(Effect.flip);
          expect(Option.getOrThrow(findPostgresFailure(failure))).toMatchObject({ code: '22023' });
        }
        expect(yield* record(resolved)).toBe(true);
        // The original resolution survives a response loss; replay cannot choose another policy or native target.
        expect(yield* record(resolved)).toBe(true);
        const differentPolicy = inventoryRef('source-provisioning-policy');
        const policyTampering = yield* record(
          pinnedWith(
            provision,
            { ...native, payload: { ...native.payload, policyRef: differentPolicy } },
            differentPolicy,
          ),
        ).pipe(Effect.flip);
        const routineFailure = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ cause: Schema.toType(ScopedRoutineInvocationError) }),
        )(policyTampering);
        expect(routineFailure.cause).toMatchObject({
          code: 'scoped_routine_invocation_failed',
          ownerModuleKey: 'integration.symmy',
          postgresCode: Option.some('22023'),
          routineKey: 'symmy-job.record-resolved-effect',
        });
        const refreshed = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(job.jobId)));
        const saved = refreshed.effects.find(({ effect }) => effect.ref.effectId === provision.ref.effectId);
        expect(Option.getOrUndefined(saved?.resolvedEffect ?? Option.none())).toMatchObject({
          intent: native,
          ref: { originalTarget: policyRef },
        });
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    );
  }
});

it.layer(Layer.merge(NodeServices.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'prioritizes retained stock keys on configured routes while preserving conflict, retention and caller scope',
    () =>
      Effect.gen(function* stockReplayContext() {
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const admin = yield* openDatabase(connections.admin.connectionString);
        const runtime = yield* openDatabase(connections.runtime.connectionString);
        const tenantId = crypto.randomUUID();
        const scope = makeScope(tenantId, crypto.randomUUID());
        const routeId = crypto.randomUUID();
        const admissionId = crypto.randomUUID();
        const key = yield* Schema.decodeUnknownEffect(AdmitSymmySyncPayloadSchema.fields.idempotencyKey)(
          'configured-stock-replay',
        );
        const keyDigest = yield* sha256Digest(key);
        const inventoryRef = inventoryRefFor(tenantId);
        const unitRef = {
          moduleId: 'commerce.catalog',
          resourceId: crypto.randomUUID(),
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        };
        const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
          inventoryBackendId: 'backend',
          inventorySource: {
            customerConfigurationId: 'configuration',
            externalScope: 'stock',
            issuer: { backendId: 'backend', backendKind: 'external_business_system' },
            locations: [{ locationKey: 'warehouse', stockLocationRef: inventoryRef('stock-location') }],
            namespace: 'stock',
            policyRef: inventoryRef('source-provisioning-policy'),
            unitRef,
          },
          items: [
            {
              effects: [
                {
                  effectKey: 'stock',
                  operation: {
                    entrypointKey: 'commerce.inventory.import-source-assertion',
                    moduleId: 'commerce.inventory',
                    schemaVersion: '1',
                  },
                  originalTarget: inventoryRef('stock-position'),
                },
              ],
              itemKey: 'stock',
              source: {
                entityKind: 'STOCK',
                issuerId: 'fixture',
                sourceNamespace: 'stock',
                sourceRecordId: 'SKU',
              },
            },
          ],
        });
        yield* Effect.addFinalizer(() =>
          admin
            .delete(symmySyncAdmissions)
            .where(eq(symmySyncAdmissions.tenantId, tenantId))
            .pipe(
              Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
              Effect.orDie,
            ),
        );
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: ['INTERNAL_C14'],
          fixturePlan,
          mappingVersion: 'v1',
          principalId: scope.principalId,
          routeId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'r1',
          tenantId,
        });
        const [pinned] = yield* admin.execute<{ readonly plan: unknown }>(
          sql`select symmy_integration.pin_symmy_fixture_plan(
        ${JSON.stringify(yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(fixturePlan))}::jsonb,
        ${tenantId}::uuid, ${routeId}::uuid, 'r1', 'v1') as plan`,
          'objects',
        );
        const plan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(pinned?.plan);
        yield* admin.insert(symmySyncAdmissions).values({
          admissionId,
          executionPlan: plan,
          idempotencyDigest: keyDigest,
          intentDigest: 'b'.repeat(64),
          mappingVersion: 'v1',
          principalId: scope.principalId,
          routeId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'r1',
          tenantId,
        });
        const context = (replayIdempotencyKey: string, caller = scope) =>
          withScopedStores(runtime, caller, (store) =>
            store.routeContext({ replayIdempotencyKey, routeKey: 'inventoryStockBatch' }),
          );
        // The actual producer supplies Shell's no-owner-read marker while the route is still configured.
        expect(yield* context(key)).toMatchObject({ allowedOwnerOperations: [], replayIdempotencyDigest: keyDigest });
        expect((yield* context('fresh-key')).replayIdempotencyDigest).toBeUndefined();
        expect(yield* context(key, makeScope(tenantId, crypto.randomUUID())).pipe(Effect.flip)).toMatchObject({
          code: 'route_denied',
        });
        const divergentRows = yield* Schema.decodeUnknownEffect(SymmyStockRowsSchema)([
          {
            businessObservedAt: '2026-01-01T00:00:00.000Z',
            itemKey: 'different-SKU',
            locationKey: 'warehouse',
            quantity: { amount: '1', unitRef },
            revision: '2',
            sourceReference: 'different',
          },
        ]);
        // Existing-key conflict is decided before fresh stockFacts, lifecycle setup or any Inventory lookup.
        const conflict = yield* withScopedStores(runtime, scope, (store) =>
          store.admitSync(
            {
              idempotencyKey: key,
              routeKey: 'inventoryStockBatch',
              stock: divergentRows,
            },
            crypto.randomUUID(),
          ),
        ).pipe(Effect.flip);
        expect(conflict).toMatchObject({ code: 'idempotency_conflict' });
        // A current receiving enrollment, not the retired route's reassigned principal, authorizes recovery.
        const replacementRouteId = crypto.randomUUID();
        yield* admin
          .update(symmyJobRoutes)
          .set({ active: false, principalId: crypto.randomUUID() })
          .where(eq(symmyJobRoutes.routeId, routeId));
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: ['INTERNAL_C14'],
          mappingVersion: 'receiving-map-v2',
          principalId: scope.principalId,
          routeId: replacementRouteId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'receiving-route-v2',
          tenantId,
        });
        expect(yield* context(key)).toMatchObject({
          allowedOwnerOperations: [],
          mappingVersion: 'receiving-map-v2',
          replayIdempotencyDigest: keyDigest,
          routeId: replacementRouteId,
          routeRevision: 'receiving-route-v2',
        });
        const replacedConflict = () =>
          withScopedStores(runtime, scope, (store) =>
            store.admitSync(
              { idempotencyKey: key, routeKey: 'inventoryStockBatch', stock: divergentRows },
              crypto.randomUUID(),
            ),
          ).pipe(Effect.flip);
        expect(yield* replacedConflict()).toMatchObject({ code: 'idempotency_conflict' });
        expect(yield* context('fresh-key').pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
        expect(yield* context(key, makeScope(tenantId, crypto.randomUUID())).pipe(Effect.flip)).toMatchObject({
          code: 'route_denied',
        });
        const competingRouteId = crypto.randomUUID();
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: ['INTERNAL_C14'],
          legalEntityId: crypto.randomUUID(),
          mappingVersion: 'competing-map',
          principalId: scope.principalId,
          routeId: competingRouteId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'competing-route',
          tenantId,
        });
        expect(yield* context(key).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
        yield* admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.routeId, competingRouteId));
        yield* admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.routeId, replacementRouteId));
        // Without a current enrollment, the reassigned history still cannot authorize the original caller.
        expect(yield* context(key).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
        expect(yield* replacedConflict()).toMatchObject({ code: 'route_denied' });
        yield* admin
          .update(symmyJobRoutes)
          .set({ active: true, principalId: scope.principalId })
          .where(eq(symmyJobRoutes.routeId, routeId));
        yield* admin
          .update(symmySyncAdmissions)
          .set({
            retentionReceipt: {
              authorityReceiptRef: 'purged',
              authorityRevision: '1',
              policyId: 'stock-retention',
              purgedAt: '2026-01-01T00:00:00.000Z',
              revision: '1',
            },
          })
          .where(eq(symmySyncAdmissions.admissionId, admissionId));
        expect(yield* context(key).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
        expect((yield* context('fresh-key')).replayIdempotencyDigest).toBeUndefined();
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );
});

it.layer(Layer.merge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  suite.effect(
    'recovers seeded committed stock history from an inactive legacy stockScope route without executing new work',
    () =>
      Effect.gen(function* retiredStockHistory() {
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const admin = yield* openDatabase(connections.admin.connectionString);
        const owner = makeTestOperationOwner({ actions: [retiredReceiptProbe], moduleId: 'integration.symmy' });
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionKeys: [retiredReceiptProbeKey],
            adminConnectionString: Redacted.make(connections.admin.connectionString),
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            authenticationSubjectTypes: ['user', 'api_key'],
            compositionRevision: 'c'.repeat(64),
            managerAuthenticationMethod: 'api_key',
            moduleKeys: ['integration.symmy'],
            ownerRegistration: owner.ownerRegistration,
            runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
          }),
          (value) => value.close().pipe(Effect.orDie),
        );
        const { tenantId } = fixture;
        const caller: OperationalScope = {
          ...fixture.manager,
          audience: 'symmy-integration',
          correlationId: 'retired-stock-history',
        };
        const inventoryRef = inventoryRefFor(tenantId);
        const positionRef = inventoryRef('stock-position');
        const locationRef = inventoryRef('stock-location');
        const unitRef = {
          moduleId: 'commerce.catalog',
          resourceId: crypto.randomUUID(),
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        };
        const routeId = crypto.randomUUID();
        const admissionId = crypto.randomUUID();
        const importInvocationId = crypto.randomUUID();
        const retentionAdmissionId = crypto.randomUUID();
        const key = yield* Schema.decodeUnknownEffect(AdmitSymmySyncPayloadSchema.fields.idempotencyKey)(
          'retired-native-stock',
        );
        const retentionKey = yield* Schema.decodeUnknownEffect(AdmitSymmySyncPayloadSchema.fields.idempotencyKey)(
          'retired-native-stock-retention',
        );
        const rows = yield* Schema.decodeUnknownEffect(SymmyStockRowsSchema)([
          {
            businessObservedAt: '2026-01-01T00:00:00.000Z',
            itemKey: 'legacy-SKU',
            locationKey: 'warehouse',
            quantity: { amount: '12', unitRef },
            revision: '1',
            sourceReference: 'legacy-native-row',
          },
        ]);
        const qualification = {
          customerConfigurationId: 'legacy-configuration',
          externalScope: 'legacy-scope',
          issuer: { backendId: 'legacy-backend', backendKind: 'external_business_system' },
          namespace: 'legacy-stock',
        };
        const template = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
          inventoryBackendId: 'legacy-backend',
          inventorySource: {
            ...qualification,
            locations: [{ locationKey: 'warehouse', stockLocationRef: locationRef }],
            policyRef: inventoryRef('source-provisioning-policy'),
            unitRef,
          },
          items: [
            {
              effects: [{ effectKey: 'stock', operation: stockOperation }],
              itemKey: 'stock',
              source: {
                entityKind: 'STOCK',
                issuerId: 'legacy-source',
                sourceNamespace: 'legacy',
                sourceRecordId: 'enrollment',
              },
            },
          ],
        });
        const facts = yield* Schema.decodeUnknownEffect(SymmyStockPositionFactsSchema)([
          {
            request: { ...qualification, itemKey: 'legacy-SKU', locationKey: 'warehouse' },
            resolution: {
              _tag: 'RESOLVED',
              policyRef: template.inventorySource?.policyRef,
              positionRef,
              stockItemRef: inventoryRef('stock-item'),
              stockLocationRef: locationRef,
              unitRef,
            },
          },
        ]);
        const originalPlan = Option.getOrThrow(
          yield* buildSymmyStockPlan({
            digest: sha256Digest,
            facts,
            idempotencyKey: key,
            receivedAt: DateTime.makeUnsafe('2026-01-01T00:00:00.000Z'),
            rows,
            template,
          }),
        );
        // Preserve the retired wire shape in storage. Neither public retry is allowed to decode it as current enrollment.
        const legacyTemplate = {
          inventoryBackendId: 'legacy-backend',
          items: template.items,
          stockScope: [
            {
              customerConfigurationId: qualification.customerConfigurationId,
              issuerBackendId: 'legacy-backend',
              itemKey: 'legacy-SKU',
              locationKey: 'warehouse',
              namespace: qualification.namespace,
              positionRef,
              scope: qualification.externalScope,
              unitRef,
            },
          ],
        };
        yield* admin.insert(symmyJobRoutes).values({
          active: false,
          fixtureIds: ['INTERNAL_C14'],
          fixturePlan: sql`${JSON.stringify(legacyTemplate)}::jsonb`,
          mappingVersion: 'v1',
          principalId: fixture.manager.principalId,
          routeId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'r1',
          tenantId,
        });
        const [pinned] = yield* admin.execute<{ readonly plan: unknown }>(
          sql`select symmy_integration.pin_symmy_fixture_plan(
        ${JSON.stringify(yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(originalPlan))}::jsonb,
        ${tenantId}::uuid, ${routeId}::uuid, 'r1', 'v1') as plan`,
          'objects',
        );
        const importRequestHash = 'a'.repeat(64);
        const nativePlan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(pinned?.plan);
        const savedPlan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
          ...nativePlan,
          items: nativePlan.items.map((item) => ({
            ...item,
            effects: item.effects.map((effect) => ({
              ...effect,
              authContextRef: fixture.manager.authContextRef,
              executorBindingIncarnation: crypto.randomUUID(),
              executorPrincipalId: fixture.manager.principalId,
              requestHash: importRequestHash,
            })),
          })),
        });
        const [savedEffect] = savedPlan.items[0].effects;
        assert.isDefined(savedEffect);
        const { effectId } = savedEffect.ref;
        const keyDigest = yield* sha256Digest(key);
        const retentionKeyDigest = yield* sha256Digest(retentionKey);
        const intentDigest = yield* sha256Digest(
          JSON.stringify([
            'inventoryStockBatch',
            null,
            'INTERNAL_C14',
            yield* Schema.encodeEffect(Schema.fromJsonString(SymmyStockRowsSchema))(rows),
          ]),
        );
        // PG store/recovery proof: owner commit facts are seeded; Inventory execution and external key redemption are not.
        yield* admin.execute(sql`insert into core.action_invocations
      (action_invocation_id,tenant_id,principal_id,action_key,status,request_hash,auth_context_ref,idempotency_key)
      values
      (${admissionId}::uuid,${tenantId}::uuid,${fixture.manager.principalId}::uuid,
        'integration.symmy.admit-symmy-sync','succeeded',${'b'.repeat(64)},${fixture.manager.authContextRef},'original-admission'),
      (${retentionAdmissionId}::uuid,${tenantId}::uuid,${fixture.manager.principalId}::uuid,
        'integration.symmy.admit-symmy-sync','succeeded',${'c'.repeat(64)},${fixture.manager.authContextRef},'retention-admission'),
      (${importInvocationId}::uuid,${tenantId}::uuid,${fixture.manager.principalId}::uuid,
        'commerce.inventory.import-source-assertion','succeeded',${importRequestHash},${fixture.manager.authContextRef},${effectId})`);
        yield* admin.execute(sql`insert into core.source_execution_fences(tenant_id,admission_invocation_id,state)
      values (${tenantId}::uuid,${admissionId}::uuid,'open'), (${tenantId}::uuid,${retentionAdmissionId}::uuid,'open')`);
        yield* admin.insert(symmySyncAdmissions).values({
          admissionId,
          executionPlan: savedPlan,
          idempotencyDigest: keyDigest,
          intentDigest,
          mappingVersion: 'v1',
          principalId: fixture.manager.principalId,
          routeId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'r1',
          tenantId,
        });
        yield* admin.insert(symmySyncAdmissions).values({
          admissionId: retentionAdmissionId,
          executionPlan: savedPlan,
          idempotencyDigest: retentionKeyDigest,
          intentDigest,
          mappingVersion: 'v1',
          principalId: fixture.manager.principalId,
          routeId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'r1',
          tenantId,
        });
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* cleanupRetiredStock() {
            yield* admin.delete(symmySyncAdmissionAttempts).where(eq(symmySyncAdmissionAttempts.tenantId, tenantId));
            yield* admin.delete(symmySyncAdmissions).where(eq(symmySyncAdmissions.tenantId, tenantId));
            yield* admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId));
          }).pipe(Effect.orDie),
        );
        const runtime = yield* openDatabase(connections.runtime.connectionString);
        const context = (replayIdempotencyKey: string, scope = caller) =>
          withScopedStores(runtime, scope, (store) =>
            store.routeContext({ replayIdempotencyKey, routeKey: 'inventoryStockBatch' }),
          );
        const consume = (payload: typeof AdmitSymmySyncPayloadSchema.Type) =>
          Effect.gen(function* consumeReceipt() {
            return yield* runAction({
              payload,
              principal: fixture.manager,
              registration: retiredReceiptProbe,
              transport: {
                correlationId: crypto.randomUUID(),
                idempotencyKey: crypto.randomUUID(),
                targetModuleKey: 'integration.symmy',
              },
            }).pipe(Effect.provideContext(yield* Layer.build(fixture.layer)));
          }).pipe(Effect.scoped);
        const input = yield* Schema.decodeUnknownEffect(AdmitSymmySyncPayloadSchema)({
          idempotencyKey: key,
          routeKey: 'inventoryStockBatch',
          stock: rows,
        });
        expect(yield* context(key)).toMatchObject({
          allowedOwnerOperations: [],
          replayIdempotencyDigest: keyDigest,
          routeId,
        });
        const recovered = yield* consume(input);
        assert('plan' in recovered);
        expect(recovered).toMatchObject({ admissionId, replayed: true, tenantId });
        expect(recovered.plan.items[0].effects[0]).toMatchObject({
          originalInvocationId: importInvocationId,
          originalInvocationStatus: 'succeeded',
          ref: { effectId, originalTarget: positionRef },
        });
        const denied = (payload: typeof input) => consume(payload).pipe(Effect.flip);
        expect(yield* context('fresh-key').pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
        expect(
          yield* denied(
            yield* Schema.decodeUnknownEffect(AdmitSymmySyncPayloadSchema)({
              ...input,
              idempotencyKey: 'fresh-key',
            }),
          ),
        ).toMatchObject({ code: 'route_denied' });
        expect(
          yield* denied(
            yield* Schema.decodeUnknownEffect(AdmitSymmySyncPayloadSchema)({
              ...input,
              stock: [{ ...rows[0], revision: 'different' }],
            }),
          ),
        ).toMatchObject({ code: 'idempotency_conflict' });
        for (const foreign of [
          makeScope(tenantId, crypto.randomUUID()),
          makeScope(crypto.randomUUID(), fixture.manager.principalId),
          makeScope(tenantId, fixture.manager.principalId, fixture.legalEntityId),
          { ...caller, authMethod: 'session' as const },
        ]) {
          expect(yield* context(key, foreign).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
          expect(
            yield* withScopedStores(runtime, foreign, (store) => store.admitSync(input, crypto.randomUUID())).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ code: 'route_denied' });
        }
        // A logical key cannot select between two historical enrollments, even if their payload digests match.
        const competingRouteId = crypto.randomUUID();
        const competingAdmissionId = crypto.randomUUID();
        yield* admin.insert(symmyJobRoutes).values({
          active: false,
          fixtureIds: ['INTERNAL_C14'],
          fixturePlan: sql`${JSON.stringify(legacyTemplate)}::jsonb`,
          legalEntityId: fixture.legalEntityId,
          mappingVersion: 'v1',
          principalId: fixture.manager.principalId,
          routeId: competingRouteId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'r1',
          tenantId,
        });
        yield* admin.insert(symmySyncAdmissions).values({
          admissionId: competingAdmissionId,
          executionPlan: savedPlan,
          idempotencyDigest: keyDigest,
          intentDigest,
          legalEntityId: fixture.legalEntityId,
          mappingVersion: 'v1',
          principalId: fixture.manager.principalId,
          routeId: competingRouteId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'r1',
          tenantId,
        });
        expect(yield* context(key).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
        // The company-free producer cannot choose a route. An already scoped consumer still names one exact identity.
        expect(yield* consume(input)).toMatchObject({ admissionId, replayed: true });
        yield* admin.delete(symmySyncAdmissions).where(eq(symmySyncAdmissions.admissionId, competingAdmissionId));
        yield* admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.routeId, competingRouteId));
        yield* admin
          .update(symmyJobRoutes)
          .set({ mappingVersion: 'replaced' })
          .where(eq(symmyJobRoutes.routeId, routeId));
        expect(yield* context(key).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
        expect(yield* denied(input)).toMatchObject({ code: 'route_denied' });
        yield* admin.update(symmyJobRoutes).set({ mappingVersion: 'v1' }).where(eq(symmyJobRoutes.routeId, routeId));
        // An open admission fence is not enough to execute an effect which never committed.
        yield* admin.execute(
          sql`update core.action_invocations set status='running' where action_invocation_id=${importInvocationId}::uuid`,
        );
        expect(yield* denied(input)).toMatchObject({ code: 'route_denied' });
        yield* admin.execute(
          sql`update core.action_invocations set status='succeeded' where action_invocation_id=${importInvocationId}::uuid`,
        );
        yield* admin.execute(
          sql`update core.source_execution_fences set state='cancelled' where admission_invocation_id=${admissionId}::uuid`,
        );
        expect(yield* denied(input)).toMatchObject({ code: 'route_denied' });
        // Retention has its own open fence; cancellation of the other admission cannot mask this denial.
        const retentionInput = { ...input, idempotencyKey: retentionKey };
        expect(yield* context(retentionKey)).toMatchObject({ replayIdempotencyDigest: retentionKeyDigest });
        expect(yield* consume(retentionInput)).toMatchObject({ admissionId: retentionAdmissionId, replayed: true });
        yield* admin
          .update(symmySyncAdmissions)
          .set({
            retentionReceipt: {
              authorityReceiptRef: 'purged',
              authorityRevision: '1',
              policyId: 'legacy-stock',
              purgedAt: '2026-01-01T00:00:00.000Z',
              revision: '1',
            },
          })
          .where(eq(symmySyncAdmissions.admissionId, retentionAdmissionId));
        expect(yield* context(retentionKey).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
        expect(yield* denied(retentionInput)).toMatchObject({ code: 'route_denied' });
        const [counts] = yield* admin.execute<{
          readonly active: boolean;
          readonly admissions: number;
          readonly effects: number;
          readonly imports: number;
          readonly writers: number;
        }>(
          sql`select
      (select active from symmy_integration.job_routes where route_id=${routeId}::uuid) as active,
      (select count(*)::integer from symmy_integration.sync_admissions where tenant_id=${tenantId}::uuid) as admissions,
      (select count(*)::integer from symmy_integration.job_effects where tenant_id=${tenantId}::uuid) as effects,
      (select count(*)::integer from core.action_invocations where tenant_id=${tenantId}::uuid
        and action_key='commerce.inventory.import-source-assertion') as imports,
      (select count(*)::integer from core.access_workload_bindings where tenant_id=${tenantId}::uuid
        and workload_key='commerce.inventory.source-write' and status='active') as writers`,
          'objects',
        );
        expect(counts).toEqual({ active: false, admissions: 2, effects: 0, imports: 1, writers: 0 });
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('pins eight unsupported product branches and still rejects nine or a foreign target', () =>
    Effect.gen(function* pinUnsupportedBranches() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const tenantId = crypto.randomUUID();
      const routeId = crypto.randomUUID();
      const kinds = [
        'CategoryHint',
        'AttributeHint',
        'MediaHint',
        'VariantUpdateHint',
        'DescriptiveHint',
        'ClassificationHint',
        'PriceHint',
        'StockProvisioningHint',
      ] as const;
      const branches = kinds.map((kind) => ({ branchKey: kind, kind }));
      const plan = {
        items: [
          {
            effects: [
              {
                effectKey: 'create',
                operation: {
                  entrypointKey: 'commerce.catalog.create-product',
                  moduleId: 'commerce.catalog',
                  schemaVersion: '2',
                },
              },
            ],
            itemKey: 'product',
            source: {
              entityKind: 'PRODUCT',
              issuerId: 'fixture',
              sourceNamespace: 'catalog',
              sourceRecordId: 'product',
            },
            unsupportedBranches: branches,
          },
        ],
      };
      const pin = (value: typeof Schema.Json.Type) =>
        admin.execute<{ readonly plan: unknown }>(
          sql`select symmy_integration.pin_symmy_fixture_plan(
          ${JSON.stringify(value)}::jsonb, ${tenantId}::uuid, ${routeId}::uuid, 'r1', 'v1') as plan`,
          'objects',
        );
      const valid = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)(plan);
      const [row] = yield* pin(
        yield* Schema.decodeUnknownEffect(Schema.Json)(
          yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(valid),
        ),
      );
      const pinned = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(row?.plan);
      const actual = pinned.items[0]?.unsupportedBranches;
      expect(actual?.map(({ branchKey, kind }) => ({ branchKey, kind }))).toEqual(branches);
      expect(new Set(actual?.map(({ branchId }) => branchId)).size).toBe(8);

      const [item] = plan.items;
      assert.isDefined(item);
      const nine = {
        ...plan,
        items: [{ ...item, unsupportedBranches: [...branches, { branchKey: 'TaxHint', kind: 'TaxHint' }] }],
      };
      const failure = yield* pin(nine).pipe(Effect.flip);
      expect(Option.getOrThrow(findPostgresFailure(failure))).toMatchObject({ code: '22023' });

      const [effect] = item.effects;
      assert.isDefined(effect);
      const foreign = {
        ...plan,
        items: [
          {
            ...item,
            effects: [
              {
                ...effect,
                originalTarget: {
                  moduleId: 'commerce.catalog',
                  resourceId: crypto.randomUUID(),
                  resourceType: 'commerce.catalog.product',
                  tenantId: crypto.randomUUID(),
                },
              },
            ],
          },
        ],
      };
      const scopeFailure = yield* pin(foreign).pipe(Effect.flip);
      expect(Option.getOrThrow(findPostgresFailure(scopeFailure))).toMatchObject({ code: '22023' });
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );
});
