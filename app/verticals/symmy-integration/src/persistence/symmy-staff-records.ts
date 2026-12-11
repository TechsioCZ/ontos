import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, asc, eq, gt } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import {
  SymmyJobStaffRecordSchema,
  SymmySyncAdmissionStaffRecordSchema,
} from '../../shared/domain/symmy-staff-records.ts';
import type { SymmyJobStaffRecord, SymmySyncAdmissionStaffRecord } from '../../shared/domain/symmy-staff-records.ts';
import { symmyImportJobs, symmySyncAdmissions } from '../db/schema.ts';
import { projectSymmyExecutionJob, symmyJobExecutionStore } from './symmy-job-execution-store.ts';

/*
 * The Symmy records staff opens and OntOS Search indexes, read in the caller's own scoped transaction: every job and
 * synchronous admission of the session's Tenant (Tenant RLS), whichever integration principal admitted it. The caller
 * decides the company: a record of a Legal Entity belongs to that company, one without belongs to the whole Tenant.
 */

/** A staff record could not be read or projected; the cause is never shown. */
export class SymmyStaffRecordUnavailable extends Schema.TaggedError<SymmyStaffRecordUnavailable>()(
  'SymmyStaffRecordUnavailable',
  { reason: Schema.String },
) {}

const unavailable = (reason: string) => (cause: unknown) =>
  Object.defineProperty(new SymmyStaffRecordUnavailable({ reason }), 'cause', { enumerable: false, value: cause });

const instant = (value: Date): string => DateTime.formatIso(DateTime.makeUnsafe(value));

const jobColumns = {
  admittedAt: symmyImportJobs.admittedAt,
  executionPlan: symmyImportJobs.executionPlan,
  jobId: symmyImportJobs.jobId,
  legalEntityId: symmyImportJobs.legalEntityId,
  principalId: symmyImportJobs.principalId,
  routeKey: symmyImportJobs.routeKey,
};

type JobRow = Pick<typeof symmyImportJobs.$inferSelect, keyof typeof jobColumns>;

/**
 * A staff record with the version of its facts: the version grows with every change of what staff sees (an effect of
 * a job changes its own version on every transition; an admission changes once, when retention purges it).
 */
export interface SymmyStaffFacts<Value> {
  readonly record: Value;
  readonly version: number;
}

/** The phase a job's execution projects and the sum of its effect versions; a job without a plan is blocked. */
const jobStatus = Effect.fn('SymmyStaffRecords.jobStatus')(function* jobStatus(
  transaction: ScopedTransactionExecutor,
  row: JobRow,
) {
  if (row.executionPlan === null) {
    return { status: 'blocked' as const, version: 1 };
  }
  const execution = yield* symmyJobExecutionStore(transaction).load(row.jobId);
  if (Option.isNone(execution)) {
    return yield* new SymmyStaffRecordUnavailable({ reason: 'The job execution is missing' });
  }
  const projection = yield* projectSymmyExecutionJob(execution.value);
  const version = execution.value.effects.reduce((sum, effect) => sum + effect.version, 1);
  return { status: projection.phase, version };
});

const jobRecord = (transaction: ScopedTransactionExecutor, row: JobRow) =>
  jobStatus(transaction, row).pipe(
    Effect.flatMap(({ status, version }) =>
      Schema.decodeUnknownEffect(SymmyJobStaffRecordSchema)({
        admittedAt: instant(row.admittedAt),
        jobId: row.jobId,
        legalEntityId: row.legalEntityId,
        partnerPrincipalId: row.principalId,
        routeKey: row.routeKey,
        status,
      }).pipe(Effect.map((record): SymmyStaffFacts<SymmyJobStaffRecord> => ({ record, version }))),
    ),
    Effect.mapError(unavailable('A Symmy job cannot be read for staff')),
  );

/** One page of the Tenant's jobs after `afterJobId`, in job id order, for the first build. */
export const symmyJobStaffPage = Effect.fn('SymmyStaffRecords.jobPage')(function* symmyJobStaffPage(
  transaction: ScopedTransactionExecutor,
  afterJobId: string | undefined,
  limit: number,
) {
  const rows = yield* transaction
    .select(jobColumns)
    .from(symmyImportJobs)
    .where(
      and(
        eq(symmyImportJobs.tenantId, transaction.scope.tenantId),
        afterJobId === undefined ? undefined : gt(symmyImportJobs.jobId, afterJobId),
      ),
    )
    .orderBy(asc(symmyImportJobs.jobId))
    .limit(limit)
    .pipe(Effect.mapError(unavailable('Symmy jobs cannot be read for staff')));
  return yield* Effect.forEach(rows, (row) => jobRecord(transaction, row), { concurrency: 1 });
});

