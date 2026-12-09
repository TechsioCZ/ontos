import {
  staffFirstBuildScope,
  staffFirstBuildSweep,
  staffFirstBuildTransaction,
} from '@app/core-runtime/search/foundation/staff-first-build';
import type { StaffFirstBuildTransactionRequirements } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Schema } from 'effect';

import { ContentUnavailable } from '../../shared/content-errors.ts';
import { contentPersistenceUnavailable } from '../database/persistence-failure.ts';
import { contentStaffIndexUnit } from '../search/content.staff-index.ts';
import { firstBuildContentStaffIndex } from './content-staff-index.service.ts';
import type { ContentStaffRebuildTransactions } from './content-staff-index.service.ts';

/** The system principal Content's first staff search build runs as; it names no person. */
const CONTENT_STAFF_FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c001';

const isContentUnavailable = Schema.is(ContentUnavailable);

/**
 * Content's sweep of its OntOS Search staff unit (`staffFirstBuildSweep`): for every Tenant with
 * Content readable, the first build of the unit Core provisioned, in short tenant-wide transactions
 * of this process's own Core database identity.
 */
const firstBuildTenant = Effect.fn('ContentStaffFirstBuild.tenant')(function* firstBuildTenant(tenantId: string) {
  const scope = yield* staffFirstBuildScope(
    contentStaffIndexUnit.moduleId,
    CONTENT_STAFF_FIRST_BUILD_PRINCIPAL,
    tenantId,
  );
  const context = yield* Effect.context<StaffFirstBuildTransactionRequirements>();
  const transactions: ContentStaffRebuildTransactions = (body) =>
    staffFirstBuildTransaction(scope, body).pipe(
      Effect.provideContext(context),
      Effect.mapError((failure) => (isContentUnavailable(failure) ? failure : contentPersistenceUnavailable())),
    );
  return yield* firstBuildContentStaffIndex(transactions, scope);
});

export const ContentStaffFirstBuildLive = staffFirstBuildSweep(contentStaffIndexUnit.moduleId, firstBuildTenant);
