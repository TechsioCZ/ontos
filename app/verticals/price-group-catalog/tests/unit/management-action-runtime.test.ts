import { SecureRandom } from 'effect/crypto';
import { Struct, Clock, DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';

import {
  ActionCommitIndeterminate,
  TrustedPrincipalContextSchema,
} from '../../../../packages/core-runtime/src/index.ts';
import { defineAction, getActionHandler } from '../../../../packages/core-runtime/src/actions/definition.ts';
import type {
  ActionInvocationRecord,
  ActionRepositoryService,
  FlushActionSuccessInput,
} from '../../../../packages/core-runtime/src/actions/repository.ts';
import { ActionTransactionError } from '../../../../packages/core-runtime/src/actions/errors.ts';
import {
  makeActionCompositionRevisionResolver,
  makeActionRuntime,
} from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../../../packages/core-runtime/src/auth/system-principal-context-provenance.ts';
import { makeActiveApplicationCompositionService } from '../../../../packages/core-runtime/src/modules/active-application-composition.ts';
import { buildApplicationCompositionCatalog } from '../../../../packages/core-runtime/src/modules/application-composition-catalog.ts';
import { allowOwnerAuthorizationOverlay } from '../../../../packages/core-runtime/src/access/enforcement/owner-overlay.ts';
import type { ContextAccessService } from '../../../../packages/core-runtime/src/permissions/context-access.ts';
import { makeModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import type { ModuleEntrypointDescriptor } from '../../../../packages/core-runtime/src/modules/module-entrypoint.ts';
import {
  checkModuleEntrypoint,
  makeModuleStateSnapshot,
} from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { makeOperationalScopeResolver } from '../../../../packages/core-runtime/src/operations/context.ts';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  makeTestBoundAccessGate,
  makeTestOperationalScopeAccess,
} from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import {
  freshOutboxWorkerCompositionSnapshot,
  makeOutboxWorkerComposition,
} from '../../../../packages/core-runtime/tests/support/outbox-worker-composition.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { priceGroupCatalogRegistration } from '../../vertical.registration.ts';
import { withUnrecordedStaffWrites } from '../support/unrecorded-staff-writers.ts';
import type { CreatePriceGroupDefinitionRevisionPayload } from '../../shared/actions/create-price-group-definition-revision.ts';
import type { CreatePriceGroupPayload } from '../../shared/actions/create-price-group.ts';
import type { RetirePriceGroupPayload } from '../../shared/actions/retire-price-group.ts';
import {
  PriceGroupExpectedCurrentConflict,
  PriceGroupPersistenceUnavailable,
} from '../../shared/domain/price-group-errors.ts';
import type { PriceGroupDefinitionRevision } from '../../shared/domain/price-group.ts';
import { createPriceGroupDefinitionRevisionAction } from '../../src/actions/create-price-group-definition-revision.action.ts';
import { createPriceGroupAction } from '../../src/actions/create-price-group.action.ts';
import { retirePriceGroupAction } from '../../src/actions/retire-price-group.action.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import type { PriceGroupCatalogPersistence } from '../../src/persistence/price-group-catalog-persistence.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const priceGroupId = '33333333-3333-4333-8333-333333333333';
const definitionRevisionId = '44444444-4444-4444-8444-444444444444';
const invocationId = '55555555-5555-4555-8555-555555555555';
const fingerprint = 'a'.repeat(64);

const accessScopeId = '88888888-8888-4888-8888-888888888888';

const legalPrincipal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '99999999-9999-4999-8999-999999999999',
  authContextRef: 'better-auth-session:price-group-runtime',
  authMethod: 'session',
  legalEntityId: '88888888-8888-4888-8888-888888888888',
  principalId,
  tenantId,
});
const tenantPrincipal = Struct.omit(legalPrincipal, ['legalEntityId']);

