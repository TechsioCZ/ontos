import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { Schema } from 'effect';

import { SyncAdmissionIdSchema } from '../resources/sync-admission.ts';
import { SymmyJobExecutionProjectionSchema } from './symmy-job-execution.ts';
import { SymmyJobIdSchema } from './symmy-job-identities.ts';

/*
 * What a staff member opens of one Symmy integration record: the facts the integration admitted, never the source
 * payload. The partner is the integration principal that admitted the record; the status of a job is the phase its
 * execution projects, and an admission is `purged` once retention removed its saved plan.
 */

/** The admission route a partner used, as Symmy names it. */
const SymmyStaffRouteKeySchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)).pipe(
  Schema.brand('SymmyRouteKey'),
);

/** One admitted Symmy job as staff opens it. */
export const SymmyJobStaffRecordSchema = Schema.Struct({
  admittedAt: Schema.DateTimeUtcFromString,
  jobId: SymmyJobIdSchema,
  legalEntityId: Schema.OptionFromNullOr(LegalEntityIdSchema),
  partnerPrincipalId: PrincipalIdSchema,
  routeKey: SymmyStaffRouteKeySchema,
  status: SymmyJobExecutionProjectionSchema.fields.phase,
});
export type SymmyJobStaffRecord = typeof SymmyJobStaffRecordSchema.Type;

/** One synchronous Symmy admission as staff opens it. */
export const SymmySyncAdmissionStaffRecordSchema = Schema.Struct({
  admissionId: SyncAdmissionIdSchema,
  admittedAt: Schema.DateTimeUtcFromString,
  legalEntityId: Schema.OptionFromNullOr(LegalEntityIdSchema),
  partnerPrincipalId: PrincipalIdSchema,
  routeKey: SymmyStaffRouteKeySchema,
  status: Schema.Literals(['admitted', 'purged']),
});
export type SymmySyncAdmissionStaffRecord = typeof SymmySyncAdmissionStaffRecordSchema.Type;
