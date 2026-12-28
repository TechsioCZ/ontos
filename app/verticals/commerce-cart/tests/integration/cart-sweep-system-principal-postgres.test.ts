import { hash, randomUUID } from 'node:crypto';

import {
  ActionRuntime,
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionUnavailableError,
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  lockApplicationCompositionPublication,
  publishApplicationCompositionAuthority,
  applicationCompositionContentRevision,
  validateActiveApplicationCompositionSnapshot,
  ContextAccessLive,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  DATABASE_POOLS,
  OntosModuleDeploymentContractSchema,
  OwnerDatabasePool,
  SystemPrincipalContextResolver,
  SystemPrincipalContextResolverLive,
  TenantModuleStateServiceLive,
  makeActionRuntimeLive,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { ApplicationComposition } from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { CorePersistenceLive, CoreDatabasePool, DatabaseConfigLive } from '@app/core-runtime/outbox/worker';
import {
  AccessWorkloadBindingIdSchema,
  AccessWorkloadCompanyBindingIdSchema,
  makeAccessWorkloadCompanyBindingDrizzleStore,
} from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { stageScopeOf } from '@app/core-runtime/install/stage-context-bootstrap';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, FileSystem, Layer, Predicate, Schema } from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { CartDatabaseLive, CartPgClientLive } from '../../src/database/client.ts';
import { CartSweepActions, CartSweepActionsLive } from '../../src/sweep/sweep-actions.ts';
import { inactivitySweepWorkload } from '../../src/sweep/system-workloads.ts';
import { sweepInactiveCartsAction } from '../../src/actions/sweep-inactive-carts.action.ts';
import { commerceCartRegistration } from '../../vertical.registration.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';

const deployment = ultramodernDeliveryUnit;

const crypto = Layer.mergeAll(Digest.layerWebCrypto, NodeCrypto.layer, SecureRandom.layerWebCrypto);

const ContractDocumentSchema = Schema.fromJsonString(OntosModuleDeploymentContractSchema);
const digest = (value: string) => hash('sha256', value, 'hex');

/** The deployment contract this package's `test:integration` script generates, approved as the active composition. */
const snapshot = Effect.gen(function* approvedSnapshot() {
  const base = yield* makeApplicationCompositionSnapshotFixture([], deployment.buildMarker);
  const filesystem = yield* FileSystem.FileSystem;
  const generated = yield* Schema.decodeUnknownEffect(ContractDocumentSchema)(
    yield* filesystem.readFileString(
      new URL('../../dist/public/.well-known/ontos-module-manifest.json', import.meta.url).pathname,
    ),
  );
  const contract = { ...generated, deployment: { ...generated.deployment, buildMarker: deployment.buildMarker } };
  const document = yield* Schema.encodeEffect(ContractDocumentSchema)(contract);
  const origin = `https://${contract.deployment.appId}.native-tests.example`;
  const owner = {
    allowedContributions: [],
    backend: { baseUrl: `${origin}/`, transport: 'node-http' },
    contract: { sha256: digest(document), url: `${origin}/.well-known/ontos-module-manifest.json` },
    contractDocument: document,
    dependencies: [],
    deployment: contract.deployment,
    federation: { execution: 'server' },
    moduleId: contract.manifest.module.id,
    publicContract: { id: contract.manifest.module.id, sha256: digest(document), version: contract.schemaVersion },
    requiredCoreCapabilities: contract.manifest.requirements?.coreCapabilities ?? [],
    requiredShellAbi: base.composition.shell.contributionAbi,
    sharedSingletons: [],
  } satisfies ApplicationComposition['modules'][number];
  const shell = { ...base.composition.shell, coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY] };
  const input = { ...base.composition, modules: [...base.composition.modules, owner], shell };
  return yield* validateActiveApplicationCompositionSnapshot({
    composition: { ...input, revision: yield* applicationCompositionContentRevision(input) },
    observedAt: base.observedAt,
    validUntil: base.validUntil,
  });
});

