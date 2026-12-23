import { and, eq, exists, isNotNull, sql } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { WorkloadKeySchema } from '../../authorization/access-declaration.ts';
import { internalWorkloadPrincipalId } from '../../auth/module-credentials.ts';
import {
  accessWorkloadBindings,
  accessWorkloadCompanyBindings,
  legalEntities,
  principals,
  tenants,
} from '../../db/schema.ts';
import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';

/**
 * Factual enrollment only, using the mode selected by the receiver's trusted declaration. A unique
 * SYSTEM binding takes precedence in either mode. Company SERVICE enrollment must have Core's
 * canonical identity, internal-workload marker and active binding in the transaction's company.
 * No receiver policy, authentication context, binding or permission is constructed here.
 */
export const readScopedWorkloadEnrollment = Effect.fn('Workload.readScopedEnrollment')(function* readScopedEnrollment(
  transaction: ScopedTransactionExecutor,
  declaration: {
    readonly enrollmentMode: 'system' | 'system-or-canonical-company-service';
    /** A job may hold an owner workload alongside other jobs. Only its recorded identity is eligible. */
    readonly executorJobKey?: string;
    /** A company-bound native Read requires the selected binding's own registration, including SYSTEM holders. */
    readonly requireCompanyRegistration?: true;
    readonly workloadKey: string;
  },
) {
  const key = yield* Schema.decodeUnknownEffect(WorkloadKeySchema)(declaration.workloadKey).pipe(
    Effect.mapError((cause) => accessDecisionUnavailable('The exact system workload key is invalid', cause)),
  );
  const jobKey =
    declaration.executorJobKey === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(WorkloadKeySchema)(declaration.executorJobKey).pipe(
          Effect.mapError((cause) => accessDecisionUnavailable('The executor job key is invalid', cause)),
        );
  const company = transaction.scope.legalEntityId;
  if (declaration.requireCompanyRegistration === true && company === undefined) {
    return Option.none();
  }
  const registeredCompany =
    declaration.requireCompanyRegistration === true && company !== undefined
      ? exists(
          transaction
            .select({ company: accessWorkloadCompanyBindings.legalEntityId })
            .from(accessWorkloadCompanyBindings)
            .innerJoin(
              legalEntities,
              and(
                eq(legalEntities.tenantId, accessWorkloadCompanyBindings.tenantId),
                eq(legalEntities.legalEntityId, accessWorkloadCompanyBindings.legalEntityId),
              ),
            )
            .where(
              and(
                eq(accessWorkloadCompanyBindings.tenantId, accessWorkloadBindings.tenantId),
                eq(accessWorkloadCompanyBindings.workloadBindingId, accessWorkloadBindings.bindingId),
                eq(accessWorkloadCompanyBindings.legalEntityId, company),
                eq(accessWorkloadCompanyBindings.status, 'active'),
                eq(legalEntities.status, 'active'),
              ),
            ),
        )
      : sql<boolean>`true`;
  const rows = yield* transaction
    .select({
      bindingIncarnation: accessWorkloadBindings.incarnation,
      companyRegistered: sql<boolean>`${registeredCompany}`,
      principalId: principals.principalId,
    })
    .from(accessWorkloadBindings)
    .innerJoin(
      principals,
      and(
        eq(principals.tenantId, accessWorkloadBindings.tenantId),
        eq(principals.principalId, accessWorkloadBindings.principalId),
      ),
    )
    .innerJoin(tenants, eq(tenants.tenantId, principals.tenantId))
    .where(
      and(
        eq(accessWorkloadBindings.tenantId, transaction.scope.tenantId),
        eq(accessWorkloadBindings.workloadKey, key),
        eq(accessWorkloadBindings.status, 'active'),
        eq(principals.kind, 'system'),
        jobKey === undefined ? isNotNull(principals.systemWorkloadKey) : eq(principals.systemWorkloadKey, jobKey),
        eq(principals.status, 'active'),
        eq(tenants.status, 'active'),
      ),
    )
    .limit(2)
    .pipe(
      Effect.mapError((cause) => accessDecisionUnavailable('The current system enrollment could not be read', cause)),
    );
  if (rows.length > 1) {
    return yield* accessDecisionUnavailable('The exact system workload has an ambiguous enrollment');
  }
  const [system] = rows;
  if (system !== undefined) {
    if (declaration.requireCompanyRegistration === true && !system.companyRegistered) {
      return Option.none();
    }
    return Option.some({ bindingIncarnation: system.bindingIncarnation, principalId: system.principalId });
  }
  if (declaration.enrollmentMode === 'system' || transaction.scope.legalEntityId === undefined) {
    return Option.none();
  }
  const { legalEntityId, tenantId } = transaction.scope;
  const serviceRows = yield* transaction
    .select({ bindingIncarnation: accessWorkloadBindings.incarnation, principalId: principals.principalId })
    .from(accessWorkloadBindings)
    .innerJoin(
      principals,
      and(
        eq(principals.tenantId, accessWorkloadBindings.tenantId),
        eq(principals.principalId, accessWorkloadBindings.principalId),
      ),
    )
    .innerJoin(tenants, eq(tenants.tenantId, principals.tenantId))
    .innerJoin(
      accessWorkloadCompanyBindings,
      and(
        eq(accessWorkloadCompanyBindings.tenantId, accessWorkloadBindings.tenantId),
        eq(accessWorkloadCompanyBindings.workloadBindingId, accessWorkloadBindings.bindingId),
      ),
    )
    .innerJoin(
      legalEntities,
      and(
        eq(legalEntities.tenantId, accessWorkloadCompanyBindings.tenantId),
        eq(legalEntities.legalEntityId, accessWorkloadCompanyBindings.legalEntityId),
      ),
    )
    .where(
      and(
        eq(accessWorkloadBindings.tenantId, tenantId),
        eq(accessWorkloadBindings.workloadKey, key),
        eq(accessWorkloadBindings.status, 'active'),
        eq(principals.kind, 'service'),
        eq(principals.platformRole, 'internal_workload'),
        eq(principals.principalId, internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey: key })),
        eq(principals.status, 'active'),
        eq(tenants.status, 'active'),
        eq(accessWorkloadCompanyBindings.legalEntityId, legalEntityId),
        eq(accessWorkloadCompanyBindings.status, 'active'),
        eq(legalEntities.status, 'active'),
      ),
    )
    .limit(2)
    .pipe(
      Effect.mapError((cause) =>
        accessDecisionUnavailable('The canonical company workload enrollment could not be read', cause),
      ),
    );
  if (serviceRows.length > 1) {
    return yield* accessDecisionUnavailable('The exact company workload has an ambiguous enrollment');
  }
  return Option.fromUndefinedOr(serviceRows[0]);
});
