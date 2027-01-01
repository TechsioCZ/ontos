/* oxlint-disable anti-slop-effect/no-service-constructor-imports -- The fixture composes the Action runtime of one test over its own Tenant and database, as the integration tests did in place; expires: 2027-03-31. */
import {
  ActionAuthorizationPreflightDatabaseLive,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
} from '@app/core-runtime';
import type { ActionRegistration, DomainEventContractMap } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffEntryWriteInput } from '@app/core-runtime/search/foundation/contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Clock, Context, Layer, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { randomUUID } from 'node:crypto';

import { sealSelectedWorkloadDecision } from '../../../../packages/core-runtime/src/access/enforcement/workload-admission.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import {
  coreRelations,
  principalAuthBindings,
  principals,
  tenantModuleStates,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { makeModuleStateGate } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import type { ModuleStateGateService } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../../../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import type { BoundAccessGate } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import { makeScriptedBoundAccessGate } from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  openActionRuntimeOptions,
} from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { catalogRelations } from '../../src/database/schema.ts';
import { CartOpenSelectionPopulationService } from '../../shared/domain/cart-open-selection-population-service.ts';
import {
  CatalogItemSavepoints,
  CatalogItemSavepointsLive,
} from '../../src/services/catalog-item-savepoints.service.ts';
import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { recordingStaffWriters } from '../support/recording-staff-writers.ts';

interface RunOptions {
  readonly actor?: typeof TrustedPrincipalContextSchema.Type | undefined;
  readonly idempotencyKey?: string | undefined;
  /** Stands around the production savepoints of this one call. */
  readonly itemSavepoints?: (live: CatalogItemSavepoints['Service']) => CatalogItemSavepoints['Service'];
  /** What the Action HTTP runner asks for: the committed reply again, for a caller that lost it. */
  readonly savedReply?: 'answer' | undefined;
}

/** The Action runtime of the import workload on a Tenant of its own, against the real tables. */
export const importWorkload = Effect.fnUntraced(function* importWorkload() {
  const tenantId = randomUUID();
  const principalId = randomUUID();
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
  const core = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const executor = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  yield* core
    .insert(tenants)
    .values({ defaultLocale: 'cs', name: 'Import', slug: `import-${tenantId}`, status: 'active', tenantId });
  // The Catalog runs for this Tenant, with every module it cannot run without.
  const { module, requirements } = catalogManifest;
  yield* core.insert(tenantModuleStates).values(
    [module.id, ...(requirements?.intrinsic ?? []).map((required) => required.moduleId)].map((moduleKey) => ({
      moduleKey,
      state: 'active' as const,
      tenantId,
    })),
  );
  const enroll = Effect.fnUntraced(function* enrollPrincipal(displayName: string, enrolledId: string) {
    yield* core
      .insert(principals)
      .values({ displayName, kind: 'integration', principalId: enrolledId, status: 'active', tenantId });
    const authBindingId = randomUUID();
    yield* core.insert(principalAuthBindings).values({
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      principalAuthBindingId: authBindingId,
      principalId: enrolledId,
      provider: 'better_auth',
      providerSubjectId: authBindingId,
      status: 'active',
      subjectType: 'api_key',
      tenantId,
    });
    return yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId,
      authContextRef: `better-auth-api-key:${enrolledId}`,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
      principalId: enrolledId,
      tenantId,
    });
  });
  // The integration principal. Its workload branch is what the gate below seals on each decision.
  const principal = yield* enroll('Symmy', principalId);
  const scripted = makeScriptedBoundAccessGate('allowed').bound;
  // The live gate seals the Action's registered import workload on an allowed decision.
  const accessDecision: BoundAccessGate = {
    ...scripted,
    decide: (input, transaction, operationAt) =>
      scripted
        .decide(input, transaction, operationAt)
        .pipe(
          Effect.map((answer) =>
            sealSelectedWorkloadDecision(answer, { carrier: input.carrier, scope: input.scope }, [
              'commerce.catalog.symmy-product-import',
              'commerce.catalog.symmy-variant-localized-facts',
              'commerce.catalog.symmy-variant-sku',
            ]),
          ),
        ),
  };
  /** How long each committed write had the Tenant row to itself, from asking for the free row to the commit. */
  const tenantHoldsMs: number[] = [];
  const stateGate = makeModuleStateGate(makeTenantModuleStateService({ executor }));
  const moduleStateGate: ModuleStateGateService = {
    ...stateGate,
    recheckWrite: Effect.fnUntraced(function* recheckMeasured(...input) {
      const askedAt = yield* Clock.currentTimeMillis;
      yield* stateGate.recheckWrite(...input);
      yield* runtimeClient.afterCommit(
        Clock.currentTimeMillis.pipe(Effect.map((committedAt) => tenantHoldsMs.push(committedAt - askedAt))),
      );
    }),
  };
  const runtime = makeActionRuntime(
    { executor },
    makeActionRepository(yield* SecureRandom.SecureRandom),
    { checkActionPermission: () => Effect.succeed('allowed' as const) },
    testOperationalScopeResolver,
    {
      ...openActionRuntimeOptions,
      accessDecision,
      contextAccess: allowTenantPermissions,
      // The scripted gate has no authority rows to pin.
      lockAccessExecutionFence: () => Effect.void,
      moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
      moduleStateGate,
      ownerRegistration: catalogRegistration,
    },
  );
  // The production composition: the savepoints run on the database the Action runtime holds its transaction on.
  const savepoints = Context.get(
    yield* Layer.build(
      CatalogItemSavepointsLive.pipe(
        Layer.provide(ActionAuthorizationPreflightDatabaseLive),
        Layer.provide(Layer.succeed(CoreDatabase, { executor })),
        Layer.provide(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
      ),
    ),
    CatalogItemSavepoints,
  );
  /** Every staff search entry a call of this workload wrote, also one PostgreSQL took back. */
  const staffWrites: CoreSearchStaffEntryWriteInput[] = [];
  const run = <
    Payload extends Schema.ConstraintDecoder<unknown>,
    Value extends Schema.ConstraintDecoder<unknown>,
    DomainError extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
    Events extends DomainEventContractMap,
    Owner extends string,
    Services,
    Requirements,
  >(
    registration: ActionRegistration<Payload, Value, DomainError, Events, Owner, Services, Requirements>,
    payload: typeof Schema.Json.Type,
    { actor = principal, idempotencyKey = randomUUID(), itemSavepoints = (live) => live, savedReply }: RunOptions = {},
  ) =>
    runtime
      .runAction({
        payload,
        principal: actor,
        registration,
        savedReply,
        transport: { correlationId: randomUUID(), idempotencyKey },
      })
      .pipe(
        Effect.provideService(CoreSearchStaffWriters, recordingStaffWriters(staffWrites)),
        Effect.provideService(CatalogItemSavepoints, itemSavepoints(savepoints)),
        // What the deployment's Cart bridge attests: no open selection holds any of these Variants.
        Effect.provideService(CartOpenSelectionPopulationService, {
          read: () =>
            Effect.succeed({
              complete: true as const,
              observedAt: '2026-01-01T00:00:00.000Z',
              revisionToken: 'cart:none',
              selections: [],
              tenantId,
            }),
        }),
      );
  return { admin, enroll, executor, principal, run, staffWrites, tenantHoldsMs, tenantId };
});

export type ImportWorkload = Effect.Success<ReturnType<typeof importWorkload>>;
