import {
  staffFirstBuildCompanies,
  staffFirstBuildScope,
  staffFirstBuildSweep,
  staffFirstBuildTransaction,
} from '@app/core-runtime/search/foundation/staff-first-build';
import type {
  StaffFirstBuildTransactionError,
  StaffFirstBuildTransactionRequirements,
} from '@app/core-runtime/search/foundation/staff-first-build';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { Effect } from 'effect';

import { partyStaffIndexUnit } from '../search/party.staff-index.ts';
import { partyRegistryStaffSearchDeployment } from '../staff-search.registrations.ts';
import { firstBuildPartyStaffIndex } from './party-staff-index.service.ts';

/** The system principal Party Registry's first staff search build runs as; it names no person. */
const PARTY_STAFF_FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';

const firstBuildTenant = Effect.fn('PartyStaffFirstBuild.tenant')(function* firstBuildTenant(tenantId: string) {
  const scope = yield* staffFirstBuildScope(partyStaffIndexUnit.moduleId, PARTY_STAFF_FIRST_BUILD_PRINCIPAL, tenantId);
  const companies = staffFirstBuildCompanies(scope).pipe(
    Effect.map((rows) => rows.map(({ legalEntityId }) => legalEntityId)),
  );
  return yield* firstBuildPartyStaffIndex<
    StaffFirstBuildTransactionError | Effect.Error<typeof companies>,
    StaffFirstBuildTransactionRequirements | CoreSearchStaffWriters
  >({
    companies,
    scope,
    transaction: (runScope, use) => staffFirstBuildTransaction(runScope, use),
  });
});

/**
 * Party Registry's sweep of its OntOS Search staff unit (`staffFirstBuildSweep`), run by the Party
 * worker: for every Tenant with Party Registry readable, the first build of the Party unit Core
 * provisioned, in short tenant-wide transactions under the worker's session scope. Its host provides
 * the Core database and the staff writers bound to Party Registry (`partyStaffFirstBuildWritersLive`).
 */
export const PartyStaffFirstBuildLive = staffFirstBuildSweep(partyStaffIndexUnit.moduleId, firstBuildTenant);

/** The OntOS Search staff writers bound to Party Registry, for the worker host of the first build. */
export const partyStaffFirstBuildWritersLive = CoreSearchStaffWritersLive({
  registrations: partyRegistryStaffSearchDeployment,
  writerModuleKey: partyStaffIndexUnit.writerModuleKey,
});
