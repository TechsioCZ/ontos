import {
  DATABASE_POOLS,
  TrustedPrincipalContextSchema,
  ScopedRoutineInvocationError,
  defineAction,
  defineTenantModuleEntrypoint,
  findPostgresFailure,
  loadDatabaseConnectionPair,
  runAction,
} from '@app/core-runtime';
import type { ActionHandlerContext, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { staffFirstBuildScope } from '@app/core-runtime/search/foundation/staff-first-build';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { installOperationalScope, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { ProvisionSourceStockItemPayloadSchema } from '@app/inventory/source-provisioning';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, DateTime, Effect, Layer, Option, Redacted, Result, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { symmyJobStaffRecord } from '../../src/persistence/symmy-staff-records.ts';
import { importJobStaffIndexUnit } from '../../src/search/import-job.staff-index.ts';
import {
  SymmyJobExecutionPersistence,
  SymmyJobExecutionPersistenceLive,
} from '../../src/services/symmy-job-execution-persistence.service.ts';
import { writeSymmyJobStaffEntry } from '../../src/services/symmy-staff-index.service.ts';
import { symmyIntegrationStaffSearchDeployment } from '../../src/staff-search.registrations.ts';
import type { SymmyPinnedEffect } from '../../shared/domain/symmy-job-execution.ts';
import {
  SymmyFixtureExecutionPlanSchema,
  SymmyOwnerReceiptSchema,
  SymmyPinnedEffectSchema,
  SymmyPinnedJobPlanSchema,
} from '../../shared/domain/symmy-job-execution.ts';
import { SymmyCustomerRowsSchema } from '../../shared/domain/symmy-customer-batch.ts';
import { projectSymmyOrganizationAcceptedEffect } from '../../shared/domain/symmy-source-organization-projections.ts';
import {
  addContactOperation,
  buildSymmyCustomerPlan,
  counterpartyProfileOperation,
  createPartyOperation,
  onboardOperation,
  replaceIdentifierOperation,
  retailProfileOperation,
  updatePartyOperation,
} from '../../src/persistence/symmy-customer-plan.ts';
import { SymmyStockPositionFactsSchema, SymmyStockRowsSchema } from '../../shared/domain/symmy-stock-batch.ts';
import { AdmitSymmySyncPayloadSchema, AdmitSymmySyncResultSchema } from '../../shared/actions/admit-symmy-sync.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRoutes,
  symmySyncAdmissionAttempts,
  symmySyncAdmissions,
} from '../../src/db/schema.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { SymmyJobStoreError, symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { makeTestOperationOwner } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { buildSymmyStockPlan, stockOperation } from '../../src/persistence/symmy-stock-plan.ts';
import { encodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import { SymmyCatalogPricingInventoryReceiptSchema } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import { AdmitSymmyJobPayloadSchema, AdmitSymmyJobResultSchema } from '../../shared/domain/symmy-job-admission.ts';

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

/** The pinned effect with its resolved command and target. */
const pinnedWith = (effect: SymmyPinnedEffect, intent: Schema.Json, originalTarget: Schema.Json) => {
  const encoded = Schema.encodeSync(SymmyPinnedEffectSchema)(effect);
  const ref = { ...encoded.ref, originalTarget };
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({ ...encoded, intent, ref });
};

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

const jobAdmissionProbeKey = 'integration.symmy.job-storage.admission-probe';
const jobAdmissionProbePayload = Schema.Struct({
  fixtureId: Schema.requiredKey(AdmitSymmyJobPayloadSchema.fields.fixtureId),
  idempotencyKey: AdmitSymmyJobPayloadSchema.fields.idempotencyKey,
  routeKey: Schema.Literals(['productsBatch', 'customersBatch']),
});
const jobAdmissionProbe = defineAction(
  {
    accessDeclaration: {
      key: jobAdmissionProbeKey,
      kind: 'action',
      modes: ['run'],
      placement: { group: 'native-fixture', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${jobAdmissionProbeKey}.access.v1` },
    actionKey: jobAdmissionProbeKey,
    auditProfile: 'standard',
    domainErrorSchema: SymmyJobStoreError,
    domainEvents,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: jobAdmissionProbeKey,
      moduleKey: 'integration.symmy',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'integration.symmy',
    payloadSchema: jobAdmissionProbePayload,
    policies: [],
    resultSchema: AdmitSymmyJobResultSchema,
    schemaVersion: '1',
  },
  (payload: typeof jobAdmissionProbePayload.Type, context: ActionHandlerContext<typeof domainEvents, AdmissionStore>) =>
    context.services
      .admit(payload, context.actionInvocationId, () => Effect.succeed(Option.none()))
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
  readonly connectionString: string;
  readonly effectId: string;
  readonly jobId: string;
  readonly resolutionJson: string;
  readonly scope: OperationalScope;
  readonly token: string;
  readonly version: number | null;
}) =>
  Effect.scoped(
    Effect.gen(function* nativeSqlGuard() {
      const database = yield* openDatabase(input.connectionString);
      const rows = yield* database.transaction((transaction) =>
        Effect.gen(function* scopedSqlGuard() {
          yield* installOperationalScope(transaction, input.scope);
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
    }),
  );

const withScopedStores = <A, E>(
  connectionString: string,
  caller: OperationalScope,
  run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>,
) =>
  openDatabase(connectionString).pipe(
    Effect.flatMap((database) =>
      database.transaction((transaction) =>
        Effect.gen(function* transactionStores() {
          const executor = yield* installOperationalScope(transaction, caller);
          const admission = yield* symmyJobStoreFactory(executor, caller);
          return yield* run(admission, symmyJobExecutionStore(executor));
        }),
      ),
    ),
    Effect.scoped,
  );

const gtinOperationFor = (mode: string) => {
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
  return childOperation;
};

const jobAdmissionFixture = Effect.gen(function* jobAdmissionFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const owner = makeTestOperationOwner({ actions: [jobAdmissionProbe], moduleId: 'integration.symmy' });
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionKeys: [jobAdmissionProbeKey],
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
    sql`select trust.register_source_execution_gated_action(${jobAdmissionProbeKey},'integration.symmy')`,
    'objects',
  );
  const scope: OperationalScope = {
    ...fixture.manager,
    audience: 'symmy-integration',
    correlationId: 'job-storage',
  };
  const routeId = crypto.randomUUID();
  const lifecyclePolicy = { policyId: 'job-storage-retention', revision: 'v1' };
  const configuration = ConfigProvider.orElse(
    ConfigProvider.fromUnknown({
      ONTOS_SYMMY_JOB_RETENTION_POLICIES: JSON.stringify([
        {
          ...lifecyclePolicy,
          governanceLegalEntityId: fixture.legalEntityId,
          retentionMs: 86_400_000,
          routeId,
          targetLegalEntityId: null,
          tenantId,
        },
      ]),
    }),
    ConfigProvider.fromEnv(),
  );
  const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
    withScopedStores(connections.runtime.connectionString, scope, run);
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
  const admit = Effect.fn('JobStorageFixture.admit')(function* admit(
    fixtureId: string,
    routeKey: typeof jobAdmissionProbePayload.Type.routeKey,
    fixturePlan: typeof SymmyFixtureExecutionPlanSchema.Type,
  ) {
    yield* admin
      .insert(symmyJobRoutes)
      .values({
        active: true,
        fixtureIds: [fixtureId],
        fixturePlan,
        lifecyclePolicy,
        mappingVersion: 'job-mapping',
        principalId: scope.principalId,
        routeId,
        routeKey,
        routeRevision: 'job-r1',
        tenantId,
      })
      .onConflictDoUpdate({
        set: { fixtureIds: [fixtureId], fixturePlan },
        target: [symmyJobRoutes.tenantId, symmyJobRoutes.routeId],
      });
    return yield* runAction({
      payload: { fixtureId, idempotencyKey: fixtureId, routeKey },
      principal: fixture.manager,
      registration: jobAdmissionProbe,
      transport: {
        correlationId: crypto.randomUUID(),
        idempotencyKey: fixtureId,
        targetModuleKey: 'integration.symmy',
      },
    }).pipe(Effect.provide(fixture.layer), Effect.provideService(ConfigProvider.ConfigProvider, configuration));
  });
  return { admin, admit, connections, legalEntityId: fixture.legalEntityId, routeId, scope, scoped, tenantId };
});

const staffWriters = CoreSearchStaffWritersLive({
  registrations: symmyIntegrationStaffSearchDeployment,
  writerModuleKey: importJobStaffIndexUnit.writerModuleKey,
});

it.live(
  'commits worker staff entries identical to the canonical job projection across retries and expired leases',
  () =>
    Effect.gen(function* staffParity() {
      const { admin, admit, connections, scope, scoped, tenantId } = yield* jobAdmissionFixture;
      const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
      yield* owner.executor.transaction((transaction) =>
        provisionOntosSearchStaffCorpus(transaction, {
          moduleKey: importJobStaffIndexUnit.moduleId,
          registrations: symmyIntegrationStaffSearchDeployment,
          tenantId,
        }),
      );
      const runtime = yield* openDatabase(connections.runtime.connectionString);
      const persistence = yield* SymmyJobExecutionPersistence;
      const run = <A, E>(
        work: (store: ExecutionStore, tx: ScopedTransactionExecutor) => Effect.Effect<A, E>,
        caller = scope,
      ) =>
        runtime.transaction((raw) =>
          Effect.gen(function* execute() {
            const tx = yield* installOperationalScope(raw, caller);
            return yield* work(persistence.storeFor(tx, caller.tenantId), tx);
          }),
        );
      // Provisioning leaves the unit without a serving epoch. Publish the empty tenant before admission.
      const unit = importJobStaffIndexUnit;
      const buildScope = yield* staffFirstBuildScope(unit.moduleId, crypto.randomUUID(), tenantId);
      const writers = yield* CoreSearchStaffWriters.pipe(Effect.provide(staffWriters));
      yield* run(
        (_, tx) =>
          Effect.gen(function* publishEmptyUnit() {
            const writer = yield* writers.forTransaction(tx);
            const { buildingEpoch, servingEpoch } = yield* writer.changeEpoch(
              { kind: 'begin-first', unit },
              buildScope,
            );
            assert.isDefined(buildingEpoch);
            yield* writer.changeEpoch(
              { expectedEpoch: servingEpoch, kind: 'flip', nextEpoch: buildingEpoch, unit },
              buildScope,
            );
          }),
        buildScope,
      );
      const plan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
        items: ['first', 'second'].map((itemKey) => ({
          effects: [
            {
              effectKey: 'create',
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
          source: { entityKind: 'product', issuerId: 'fixture', sourceNamespace: 'catalog', sourceRecordId: itemKey },
          unsupportedBranches: [{ branchKey: 'CategoryHint', kind: 'CategoryHint' }],
        })),
      });
      const { jobId } = yield* admit('staff-parity', 'productsBatch', plan);
      const job = Option.getOrThrow(yield* scoped((_, store) => store.load(jobId)));
      const [first, second] = job.effects.map(({ effect }) => effect.ref.effectId);
      assert.isDefined(first);
      assert.isDefined(second);
      const served = (id: string) =>
        admin.execute(
          sql`
      select v.tenant_id as tenant, v.version::text as version, v.revision::text as revision
      from core.search_structured_staff_versions v
      join core.search_structured_units u using (tenant_id, scope_id, unit_id)
      join core.search_structured_entries e on e.entry_id = v.entry_id
      where v.resource_id = ${id} and u.source_resource_type = ${importJobStaffIndexUnit.resourceType}
        and v.unit_epoch = u.serving_epoch and v.live`,
          'objects',
        );
      const parity = Effect.fnUntraced(function* parity(status: string) {
        const canonical = Option.getOrThrow(yield* run((_, tx) => symmyJobStaffRecord(tx, jobId)));
        expect(canonical.record.status).toBe(status);
        expect(yield* served(jobId)).toMatchObject([{ tenant: tenantId, version: String(canonical.version) }]);
        // Core refuses an equal-version replay unless the whole logical entry has the same fingerprint.
        expect(
          yield* run((_, tx) => writeSymmyJobStaffEntry(tx, scope, jobId).pipe(Effect.provide(staffWriters))),
        ).toEqual({ applied: false });
      });
      const token = crypto.randomUUID();
      const held = yield* run((store) => store.claim(jobId, first, token));
      expect(held.mode).toBe('execute');
      yield* parity('running');
      const before = yield* served(jobId);
      const missing = crypto.randomUUID();
      expect(yield* run((store) => store.markBlocked(missing, first, token, held.version))).toBe(false);
      expect(yield* served(missing)).toEqual([]);
      expect(
        yield* run(
          (store) => store.markBlocked(jobId, first, token, held.version),
          makeScope(crypto.randomUUID(), crypto.randomUUID()),
        ),
      ).toBe(false);
      expect(yield* run((store) => store.markBlocked(jobId, first, token, held.version + 1))).toBe(false);
      expect(yield* served(jobId)).toEqual(before);
      yield* admin
        .update(symmyJobEffects)
        .set({ leaseUntil: new Date(0) })
        .where(eq(symmyJobEffects.effectId, first));
      const otherToken = crypto.randomUUID();
      const other = yield* run((store) => store.claim(jobId, second, otherToken));
      expect(other.mode).toBe('execute');
      yield* parity('indeterminate');
      const retryToken = crypto.randomUUID();
      const retry = yield* run((store) => store.claim(jobId, first, retryToken));
      expect(retry.mode).toBe('recover');
      yield* parity('running');
      const settle = (effectId: string, claimToken: string, version: number) =>
        run((store) =>
          store.settle(
            jobId,
            effectId,
            claimToken,
            version,
            Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
              effectId,
              owner: 'integration.symmy',
              status: 'accepted_change',
            }),
          ),
        );
      expect(yield* settle(first, retryToken, retry.version)).toBe(true);
      yield* parity('running');
      expect(yield* settle(second, otherToken, other.version)).toBe(true);
      yield* parity('completed_partial');
    }).pipe(
      Effect.scoped,
      Effect.provide(SymmyJobExecutionPersistenceLive.pipe(Layer.provide(staffWriters))),
      Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer)),
    ),
);

it.live('persists only the exact admitted GTIN on its declared settled Product and Variant receipts', () =>
  Effect.gen(function* nativeGtinResolution() {
    const { admin, admit, connections, routeId, scope, scoped, tenantId } = yield* jobAdmissionFixture;
    const authContextRef = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(scope.authContextRef);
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
      const childOperation = gtinOperationFor(mode);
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
      const admitted = yield* admit(fixtureId, 'productsBatch', fixturePlan);
      const [actualAdmission] = yield* admin.execute<{ action_key: string; actor: string; status: string }>(
        sql`
        select invocation.action_key,invocation.status,invocation.principal_id::text as actor
        from symmy_integration.import_jobs job join core.action_invocations invocation
          on invocation.tenant_id=job.tenant_id and invocation.action_invocation_id=job.admission_invocation_id
        where job.tenant_id=${tenantId} and job.job_id=${admitted.jobId}`,
        'objects',
      );
      expect(actualAdmission).toEqual({
        action_key: jobAdmissionProbeKey,
        actor: scope.principalId,
        status: 'succeeded',
      });
      const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
      const parents = job.plan.items
        .flatMap(({ effects }) => effects)
        .filter(({ effectKey }) => effectKey !== 'variant-gtin');
      for (const effect of parents) {
        const token = crypto.randomUUID();
        const claim = yield* scoped((_admission, execution) => execution.claim(job.jobId, effect.ref.effectId, token));
        yield* scoped((_admission, execution) =>
          execution.recordOwnerRequest(job.jobId, effect.ref.effectId, token, claim.version, {
            authContextRef,
            executorPrincipalId: scope.principalId,
            requestHash: 'a'.repeat(64),
          }),
        );
        const receipt = Schema.decodeUnknownSync(SymmyCatalogPricingInventoryReceiptSchema)(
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
      if (mode === 'initial') {
        const [stored] = yield* admin
          .select({ plan: symmyImportJobs.executionPlan })
          .from(symmyImportJobs)
          .where(eq(symmyImportJobs.jobId, admitted.jobId));
        assert.isDefined(stored);
        assert.isNotNull(stored.plan);
        const pin = stored.plan.items
          .flatMap(({ effects }) => effects)
          .find(({ effectKey }) => effectKey === 'variant-gtin');
        expect(pin).toMatchObject({ effectSha256: expect.stringMatching(/^[0-9a-f]{64}$/u), ref: gtin.ref });
        expect(pin).not.toHaveProperty('intent');
        expect(gtin).toMatchObject({ intent: dependentIntent });
        // A separate store transaction must hit Symmy's saved receipt, not Core's cached Action result.
        const replay = yield* scoped((admission) =>
          admission.admit({ fixtureId, idempotencyKey: fixtureId, routeKey: 'productsBatch' }),
        );
        expect(replay).toEqual({ ...admitted, executionReady: true, inserted: false });
      }
      const token = crypto.randomUUID();
      const claim = yield* scoped((_admission, execution) => execution.claim(job.jobId, gtin.ref.effectId, token));
      const payload = {
        ...facts,
        code: '4006381333931',
        expectedRevision: 0,
        target: { kind: 'VARIANT', tenantId, variantId: selectedVariant.resourceId },
      };
      const native = { _tag: 'CatalogConfirmGtin', payload, productRef };
      const originalEncoded = Schema.encodeSync(SymmyPinnedEffectSchema)(gtin);
      const recordNativeSql = (resolutionJson: string, version: number | null) =>
        recordGtinResolutionSql({
          connectionString: connections.runtime.connectionString,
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
        const encoded = Schema.encodeSync(SymmyPinnedEffectSchema)(resolved);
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
        if (mode === 'initial') {
          const context = scoped((admission) =>
            admission.routeContext({ replayIdempotencyKey: fixtureId, routeKey: 'productsBatch' }),
          );
          const active = yield* context;
          expect(active).toMatchObject({ allowedOwnerOperations: [], issuerId: 'fixture', sourceNamespace: 'catalog' });
          // With no current template, replay has only the stored plan to identify the original source.
          yield* admin.update(symmyJobRoutes).set({ fixturePlan: null }).where(eq(symmyJobRoutes.routeId, routeId));
          expect(yield* context).toEqual(active);
          const reloaded = yield* scoped((_admission, execution) => execution.load(admitted.jobId));
          expect(Option.getOrThrow(reloaded).plan).toEqual(job.plan);
        }
      }
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer))),
);

it.effect(
  'pins bounded plans and fences every original effect across leases, concurrent sessions, and route changes',
  () =>
    Effect.gen(function* verifyLedger() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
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
      const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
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
      ) => withScopedStores(connections.runtime.connectionString, caller, run);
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
      expect(yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))).toHaveLength(2);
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
      const accepted = Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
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

      const tokens = [crypto.randomUUID(), crypto.randomUUID()];
      const claims = yield* Effect.all(
        tokens.map((token) =>
          scoped((_admission, execution) => execution.claim(job.jobId, uncertain.ref.effectId, token)),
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
          execution.markIndeterminate(
            job.jobId,
            uncertain.ref.effectId,
            winnerToken,
            winnerClaim.version,
            'unavailable',
          ),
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
        Option.getOrUndefined(expired)?.effects.find(({ effect }) => effect.ref.effectId === uncertain.ref.effectId)
          ?.state,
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
        (yield* scoped((_admission, execution) =>
          execution.claim(job.jobId, pending.ref.effectId, crypto.randomUUID()),
        )).mode,
      ).toBe('blocked');
      const recovered = Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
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
        (yield* scoped((_admission, execution) =>
          execution.claim(job.jobId, pending.ref.effectId, crypto.randomUUID()),
        )).mode,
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
      const pendingInvalid = Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.live('keeps organization evidence readable from a newly admitted mixed plan without copying personal intents', () =>
  Effect.gen(function* mixedCustomerPlan() {
    const { admin, admit, legalEntityId, routeId, scoped, tenantId } = yield* jobAdmissionFixture;
    const operations = [
      createPartyOperation,
      onboardOperation,
      counterpartyProfileOperation,
      retailProfileOperation,
      addContactOperation,
      updatePartyOperation,
      replaceIdentifierOperation,
    ];
    const template = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      items: [
        {
          effects: operations.map((operation, index) => ({ effectKey: `enrolled-${index}`, operation })),
          itemKey: 'customer',
          source: {
            entityKind: 'CUSTOMER',
            issuerId: 'fixture',
            sourceNamespace: 'customers',
            sourceRecordId: 'template',
          },
        },
      ],
    });
    const rows = yield* Schema.decodeUnknownEffect(SymmyCustomerRowsSchema)([
      {
        addresses: [],
        businessName: 'Acme',
        contacts: [{ preferred: true, type: 'EMAIL', value: 'private@example.test' }],
        customerId: 'company',
        kind: 'ORGANIZATION',
        officialIdentifiers: [],
      },
      {
        addresses: [],
        contacts: [],
        customerId: 'person',
        firstName: 'PrivateName',
        kind: 'PERSON',
        lastName: 'Nováková',
        officialIdentifiers: [],
      },
    ]);
    const fixtureId = 'mixed-customer-pins';
    const built = Option.getOrThrow(
      yield* buildSymmyCustomerPlan({
        authority: { mappingRevision: 'job-mapping', routeId, routeRevision: 'job-r1' },
        digest: sha256Digest,
        facts: { customers: [] },
        idempotencyKey: fixtureId,
        legalEntityId,
        receivedAt: DateTime.makeUnsafe('2026-11-16T10:00:00.000Z'),
        rows,
        template,
        tenantId,
      }),
    );
    const [company, ...personal] = built.items;
    const [create] = company.effects;
    assert.isDefined(create);
    const match = {
      effectKey: 'party-match',
      intent: { ...create.intent, _tag: 'PartyMatch' },
      operation: { ...createPartyOperation, entrypointKey: 'party.registry.match-party' },
    };
    const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      items: [{ ...company, effects: [...company.effects, match] }, ...personal],
    });
    const { jobId } = yield* admit(fixtureId, 'customersBatch', fixturePlan);
    // The previous reader decodes the plan column directly, without restoring from job_effects.
    const [row] = yield* admin
      .select({ plan: symmyImportJobs.executionPlan })
      .from(symmyImportJobs)
      .where(eq(symmyImportJobs.jobId, jobId));
    assert.isDefined(row);
    assert.isNotNull(row.plan);
    const direct = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(row.plan);
    const { plan } = Option.getOrThrow(yield* scoped((_, execution) => execution.load(jobId)));
    expect(direct.items[0].effects).toHaveLength(5);
    for (const effect of direct.items[0].effects) {
      const projection = yield* projectSymmyOrganizationAcceptedEffect(direct, effect);
      // The later names write states no organization evidence, so it is pinned like any personal effect.
      expect(Option.isSome(projection)).toBe(effect.effectKey !== 'party-names');
      expect(projection).toEqual(yield* projectSymmyOrganizationAcceptedEffect(plan, effect));
    }
    const pins = row.plan.items.slice(1).flatMap(({ effects }) => effects);
    expect(pins).toHaveLength(4);
    for (const pin of pins) {
      expect(pin).not.toHaveProperty('intent');
      expect(pin).toHaveProperty('effectSha256');
    }
    for (const value of ['PrivateName', 'private@example.test']) {
      expect(JSON.stringify(row.plan)).not.toContain(value);
      expect(JSON.stringify(plan)).toContain(value);
    }

    // Removing the personal siblings must not disable verification of the same business evidence.
    const companyOnly = yield* admit('organization-only', 'customersBatch', { items: [fixturePlan.items[0]] });
    const [inline] = yield* admin
      .select({ plan: symmyImportJobs.executionPlan })
      .from(symmyImportJobs)
      .where(eq(symmyImportJobs.jobId, companyOnly.jobId));
    assert.isDefined(inline);
    assert.isNotNull(inline.plan);
    for (const effect of inline.plan.items[0].effects) {
      expect([effect.effectKey, 'effectSha256' in effect]).toEqual([
        effect.effectKey,
        effect.effectKey === 'party-names',
      ]);
    }
    const loadCompany = scoped((_, execution) => execution.load(companyOnly.jobId));
    const [original] = Option.getOrThrow(yield* loadCompany).plan.items[0].effects;
    assert.isDefined(original);
    expect(original).toHaveProperty('intent.payload.candidate.businessName', 'Acme');
    const { effectId } = original.ref;
    yield* admin
      .update(symmyJobEffects)
      .set({
        effect: sql`jsonb_set(${symmyJobEffects.effect}, '{intent,payload,candidate,businessName}', '"Other"'::jsonb)`,
      })
      .where(eq(symmyJobEffects.effectId, effectId));
    expect(yield* loadCompany.pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
    expect(
      yield* scoped((_, execution) => execution.claim(companyOnly.jobId, effectId, crypto.randomUUID())),
    ).toMatchObject({
      effect: Option.none(),
      mode: 'blocked',
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer))),
);

it.effect('reads inline and compact customer plans identically and refuses a substituted original intent', () =>
  Effect.gen(function* verifyCustomerPins() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* openDatabase(connections.admin.connectionString);
    const tenantId = crypto.randomUUID();
    const scope = makeScope(tenantId, crypto.randomUUID());
    const routeId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const effectId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const route = {
      mappingVersion: 'map-1',
      principalId: scope.principalId,
      routeId,
      routeKey: 'customersBatch' as const,
      routeRevision: 'route-1',
      tenantId,
    };
    const fixtureId = 'customer-pin';
    const original = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      effectKey: 'party-create',
      intent: {
        _tag: 'PartyCreate',
        payload: {
          candidate: {
            evidenceRefs: [],
            firstName: 'PrivateName',
            lastName: 'Nováková',
            officialIdentifiers: [],
            partyType: 'PERSON',
            provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: routeId },
            validFrom: '2026-11-07T00:00:00.000Z',
          },
        },
      },
      itemId,
      ref: {
        effectId,
        mappingVersion: route.mappingVersion,
        occurrence: {
          occurrenceId: crypto.randomUUID(),
          record: {
            entityKind: 'CUSTOMER',
            issuerId: 'internal',
            route: { integrationRouteId: routeId, tenantId },
            sourceNamespace: 'fixtures',
            sourceRecordId: 'record-1',
          },
        },
        operation: { entrypointKey: 'party.registry.create-party', moduleId: 'party.registry', schemaVersion: '1' },
        routeRevision: route.routeRevision,
      },
    });
    const plan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
      items: [
        { effects: [original], itemId, itemKey: 'customer-0' },
        {
          effects: [],
          itemId: crypto.randomUUID(),
          itemKey: 'customer-1',
          unsupportedBranches: [{ branchId: crypto.randomUUID(), branchKey: 'customer', kind: 'CustomerHint' }],
        },
      ],
    });
    yield* Effect.addFinalizer(() =>
      admin
        .delete(symmyJobEffects)
        .where(eq(symmyJobEffects.jobId, jobId))
        .pipe(
          Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.jobId, jobId))),
          Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.routeId, routeId))),
          Effect.orDie,
        ),
    );
    yield* admin.insert(symmyJobRoutes).values({ ...route, active: true, fixtureIds: [fixtureId] });
    yield* admin.insert(symmyImportJobs).values({
      ...route,
      executionPlan: plan,
      fixtureId,
      idempotencyDigest: 'a'.repeat(64),
      intentDigest: 'b'.repeat(64),
      jobId,
      phase: 'admitted',
    });
    yield* admin.insert(symmyJobEffects).values({
      effect: original,
      effectId,
      effectKey: original.effectKey,
      itemId,
      jobId,
      state: 'planned',
      tenantId,
    });
    const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
      withScopedStores(connections.runtime.connectionString, scope, run);
    const load = scoped((_, execution) => execution.load(jobId));
    const poll = scoped((admission) => admission.poll(jobId));
    const legacy = Option.getOrThrow(yield* load);
    expect(legacy.plan).toEqual(plan);
    const publicResult = yield* poll;
    const [stored] = yield* admin
      .update(symmyImportJobs)
      .set({
        executionPlan: sql`symmy_integration.compact_symmy_job_plan(${symmyImportJobs.executionPlan}, '[]'::jsonb)`,
      })
      .where(eq(symmyImportJobs.jobId, jobId))
      .returning({
        erasesIdentically: sql<boolean>`symmy_integration.erase_symmy_plan_payload(${symmyImportJobs.executionPlan})
          = symmy_integration.erase_symmy_plan_payload(${JSON.stringify(plan)}::jsonb)`,
        plan: symmyImportJobs.executionPlan,
      });
    expect(stored?.plan?.items[0].effects[0]).not.toHaveProperty('intent');
    expect(JSON.stringify(stored?.plan)).not.toContain('PrivateName');
    expect(stored?.erasesIdentically).toBe(true);
    expect(Option.getOrThrow(yield* load)).toEqual(legacy);
    expect(yield* poll).toEqual(publicResult);

    // Same id, key, dependencies and owner operation, but not the command the admission authorized.
    yield* admin
      .update(symmyJobEffects)
      .set({
        effect: sql`jsonb_set(${symmyJobEffects.effect}, '{intent,payload,candidate,firstName}', '"Other"'::jsonb)`,
      })
      .where(eq(symmyJobEffects.effectId, effectId));
    expect(yield* load.pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
    const claim = (token: string) => scoped((_, execution) => execution.claim(jobId, effectId, token));
    expect(yield* claim(crypto.randomUUID())).toMatchObject({ effect: Option.none(), mode: 'blocked' });
    yield* admin.update(symmyJobEffects).set({ effect: original }).where(eq(symmyJobEffects.effectId, effectId));
    const token = crypto.randomUUID();
    const first = yield* claim(token);
    expect(first).toMatchObject({ effect: Option.some(original), mode: 'execute' });
    expect(yield* scoped((_, execution) => execution.markIndeterminate(jobId, effectId, token, first.version))).toBe(
      true,
    );
    expect(yield* claim(crypto.randomUUID())).toMatchObject({ effect: Option.some(original), mode: 'recover' });
    yield* admin.delete(symmyJobEffects).where(eq(symmyJobEffects.jobId, jobId));
    expect(yield* load.pipe(Effect.flip)).toMatchObject({ code: 'unavailable' });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.effect('polls items[n] as request item n when a customer plans a contact item of its own', () =>
  Effect.gen(function* verifyRequestOrder() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* openDatabase(connections.admin.connectionString);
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
    const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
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
      withScopedStores(connections.runtime.connectionString, scope, run);
    const admitted = yield* scoped((admission) =>
      admission.admit({ fixtureId: 'internal-order', idempotencyKey: 'internal-order-key', routeKey: 'productsBatch' }),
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
    const settle = (effectId: string, status: 'accepted_change' | 'denied') =>
      Effect.gen(function* settleEffect() {
        const token = crypto.randomUUID();
        const claim = yield* scoped((_admission, execution) => execution.claim(job.jobId, effectId, token));
        const outcome = Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)(
          status === 'denied'
            ? { owner: 'integration.symmy', status }
            : { effectId, owner: 'integration.symmy', status },
        );
        expect(
          yield* scoped((_admission, execution) =>
            execution.settle(job.jobId, effectId, token, claim.version, outcome),
          ),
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
    yield* settle(secondEffect.ref.effectId, 'accepted_change');
    const settled = Option.getOrThrow(yield* scoped((admission) => admission.poll(admitted.jobId)));
    expect(settled.phase).toBe('completed_partial');
    expect(settled.items.map(({ itemId }) => itemId)).toEqual([customer.itemId, second.itemId]);
    expect(settled.items.map(({ effects }) => effects.map(({ status }) => status))).toEqual([
      ['accepted_change', 'denied'],
      ['accepted_change'],
    ]);
    return yield* Effect.void;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.live('records the company ICO resolved onto the profile of its own item, and refuses any other resolution', () =>
  Effect.gen(function* verifyIcoResolution() {
    const { admin, admit, scoped, tenantId } = yield* jobAdmissionFixture;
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
      source: { issuer: 'internal-issuer', namespace: 'internal-fixtures', recordType: 'customer', routeRef: 'route' },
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
    const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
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
              intent: dependent,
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
    const admitted = yield* admit('internal-ico', 'customersBatch', fixturePlan);
    const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
    const [profile, ico] = job.plan.items[0]?.effects ?? [];
    if (profile === undefined || ico === undefined) {
      return yield* Effect.die('the customer item must plan the profile and its ICO');
    }
    expect(ico).toMatchObject({ intent: dependent });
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
    const resolution = {
      intent: {
        _tag: 'OrganizationCustomerProfileIco',
        payload: { ...dependent.payload, effectId: ico.ref.effectId, profileRef },
        sourceReference,
      },
      originalTarget: profileRef,
    };
    const resolved = pinnedWith(ico, resolution.intent, resolution.originalTarget);
    const resolvedJson = Schema.encodeSync(SymmyPinnedEffectSchema)(resolved);
    for (const malformedIntent of [undefined, {}, { _tag: null }, null, 'not-an-object', { _tag: 'UnknownIntent' }]) {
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
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer))),
);

/*
 * Every command the Catalog and category adapters resolve, and every Catalog receipt they keep, recorded through the
 * real routines. A step the routine does not know refuses the whole item at execution.
 */
it.effect('records every command and receipt the Catalog adapters resolve', () =>
  Effect.gen(function* verifyCatalogResolutions() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* openDatabase(connections.admin.connectionString);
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
    const catalog = 'commerce.catalog';
    const refOf = (resourceType: string, moduleId = catalog) => ({
      moduleId,
      resourceId: crypto.randomUUID(),
      resourceType: `${moduleId}.${resourceType}`,
      tenantId,
    });
    const productRef = refOf('product');
    const variantRef = refOf('variant');
    const categoryRef = refOf('product-category');
    const parent = { effectKey: 'product-create', itemKey: 'product-0' };
    const dependent = (request: Readonly<Record<string, Schema.Json>>) => ({
      _tag: 'CatalogProductDependentEffect',
      parent,
      request,
    });
    const payload = { reason: 'Symmy product import' };
    const onProduct = (tag: string) => ({ _tag: tag, payload: { ...payload, productRef } });
    interface Case {
      readonly admitted: Schema.Json;
      readonly moduleId?: string;
      readonly resolved: Schema.Json;
      readonly target?: Schema.Json;
    }
    const step = (tag: string, name: string, resolvedTag: string): Case => ({
      admitted: dependent({ _tag: tag, step: name }),
      resolved: onProduct(resolvedTag),
      target: productRef,
    });
    const named = (request: string, resolvedTag: string): Case => ({
      admitted: dependent({ _tag: request, payload }),
      resolved: onProduct(resolvedTag),
      target: productRef,
    });
    const readinessSteps = [
      ['AXES', 'CatalogReadinessAxes'],
      ['CONFIRM', 'CatalogReadinessConfirm'],
      ['ACTIVATE', 'CatalogUpdateProduct'],
      ['UNTYPED', 'CatalogReadinessUntyped'],
    ] as const;
    const cases: readonly Case[] = [
      ...readinessSteps.map(([name, resolvedTag]) => step('HeldCatalogReadiness', name, resolvedTag)),
      step('HeldCatalogReadiness', 'RETIRE', 'CatalogRetireProduct'),
      ...readinessSteps.map(([name, resolvedTag]) => step('CatalogReadiness', name, resolvedTag)),
      step('CatalogReadiness', 'NAME', 'CatalogReadinessName'),
      step('CatalogReadiness', 'UNIT', 'CatalogReadinessUnit'),
      named('UpdateProduct', 'CatalogUpdateProduct'),
      named('SetProductLocalizedFacts', 'CatalogReadinessName'),
      named('SetProductSupplementaryFacts', 'CatalogSetProductSupplementaryFacts'),
      named('SetProductCategories', 'CatalogSetProductCategories'),
      named('RetireVariantGtin', 'CatalogRetireGtin'),
      named('SetVariantUnit', 'CatalogReadinessUnit'),
      named('SetVariantLocalizedFacts', 'CatalogSetVariantLocalizedFacts'),
      {
        admitted: dependent({ _tag: 'AddProductCategoryAssignment', payload: { ...payload, categoryRef } }),
        resolved: { _tag: 'CatalogAddProductCategoryAssignment', payload: { ...payload, categoryRef, productRef } },
        target: productRef,
      },
      {
        admitted: { _tag: 'CatalogCreateVariantFromProductEffect' },
        resolved: { _tag: 'CatalogCreateVariant' },
        target: productRef,
      },
      {
        admitted: { _tag: 'CatalogCategoryCreateUnderParent', payload },
        resolved: { _tag: 'CatalogCategoryCreate', payload: { ...payload, parentRef: categoryRef } },
      },
      {
        admitted: { _tag: 'CatalogCategoryMoveUnderParent', payload },
        resolved: { _tag: 'CatalogCategoryMove', payload: { ...payload, parentRef: categoryRef } },
      },
      {
        admitted: dependent({ _tag: 'DefinePrice', payload }),
        moduleId: 'commerce.pricing',
        resolved: { _tag: 'PriceDefine', payload },
        target: refOf('price', 'commerce.pricing'),
      },
    ];
    const receipts: readonly (readonly [string, Readonly<Record<string, Schema.Json>>])[] = [
      [
        'create-product',
        { _tag: 'ProductCreated', actionInvocationId: crypto.randomUUID(), initialVariantRef: variantRef, productRef },
      ],
      [
        'bind-initial-variant-source',
        { _tag: 'ProductCreated', actionInvocationId: crypto.randomUUID(), initialVariantRef: variantRef, productRef },
      ],
      ['create-variant', { _tag: 'VariantCreated', productRef, variantRef }],
      ['govern-variant-axes', { _tag: 'ReadinessAxes', axisRevision: 1 }],
      ['confirm-variant-combination', { _tag: 'ReadinessVariant', variantRevision: 2 }],
      ['update-product', { _tag: 'ReadinessProduct', productRevision: 3 }],
      ['create-product-category', { _tag: 'CategoryCreated', categoryRef }],
    ];
    const operations = [
      ...cases.map(({ moduleId = catalog }) => ({ entrypointKey: `${moduleId}.resolved`, moduleId })),
      ...receipts.map(([entrypoint]) => ({ entrypointKey: `${catalog}.${entrypoint}`, moduleId: catalog })),
    ];
    const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
      items: [
        {
          effects: operations.map((selected, position) => ({
            effectKey: `effect-${String(position)}`,
            operation: { ...selected, schemaVersion: '1' },
          })),
          itemKey: 'product-0',
          source: {
            entityKind: 'PRODUCT',
            issuerId: 'internal-issuer',
            sourceNamespace: 'internal-fixtures',
            sourceRecordId: 'product-0',
          },
        },
      ],
    });
    yield* admin.insert(symmyJobRoutes).values({
      active: true,
      fixtureIds: ['internal-resolutions'],
      fixturePlan,
      mappingVersion: 'mapping-original',
      principalId: scope.principalId,
      routeId: crypto.randomUUID(),
      routeKey: 'productsBatch',
      routeRevision: 'route-original',
      tenantId,
    });
    const scoped = <A, E>(run: (admission: AdmissionStore, execution: ExecutionStore) => Effect.Effect<A, E>) =>
      withScopedStores(connections.runtime.connectionString, scope, run);
    const admitted = yield* scoped((admission) =>
      admission.admit({ fixtureId: 'internal-resolutions', idempotencyKey: 'resolutions', routeKey: 'productsBatch' }),
    );
    const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
    const effects = job.plan.items[0]?.effects ?? [];
    const claim = Effect.fnUntraced(function* claimEffect(position: number) {
      const selected = effects[position];
      if (selected === undefined) {
        return yield* Effect.die('every operation must be planned');
      }
      const token = crypto.randomUUID();
      const claimed = yield* scoped((_admission, execution) =>
        execution.claim(job.jobId, selected.ref.effectId, token),
      );
      return { effectId: selected.ref.effectId, selected, token, version: claimed.version };
    });
    const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
    /** Stores the admitted command the planner would have, then asks the routine to record its resolution. */
    const resolve = Effect.fnUntraced(function* resolveCase(
      held: Effect.Success<ReturnType<typeof claim>>,
      { admitted: original, resolved, target }: Case,
    ) {
      const encoded = Schema.encodeSync(SymmyPinnedEffectSchema)(held.selected);
      const stored = yield* Schema.decodeUnknownEffect(Schema.Json)({ ...encoded, intent: original });
      yield* admin.execute(
        sql`update symmy_integration.job_effects set effect = ${yield* encodeJson(stored)}::jsonb, resolved_effect = null
          where tenant_id = ${tenantId}::uuid and effect_id = ${held.effectId}::uuid`,
        'objects',
      );
      const ref = target === undefined ? encoded.ref : { ...encoded.ref, originalTarget: target };
      const resolution = yield* Schema.decodeUnknownEffect(Schema.Json)({ ...encoded, intent: resolved, ref });
      return yield* recordGtinResolutionSql({
        connectionString: connections.runtime.connectionString,
        effectId: held.effectId,
        jobId: job.jobId,
        resolutionJson: yield* encodeJson(resolution),
        scope,
        token: held.token,
        version: held.version,
      });
    });
    const applied: boolean[] = [];
    for (const [position, resolution] of cases.entries()) {
      applied.push(yield* resolve(yield* claim(position), resolution));
    }
    expect(applied).toEqual(cases.map(() => true));
    // A retirement resolves only to the retirement of the Product the effect targets.
    const retirement = step('HeldCatalogReadiness', 'RETIRE', 'CatalogRetireProduct');
    const held = yield* claim(cases.length);
    for (const resolved of [
      onProduct('CatalogRetireVariant'),
      { _tag: 'CatalogRetireProduct', payload: { ...payload, productRef: refOf('product') } },
    ]) {
      const refused = yield* resolve(held, { ...retirement, resolved }).pipe(Effect.flip);
      expect(Option.getOrThrow(findPostgresFailure(refused))).toMatchObject({ code: '22023' });
    }
    const kept: boolean[] = [];
    for (const [position, [, receipt]] of receipts.entries()) {
      const effect = position === 0 ? held : yield* claim(cases.length + position);
      yield* admin.execute(
        sql`update symmy_integration.job_effects set owner_executor_principal_id = ${scope.principalId}::uuid
          where tenant_id = ${tenantId}::uuid and effect_id = ${effect.effectId}::uuid`,
        'objects',
      );
      kept.push(
        yield* scoped((_admission, execution) =>
          execution.recordOwnerReceipt(
            job.jobId,
            effect.effectId,
            effect.token,
            effect.version,
            Schema.decodeUnknownSync(SymmyOwnerReceiptSchema)(receipt),
          ),
        ),
      );
    }
    expect(kept).toEqual(receipts.map(() => true));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.live(
  'pins a product-dependent Inventory provisioning command once and resumes its exact target after interruption',
  () =>
    Effect.gen(function* provisionResolution() {
      const { admin, admit, scoped, tenantId } = yield* jobAdmissionFixture;
      const inventoryRef = inventoryRefFor(tenantId);
      const policyRef = inventoryRef('source-provisioning-policy');
      const source = {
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
      const dependent = {
        _tag: 'CatalogProductDependentEffect',
        parent: { effectKey: 'product-create', itemKey: 'product-0' },
        request: { _tag: 'ProvisionSourceStockItem', itemKey: 'unseen-SKU', source },
      };
      const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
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
                intent: dependent,
                operation: {
                  entrypointKey: 'commerce.inventory.provision-source-stock-item',
                  moduleId: 'commerce.inventory',
                  schemaVersion: '1',
                },
              },
            ],
            itemKey: 'product-0',
            source: { entityKind: 'PRODUCT', issuerId: 'fixture', sourceNamespace: 'fixture', sourceRecordId: 'sku' },
          },
        ],
      });
      const admitted = yield* admit('provisioning-resolution', 'productsBatch', fixturePlan);
      const job = Option.getOrThrow(yield* scoped((_admission, execution) => execution.load(admitted.jobId)));
      const [parent, provision] = job.plan.items[0]?.effects ?? [];
      assert.isDefined(parent);
      assert.isDefined(provision);
      expect(provision).toMatchObject({ intent: dependent });
      const parentToken = crypto.randomUUID();
      const parentClaim = yield* scoped((_admission, execution) =>
        execution.claim(job.jobId, parent.ref.effectId, parentToken),
      );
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
      const claim = yield* scoped((_admission, execution) => execution.claim(job.jobId, provision.ref.effectId, token));
      const native = {
        _tag: 'InventoryProvision',
        payload: Schema.encodeSync(ProvisionSourceStockItemPayloadSchema)(
          Schema.decodeUnknownSync(ProvisionSourceStockItemPayloadSchema)({
            catalogSelection: { productRef, variantRef },
            exactSelectionMeaning: { id: `catalog-variant:${variantRef.resourceId}`, kind: 'PRODUCT_VARIANT' },
            expectedPolicy: {
              customerConfigurationId: source.customerConfigurationId,
              externalScope: source.externalScope,
              issuer: source.issuer,
              locations: source.locations,
              namespace: source.namespace,
              unitRef: source.unitRef,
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
      const resolvedJson = Schema.encodeSync(SymmyPinnedEffectSchema)(resolved);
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
      expect(refreshed.plan).toEqual(job.plan);
      const saved = refreshed.effects.find(({ effect }) => effect.ref.effectId === provision.ref.effectId);
      expect(Option.getOrUndefined(saved?.resolvedEffect ?? Option.none())).toMatchObject({
        intent: native,
        ref: { originalTarget: policyRef },
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer))),
);

it.effect('answers a saved sync key whose every row was refused from the source its route enrolls', () =>
  Effect.gen(function* refusedReplayContext() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* openDatabase(connections.admin.connectionString);
    const cases = [
      { entityKind: 'STOCK', kind: 'StockProvisioningHint', legalEntityId: null, routeKey: 'inventoryStockBatch' },
      {
        entityKind: 'CUSTOMER',
        kind: 'CustomerHint',
        legalEntityId: crypto.randomUUID(),
        routeKey: 'priceListCustomersBatch',
      },
    ] as const;
    for (const { entityKind, kind, legalEntityId, routeKey } of cases) {
      const tenantId = crypto.randomUUID();
      const scope = makeScope(tenantId, crypto.randomUUID(), ...(legalEntityId === null ? [] : [legalEntityId]));
      const routeId = crypto.randomUUID();
      const key = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema.fields.idempotencyKey)(`refused-${routeKey}`);
      const keyDigest = yield* sha256Digest(key);
      const source = { entityKind, issuerId: 'fixture', sourceNamespace: 'enrolled-namespace', sourceRecordId: 'row' };
      const inventoryRef = inventoryRefFor(tenantId);
      // Only a stock route may, and must, name the Inventory source of its rows.
      const inventory =
        routeKey === 'inventoryStockBatch'
          ? {
              inventoryBackendId: 'backend',
              inventorySource: {
                customerConfigurationId: 'configuration',
                externalScope: 'stock',
                issuer: { backendId: 'backend', backendKind: 'external_business_system' },
                locations: [{ locationKey: 'warehouse', stockLocationRef: inventoryRef('stock-location') }],
                namespace: 'stock',
                policyRef: inventoryRef('source-provisioning-policy'),
                unitRef: {
                  moduleId: 'commerce.catalog',
                  resourceId: crypto.randomUUID(),
                  resourceType: 'commerce.catalog.product-unit',
                  tenantId,
                },
              },
            }
          : {};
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
        fixturePlan: Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
          ...inventory,
          items: [
            {
              effects: [
                {
                  effectKey: 'write',
                  operation: {
                    entrypointKey: 'integration.symmy.fixture-effect',
                    moduleId: 'integration.symmy',
                    schemaVersion: '1',
                  },
                },
              ],
              itemKey: 'enrolled',
              source,
            },
          ],
        }),
        legalEntityId,
        mappingVersion: 'v1',
        principalId: scope.principalId,
        routeId,
        routeKey,
        routeRevision: 'r1',
        tenantId,
      });
      // What the admission saved: one row, no owner effect, only the reason it was refused.
      const refused = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
        items: [{ effects: [], itemKey: 'row-0', source, unsupportedBranches: [{ branchKey: 'row', kind }] }],
      });
      const [pinned] = yield* admin.execute<{ readonly plan: unknown }>(
        sql`select symmy_integration.pin_symmy_fixture_plan(
        ${JSON.stringify(Schema.encodeSync(SymmyFixtureExecutionPlanSchema)(refused))}::jsonb,
        ${tenantId}::uuid, ${routeId}::uuid, 'r1', 'v1') as plan`,
        'objects',
      );
      yield* admin.insert(symmySyncAdmissions).values({
        admissionId: crypto.randomUUID(),
        executionPlan: Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)(pinned?.plan),
        idempotencyDigest: keyDigest,
        intentDigest: 'b'.repeat(64),
        legalEntityId,
        mappingVersion: 'v1',
        principalId: scope.principalId,
        routeId,
        routeKey,
        routeRevision: 'r1',
        tenantId,
      });
      const context = yield* withScopedStores(connections.runtime.connectionString, scope, (store) =>
        store.routeContext({ replayIdempotencyKey: key, routeKey }),
      );
      expect(context, routeKey).toMatchObject({
        allowedOwnerOperations: [],
        issuerId: 'fixture',
        replayIdempotencyDigest: keyDigest,
        sourceNamespace: 'enrolled-namespace',
      });
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.effect(
  'prioritizes retained stock keys on configured routes while preserving conflict, retention and caller scope',
  () =>
    Effect.gen(function* stockReplayContext() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const tenantId = crypto.randomUUID();
      const scope = makeScope(tenantId, crypto.randomUUID());
      const routeId = crypto.randomUUID();
      const admissionId = crypto.randomUUID();
      const key = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema.fields.idempotencyKey)(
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
      const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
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
        ${JSON.stringify(Schema.encodeSync(SymmyFixtureExecutionPlanSchema)(fixturePlan))}::jsonb,
        ${tenantId}::uuid, ${routeId}::uuid, 'r1', 'v1') as plan`,
        'objects',
      );
      const plan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)(pinned?.plan);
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
        withScopedStores(connections.runtime.connectionString, caller, (store) =>
          store.routeContext({ replayIdempotencyKey, routeKey: 'inventoryStockBatch' }),
        );
      // The actual producer supplies Shell's no-owner-read marker while the route is still configured.
      expect(yield* context(key)).toMatchObject({ allowedOwnerOperations: [], replayIdempotencyDigest: keyDigest });
      expect((yield* context('fresh-key')).replayIdempotencyDigest).toBeUndefined();
      expect(yield* context(key, makeScope(tenantId, crypto.randomUUID())).pipe(Effect.flip)).toMatchObject({
        code: 'route_denied',
      });
      const divergentRows = Schema.decodeUnknownSync(SymmyStockRowsSchema)([
        {
          businessObservedAt: '2026-01-01T00:00:00.000Z',
          itemKey: 'different-SKU',
          locationKey: 'warehouse',
          quantity: '1',
          revision: '2',
          sourceReference: 'different',
        },
      ]);
      // Existing-key conflict is decided before fresh stockFacts, lifecycle setup or any Inventory lookup.
      const conflict = yield* withScopedStores(connections.runtime.connectionString, scope, (store) =>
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
        withScopedStores(connections.runtime.connectionString, scope, (store) =>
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.live(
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
      const key = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema.fields.idempotencyKey)('retired-native-stock');
      const retentionKey = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema.fields.idempotencyKey)(
        'retired-native-stock-retention',
      );
      const rows = Schema.decodeUnknownSync(SymmyStockRowsSchema)([
        {
          businessObservedAt: '2026-01-01T00:00:00.000Z',
          itemKey: 'legacy-SKU',
          locationKey: 'warehouse',
          quantity: '12',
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
      const template = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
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
      const facts = Schema.decodeUnknownSync(SymmyStockPositionFactsSchema)([
        {
          request: { ...qualification, itemKey: 'legacy-SKU', locationKey: 'warehouse' },
          resolution: {
            _tag: 'RESOLVED',
            policyRef: template.inventorySource?.policyRef,
            positionRef,
            stockItemRef: inventoryRef('stock-item'),
            stockLocationRef: locationRef,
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
        ${JSON.stringify(Schema.encodeSync(SymmyFixtureExecutionPlanSchema)(originalPlan))}::jsonb,
        ${tenantId}::uuid, ${routeId}::uuid, 'r1', 'v1') as plan`,
        'objects',
      );
      const importRequestHash = 'a'.repeat(64);
      const nativePlan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)(pinned?.plan);
      const savedPlan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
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
          Schema.encodeSync(Schema.fromJsonString(SymmyStockRowsSchema))(rows),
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
      const context = (replayIdempotencyKey: string, scope = caller) =>
        withScopedStores(connections.runtime.connectionString, scope, (store) =>
          store.routeContext({ replayIdempotencyKey, routeKey: 'inventoryStockBatch' }),
        );
      const consume = (payload: typeof AdmitSymmySyncPayloadSchema.Type) =>
        runAction({
          payload,
          principal: fixture.manager,
          registration: retiredReceiptProbe,
          transport: {
            correlationId: crypto.randomUUID(),
            idempotencyKey: crypto.randomUUID(),
            targetModuleKey: 'integration.symmy',
          },
        }).pipe(Effect.provide(fixture.layer));
      const input = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema)({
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
          Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema)({
            ...input,
            idempotencyKey: 'fresh-key',
          }),
        ),
      ).toMatchObject({ code: 'route_denied' });
      expect(
        yield* denied(
          Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema)({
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
          yield* withScopedStores(connections.runtime.connectionString, foreign, (store) =>
            store.admitSync(input, crypto.randomUUID()),
          ).pipe(Effect.flip),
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer))),
);

it.effect('pins eight unsupported product branches and still rejects nine or a foreign target', () =>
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
    const valid = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)(plan);
    const [row] = yield* pin(
      Schema.decodeUnknownSync(Schema.Json)(Schema.encodeSync(SymmyFixtureExecutionPlanSchema)(valid)),
    );
    const pinned = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)(row?.plan);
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
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);