/** The staff record of job `jobId` of the session's Tenant, when there is one. */
export const symmyJobStaffRecord = Effect.fn('SymmyStaffRecords.job')(function* symmyJobStaffRecord(
  transaction: ScopedTransactionExecutor,
  jobId: string,
): Effect.fn.Return<Option.Option<SymmyStaffFacts<SymmyJobStaffRecord>>, SymmyStaffRecordUnavailable> {
  const [row] = yield* transaction
    .select(jobColumns)
    .from(symmyImportJobs)
    .where(and(eq(symmyImportJobs.tenantId, transaction.scope.tenantId), eq(symmyImportJobs.jobId, jobId)))
    .limit(1)
    .pipe(Effect.mapError(unavailable('Symmy jobs cannot be read for staff')));
  return row === undefined ? Option.none() : Option.some(yield* jobRecord(transaction, row));
});

const admissionColumns = {
  admissionId: symmySyncAdmissions.admissionId,
  admittedAt: symmySyncAdmissions.admittedAt,
  legalEntityId: symmySyncAdmissions.legalEntityId,
  principalId: symmySyncAdmissions.principalId,
  retentionReceipt: symmySyncAdmissions.retentionReceipt,
  routeKey: symmySyncAdmissions.routeKey,
};

type AdmissionRow = Pick<typeof symmySyncAdmissions.$inferSelect, keyof typeof admissionColumns>;

const admissionRecord = (row: AdmissionRow) =>
  Schema.decodeUnknownEffect(SymmySyncAdmissionStaffRecordSchema)({
    admissionId: row.admissionId,
    admittedAt: instant(row.admittedAt),
    legalEntityId: row.legalEntityId,
    partnerPrincipalId: row.principalId,
    routeKey: row.routeKey,
    status: row.retentionReceipt === null ? 'admitted' : 'purged',
  }).pipe(
    Effect.map((record): SymmyStaffFacts<SymmySyncAdmissionStaffRecord> => ({
      record,
      version: row.retentionReceipt === null ? 1 : 2,
    })),
    Effect.mapError(unavailable('A Symmy admission cannot be read for staff')),
  );

/** The staff record of synchronous admission `admissionId` of the session's Tenant, when there is one. */
export const symmySyncAdmissionStaffRecord = Effect.fn('SymmyStaffRecords.admission')(
  function* symmySyncAdmissionStaffRecord(
    transaction: ScopedTransactionExecutor,
    admissionId: string,
  ): Effect.fn.Return<Option.Option<SymmyStaffFacts<SymmySyncAdmissionStaffRecord>>, SymmyStaffRecordUnavailable> {
    const [row] = yield* transaction
      .select(admissionColumns)
      .from(symmySyncAdmissions)
      .where(
        and(
          eq(symmySyncAdmissions.tenantId, transaction.scope.tenantId),
          eq(symmySyncAdmissions.admissionId, admissionId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable('Symmy admissions cannot be read for staff')));
    return row === undefined ? Option.none() : Option.some(yield* admissionRecord(row));
  },
);

/** One page of the Tenant's synchronous admissions after `afterAdmissionId`, in id order, for the first build. */
export const symmySyncAdmissionStaffPage = Effect.fn('SymmyStaffRecords.admissionPage')(
  function* symmySyncAdmissionStaffPage(
    transaction: ScopedTransactionExecutor,
    afterAdmissionId: string | undefined,
    limit: number,
  ) {
    const rows = yield* transaction
      .select(admissionColumns)
      .from(symmySyncAdmissions)
      .where(
        and(
          eq(symmySyncAdmissions.tenantId, transaction.scope.tenantId),
          afterAdmissionId === undefined ? undefined : gt(symmySyncAdmissions.admissionId, afterAdmissionId),
        ),
      )
      .orderBy(asc(symmySyncAdmissions.admissionId))
      .limit(limit)
      .pipe(Effect.mapError(unavailable('Symmy admissions cannot be read for staff')));
    return yield* Effect.forEach(rows, admissionRecord, { concurrency: 1 });
  },
);

/**
 * Whether a caller in `legalEntityId` (absent: the whole Tenant) opens a record of `recordLegalEntityId`: a company's
 * record only in that company, a record without one only Tenant-wide — the same company question Core asks of its
 * entry.
 */
export const symmyStaffRecordInScope = (
  recordLegalEntityId: Option.Option<string>,
  legalEntityId: string | undefined,
): boolean =>
  Option.match(recordLegalEntityId, {
    onNone: () => legalEntityId === undefined,
    onSome: (company) => company === legalEntityId,
  });