/** The owner's writes are admitted only under the composition Core persisted as approved, so the test persists it. */
const publishApprovedComposition = Effect.fn('CartSweepTest.publishComposition')(function* publishComposition(
  admin: PgClient.PgClient,
) {
  const validated = yield* snapshot;
  const core = yield* makeTestDatabaseFromClient(admin, coreRelations);
  yield* core.transaction(
    Effect.fn('CartSweepTest.publishUnderLock')(function* publishUnderLock(transaction) {
      yield* lockApplicationCompositionPublication(transaction);
      // Read under the lock: test files share one database, and published freshness must never regress.
      const current = yield* makeApplicationCompositionSnapshotFixture([], deployment.buildMarker);
      yield* publishApplicationCompositionAuthority(
        transaction,
        yield* validateActiveApplicationCompositionSnapshot({
          composition: validated.composition,
          observedAt: current.observedAt,
          validUntil: current.validUntil,
        }),
      );
    }),
  );
});

const authority = Layer.succeed(
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService(
    snapshot.pipe(
      Effect.mapError((cause) => new ActiveApplicationCompositionUnavailableError({ cause, reason: 'Test authority' })),
      Effect.provide(Layer.merge(crypto, NodeServices.layer)),
    ),
  ),
);

const moduleStateGateLive = ModuleStateGateLive.pipe(Layer.provide(TenantModuleStateServiceLive));
const coreActionRuntimeLive = makeActionRuntimeLive(deployment, commerceCartRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      ActionPermissionLive,
      ActionRepositoryLive,
      ContextAccessLive,
      moduleStateGateLive,
      ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive)),
      OperationalScopeResolverLive.pipe(Layer.provide(ContextAccessLive)),
    ),
  ),
  Layer.provide(
    AccessDecisionLive.pipe(Layer.provideMerge(AccessEnforcementPortsLive), Layer.provide(TenantIntentLoaderLive)),
  ),
);

const sweepLive = CartSweepActionsLive.pipe(
  Layer.provideMerge(Layer.merge(coreActionRuntimeLive, SystemPrincipalContextResolverLive)),
  Layer.provideMerge(authority),
  Layer.provideMerge(CartDatabaseLive),
  Layer.provide(CartPgClientLive),
  Layer.provide(Layer.succeed(OwnerDatabasePool, DATABASE_POOLS.workerPrivate)),
  Layer.provide(Reactivity.layer),
  Layer.provide(CorePersistenceLive),
  Layer.provide(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.worker)),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(crypto),
);

const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};
const session = () => `ccc:guest-session:${randomUUID()}`;

/*
 * The inactivity sweep as the Cart's worker runs it (#1978, #2): the real Action runtime on Core's schema, an enrolled
 * system Principal of the Tenant bound to one Legal Entity by Core's resolver, row-level security of the Cart's own
 * schema. The Principal and its binding are written by the administrator; Core's enrollment Action, which writes the
 * same rows, is Core's to prove. Time is aged by rewriting the stored clock as the table owner.
 */