const createPayload = {
  businessCode: 'DEALER',
  classificationPurpose: 'Classifies approved resellers for the dealer pricing path.',
  compatibilityContracts: [{ contractId: 'commerce.customer-price-group-assignment', version: 1 }],
  description: 'Dealer classification for approved resellers.',
  displayName: 'Dealer',
  effectiveFrom: '2026-10-01T00:00:00.000Z',
  effectiveTo: null,
  expectedCatalogRevision: 0,
  reason: 'Create the approved dealer classification.',
} satisfies CreatePriceGroupPayload;

const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog' as const,
  resourceId: priceGroupId,
  resourceType: 'pricing.price-group-catalog.price-group' as const,
  tenantId,
};
const expectedCurrent = {
  catalogRevision: 1,
  definitionRevisionId,
  definitionRevisionNumber: 1,
  meaningFingerprint: fingerprint,
  priceGroupRef,
};
const revisionPayload = {
  classificationPurpose: createPayload.classificationPurpose,
  compatibilityContracts: createPayload.compatibilityContracts,
  description: 'Clarified dealer classification for approved resellers.',
  displayName: createPayload.displayName,
  effectiveFrom: '2026-11-01T00:00:00.000Z',
  effectiveTo: null,
  expectedCurrent,
  reason: 'Clarify the classification without changing its meaning.',
  semanticDecision: {
    comparedDefinitionRevisionId: expectedCurrent.definitionRevisionId,
    decision: 'SAME_MEANING',
  },
} satisfies CreatePriceGroupDefinitionRevisionPayload;
const retirementPayload = {
  effectiveAt: '2026-12-01T00:00:00.000Z',
  expectedCurrent,
  reason: 'Retire the dealer classification from future use.',
} satisfies RetirePriceGroupPayload;

const definition: PriceGroupDefinitionRevision = {
  acceptedCatalogRevision: 1,
  classificationPurpose: createPayload.classificationPurpose,
  compatibilityContracts: createPayload.compatibilityContracts,
  created: {
    actionInvocationId: invocationId,
    actorPrincipalId: principalId,
    reason: createPayload.reason,
    trustedAt: '2026-09-23T12:00:00.000Z',
  },
  definitionRevisionId,
  description: createPayload.description,
  displayName: createPayload.displayName,
  effectivePeriod: { effectiveFrom: createPayload.effectiveFrom, effectiveTo: null },
  meaningFingerprint: fingerprint,
  previousDefinitionRevisionId: null,
  priceGroupRef,
  revisionNumber: 1,
  semanticContinuity: null,
};
const revisionDefinition: PriceGroupDefinitionRevision = {
  ...definition,
  acceptedCatalogRevision: 2,
  created: {
    actionInvocationId: invocationId,
    actorPrincipalId: principalId,
    reason: revisionPayload.reason,
    trustedAt: '2026-11-30T00:00:00.000Z',
  },
  definitionRevisionId: '66666666-6666-4666-8666-666666666666',
  description: revisionPayload.description,
  effectivePeriod: { effectiveFrom: revisionPayload.effectiveFrom, effectiveTo: null },
  previousDefinitionRevisionId: definitionRevisionId,
  revisionNumber: 2,
  semanticContinuity: {
    comparedDefinitionRevisionId: definitionRevisionId,
    decision: 'SAME_MEANING',
    provenance: {
      actionInvocationId: invocationId,
      actorPrincipalId: principalId,
      reason: revisionPayload.reason,
      trustedAt: '2026-11-30T00:00:00.000Z',
    },
  },
};
const createResult = {
  businessResult: {
    acceptance: {
      acceptedCatalogRevision: definition.acceptedCatalogRevision,
      definitionEffectivePeriod: definition.effectivePeriod,
      definitionRevisionId: definition.definitionRevisionId,
      definitionRevisionNumber: definition.revisionNumber,
      meaningFingerprint: fingerprint,
      priceGroupRef,
      provenance: definition.created,
    },
    identity: {
      businessCode: createPayload.businessCode,
      created: definition.created,
      createdAtCatalogRevision: definition.acceptedCatalogRevision,
      lifecycle: {
        activeFrom: createPayload.effectiveFrom,
        retiredAt: null,
        state: 'ACTIVE' as const,
      },
      meaningFingerprint: fingerprint,
      priceGroupRef,
    },
    initialDefinition: definition,
  },
  projection: {
    mutationId: '66666666-6666-4666-8666-666666666666',
    operation: 'touch_containment' as const,
    staged: true as const,
  },
};
const retirementAcceptance = {
  acceptedCatalogRevision: 2,
  currentDefinitionRevisionId: definitionRevisionId,
  currentDefinitionRevisionNumber: 1,
  priceGroupRef,
  retirementEffectiveAt: retirementPayload.effectiveAt,
  retirementProvenance: {
    actionInvocationId: invocationId,
    actorPrincipalId: principalId,
    reason: retirementPayload.reason,
    trustedAt: '2026-11-30T00:00:00.000Z',
  },
  trustedOperationAt: '2026-11-30T00:00:00.000Z',
  verifiedAt: '2026-11-30T00:00:00.000Z',
};

