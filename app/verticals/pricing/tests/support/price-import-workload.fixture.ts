/* oxlint-disable anti-slop-effect/no-service-constructor-imports -- The fixture composes the Action runtime of one test over its own Tenant and database, as the integration tests did in place; expires: 2027-03-31. */
import {
  ActionAuthorizationPreflightDatabaseLive,
  TrustedPrincipalContextSchema,
  defineAction,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { sql } from 'drizzle-orm';
import { Clock, Context, DateTime, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { sealSelectedWorkloadDecision } from '../../../../packages/core-runtime/src/access/enforcement/workload-admission.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../../../packages/core-runtime/src/db/database-identities.ts';
import {
  coreRelations,
  legalEntities,
  principalAuthBindings,
  principals,
  tenantModuleStates,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { makeModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { makeModuleStateGate } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import type { ModuleStateGateService } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../../../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import type { BoundAccessGate } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import { makeScriptedBoundAccessGate } from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  makeTestOperationOwner,
  openActionRuntimeOptions,
} from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  definePricesBulkAction,
  definePricesBulkServicesOnOwners,
  handleDefinePricesBulk,
} from '../../src/actions/define-prices-bulk.action.ts';
import { applyManageExternalPriceSourcePolicy } from '../../src/actions/manage-external-price-source-policy.action.ts';
import { externalPriceSourceAuthorityForScope } from '../../src/persistence/external-price-source-authority-persistence.ts';
import { PriceItemSavepoints, PriceItemSavepointsLive } from '../../src/services/price-item-savepoints.service.ts';
import { agreeingPriceOwners } from './agreeing-price-owners.fixture.ts';
import { policyTerms, priceKey, sourceAssertionFor } from './standing-price-source-policy.fixture.ts';

const policyFrom = '2026-11-01T00:00:00.000Z';
const effectiveFrom = '2026-11-10T00:00:00.000Z';
const observedAt = '2026-11-20T00:00:00.000Z';
const MODULE = 'commerce.pricing';
const enrollment = defineDatabaseIdentityEnrollment([]);

/**
 * The bulk Price Action as Pricing registers it, except for where the answers of Catalog and Market Catalog come from:
 * the real preparation asks both over HTTP, and here they agree at once. Descriptor, handler, currency support, source
 * authority and every write are the Action's own.
 */
const definePricesOnAgreeingOwners = defineAction(
  definePricesBulkAction.descriptor,
  handleDefinePricesBulk,
  () => Effect.die('The call is always prepared'),
  {
    prepareServices: (payload, context) => {
      const [first] = payload.items;
      if (first === undefined) {
        return Effect.die('A call carries a Price');
      }
      const { identityKey } = first.payload;
      return Effect.succeed(
        definePricesBulkServicesOnOwners(
          { context, payload },
          {
            assessCatalogSelection: (selection) =>
              agreeingPriceOwners({ ...identityKey, catalogSelection: selection }, observedAt).assessCatalogSelection(
                selection,
              ),
            assessCommercialContext: agreeingPriceOwners(identityKey, observedAt).assessCommercialContext,
          },
        ),
      );
    },
  },
);

interface CallOptions {
  readonly idempotencyKey: string;
  /** What the Action HTTP runner asks for: the committed reply again, for a caller that lost it. */
  readonly savedReply?: 'answer';
}

/** The Action runtime of the Price import on a Tenant of its own: Core's real Tenant row, queue, ledger and audit. */
export const priceImportWorkload = Effect.fnUntraced(function* priceImportWorkload() {
  const crypto = yield* SecureRandom.SecureRandom;
  const nextId = crypto.uuidV4();
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const executor = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const tenantId = yield* nextId;
  const legalEntityId = yield* nextId;
  const principalId = yield* nextId;
  const authBindingId = yield* nextId;
  const ids = { legalEntityId, tenantId, unitId: yield* nextId };
  yield* admin.insert(tenants).values({
    defaultLocale: 'cs',
    name: 'Price import',
    slug: `price-import-${tenantId}`,
    status: 'active',
    tenantId,
  });
  yield* admin.insert(legalEntities).values({
    legalEntityId,
    legalName: 'Price import',
    registrationCountry: 'CZ',
    registrationNumber: tenantId,
    status: 'active',
    tenantId,
  });
  yield* admin.insert(tenantModuleStates).values({ moduleKey: MODULE, state: 'active', tenantId });
  yield* admin
    .insert(principals)
    .values({ displayName: 'Symmy', kind: 'integration', principalId, status: 'active', tenantId });
  yield* admin.insert(principalAuthBindings).values({
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    principalAuthBindingId: authBindingId,
    principalId,
    provider: 'better_auth',
    providerSubjectId: authBindingId,
    status: 'active',
    subjectType: 'api_key',
    tenantId,
  });
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: `better-auth-api-key:${principalId}`,
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    legalEntityId,
    principalId,
    tenantId,
  });

  const support = {
    id: yield* nextId,
    scheduleId: yield* nextId,
    scheduleInvocation: yield* nextId,
    valueId: yield* nextId,
    valueInvocation: yield* nextId,
  };
  const reason = 'Seed the currency of an imported Price.';
  yield* admin.transaction((transaction) =>
    Effect.gen(function* supportCzechCrowns() {
      yield* transaction.execute(sql`insert into pricing.currency_support_roots
        (currency_support_id,tenant_id,created_by_action_invocation_id,created_by_principal_id)
        values (${support.id}::uuid,${tenantId}::uuid,${support.valueInvocation}::uuid,${principalId}::uuid)`);
      yield* transaction.execute(sql`insert into pricing.currency_support_schedule_revisions
        (currency_support_schedule_revision_id,tenant_id,currency_support_id,schedule_revision,action_invocation_id,
          acting_principal_id,reason)
        values (${support.scheduleId}::uuid,${tenantId}::uuid,${support.id}::uuid,1,
          ${support.scheduleInvocation}::uuid,${principalId}::uuid,${reason})`);
      yield* transaction.execute(sql`insert into pricing.currency_support_value_revisions
        (currency_support_revision_id,tenant_id,currency_support_id,generation,pricing_revision,supported_currencies,
          action_invocation_id,acting_principal_id,reason)
        values (${support.valueId}::uuid,${tenantId}::uuid,${support.id}::uuid,1,'pricing-currency-support:1',
          '["CZK"]'::jsonb,${support.valueInvocation}::uuid,${principalId}::uuid,${reason})`);
      yield* transaction.execute(sql`insert into pricing.currency_support_schedule_entries
        (tenant_id,currency_support_id,currency_support_revision_id,currency_support_schedule_revision_id,
          schedule_revision,effective_from)
        values (${tenantId}::uuid,${support.id}::uuid,${support.valueId}::uuid,${support.scheduleId}::uuid,1,
          ${policyFrom}::timestamptz)`);
      yield* transaction.execute(sql`insert into pricing.currency_support_schedule_heads
        (tenant_id,currency_support_id,currency_support_schedule_revision_id,schedule_revision)
        values (${tenantId}::uuid,${support.id}::uuid,${support.scheduleId}::uuid,1)`);
    }),
  );
  const scope: OperationalScope = { ...principal, correlationId: 'price-import' };
  yield* executor.transaction((transaction) =>
    installOperationalScope(transaction, scope, enrollment).pipe(
      Effect.flatMap((owner) => externalPriceSourceAuthorityForScope(owner, scope)),
      Effect.flatMap((authority) =>
        applyManageExternalPriceSourcePolicy(
          {
            intent: 'ESTABLISH',
            policy: policyTerms(ids),
            reason: 'The ERP is the verified source of these Prices.',
            verificationRef: 'erp-base-prices',
          },
          { legalEntityId, tenantId, trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(policyFrom)) },
          authority,
        ),
      ),
    ),
  );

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
              'commerce.pricing.source-write',
            ]),
          ),
        ),
  };
  /** How long each committed call had the Tenant row to itself, from asking for the free row to the commit. */
  const holdsMs: number[] = [];
  const stateGate = makeModuleStateGate(makeTenantModuleStateService({ executor }));
  const moduleStateGate: ModuleStateGateService = {
    ...stateGate,
    recheckWrite: Effect.fnUntraced(function* recheckMeasured(...input) {
      const askedAt = yield* Clock.currentTimeMillis;
      yield* stateGate.recheckWrite(...input);
      yield* runtimeClient.afterCommit(
        Clock.currentTimeMillis.pipe(Effect.map((committedAt) => holdsMs.push(committedAt - askedAt))),
      );
    }),
  };
  const { ownerRegistration } = makeTestOperationOwner({ actions: [definePricesOnAgreeingOwners], moduleId: MODULE });
  const savepoints = Context.get(
    yield* PriceItemSavepointsLive.pipe(
      Layer.provide(ActionAuthorizationPreflightDatabaseLive),
      Layer.provide(Layer.succeed(CoreDatabase, { executor })),
      Layer.provide(Layer.succeed(DatabaseIdentityEnrollmentContext, enrollment)),
      Layer.build,
    ),
    PriceItemSavepoints,
  );
  /**
   * One host process: its bulk imports of a Tenant wait for each other in memory, and those of two processes at the
   * database.
   */
  const hostProcess = () => {
    const runtime = makeActionRuntime(
      { executor },
      makeActionRepository(crypto),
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
        ownerRegistration,
      },
    );
    return (items: readonly PriceItem[], { idempotencyKey, savedReply }: CallOptions) =>
      runtime
        .runAction({
          payload: { items },
          principal,
          registration: definePricesOnAgreeingOwners,
          savedReply,
          transport: { correlationId: idempotencyKey, idempotencyKey },
        })
        .pipe(Effect.provideService(PriceItemSavepoints, savepoints));
  };

  /** The Prices of new Variants, each under an item key of its own. */
  const newPrices = Effect.fnUntraced(function* newPrices(count: number) {
    return yield* Effect.replicateEffect(
      Effect.gen(function* newPrice() {
        const key = priceKey(ids, { productId: yield* nextId, variantId: yield* nextId });
        return {
          itemKey: yield* nextId,
          payload: {
            effectiveFrom,
            identityKey: key,
            monetaryAmount: { amount: '199.90', currencyCode: 'CZK' },
            priceRef: {
              moduleId: MODULE,
              resourceId: yield* nextId,
              resourceType: 'commerce.pricing.price',
              tenantId,
            },
            reason: 'Import the ERP Price.',
            sourceAssertion: sourceAssertionFor(key, { effectiveAt: effectiveFrom, sourceAssertionId: yield* nextId }),
          },
        };
      }),
      count,
    );
  });
  return { admin, holdsMs, hostProcess, newPrices, nextId, tenantId };
});
export interface PriceItem {
  readonly itemKey: string;
  readonly payload: Schema.Json;
}
