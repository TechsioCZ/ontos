import { recoverSqlTransactionError } from '@app/core-runtime';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { eq, sql } from 'drizzle-orm';
import { Effect, Layer, Option, Schema } from 'effect';

import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { AuthDatabase } from './db/client.ts';
import { apikey } from './db/schema.ts';
import { delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { moduleCredentialReleaseOf } from './module-credential-attestation.ts';
import { admitsWorkloadKey, PlatformWorkloadKeyAdmission } from './platform-workload-key-admission.ts';
import type { PlatformWorkloadKeyInput, WorkloadKeyRecord } from './platform-workload-key-admission.ts';

const unavailable = delegationUnavailable('workload_admission_unavailable');
const refused = delegationForbidden('workload_key_not_platform_issued', 'workload_admission_unavailable');

const WorkloadPrincipalRowSchema = Schema.Struct({
  internalBound: Schema.Boolean,
  platformRole: Schema.OptionFromNullOr(Schema.String),
});

type CoreExecutor = (typeof CoreDatabase)['Service']['executor'];
type AuthExecutor = (typeof AuthDatabase)['Service']['executor'];

/**
 * Whether the principal is an internal workload principal: the platform's marker, or a binding to a workload the
 * platform actively registers in this tenant (an active hand-made binding counts too; revoked history does not).
 */
export const readWorkloadPrincipal = (core: CoreExecutor, input: PlatformWorkloadKeyInput) =>
  core
    .transaction(
      Effect.fn('PlatformWorkloadKeyAdmission.readPrincipal')(function* readPrincipal(transaction) {
        // An 'objects' statement carries the transaction's BEGIN with it.
        yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${input.tenantId}, true)`, 'objects');
        return yield* transaction.execute(
          sql`
            select
              p.platform_role as "platformRole",
              exists (
                select 1
                from core.access_workload_bindings as b
                where b.tenant_id = p.tenant_id
                  and b.principal_id = p.principal_id
                  and b.status = 'active'
                  and b.workload_key in (
                    select registered.workload_key
                    from core.access_workload_bindings as registered
                    join core.principals as platform
                      on platform.tenant_id = registered.tenant_id and platform.principal_id = registered.principal_id
                    where registered.tenant_id = p.tenant_id and platform.platform_role = 'internal_workload'
                      and registered.status = 'active' and platform.status = 'active'
                  )
              ) as "internalBound"
            from core.principals as p
            where p.tenant_id = ${input.tenantId} and p.principal_id = ${input.principalId}
            limit 1
          `,
          'objects',
        );
      }),
    )
    .pipe(
      recoverSqlTransactionError,
      Effect.mapError(unavailable),
      Effect.flatMap((rows) => Schema.decodeUnknownEffect(Schema.Array(WorkloadPrincipalRowSchema))(rows)),
      Effect.mapError(unavailable),
      Effect.map(
        ([row]) => row !== undefined && (Option.contains(row.platformRole, 'internal_workload') || row.internalBound),
      ),
    );

const readKeyRecord = (auth: AuthExecutor, providerKeyId: string) =>
  auth
    .select({ metadata: apikey.metadata, referenceId: apikey.referenceId })
    .from(apikey)
    .where(eq(apikey.id, providerKeyId))
    .limit(1)
    .pipe(
      recoverSqlTransactionError,
      Effect.mapError(unavailable),
      Effect.map(([record]): WorkloadKeyRecord | undefined => record),
    );

export const PlatformWorkloadKeyAdmissionLive = Layer.effect(
  PlatformWorkloadKeyAdmission,
  Effect.gen(function* preparePlatformWorkloadKeyAdmission() {
    const core = yield* CoreDatabase;
    const auth = yield* AuthDatabase;
    const catalog = yield* ShellInstalledModuleCatalog;
    return {
      admit: Effect.fn('PlatformWorkloadKeyAdmission.admit')(function* admit(input: PlatformWorkloadKeyInput) {
        if (!(yield* readWorkloadPrincipal(core.executor, input))) {
          return yield* Effect.void;
        }
        const record = yield* readKeyRecord(auth.executor, input.providerKeyId);
        const installed = yield* catalog.load.pipe(Effect.mapError(unavailable));
        return admitsWorkloadKey(record, input, moduleCredentialReleaseOf(installed))
          ? yield* Effect.void
          : yield* refused();
      }),
    };
  }),
);
