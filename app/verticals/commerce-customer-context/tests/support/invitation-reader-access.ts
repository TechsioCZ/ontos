import {
  AccessDecisionGate,
  decisionAuthorityOf,
  makeAccessDecisionService,
  makeDrizzleAccessPrincipalKinds,
  makeDrizzleAccessWorkloadBindings,
  makeDrizzleLegalEntityCandidates,
} from '@app/core-runtime/access/enforcement';
import { makeTenantIntentLoader } from '@app/core-runtime/access/intent/tenant-intent-loader';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer } from 'effect';

import { INVITATION_ASSESS_KEY, INVITATION_RELEASE_KEY } from './communications-owner-read-caller.spec.ts';
import type { ReaderPrincipal } from './communications-owner-read-caller.spec.ts';

/** Invitation Reads need Core's company ownership lookup, not just the tenant-wide Auth fixture's scope answer. */
export const invitationReaderDecisions = (database: Parameters<typeof makeTenantIntentLoader>[0]) => {
  const intent = makeTenantIntentLoader(database);
  return Layer.succeed(
    AccessDecisionGate,
    makeAccessDecisionService({
      authorityFor: (scope) => decisionAuthorityOf(intent, scope),
      // As in the Auth fixture, script the grant engine only; a grant cannot admit a workload.
      check: { checkBulk: (items) => Effect.succeed(items.map(() => ({ permissionship: 'has' as const }))) },
      decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
      legalEntities: makeDrizzleLegalEntityCandidates(database),
      principalKinds: makeDrizzleAccessPrincipalKinds(database),
      workloadBindings: makeDrizzleAccessWorkloadBindings(database),
    }),
  );
};

/** Register only the two invitation bindings of this reader, each for exactly one selling company. */
export const registerInvitationReader = Effect.fn('InvitationReader.register')(function* register(
  tenantId: string,
  legalEntityId: string,
  reader: ReaderPrincipal,
) {
  const assessment = reader.bindings[INVITATION_ASSESS_KEY];
  const release = reader.bindings[INVITATION_RELEASE_KEY];
  if (assessment === undefined || release === undefined) {
    return yield* Effect.die('The reader must hold both invitation workload keys');
  }
  const sql = yield* PgClient.PgClient;
  const registered = yield* sql`insert into core.access_workload_company_bindings
    (company_binding_id, tenant_id, workload_binding_id, legal_entity_id, incarnation, status)
    select gen_random_uuid(), tenant_id, binding_id, ${legalEntityId}::uuid, gen_random_uuid(), 'active'
      from core.access_workload_bindings
     where tenant_id = ${tenantId}::uuid and principal_id = ${reader.principalId}::uuid and status = 'active'
       and (workload_key, incarnation) in (
         (${INVITATION_ASSESS_KEY}, ${assessment}::uuid),
         (${INVITATION_RELEASE_KEY}, ${release}::uuid)
       )
    returning workload_binding_id`;
  if (registered.length !== 2) {
    yield* Effect.die('Expected both invitation reader bindings for the selling company');
  }
  return yield* Effect.void;
});