const activeScope = {
  bindingAuthenticationNamespaceId: null,
  bindingPrincipalId: principalId,
  bindingRevokedAt: null,
  bindingStatus: 'active' as const,
  bindingTenantId: tenantId,
  legalEntityStatus: 'active' as const,
  legalEntityTenantId: tenantId,
  principalStatus: 'active' as const,
  principalTenantId: tenantId,
  tenantStatus: 'active' as const,
};

const DecisionSchema = Schema.Literals(['allowed', 'denied', 'unavailable']);
type Decision = typeof DecisionSchema.Type;

interface HarnessOptions {
  /** The one access gate's scripted answer for the protected management Actions. */
  readonly access?: Decision;
  readonly commitIndeterminate?: boolean;
  readonly createFailure?: 'expected-current' | 'unavailable';
  readonly flushFailure?: boolean;
}

const secureRandom = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));
const makeHarness = Effect.fn(function* makeHarness(options: HarnessOptions = {}) {
  yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe('2026-11-30T00:00:00.000Z')));
  const approvedComposition = yield* freshOutboxWorkerCompositionSnapshot(
    makeOutboxWorkerComposition([
      {
        appId: ultramodernApiMarker.appId,
        buildMarker: ultramodernApiMarker.buildMarker,
        moduleId: 'pricing.price-group-catalog',
      },
    ]),
  );
  const approvedCatalog = yield* buildApplicationCompositionCatalog(approvedComposition.composition);
  const admittedTenantPrincipal = trustVerifiedGatewayPrincipalContext(
    tenantPrincipal,
    approvedComposition.composition.revision,
  );
  const flushAttempts: FlushActionSuccessInput[] = [];
  const successfulFlushes: FlushActionSuccessInput[] = [];
  let createInvocationCount = 0;
  let handlerResolutionCount = 0;
  let serviceResolutionCount = 0;
  let rollbackCount = 0;
  let commitCount = 0;
  // Demo divergence: the demo Core runtime's invocation record names its Action.
  let currentInvocation: ActionInvocationRecord & { readonly actionKey: string } = {
    actionInvocationId: invocationId,
    actionKey: createPriceGroupAction.descriptor.actionKey,
    completedAt: null,
    requestHash: '',
    status: 'received',
  };

  const repository: ActionRepositoryService = {
    createOrResolveInvocation: (_executor, input) => {
      createInvocationCount += 1;
      if (currentInvocation.requestHash.length === 0) {
        currentInvocation = { ...currentInvocation, actionKey: input.actionKey, requestHash: input.requestHash };
      }
      return Effect.succeed(currentInvocation);
    },
    finalizePolicyDenial: () => Effect.succeed(Option.none()),
    flushSuccess: (_transaction, input) => {
      flushAttempts.push(input);
      if (options.flushFailure === true) {
        return Effect.fail(
          new ActionTransactionError({
            code: 'action_transaction_failed',
            reason: 'The success evidence flush failed after collection.',
          }),
        );
      }
      successfulFlushes.push(input);
      currentInvocation = {
        ...currentInvocation,
        completedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-23T12:00:00.000Z')),
        status: 'succeeded',
      };
      return Effect.void;
    },
    loadCommittedReply: () => Effect.succeedNone,
    loadRecordedRejection: () => Effect.succeed(Option.some({ stage: 'authz' as const })),
    lockInvocation: () => Effect.succeed(currentInvocation),
    rejectPermissionDenied: () => {
      currentInvocation = {
        ...currentInvocation,
        completedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-23T12:00:00.000Z')),
        status: 'rejected',
      };
      return Effect.succeed(Option.none());
    },
    resolveInvocation: () => Effect.succeed(currentInvocation),
    transitionInvocationToRunning: () => {
      currentInvocation = { ...currentInvocation, status: 'running' };
      return Effect.succeed(currentInvocation);
    },
  };

  let installedTenantId = tenantId;
  let installedLegalEntityId = '';
  const database = {
    executor: yield* makeTestDatabase((statement, values) => {
      const sql = statement.toLowerCase();
      if (sql.includes('set_config')) {
        const [installedTenant, installedLegalEntity] = values;
        if (Predicate.isString(installedTenant)) {
          installedTenantId = installedTenant;
        }
        if (Predicate.isString(installedLegalEntity)) {
          installedLegalEntityId = installedLegalEntity;
        }
        // The governed opener's scope statement answers the scope it installed and the trusted operation time.
        return Effect.succeed([
          {
            legal_entity_id: installedLegalEntityId,
            operation_at: new Date('2026-11-30T00:00:00.000Z'),
            role: 'ontos_runtime',
            tenant_id: installedTenantId,
          },
        ]);
      }
      if (sql === 'select clock_timestamp() as operation_at') {
        return Effect.succeed([{ operation_at: new Date('2026-11-30T00:00:00.000Z') }]);
      }
      if (sql === 'commit' && options.commitIndeterminate === true) {
        return Effect.fail(new SqlError({ reason: new ConnectionError({ cause: { code: '08007' } }) }));
      }
      if (sql === 'commit') {
        commitCount += 1;
      }
      if (sql === 'rollback') {
        rollbackCount += 1;
      }
      if (sql.includes("current_setting('transaction_isolation')")) {
        // The governed opener's fence statement also reports the connected role.
        return Effect.succeed([{ isolation: 'read committed', role: 'ontos_runtime' }]);
      }
      if (sql.includes('pg_advisory_xact_lock_shared')) {
        return Effect.succeed([]);
      }
      if (sql.includes('application_composition_authority')) {
        return Clock.currentTimeMillis.pipe(
          Effect.map((now) => [
            {
              phase: 'active',
              revision: approvedComposition.composition.revision,
              subscriptionsJson: approvedCatalog.outboxSubscriptions,
              unexpired: DateTime.toEpochMillis(approvedComposition.validUntil) > now,
            },
          ]),
        );
      }
      // The shared access fence every Action transaction pins its authority to: one resolved access
      // scope for this tenant/company, locked through the routine and reported Ready, as the production
      // dispatch reads them.
      if (sql.includes('access_scopes')) {
        return Effect.succeed([{ scope_id: accessScopeId }]);
      }
      if (sql.includes('lock_access_scope_fence')) {
        return Effect.succeed([{ state: 'Ready' }]);
      }
      if (sql.startsWith('select')) {
        return Effect.succeed([{ authBindingId: legalPrincipal.authBindingId }]);
      }
      return Effect.succeed([]);
    }),
  };

  // The one gate decides a protected Action; the retired legacy authority is never consulted (O62).
  const accessAnswer = (access: HarnessOptions['access']) => {
    if (access === undefined || access === 'allowed') {
      return { defaultAnswer: { outcome: 'ALLOWED' as const } };
    }
    return access === 'denied' ? {} : { defaultAnswer: { outcome: 'UNAVAILABLE' as const } };
  };
  const accessGate = makeTestBoundAccessGate(accessAnswer(options.access));
  const contextAccess: ContextAccessService = {
    legalEntities: ({ legalEntityIds }: { readonly legalEntityIds: readonly string[] }) =>
      Effect.succeed(legalEntityIds.map((key) => ({ decision: 'allowed' as const, key }))),
    modules: () => Effect.succeed([]),
    ownerPermissions: () => Effect.die('The gate decides; no legacy owner target is checked'),
    resources: () => Effect.succeed([]),
    tenants: () => Effect.succeed([]),
  };
  const scopeResolver = yield* makeOperationalScopeResolver(
    { load: () => Effect.succeed(activeScope) },
    makeTestOperationalScopeAccess(),
  ).pipe(Effect.provideService(SecureRandom.SecureRandom, secureRandom));
  const moduleStateGate = {
    check: checkModuleEntrypoint,
    prepareSnapshot: (scopeTenantId: string, entrypoints: readonly ModuleEntrypointDescriptor[]) =>
      Effect.succeed(
        makeModuleStateSnapshot(
          scopeTenantId,
          entrypoints,
          entrypoints.map((entrypoint) => ({ moduleKey: entrypoint.moduleKey, state: 'active' as const })),
        ),
      ),
    recheckWrite: () => Effect.void,
  };

  const persistence: PriceGroupCatalogPersistence = {
    createDefinitionRevision: () =>
      options.createFailure === 'expected-current'
        ? Effect.fail(
            new PriceGroupExpectedCurrentConflict({
              code: 'price_group_expected_current_conflict',
              priceGroupRef,
              reason: 'The Price Group revision lost the expected-current race.',
            }),
          )
        : Effect.succeed(revisionDefinition),
    createPriceGroup: () =>
      options.createFailure === 'unavailable'
        ? Effect.fail(
            new PriceGroupPersistenceUnavailable({
              code: 'price_group_persistence_unavailable',
              reason: 'The persistence transaction failed.',
              retryable: true,
            }),
          )
        : Effect.succeed(createResult),
    readCurrentDefinition: () => Effect.die('unused'),
    readDefinitionRevision: () => Effect.die('unused'),
    retirePriceGroup: () =>
      options.createFailure === 'expected-current'
        ? Effect.fail(
            new PriceGroupExpectedCurrentConflict({
              code: 'price_group_expected_current_conflict',
              priceGroupRef,
              reason: 'The Price Group retirement lost the expected-current race.',
            }),
          )
        : Effect.succeed(retirementAcceptance),
    validateCompatibility: () => Effect.die('unused'),
  };
  const services = () => {
    serviceResolutionCount += 1;
    return Effect.succeed(persistence);
  };
  const createRegistration = defineAction(
    createPriceGroupAction.descriptor,
    getActionHandler(createPriceGroupAction),
    services,
  );
  const revisionRegistration = defineAction(
    createPriceGroupDefinitionRevisionAction.descriptor,
    getActionHandler(createPriceGroupDefinitionRevisionAction),
    services,
  );
  const retirementRegistration = defineAction(
    retirePriceGroupAction.descriptor,
    getActionHandler(retirePriceGroupAction),
    services,
  );
  const runtime = makeActionRuntime(
    database,
    repository,
    { checkActionPermission: () => Effect.succeed('allowed') },
    scopeResolver,
    {
      accessDecision: accessGate.bound,
      contextAccess,
      // Demo divergence: the demo Core runtime installs scope for the connected role's enrolled database identity.
      databaseIdentities: defineDatabaseIdentityEnrollment([]),
      moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
      moduleStateGate,
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: priceGroupCatalogRegistration,
      resolveCompositionRevision: makeActionCompositionRevisionResolver(
        makeActiveApplicationCompositionService(Effect.succeed(approvedComposition)),
        ultramodernApiMarker,
      ),
      resolveHandler: (registration) => {
        handlerResolutionCount += 1;
        return getActionHandler(registration);
      },
    },
  );
  const runCreate = (
    principal: typeof legalPrincipal = tenantPrincipal,
    candidate: CreatePriceGroupPayload = createPayload,
  ) =>
    runtime
      .runAction({
        payload: candidate,
        principal: trustVerifiedGatewayPrincipalContext(principal, approvedComposition.composition.revision),
        registration: createRegistration,
        transport: { correlationId: 'create-price-group', idempotencyKey: 'create-dealer' },
      })
      .pipe(withUnrecordedStaffWrites);
  const runRevision = (candidate: CreatePriceGroupDefinitionRevisionPayload = revisionPayload) =>
    runtime
      .runAction({
        payload: candidate,
        principal: admittedTenantPrincipal,
        registration: revisionRegistration,
        transport: { correlationId: 'revise-price-group', idempotencyKey: 'revise-dealer' },
      })
      .pipe(withUnrecordedStaffWrites);
  const runRetirement = (candidate: RetirePriceGroupPayload = retirementPayload) =>
    runtime
      .runAction({
        payload: candidate,
        principal: admittedTenantPrincipal,
        registration: retirementRegistration,
        transport: { correlationId: 'retire-price-group', idempotencyKey: 'retire-dealer' },
      })
      .pipe(withUnrecordedStaffWrites);

  return {
    askedCapabilities: () =>
      accessGate.accessDecision.askedDecisions.map((one) => one.carrier.accessDeclaration?.key ?? '<missing>'),
    counts: () => ({
      commitCount,
      createInvocationCount,
      handlerResolutionCount,
      rollbackCount,
      serviceResolutionCount,
    }),
    flushAttempts,
    resolveCommit: () => runtime.resolveActionCommit({ invocationId, principal: admittedTenantPrincipal }),
    runCreate,
    runRetirement,
    runRevision,
    successfulFlushes,
  };
});

