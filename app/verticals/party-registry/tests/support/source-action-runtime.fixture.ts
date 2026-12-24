import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import {
  ActionAuthorizationPreflightDatabaseLive,
  DatabaseIdentityEnrollmentContext,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { makeScriptedBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import {
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { ActionRepository, makeActionRuntime } from '@app/core-runtime/testing/actions';
import {
  addTestGatewayScopeGrantCleanup,
  registerTestGatewayScopeGrant,
} from '@app/core-runtime/testing/gateway-scope-grant';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import { CoreDatabase, deleteTestCoreOutbox } from '@app/core-runtime/testing/owner-evidence';
import { PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT } from '@app/party-registry-identity-contracts';
import { PgClient } from '@effect/sql-pg';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { allowOwnerAuthorizationOverlay } from '../../../../packages/core-runtime/src/access/enforcement/owner-overlay.ts';
import { preserveSystemPrincipalContextTrust } from '../../../../packages/core-runtime/src/auth/system-principal-context-provenance.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { guardPoolAcquisition } from '../../../../packages/core-runtime/src/db/transaction-io-guard.ts';
import { openGovernedTransaction } from '../../../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { ModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { ModuleStateGate } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { PartyClientSourcePrivacy } from '../../src/services/party-client-source-evidence.service.ts';
import type { PartyClientSourcePrivacyDecision } from '../../src/services/party-client-source-evidence.service.ts';
import { PartyItemSavepointsLive } from '../../src/services/party-item-savepoints.service.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { openPartyBoundaryClients } from './database-boundary.ts';

/** The event a Privacy question leaves in place of a statement. */
export const PRIVACY_QUESTION = 'privacy';
const compositionRevision = 'c'.repeat(64);

export const bulkSource = {
  issuer: 'internal-bulk-customer',
  namespace: 'customer-register',
  recordType: 'customer',
  routeRef: 'internal-bulk-customer-route',
};

const allowsEveryRecord = (_recordId: string): PartyClientSourcePrivacyDecision => 'ORGANIZATION_BUSINESS_ALLOWED';
const failsNoWrite = (_write: number) => false;

/**
 * The real Action runtime of Party on PostgreSQL, for an enrolled source integration of a tenant of its own. Every
 * statement and every Privacy question lands in `events`, so a suite can compare what one bulk call costs with what
 * its single calls cost. The access gate is scripted: authorization has its own suites.
 */
export const makeSourceActionRuntime = Effect.fn('PartySourceActionRuntime.make')(function* makeSourceActionRuntime() {
  const crypto = yield* SecureRandom.SecureRandom;
  const [tenantId, legalEntityId, principalId] = yield* Effect.all(
    [crypto.uuidV4(), crypto.uuidV4(), crypto.uuidV4()] as const,
    { concurrency: 1 },
  );
  const { admin, issuer, runtime: client } = yield* openPartyBoundaryClients();
  yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenantId}::uuid, ${tenantId}, 'Bulk customers', 'active', 'en')`;
  yield* admin`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
    values (${legalEntityId}::uuid, ${tenantId}::uuid, 'Bulk customers', 'CZ', ${legalEntityId}, 'active')`;
  yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
    values (${principalId}::uuid, ${tenantId}::uuid, 'service', 'Bulk customers', 'active')`;
  yield* admin`insert into core.principal_auth_bindings
    (principal_auth_binding_id, tenant_id, principal_id, provider, subject_type, provider_subject_id, status, authentication_namespace_id)
    values (${principalId}::uuid, ${tenantId}::uuid, ${principalId}::uuid, 'internal-bulk', 'api_key', ${principalId}, 'active', 'core-identity')`;
  // Both fences an Action of this company holds: the tenant context's and the company's own.
  yield* Effect.forEach(
    [null, legalEntityId],
    Effect.fn(function* openAccessScope(company) {
      const scopeId = yield* crypto.uuidV4();
      yield* admin`insert into core.access_scopes (scope_id, tenant_id, tenant_context_id, legal_entity_id)
        values (${scopeId}::uuid, ${tenantId}::uuid, ${company === null ? tenantId : null}::uuid, ${company}::uuid)`;
      yield* admin`insert into core.access_scope_fences (tenant_id, scope_id, state, revision)
        values (${tenantId}::uuid, ${scopeId}::uuid, 'Ready', 1)`;
    }),
    { concurrency: 1, discard: true },
  );
  yield* admin`insert into core.tenant_module_states (tenant_id, module_key, state)
    values (${tenantId}::uuid, 'party.registry', 'active')`;
  // Core keeps its append-only evidence; only the dispatch queue of this disposable tenant is released.
  yield* Effect.addFinalizer(() => deleteTestCoreOutbox(admin, tenantId).pipe(Effect.orDie));
  yield* addTestGatewayScopeGrantCleanup(admin, [tenantId]);
  const { assertion } = yield* registerTestGatewayScopeGrant(
    issuer,
    { audience: 'party-registry', legalEntityId, principalId, tenantId },
    PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
  );
  const events: string[] = [];
  let privacy: (recordId: string) => PartyClientSourcePrivacyDecision = allowsEveryRecord;
  let staffWriteFails: (write: number) => boolean = failsNoWrite;
  let staffWrites = 0;
  const executor = yield* make({ relations: coreRelations }).pipe(
    Effect.provideService(PgClient.PgClient, guardPoolAcquisition(client)),
    Effect.provideService(EffectLogger, { logQuery: (query) => Effect.sync(() => events.push(query)) }),
    Effect.provideContext(yield* Layer.build(DefaultServices)),
  );
  const principal: TrustedPrincipalContext = trustVerifiedGatewayPrincipalContext(
    yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: principalId,
      authContextRef: 'api_key:internal-bulk-customer',
      authMethod: 'api_key',
      legalEntityId,
      principalId,
      tenantId,
    }),
    compositionRevision,
    { assertion, audience: 'party-registry' },
  );
  const core = yield* Layer.build(
    Layer.mergeAll(ActionRepositoryLive, ModuleEntrypointGatewayLive).pipe(
      Layer.provideMerge(ModuleStateGateLive),
      Layer.provide(TenantModuleStateServiceLive),
      Layer.provide(Layer.succeed(CoreDatabase, { executor })),
    ),
  );
  const moduleStateGate = Context.get(core, ModuleStateGate);
  const runtime = makeActionRuntime(
    { executor },
    Context.get(core, ActionRepository),
    { checkActionPermission: () => Effect.succeed('allowed') },
    {
      resolve: ({ correlationId }) =>
        Effect.succeed(preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId, legalEntityId })),
    },
    {
      accessDecision: makeScriptedBoundAccessGate('allowed').bound,
      databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
      moduleEntrypointGateway: Context.get(core, ModuleEntrypointGateway),
      moduleStateGate,
      openGovernedTransaction: (transaction, scope, enrollment) =>
        openGovernedTransaction(transaction, scope, enrollment),
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: partyRegistryBackendRegistration,
      resolveCompositionRevision: () => Effect.succeed(compositionRevision),
    },
  );
  const bindings = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))([
    { ...bulkSource, authMethod: 'api_key', principalId, tenantId },
  ]);
  const services = yield* Layer.build(
    Layer.mergeAll(
      // The staff entry is the last owner write of a created Party, so failing it fails an item that already wrote.
      Layer.succeed(CoreSearchStaffWriters, {
        forTransaction: () =>
          Effect.succeed({
            alias: () => Effect.succeed({ complete: true }),
            changeEpoch: () => Effect.die('a business transaction changes no staff epoch'),
            write: () =>
              Effect.suspend(() => {
                staffWrites += 1;
                return staffWriteFails(staffWrites)
                  ? Effect.fail(
                      new CoreSearchStaffNotProvisioned({
                        code: 'core_search_staff_not_provisioned',
                        reason: 'scripted',
                      }),
                    )
                  : Effect.succeed({ applied: true });
              }),
          }),
      }),
      // The production composition: the savepoints run on the database the Action runtime holds its transaction on.
      PartyItemSavepointsLive.pipe(
        Layer.provide(ActionAuthorizationPreflightDatabaseLive),
        Layer.provide(Layer.succeed(CoreDatabase, { executor })),
        Layer.provide(Layer.succeed(DatabaseIdentityEnrollmentContext, PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT)),
      ),
      Layer.succeed(PartyClientSourcePrivacy, {
        checkImport: ({ assertion: { recordId } }) =>
          Effect.sync(() => {
            events.push(PRIVACY_QUESTION);
            return privacy(recordId);
          }),
      }),
      ConfigProvider.layer(ConfigProvider.fromUnknown({ ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: bindings })),
    ),
  );
  return {
    admin,
    events,
    legalEntityId,
    principal,
    runtime,
    /** Answers Privacy per source record; every record is allowed until a suite scripts another answer. */
    scriptPrivacy: (answer: typeof privacy) => {
      privacy = answer;
    },
    /** Fails the staff entry of the named creates, counted from this call. */
    scriptStaffWrites: (fails: typeof staffWriteFails) => {
      staffWriteFails = fails;
      staffWrites = 0;
    },
    services,
    tenantId,
  };
});