it.live(
  'closes the expired Carts of two Legal Entities of one Tenant, and touches no live Cart and no other Tenant',
  () =>
    Effect.gen(function* sweepTwoEntities() {
      // Legal Entity ids are unique across Tenants and never removed, so each run states its own.
      const [FIRST_ENTITY, SECOND_ENTITY, OTHER_TENANT_ENTITY] = [randomUUID(), randomUUID(), randomUUID()];
      const first = yield* l1bHarness(services, { legalEntityId: FIRST_ENTITY });
      const second = yield* l1bHarness(services, { legalEntityId: SECOND_ENTITY, tenantId: first.tenantId });
      const other = yield* l1bHarness(services, { legalEntityId: OTHER_TENANT_ENTITY });
      const { admin, tenantId } = first;
      const actions = yield* CartSweepActions;

      yield* publishApprovedComposition(admin);
      yield* first.initialize;
      yield* other.initialize;
      const systemPrincipalId = randomUUID();
      const slug = ['cart-sweep', tenantId].join('-');
      yield* admin`insert into core.tenants (tenant_id, name, slug, default_locale, status)
      values (${tenantId}, 'Cart sweep', ${slug}, 'en', 'active')`;
      for (const legalEntityId of [FIRST_ENTITY, SECOND_ENTITY]) {
        yield* admin`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
        values (${legalEntityId}, ${tenantId}, 'Cart sweep', 'CZ', ${legalEntityId}, 'active')`;
      }
      yield* admin`insert into core.tenant_module_states (tenant_id, module_key, state)
      values (${tenantId}, 'commerce.cart', 'active')`;
      yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
      values (${systemPrincipalId}, ${tenantId}, 'system', 'Cart sweep', 'active', ${inactivitySweepWorkload.jobKey})`;
      const workloadBindingId = AccessWorkloadBindingIdSchema.make(randomUUID());
      yield* admin`insert into core.access_workload_bindings (binding_id, incarnation, principal_id, tenant_id, status, workload_key)
      values (${workloadBindingId}, ${randomUUID()}, ${systemPrincipalId}, ${tenantId}, 'active', ${inactivitySweepWorkload.jobKey})`;

      // ENROLL supplies the job identity, not company authority. Use the same scoped registration writer
      // as Core bootstrap, under the tenant fence. This binding may name only one company at a time (D6).
      const executor = yield* makeTestDatabaseFromClient(yield* PgClient.PgClient, coreRelations);
      const operator = { principalId: randomUUID(), tenantId };
      yield* writeTestTenantScopes(executor, { ...operator, legalEntityIds: [FIRST_ENTITY, SECOND_ENTITY] });
      const operatorScope = yield* stageScopeOf(operator);
      const registrations = makeAccessWorkloadCompanyBindingDrizzleStore({
        enrollment: defineDatabaseIdentityEnrollment([]),
        executor,
      });
      const register = Effect.fn('CartSweepTest.registerCompany')(function* registerCompany(legalEntityId: string) {
        const companyBindingId = AccessWorkloadCompanyBindingIdSchema.make(randomUUID());
        yield* registrations.registerCompanyBindings(operatorScope, {
          bindings: [
            {
              companyBindingId,
              createdAt: yield* DateTime.nowAsDate,
              incarnation: AccessWorkloadCompanyBindingIdSchema.make(randomUUID()),
              legalEntityId: LegalEntityIdSchema.make(legalEntityId),
              tenantId: TenantIdSchema.make(tenantId),
              workloadBindingId,
            },
          ],
        });
        return companyBindingId;
      });
      const refuseUnregistered = Effect.fn('CartSweepTest.refuseUnregistered')(function* refuseUnregistered(
        legalEntityId: string,
      ) {
        const denied = yield* actions
          .sweep({ idempotencyKey: `cart-sweep-test:${randomUUID()}`, legalEntityId, tenantId })
          .pipe(Effect.flip);
        expect(denied).toMatchObject({ failure: 'OperationContextDenied', refused: true });
      });

      const cartOf = Effect.fn('CartSweepTest.cart')(function* cartOf(
        harness: typeof first,
        ageDays: number | undefined,
        amount: string,
      ) {
        const acknowledged = yield* harness.submit(
          principalA,
          harness.guestScope(session()),
          noCart,
          harness.add(variant(1), amount),
        );
        if (ageDays !== undefined) {
          yield* harness.ageRevision(acknowledged.cartRef.resourceId, 1, ageDays);
        }
        return acknowledged.cartRef.resourceId;
      });
      const firstExpired = yield* cartOf(first, 31, '1');
      const firstLive = yield* cartOf(first, undefined, '2');
      const secondExpired = yield* cartOf(second, 31, '3');
      const secondLive = yield* cartOf(second, undefined, '4');
      const otherExpired = yield* cartOf(other, 31, '5');
      const statusOf = (harness: typeof first, cartId: string) =>
        harness.revisionRows(cartId).pipe(Effect.map((rows) => rows.map(({ status }) => status)));

      // The Legal Entities that hold OPEN Carts are listed under the Tenant alone, and no other Tenant's.
      expect(yield* actions.legalEntitiesWithOpenCarts(tenantId)).toEqual([FIRST_ENTITY, SECOND_ENTITY].toSorted());
      expect(yield* actions.legalEntitiesWithOpenCarts(other.tenantId)).toEqual([OTHER_TENANT_ENTITY]);

      yield* refuseUnregistered(FIRST_ENTITY);
      expect(yield* statusOf(first, firstExpired)).toEqual(['OPEN']);
      const firstRegistration = yield* register(FIRST_ENTITY);
      yield* refuseUnregistered(SECOND_ENTITY);
      const firstKey = `cart-sweep-test:${randomUUID()}`;
      const firstResult = yield* actions.sweep({ idempotencyKey: firstKey, legalEntityId: FIRST_ENTITY, tenantId });
      expect(firstResult).toMatchObject({ closed: 1, examined: 1, failed: 0, more: false });
      expect(yield* statusOf(first, firstExpired)).toEqual(['OPEN', 'CLOSED']);
      // One Legal Entity's run reaches no Cart of the other Legal Entity of the same Tenant.
      expect(yield* statusOf(second, secondExpired)).toEqual(['OPEN']);

      yield* registrations.revokeCompanyBinding(operatorScope, {
        companyBindingId: firstRegistration,
        revokedAt: yield* DateTime.nowAsDate,
      });
      const secondRegistration = yield* register(SECOND_ENTITY);
      yield* refuseUnregistered(FIRST_ENTITY);
      const secondResult = yield* actions.sweep({
        idempotencyKey: `cart-sweep-test:${randomUUID()}`,
        legalEntityId: SECOND_ENTITY,
        tenantId,
      });
      expect(secondResult).toMatchObject({ closed: 1, examined: 1, failed: 0, more: false });
      expect(yield* statusOf(second, secondExpired)).toEqual(['OPEN', 'CLOSED']);
      expect(yield* statusOf(first, firstLive)).toEqual(['OPEN']);
      expect(yield* statusOf(second, secondLive)).toEqual(['OPEN']);
      expect(yield* statusOf(other, otherExpired)).toEqual(['OPEN']);

      // The same occasion again is the one run: Core answers that it already committed, and nothing is written twice.
      yield* registrations.revokeCompanyBinding(operatorScope, {
        companyBindingId: secondRegistration,
        revokedAt: yield* DateTime.nowAsDate,
      });
      expect(yield* register(FIRST_ENTITY)).not.toBe(firstRegistration);
      const replayed = yield* actions
        .sweep({ idempotencyKey: firstKey, legalEntityId: FIRST_ENTITY, tenantId })
        .pipe(Effect.flip);
      expect(replayed).toMatchObject({ failure: 'ActionAlreadyCommitted', refused: false });
      expect(yield* statusOf(first, firstExpired)).toEqual(['OPEN', 'CLOSED']);

      // A Tenant that is not enrolled is refused by Core, and its Carts stay as they are.
      const refused = yield* actions
        .sweep({
          idempotencyKey: `cart-sweep-test:${randomUUID()}`,
          legalEntityId: OTHER_TENANT_ENTITY,
          tenantId: other.tenantId,
        })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ failure: 'SystemPrincipalContextDeniedError', refused: true });
      expect(yield* actions.enrolled(other.tenantId).pipe(Effect.flip)).toMatchObject({ refused: true });
      expect(yield* statusOf(other, otherExpired)).toEqual(['OPEN']);

      // A Legal Entity that is not the Tenant's is refused by Core's own validation, whatever the loop lists.
      const foreign = yield* actions
        .sweep({ idempotencyKey: `cart-sweep-test:${randomUUID()}`, legalEntityId: OTHER_TENANT_ENTITY, tenantId })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({ failure: 'OperationContextDenied', refused: true });
      expect(yield* statusOf(other, otherExpired)).toEqual(['OPEN']);

      // The Action still requires a Legal Entity: the Tenant-wide system Principal alone is refused.
      const runtime = yield* ActionRuntime;
      const resolver = yield* SystemPrincipalContextResolver;
      const tenantWide = yield* resolver.resolveEnrolled({
        registration: inactivitySweepWorkload,
        runReference: randomUUID(),
        tenantId,
      });
      expect(tenantWide.legalEntityId).toBeUndefined();
      const withoutEntity = yield* runtime
        .runAction({
          payload: {},
          principal: tenantWide,
          registration: sweepInactiveCartsAction,
          transport: { correlationId: randomUUID(), idempotencyKey: `cart-sweep-test:${randomUUID()}` },
        })
        .pipe(Effect.flip);
      expect(Predicate.isTagged(withoutEntity, 'OperationContextDenied')).toBe(true);
    }).pipe(Effect.provide(Layer.mergeAll(sweepLive, l1bTestLive, NodeServices.layer)), Effect.scoped),
);
