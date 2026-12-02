import { defineAction, defineTenantModuleEntrypoint, loadDatabaseConnectionPair, runAction } from '@app/core-runtime';
import type { ActionHandlerContext, OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { installOperationalScope, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { makeTestOperationOwner } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { AdmitSymmyJobPayloadSchema, AdmitSymmyJobResultSchema } from '../../shared/domain/symmy-job-admission.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyPinnedJobPlan } from '../../shared/domain/symmy-job-execution.ts';
import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { SymmyJobStoreError, symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );

type Store = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

const probeKey = 'integration.symmy.product-identity.admission-probe';
const domainEvents = {};
/** The job admission under a real Core Action transaction, with the whole public admission payload. */
const admissionProbe = defineAction(
  {
    accessDeclaration: {
      key: probeKey,
      kind: 'action',
      modes: ['run'],
      placement: { group: 'native-fixture', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${probeKey}.access.v1` },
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
  (payload: typeof AdmitSymmyJobPayloadSchema.Type, context: ActionHandlerContext<typeof domainEvents, Store>) =>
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

const loadJob = (connectionString: string, scope: OperationalScope, jobId: string) =>
  openDatabase(connectionString).pipe(
    Effect.flatMap((database) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope).pipe(
          Effect.flatMap((executor) => symmyJobExecutionStore(executor).load(jobId)),
        ),
      ),
    ),
    Effect.scoped,
  );
const routeContextOf = (connectionString: string, scope: OperationalScope, replayIdempotencyKey: string) =>
  openDatabase(connectionString).pipe(
    Effect.flatMap((database) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope).pipe(
          Effect.flatMap((executor) => symmyJobStoreFactory(executor, scope)),
          Effect.flatMap((store) => store.routeContext({ replayIdempotencyKey, routeKey: 'productsBatch' })),
        ),
      ),
    ),
    Effect.scoped,
  );
const source = { issuerId: 'identity-issuer', recordNamespace: 'identity-products' };
const unnamed = { name: 'Unnamed chair', unsupported: [], variants: [{ localized: [], prices: [] }] };
const chair = {
  identifier: { type: 'sku', value: 'CHAIR' },
  name: 'Chair',
  unsupported: [],
  variants: [{ identifier: { type: 'sku', value: 'CHAIR-RED' }, localized: [], prices: [] }],
};
/** The Variant id each planned create of an admitted job asks the owner for. */
const plannedVariantIds = (plan: SymmyPinnedJobPlan) =>
  plan.items
    .flatMap(({ effects }) => effects)
    .flatMap(({ intent }) =>
      Option.toArray(
        Match.value(intent).pipe(
          Match.when({ _tag: 'CatalogCreateProduct' }, ({ payload }) => payload.variantId),
          Match.option,
        ),
      ),
    );
const heldVariantId = '99999999-9999-4999-8999-999999999999';

it.live(
  'keeps the Variant ids of an admitted plan and admits no named product without Catalog facts',
  () =>
    Effect.gen(function* admittedIdentity() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const owner = makeTestOperationOwner({ actions: [admissionProbe], moduleId: 'integration.symmy' });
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
      yield* admin.execute(
        sql`select trust.register_source_execution_gated_action(${probeKey},'integration.symmy')`,
        'objects',
      );
      const scope: OperationalScope = {
        ...fixture.manager,
        audience: 'symmy-integration',
        correlationId: 'native-product-identity',
      };
      const routeId = crypto.randomUUID();
      const lifecyclePolicy = { policyId: 'native-product-identity-retention', revision: 'v1' };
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
      const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        items: [
          {
            effects: [
              ['create', 'commerce.catalog.create-product', '2'],
              ['read', 'commerce.catalog.api.catalog-source-products', '1'],
            ].map(([effectKey, entrypointKey, schemaVersion]) => ({
              effectKey,
              operation: { entrypointKey, moduleId: 'commerce.catalog', schemaVersion },
            })),
            itemKey: 'product',
            source: {
              entityKind: 'PRODUCT',
              issuerId: source.issuerId,
              sourceNamespace: source.recordNamespace,
              sourceRecordId: 'enrolled',
            },
          },
        ],
      });
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['INTERNAL_C14'],
        fixturePlan,
        lifecyclePolicy,
        mappingVersion: 'identity-mapping',
        principalId: scope.principalId,
        routeId,
        routeKey: 'productsBatch',
        routeRevision: 'identity-r1',
        tenantId,
      });

      const catalogFacts = (variants: readonly { readonly recordId: string; readonly variantId: string }[]) => ({
        ...source,
        products: variants.length === 0 ? [] : [{ recordId: 'product:sku:CHAIR', variants }],
        routeScope: routeId,
      });
      const admissionBody = (
        idempotencyKey: string,
        facts: ReturnType<typeof catalogFacts> | undefined,
        product: typeof chair | typeof unnamed,
      ) => {
        const body = { idempotencyKey, priceGroupFacts: [], products: [product], routeKey: 'productsBatch' };
        return facts === undefined ? body : { ...body, catalogFacts: facts };
      };
      const admit = (
        idempotencyKey: string,
        facts: ReturnType<typeof catalogFacts> | undefined,
        product: typeof chair | typeof unnamed = chair,
      ) =>
        Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)(admissionBody(idempotencyKey, facts, product)).pipe(
          Effect.flatMap((payload) =>
            runAction({
              payload,
              principal: fixture.manager,
              registration: admissionProbe,
              transport: {
                correlationId: crypto.randomUUID(),
                idempotencyKey: crypto.randomUUID(),
                targetModuleKey: 'integration.symmy',
              },
            }),
          ),
          Effect.provide(fixture.layer),
          Effect.provideService(ConfigProvider.ConfigProvider, configuration),
        );
      const savedVariantId = (jobId: string) =>
        loadJob(connections.runtime.connectionString, scope, jobId).pipe(
          Effect.map((job) => plannedVariantIds(Option.getOrThrow(job).plan)),
        );

      const held = [{ recordId: 'variant:sku:CHAIR-RED', variantId: heldVariantId }];
      const admitted = yield* admit('first-key', catalogFacts([]));
      const planned = yield* savedVariantId(admitted.jobId);
      expect(planned).toHaveLength(1);
      expect(planned).not.toContain(heldVariantId);
      // A replay of the admitted key answers its job whatever Catalog holds now, or when no facts could be read.
      for (const facts of [catalogFacts(held), undefined]) {
        expect(yield* admit('first-key', facts)).toEqual(admitted);
      }
      expect(yield* savedVariantId(admitted.jobId)).toEqual(planned);
      // A new key takes the id Catalog holds.
      const resent = yield* admit('second-key', catalogFacts(held));
      expect(yield* savedVariantId(resent.jobId)).toEqual([heldVariantId]);
      // Without facts, or with facts of another source, no named product is admitted.
      for (const facts of [undefined, { ...catalogFacts(held), issuerId: 'another-issuer' }]) {
        expect(yield* admit('refused-key', facts).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
      }
      // A product the body does not name needs nothing from Catalog.
      const anonymous = yield* admit('anonymous-key', undefined, unnamed);
      expect(yield* savedVariantId(anonymous.jobId)).toHaveLength(1);
      expect(yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))).toHaveLength(3);
      // A key the route admitted resolves to a context that reads nothing from any owner and admits nothing new.
      const context = (replayIdempotencyKey: string) =>
        routeContextOf(connections.runtime.connectionString, scope, replayIdempotencyKey);
      const saved = yield* context('first-key');
      expect(saved).toMatchObject({ allowedOwnerOperations: [], routeId, routeRevision: 'identity-r1' });
      expect(saved.replayIdempotencyDigest).toMatch(/^[a-f0-9]{64}$/u);
      const unseen = yield* context('unseen-key');
      expect(unseen.replayIdempotencyDigest).toBeUndefined();
      expect(unseen.allowedOwnerOperations.length).toBeGreaterThan(0);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer))),
  60_000,
);
