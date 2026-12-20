import { defineAction, defineTenantModuleEntrypoint, loadDatabaseConnectionPair, runAction } from '@app/core-runtime';
import type { ActionHandlerContext, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { installOperationalScope, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { AdmitSymmyJobPayloadSchema, AdmitSymmyJobResultSchema } from '../../shared/domain/symmy-job-admission.ts';
import { SymmyCategoryIntentSchema } from '../../shared/domain/symmy-category-intents.ts';
import { SymmyFixtureExecutionPlanSchema, SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';
import {
  createCategoryOperation,
  moveCategoryOperation,
  renameCategoryOperation,
} from '../../src/persistence/symmy-category-plan.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { SymmyJobStoreError, symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { makeTestOperationOwner } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';

/** The execution fence of an admission opens only under the admission Action's own key. */
const probeKey = 'integration.symmy.admit-symmy-job';
const declarationKey = 'integration.symmy.category-admission.probe';
type AdmissionStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;
const domainEvents = {};
/** The store call of the real admission Action, without its integration Principal check. */
const probe = defineAction(
  {
    accessDeclaration: {
      key: declarationKey,
      kind: 'action',
      modes: ['run'],
      placement: { group: 'native-fixture', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${declarationKey}.access.v1` },
    actionKey: probeKey,
    auditProfile: 'standard',
    domainErrorSchema: SymmyJobStoreError,
    domainEvents,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: probeKey,
      moduleKey: 'integration.symmy',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'integration.symmy',
    payloadSchema: AdmitSymmyJobPayloadSchema,
    policies: [],
    resultSchema: AdmitSymmyJobResultSchema,
    schemaVersion: '1',
  },
  (
    payload: typeof AdmitSymmyJobPayloadSchema.Type,
    context: ActionHandlerContext<typeof domainEvents, AdmissionStore>,
  ) =>
    context.services.admit(payload, context.actionInvocationId).pipe(
      Effect.map(({ jobId, phase }) => ({ jobId, phase })),
      Effect.flatMap(Schema.decodeUnknownEffect(AdmitSymmyJobResultSchema)),
      Effect.orDie,
    ),
  symmyJobStoreFactory,
);

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );

it.live(
  'pins a category tree and records the parent receipt a child command resolves from',
  () =>
    Effect.gen(function* categoryJob() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const runtime = yield* openDatabase(connections.runtime.connectionString);
      const owner = makeTestOperationOwner({ actions: [probe], moduleId: 'integration.symmy' });
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [probeKey],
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
      const routeId = crypto.randomUUID();
      const policy = { policyId: 'category-retention', revision: 'v1' };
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
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['INTERNAL_C14'],
        fixturePlan: Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
          items: [
            {
              effects: [createCategoryOperation, renameCategoryOperation, moveCategoryOperation].map(
                (operation, index) => ({ effectKey: `enrolled-${index}`, operation }),
              ),
              itemKey: 'category',
              source: { entityKind: 'CATEGORY', issuerId: 'erp', sourceNamespace: 'erp', sourceRecordId: 'route' },
            },
          ],
        }),
        lifecyclePolicy: policy,
        mappingVersion: 'v1',
        principalId: fixture.manager.principalId,
        routeId,
        routeKey: 'categoriesBatch',
        routeRevision: 'r1',
        tenantId,
      });
      const payload = Schema.decodeUnknownSync(AdmitSymmyJobPayloadSchema)({
        categories: [
          { categoryId: 'child', name: 'Child', parentId: 'root' },
          { categoryId: 'root', name: 'Root' },
        ],
        categoryFacts: { categories: [], issuerId: 'erp', recordNamespace: 'erp', routeScope: routeId },
        idempotencyKey: 'category-run',
        routeKey: 'categoriesBatch',
      });
      const admitted = yield* runAction({
        payload,
        principal: fixture.manager,
        registration: probe,
        transport: {
          correlationId: crypto.randomUUID(),
          idempotencyKey: crypto.randomUUID(),
          targetModuleKey: 'integration.symmy',
        },
      }).pipe(
        Effect.provide(fixture.layer),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            ONTOS_SYMMY_JOB_RETENTION_POLICIES: JSON.stringify([
              {
                ...policy,
                governanceLegalEntityId: fixture.legalEntityId,
                retentionMs: 86_400_000,
                routeId,
                targetLegalEntityId: null,
                tenantId,
              },
            ]),
          }),
        ),
      );
      assert('jobId' in admitted);

      const scope: OperationalScope = {
        ...fixture.manager,
        audience: 'symmy-integration',
        correlationId: 'category-job-storage',
      };
      const scoped = <A, E>(run: (transaction: ScopedTransactionExecutor) => Effect.Effect<A, E>) =>
        runtime.transaction((transaction) => installOperationalScope(transaction, scope).pipe(Effect.flatMap(run)));
      const job = Option.getOrThrow(
        yield* scoped((transaction) => symmyJobExecutionStore(transaction).load(admitted.jobId)),
      );
      expect(job.routeKey).toBe('categoriesBatch');
      const [childItem, rootItem] = job.plan.items;
      const {
        effects: [childEffect],
      } = childItem;
      const [rootEffect] = rootItem?.effects ?? [];
      assert.isDefined(childEffect);
      assert.isDefined(rootEffect);
      const intent = yield* Schema.decodeUnknownEffect(SymmyCategoryIntentSchema.members[3])(childEffect.intent);

      const claim = (effectId: string, token: string) =>
        scoped((transaction) => symmyJobExecutionStore(transaction).claim(job.jobId, effectId, token));
      const parentToken = crypto.randomUUID();
      const parent = yield* claim(rootEffect.ref.effectId, parentToken);
      expect(parent.mode).toBe('execute');
      expect(
        yield* scoped((transaction) =>
          symmyJobExecutionStore(transaction).recordExecutor(
            job.jobId,
            rootEffect.ref.effectId,
            parentToken,
            parent.version,
            crypto.randomUUID(),
          ),
        ),
      ).toBe(true);
      const categoryRef = {
        moduleId: 'commerce.catalog',
        resourceId: crypto.randomUUID(),
        resourceType: 'commerce.catalog.product-category',
        tenantId,
      } as const;
      expect(
        yield* scoped((transaction) =>
          symmyJobExecutionStore(transaction).recordOwnerReceipt(
            job.jobId,
            rootEffect.ref.effectId,
            parentToken,
            parent.version,
            { _tag: 'CategoryCreated', categoryRef },
          ),
        ),
      ).toBe(true);
      expect(
        yield* scoped((transaction) =>
          symmyJobExecutionStore(transaction).settle(job.jobId, rootEffect.ref.effectId, parentToken, parent.version, {
            effectId: rootEffect.ref.effectId,
            owner: 'commerce.catalog',
            status: 'accepted_change',
          }),
        ),
      ).toBe(true);

      const childToken = crypto.randomUUID();
      const child = yield* claim(childEffect.ref.effectId, childToken);
      expect(child.mode).toBe('execute');
      const resolveWith = (name: string) =>
        Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...childEffect,
          intent: { _tag: 'CatalogCategoryCreate', payload: { ...intent.payload, name, parentRef: categoryRef } },
        }).pipe(
          Effect.flatMap((resolved) =>
            scoped((transaction) =>
              symmyJobExecutionStore(transaction).recordResolvedEffect(
                job.jobId,
                childEffect.ref.effectId,
                childToken,
                child.version,
                resolved,
              ),
            ),
          ),
        );
      // A resolution states the admitted command and its parent, nothing else.
      yield* Effect.flip(resolveWith('Another name'));
      expect(yield* resolveWith(intent.payload.name)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer))),
  60_000,
);
