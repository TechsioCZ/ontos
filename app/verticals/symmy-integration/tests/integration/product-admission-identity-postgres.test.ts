import {
  TrustedPrincipalContextSchema,
  defineAction,
  defineTenantModuleEntrypoint,
  loadDatabaseConnectionPair,
  runAction,
} from '@app/core-runtime';
import type { ActionHandlerContext, OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayRouteScopeSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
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
const withStore = <A, E>(
  connectionString: string,
  scope: OperationalScope,
  run: (store: Store) => Effect.Effect<A, E>,
) =>
  openDatabase(connectionString).pipe(
    Effect.flatMap((database) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope).pipe(
          Effect.flatMap((executor) => symmyJobStoreFactory(executor, scope)),
          Effect.flatMap(run),
        ),
      ),
    ),
    Effect.scoped,
  );
const source = { issuerId: 'identity-issuer', recordNamespace: 'identity-products' };
const table = {
  identifier: { type: 'sku', value: 'TABLE' },
  name: 'Table',
  unsupported: [],
  variants: [{ identifier: { type: 'sku', value: 'TABLE-1' }, localized: [], prices: [] }],
};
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
const plannedEffectKeys = (plan: SymmyPinnedJobPlan) =>
  plan.items.flatMap(({ effects }) => effects.map(({ effectKey }) => effectKey));
const heldVariantId = '99999999-9999-4999-8999-999999999999';

type Catalog = readonly { readonly recordId: string; readonly variantId: string }[];
const held: Catalog = [{ recordId: 'variant:sku:CHAIR-RED', variantId: heldVariantId }];
const catalogFactsOf = (tenantId: string, routeId: string, variants: Catalog) => ({
  ...source,
  products:
    variants.length === 0
      ? []
      : [
          {
            createInvocationId: '88888888-8888-4888-8888-888888888888',
            importState: {
              axisRevision: 0,
              hasLocalizedName: false,
              lifecycle: 'DRAFT',
              localized: [],
              productRef: {
                moduleId: 'commerce.catalog',
                resourceId: '77777777-7777-4777-8777-777777777777',
                resourceType: 'commerce.catalog.product',
                tenantId,
              },
              productTypeAssigned: false,
              revision: 1,
              supplementaryFacts: { revision: 0 },
              untypedDecision: { expectedValueRevisionTokens: [], expectedVariantRevisionTokens: [], revision: 0 },
              variants: [],
            },
            initialVariantId: heldVariantId,
            lifecycle: 'DRAFT',
            name: 'Chair',
            productRef: {
              moduleId: 'commerce.catalog',
              resourceId: '77777777-7777-4777-8777-777777777777',
              resourceType: 'commerce.catalog.product',
              tenantId,
            },
            recordId: 'product:sku:CHAIR',
            revision: 1,
            variants: variants.map((variant) => ({ ...variant, lifecycle: 'WORK_IN_PROGRESS' })),
          },
        ],
  routeScope: routeId,
});
type Facts = ReturnType<typeof catalogFactsOf>;
const admissionBody = (idempotencyKey: string, facts: Facts | undefined, product: typeof chair | typeof table) => {
  const body = { idempotencyKey, priceGroupFacts: [], products: [product], routeKey: 'productsBatch' };
  return facts === undefined ? body : { ...body, catalogFacts: facts };
};
const decodedBody = (key: string, product: typeof chair | typeof table) =>
  Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)(admissionBody(key, undefined, product));
const enrolledPlan = Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
  items: [
    {
      effects: [
        ['create', 'commerce.catalog.create-product', '2'],
        ['bind', 'commerce.catalog.bind-initial-variant-source', '1'],
        ['correct', 'commerce.catalog.correct-product', '1'],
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
const otherCompany = (tenantId: string, principalId: string): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: crypto.randomUUID(),
    authContextRef: 'better-auth-api-key:identity-fixture',
    authMethod: 'api_key',
    principalId,
    tenantId,
  }),
  audience: 'symmy-integration',
  correlationId: 'native-product-identity-other',
});