describe('Price Group management Actions through the Core runtime', () => {
  it.effect('runs a caller that selects a legal entity in the Tenant context of the tenant-scoped Action', () =>
    Effect.gen(function* tenantContextFromCompany() {
      const legalEntity = yield* makeHarness();
      yield* legalEntity.runCreate(legalPrincipal);
      expect(legalEntity.counts()).toMatchObject({ handlerResolutionCount: 1, serviceResolutionCount: 1 });
      expect(legalEntity.successfulFlushes).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps definite denial and indeterminate authorization ahead of owner service resolution', () =>
    Effect.gen(function* rejectUnauthorized() {
      const denied = yield* makeHarness({ access: 'denied' });
      expect(Predicate.isTagged(yield* Effect.flip(denied.runCreate()), 'ActionPermissionDenied')).toBe(true);
      expect(denied.counts()).toMatchObject({ handlerResolutionCount: 0, serviceResolutionCount: 0 });
      expect(denied.askedCapabilities()).toEqual(['pricing.price-group-catalog.price-group.create']);

      const unavailable = yield* makeHarness({ access: 'unavailable' });
      expect(Predicate.isTagged(yield* Effect.flip(unavailable.runCreate()), 'ActionPermissionCheckError')).toBe(true);
      expect(unavailable.counts()).toMatchObject({ handlerResolutionCount: 0, serviceResolutionCount: 0 });
      expect(unavailable.askedCapabilities()).toEqual(['pricing.price-group-catalog.price-group.create']);
    }),
  );

  it.effect('rolls back typed owner failures without flushing audit, event, or outbox success evidence', () =>
    Effect.gen(function* rollBackOwnerFailure() {
      const harness = yield* makeHarness({ createFailure: 'unavailable' });
      const failure = yield* Effect.flip(harness.runCreate());

      expect(Predicate.isTagged(failure, 'PriceGroupPersistenceUnavailable')).toBe(true);
      expect(harness.counts()).toMatchObject({
        handlerResolutionCount: 1,
        rollbackCount: 1,
        serviceResolutionCount: 1,
      });
      expect(harness.flushAttempts).toEqual([]);
      expect(harness.successfulFlushes).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('executes each management Action once across equivalent retries', () =>
    Effect.gen(function* enforceEquivalentRetryIdempotency() {
      const create = yield* makeHarness();
      yield* create.runCreate();
      expect(Predicate.isTagged(yield* Effect.flip(create.runCreate()), 'ActionAlreadyCommitted')).toBe(true);
      expect(create.counts()).toMatchObject({ handlerResolutionCount: 1, serviceResolutionCount: 1 });
      expect(create.successfulFlushes).toHaveLength(1);
      expect(create.successfulFlushes[0]?.evidence).toMatchObject({
        domainEvents: [{ eventType: 'pricing.price-group-catalog.price-group-containment-projection-requested.v1' }],
        outboxMessages: [{ message: { topic: 'pricing.price-group.containment-projection-requested' } }],
      });

      const revision = yield* makeHarness();
      yield* revision.runRevision();
      expect(Predicate.isTagged(yield* Effect.flip(revision.runRevision()), 'ActionAlreadyCommitted')).toBe(true);
      expect(revision.counts()).toMatchObject({ handlerResolutionCount: 1, serviceResolutionCount: 1 });
      expect(revision.successfulFlushes).toHaveLength(1);
      expect(revision.successfulFlushes[0]?.evidence).toMatchObject({
        domainEvents: [{ eventType: 'pricing.price-group-catalog.price-group-definition-revision-created.v1' }],
        outboxMessages: [{ message: { topic: 'pricing.price-group.definition-revision-created' } }],
      });

      const retirement = yield* makeHarness();
      yield* retirement.runRetirement();
      expect(Predicate.isTagged(yield* Effect.flip(retirement.runRetirement()), 'ActionAlreadyCommitted')).toBe(true);
      expect(retirement.counts()).toMatchObject({ handlerResolutionCount: 1, serviceResolutionCount: 1 });
      expect(retirement.successfulFlushes).toHaveLength(1);
      expect(retirement.successfulFlushes[0]?.evidence).toMatchObject({
        domainEvents: [{ eventType: 'pricing.price-group-catalog.price-group-retirement-accepted.v1' }],
        outboxMessages: [{ message: { topic: 'pricing.price-group.retirement-accepted' } }],
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects changed intent under each committed idempotency identity', () =>
    Effect.gen(function* rejectChangedIntent() {
      const create = yield* makeHarness();
      yield* create.runCreate();
      expect(
        Predicate.isTagged(
          yield* Effect.flip(create.runCreate(tenantPrincipal, { ...createPayload, displayName: 'Changed intent' })),
          'ActionRequestHashConflict',
        ),
      ).toBe(true);
      expect(create.counts()).toMatchObject({ handlerResolutionCount: 1, serviceResolutionCount: 1 });
      expect(create.successfulFlushes).toHaveLength(1);

      const revision = yield* makeHarness();
      yield* revision.runRevision();
      expect(
        Predicate.isTagged(
          yield* Effect.flip(revision.runRevision({ ...revisionPayload, description: 'Changed intent' })),
          'ActionRequestHashConflict',
        ),
      ).toBe(true);
      expect(revision.counts()).toMatchObject({ handlerResolutionCount: 1, serviceResolutionCount: 1 });
      expect(revision.successfulFlushes).toHaveLength(1);

      const retirement = yield* makeHarness();
      yield* retirement.runRetirement();
      expect(
        Predicate.isTagged(
          yield* Effect.flip(retirement.runRetirement({ ...retirementPayload, reason: 'Changed retirement intent.' })),
          'ActionRequestHashConflict',
        ),
      ).toBe(true);
      expect(retirement.counts()).toMatchObject({ handlerResolutionCount: 1, serviceResolutionCount: 1 });
      expect(retirement.successfulFlushes).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('serializes concurrent exact retries to one business execution', () =>
    Effect.gen(function* serializeConcurrentRetries() {
      const harness = yield* makeHarness();
      const observe = harness.runCreate().pipe(
        Effect.match({
          onFailure: (failure) =>
            Predicate.isTagged(failure, 'ActionAlreadyCommitted') ? 'already_committed' : 'unexpected_failure',
          onSuccess: () => 'business_result',
        }),
      );

      const outcomes = yield* Effect.all([observe, observe], { concurrency: 'unbounded' });

      expect(outcomes.filter((outcome) => outcome === 'already_committed')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === 'business_result')).toHaveLength(1);
      expect(harness.counts()).toMatchObject({ handlerResolutionCount: 1, serviceResolutionCount: 1 });
      expect(harness.successfulFlushes).toHaveLength(1);
      expect(harness.successfulFlushes[0]?.evidence.domainEvents).toHaveLength(1);
      expect(harness.successfulFlushes[0]?.evidence.outboxMessages).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('returns the invocation identity when a completed transaction loses commit acknowledgement', () =>
    Effect.gen(function* reportCommitUncertainty() {
      const harness = yield* makeHarness({ commitIndeterminate: true });
      const failure = yield* Effect.flip(harness.runCreate());

      expect(Schema.is(ActionCommitIndeterminate)(failure)).toBe(true);
      if (!Schema.is(ActionCommitIndeterminate)(failure)) {
        throw new Error('Expected an indeterminate Action commit');
      }
      expect(failure.code).toBe('action_commit_indeterminate');
      expect(failure.invocationId).toBe(invocationId);
      expect(harness.flushAttempts).toHaveLength(1);
      expect(harness.successfulFlushes).toHaveLength(1);
      const resolution = yield* Effect.flip(harness.resolveCommit());
      expect(Predicate.isTagged(resolution, 'ActionAlreadyCommitted')).toBe(true);
      if (!Predicate.isTagged(resolution, 'ActionAlreadyCommitted')) {
        throw new Error('Expected commit resolution to report the completed invocation');
      }
      expect(resolution.invocationId).toBe(invocationId);
      expect(harness.counts().serviceResolutionCount).toBe(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('preserves racing revision and retirement conflicts without success evidence', () =>
    Effect.gen(function* rejectStaleMutations() {
      const revision = yield* makeHarness({ createFailure: 'expected-current' });
      const revisionFailure = yield* Effect.flip(revision.runRevision());
      expect(Predicate.isTagged(revisionFailure, 'PriceGroupExpectedCurrentConflict')).toBe(true);
      expect(revision.flushAttempts).toEqual([]);
      expect(revision.counts()).toMatchObject({ rollbackCount: 1, serviceResolutionCount: 1 });

      const retirement = yield* makeHarness({ createFailure: 'expected-current' });
      const retirementFailure = yield* Effect.flip(retirement.runRetirement());
      expect(Predicate.isTagged(retirementFailure, 'PriceGroupExpectedCurrentConflict')).toBe(true);
      expect(retirement.flushAttempts).toEqual([]);
      expect(retirement.counts()).toMatchObject({ rollbackCount: 1, serviceResolutionCount: 1 });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rolls back collected audit, event, and outbox evidence when the atomic success flush fails', () =>
    Effect.gen(function* rollBackCollectedEvidence() {
      const harness = yield* makeHarness({ flushFailure: true });
      const failure = yield* Effect.flip(harness.runCreate());

      expect(Predicate.isTagged(failure, 'ActionTransactionError')).toBe(true);
      expect(harness.flushAttempts).toHaveLength(1);
      expect(harness.flushAttempts[0]?.evidence).toMatchObject({
        auditEvidence: {
          expectedCatalogRevision: createPayload.expectedCatalogRevision,
          reason: createPayload.reason,
        },
        domainEvents: [{ eventType: 'pricing.price-group-catalog.price-group-containment-projection-requested.v1' }],
        outboxMessages: [{ message: { topic: 'pricing.price-group.containment-projection-requested' } }],
      });
      expect(harness.successfulFlushes).toEqual([]);
      expect(harness.counts()).toMatchObject({ commitCount: 0, rollbackCount: 1 });
    }).pipe(withStandInDatabaseClock),
  );
});
