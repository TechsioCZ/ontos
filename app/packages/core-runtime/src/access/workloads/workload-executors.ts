import { sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { recoverSqlTransactionError } from '../../actions/repository.ts';
import type { CoreDatabase } from '../../db/client.ts';
import { internalWorkloadPrincipalId } from '../../auth/module-credentials.ts';
import { PrincipalIdSchema } from '../ids.ts';

type ExecutorTransaction = Parameters<Parameters<CoreDatabase['Service']['executor']['transaction']>[0]>[0];

/** How a receiving module enrolled its executor of a workload for one use (`resolveReceiverExecutorEnrollment`). */
export const WorkloadExecutorEnrollmentModeSchema = Schema.Literals(['system', 'system-or-canonical-company-service']);
export type WorkloadExecutorEnrollmentMode = typeof WorkloadExecutorEnrollmentModeSchema.Type;

const ExecutorRowsSchema = Schema.Array(
  Schema.Struct({
    bindingIncarnation: Schema.String.check(Schema.isUUID()),
    principalId: PrincipalIdSchema,
  }),
);

/**
 * The executors that may run a registered workload for one call, as the gateway selects them: every active system
 * principal enrolled for the declared job (or any recorded job when unspecified) holding an active binding of the workload in the tenant (at most two are read: more than one is as
 * ambiguous as two), or, only when none exists and the receiver enrolled the canonical company service for this use,
 * the platform's own internal-workload service principal of the call's company, whose binding is registered for that
 * company. The caller admits exactly one; zero or two refuse the call (`workload_binding_not_active`). The boot
 * self-check of a deployment reads the same selection, so it fails where the gateway would refuse.
 */
export const selectWorkloadExecutors = Effect.fn('Workload.selectExecutors')(function* selectWorkloadExecutors(
  transaction: ExecutorTransaction,
  input: {
    readonly enrollmentMode: WorkloadExecutorEnrollmentMode;
    readonly executorJobKey?: string | null | undefined;
    readonly legalEntityId: string | undefined;
    readonly tenantId: string;
    readonly workloadKey: string;
  },
) {
  const enrolledJob =
    input.executorJobKey === undefined || input.executorJobKey === null
      ? sql`p.system_workload_key is not null`
      : sql`p.system_workload_key = ${input.executorJobKey}`;
  const systems = yield* transaction
    .execute(
      sql`
select b.incarnation as "bindingIncarnation", p.principal_id as "principalId"
from core.access_workload_bindings b
join core.tenants t on t.tenant_id = b.tenant_id and t.status = 'active'
join core.principals p on p.tenant_id = b.tenant_id and p.principal_id = b.principal_id and p.kind = 'system' and p.status = 'active'
where b.tenant_id = ${input.tenantId}::uuid and b.workload_key = ${input.workloadKey} and b.status = 'active'
  and ${enrolledJob}
limit 2
    `,
      'objects',
    )
    .pipe(recoverSqlTransactionError, Effect.flatMap(Schema.decodeUnknownEffect(ExecutorRowsSchema)));
  if (
    systems.length > 0 ||
    input.legalEntityId === undefined ||
    input.enrollmentMode !== 'system-or-canonical-company-service'
  ) {
    return systems;
  }
  const principalId = internalWorkloadPrincipalId({
    legalEntityId: input.legalEntityId,
    tenantId: input.tenantId,
    workloadKey: input.workloadKey,
  });
  return yield* transaction
    .execute(
      sql`
select b.incarnation as "bindingIncarnation", p.principal_id as "principalId"
from core.access_workload_bindings b
join core.tenants t on t.tenant_id = b.tenant_id and t.status = 'active'
join core.principals p on p.tenant_id = b.tenant_id and p.principal_id = b.principal_id
  and p.kind = 'service' and p.platform_role = 'internal_workload' and p.status = 'active'
join core.access_workload_company_bindings cb on cb.tenant_id = b.tenant_id
  and cb.workload_binding_id = b.binding_id and cb.status = 'active'
join core.legal_entities le on le.tenant_id = cb.tenant_id
  and le.legal_entity_id = cb.legal_entity_id and le.status = 'active'
where b.tenant_id = ${input.tenantId}::uuid and b.workload_key = ${input.workloadKey} and b.status = 'active'
  and p.principal_id = ${principalId}::uuid and cb.legal_entity_id = ${input.legalEntityId}::uuid
limit 2
    `,
      'objects',
    )
    .pipe(recoverSqlTransactionError, Effect.flatMap(Schema.decodeUnknownEffect(ExecutorRowsSchema)));
});