/** One Tenant of the live operation fixture, its retention policies and the products routes enrolled in it. */
const productsEnvironment = Effect.fn('ProductsIdentity.environment')(function* productsEnvironment() {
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
  const lifecyclePolicy = { policyId: 'native-product-identity-retention', revision: 'v1' };
  const policies: unknown[] = [];
  const configuration = () =>
    ConfigProvider.orElse(
      ConfigProvider.fromUnknown({ ONTOS_SYMMY_JOB_RETENTION_POLICIES: JSON.stringify(policies) }),
      ConfigProvider.fromEnv(),
    );
  const manager = { ...fixture.manager, audience: 'symmy-integration', correlationId: 'native-product-identity' };
  const companyManager = { ...manager, legalEntityId: fixture.legalEntityId };
  /** A products route of the principal, for its company when it names one. */
  const enroll = Effect.fn('ProductsIdentity.enroll')(function* enroll(company: boolean) {
    const routeId = crypto.randomUUID();
    policies.push({
      ...lifecyclePolicy,
      governanceLegalEntityId: fixture.legalEntityId,
      retentionMs: 86_400_000,
      routeId,
      targetLegalEntityId: company ? fixture.legalEntityId : null,
      tenantId,
    });
    yield* admin.insert(symmyJobRoutes).values({
      active: true,
      fixtureIds: ['INTERNAL_C14'],
      fixturePlan: yield* enrolledPlan,
      legalEntityId: company ? fixture.legalEntityId : null,
      lifecyclePolicy,
      mappingVersion: 'identity-mapping',
      principalId: manager.principalId,
      routeId,
      routeKey: 'productsBatch',
      routeRevision: 'identity-r1',
      tenantId,
    });
    return routeId;
  });
  /** The admission Action, as the principal of the route, of one body. */
  const admit = (
    caller: { readonly company: boolean; readonly routeId: string },
    idempotencyKey: string,
    facts: Catalog | null,
    product: typeof chair | typeof table = chair,
    issuerId = source.issuerId,
  ) =>
    Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)(
      admissionBody(
        idempotencyKey,
        facts === null ? undefined : { ...catalogFactsOf(tenantId, caller.routeId, facts), issuerId },
        product,
      ),
    ).pipe(
      Effect.flatMap((payload) =>
        runAction({
          payload,
          principal: caller.company ? { ...fixture.manager, legalEntityId: fixture.legalEntityId } : fixture.manager,
          registration: admissionProbe,
          transport: {
            correlationId: crypto.randomUUID(),
            idempotencyKey: crypto.randomUUID(),
            targetModuleKey: 'integration.symmy',
          },
        }),
      ),
      Effect.provide(fixture.layer),
      Effect.provideService(ConfigProvider.ConfigProvider, configuration()),
    );
  const runtime = connections.runtime.connectionString;
  return { admin, admit, companyManager, enroll, fixture, manager, runtime, tenantId };
});

it.live(
  'keeps the plan of an admitted key and admits no product without Catalog facts',
  () =>
    Effect.gen(function* admittedIdentity() {
      const { admin, admit: admitAs, enroll, manager: scope, runtime, tenantId } = yield* productsEnvironment();
      const routeId = yield* enroll(false);
      const route = { company: false, routeId };
      const admit = (
        key: string,
        facts: Catalog | null,
        product: typeof chair | typeof table = chair,
        issuerId?: string,
      ) => admitAs(route, key, facts, product, issuerId);
      const savedVariantId = (jobId: string) =>
        loadJob(runtime, scope, jobId).pipe(Effect.map((job) => plannedVariantIds(Option.getOrThrow(job).plan)));

      const admitted = yield* admit('first-key', []);
      const planned = yield* savedVariantId(admitted.jobId);
      expect(planned).toHaveLength(1);
      expect(planned).not.toContain(heldVariantId);
      // A replay of the admitted key answers its job whatever Catalog holds now, or when no facts could be read.
      for (const facts of [held, null]) {
        expect(yield* admit('first-key', facts)).toEqual(admitted);
      }
      expect(yield* savedVariantId(admitted.jobId)).toEqual(planned);
      // A new key over a held product writes nothing but the binding.
      const resent = yield* admit('second-key', held);
      const resentJob = yield* loadJob(runtime, scope, resent.jobId);
      expect(plannedEffectKeys(Option.getOrThrow(resentJob).plan)).toEqual(['product-bind']);
      // Without facts, or with facts of another source, no product is admitted.
      expect(yield* admit('refused-key', null).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
      expect(yield* admit('refused-key', held, chair, 'another-issuer').pipe(Effect.flip)).toMatchObject({
        code: 'route_denied',
      });
      expect(yield* admit('other-key', null, table).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
      expect(yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))).toHaveLength(2);
      // A key the route admitted resolves to a context that reads nothing from any owner and admits nothing new.
      const context = (key: string) => routeContextOf(runtime, scope, key);
      const saved = yield* context('first-key');
      expect(saved).toMatchObject({ allowedOwnerOperations: [], routeId, routeRevision: 'identity-r1' });
      expect(saved.replayIdempotencyDigest).toMatch(/^[a-f0-9]{64}$/u);
      const unseen = yield* context('unseen-key');
      expect(unseen.replayIdempotencyDigest).toBeUndefined();
      expect(unseen.allowedOwnerOperations.length).toBeGreaterThan(0);
      // A saved plan that no longer decodes still answers the key: the owner returns the job from its key alone.
      yield* admin.execute(
        sql`update symmy_integration.import_jobs set execution_plan = '{"unreadable":true}'::jsonb where job_id = ${admitted.jobId}::uuid`,
        'objects',
      );
      const unreadable = yield* context('first-key');
      expect(unreadable).toMatchObject({ allowedOwnerOperations: [], routeId });
      expect(unreadable.replayIdempotencyDigest).toBe(saved.replayIdempotencyDigest);
      expect(yield* admit('first-key', null)).toEqual(admitted);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer))),
  60_000,
);

it.live(
  'refuses another body on a saved key under the replay proof, and resolves a key only on the route and Tenant that saved it',
  () =>
    Effect.gen(function* savedKeys() {
      const { admin, admit, companyManager, enroll, fixture, runtime, tenantId } = yield* productsEnvironment();
      // A company route admits only under its gateway proof, which the Action fixture does not issue: the job is
      // admitted on the Tenant route and moved to the company route, keeping its real plan and intent.
      const tenantRoute = { company: false, routeId: yield* enroll(false) };
      const routeId = yield* enroll(true);
      const scope: OperationalScope = companyManager;
      const admitted = yield* admit(tenantRoute, 'company-key', []);
      yield* admin
        .update(symmyImportJobs)
        .set({ legalEntityId: fixture.legalEntityId, routeId })
        .where(eq(symmyImportJobs.jobId, admitted.jobId));
      yield* admin.update(symmyJobRoutes).set({ active: false }).where(eq(symmyJobRoutes.routeId, tenantRoute.routeId));
      const proof = yield* routeContextOf(runtime, scope, 'company-key').pipe(
        Effect.flatMap((retained) =>
          Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)({
            ...retained,
            operations: [{ entrypointKey: 'integration.symmy.admit-symmy-job', schemaVersion: '1' }],
            principalId: scope.principalId,
            routeKey: 'productsBatch',
          }),
        ),
        Effect.map((route) =>
          trustVerifiedGatewayPrincipalContext(
            { ...scope, authenticationNamespaceId: 'internal.symmy.test' },
            'a'.repeat(64),
            undefined,
            undefined,
            undefined,
            route,
          ),
        ),
      );
      // The same body is the saved job, and another body under the same key conflicts, with or without the proof.
      for (const caller of [scope, proof]) {
        expect(
          yield* withStore(runtime, caller, (store) =>
            decodedBody('company-key', chair).pipe(Effect.flatMap(store.admit)),
          ),
        ).toMatchObject({ inserted: false, jobId: admitted.jobId });
        expect(
          yield* withStore(runtime, caller, (store) =>
            decodedBody('company-key', table).pipe(Effect.flatMap(store.admit)),
          ).pipe(Effect.flip),
        ).toMatchObject({ code: 'idempotency_conflict' });
      }
      expect(yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))).toHaveLength(1);

      // A key another route of the principal saved does not resolve on this route.
      yield* admin
        .update(symmyImportJobs)
        .set({ legalEntityId: null, routeId: tenantRoute.routeId })
        .where(eq(symmyImportJobs.jobId, admitted.jobId));
      const elsewhere = yield* routeContextOf(runtime, scope, 'company-key');
      expect(elsewhere).toMatchObject({ routeId });
      expect(elsewhere.replayIdempotencyDigest).toBeUndefined();

      // Nor does another Tenant, whatever it enrolls.
      const stranger = otherCompany(crypto.randomUUID(), crypto.randomUUID());
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['INTERNAL_C14'],
        fixturePlan: yield* enrolledPlan,
        mappingVersion: 'identity-mapping',
        principalId: stranger.principalId,
        routeId: crypto.randomUUID(),
        routeKey: 'productsBatch',
        routeRevision: 'identity-r1',
        tenantId: stranger.tenantId,
      });
      yield* Effect.addFinalizer(() =>
        admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, stranger.tenantId)).pipe(Effect.orDie),
      );
      const strange = yield* routeContextOf(runtime, stranger, 'company-key');
      expect(strange.replayIdempotencyDigest).toBeUndefined();
      expect(fixture.tenantId).not.toBe(stranger.tenantId);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer))),
  60_000,
);
