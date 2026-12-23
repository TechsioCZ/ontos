import { defineScopedRoutine } from '@app/core-runtime';
import type { OperationalScope, ScopedRoutineInvoker, ScopedTransactionExecutor } from '@app/core-runtime';
import type { CoreSearchStaffWriterTransaction } from '@app/core-runtime/search/foundation/contracts';
import {
  staffFirstBuildScope,
  staffOwnerFirstBuildSweep,
  withStaffWriterOf,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Option, Schema } from 'effect';

import { SymmyJobStaffRecordSchema } from '../../shared/domain/symmy-staff-records.ts';
import type { SymmyJobStaffRecord, SymmySyncAdmissionStaffRecord } from '../../shared/domain/symmy-staff-records.ts';
import {
  SymmyStaffRecordUnavailable,
  symmyJobStaffPage,
  symmyJobStaffRecord,
  symmySyncAdmissionStaffPage,
  symmySyncAdmissionStaffRecord,
} from '../persistence/symmy-staff-records.ts';
import type { SymmyStaffFacts } from '../persistence/symmy-staff-records.ts';
import {
  backfillImportJobStaffIndexEntry,
  importJobStaffIndexUnit,
  upsertImportJobStaffIndexEntry,
} from '../search/import-job.staff-index.ts';
import type { ImportJobStaffIndexEntry } from '../search/import-job.staff-index.ts';
import {
  backfillSyncAdmissionStaffIndexEntry,
  syncAdmissionStaffIndexUnit,
  upsertSyncAdmissionStaffIndexEntry,
} from '../search/sync-admission.staff-index.ts';
import type { SyncAdmissionStaffIndexEntry } from '../search/sync-admission.staff-index.ts';

/** The narrow part of an owner transaction a staff write needs: its routine invoker and its scope. */
const writerTransaction = ({ invoke, scope }: CoreSearchStaffWriterTransaction): CoreSearchStaffWriterTransaction => ({
  invoke,
  scope,
});

/*
 * The Symmy units of the OntOS Search staff corpus. A job (`integration.symmy.import-job`) is decided under
 * `integration.symmy.import-job.read` and a synchronous admission (`integration.symmy.sync-admission`) under
 * `integration.symmy.sync-admission.read`, each in the record's Legal Entity or, for a record without one, Tenant-wide.
 * An entry is titled by the route the partner admitted through and finds the record by its id, the partner (the
 * integration principal that admitted it) and its status. The admission writes the entry in its transaction, every
 * execution transition of a job and every retention purge rewrites it in its own, so the status a staff member finds
 * is the committed one; a first build fills every Tenant.
 */

/** Every indexed fact is shown by the detail read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });
const statusText = (status: string): string => status.replaceAll('_', ' ');

/** The system principal the first builds run as; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c51a';
/** The system principal the worker writes staff entries as; it names no person. */
const WORKER_PRINCIPAL = '7c000000-0000-4000-8000-00000000c51b';
const FIRST_BUILD_PAGE_SIZE = 100;

/** The facts of a job its staff entry carries, the same whether the admission, a transition or the build writes it. */
export interface SymmyJobEntryFacts {
  readonly jobId: string;
  readonly legalEntityId: Option.Option<string>;
  readonly partnerPrincipalId: string;
  readonly routeKey: string | undefined;
  readonly status: string;
  readonly version: number;
}

/** The staff entry of one job. */
export const symmyJobStaffIndexEntry = (facts: SymmyJobEntryFacts): ImportJobStaffIndexEntry => {
  const title = facts.routeKey === undefined ? 'Symmy job' : `Symmy ${facts.routeKey}`;
  const fields: ImportJobStaffIndexEntry['fields'] = {
    jobId: [shown(facts.jobId)],
    partner: [shown(facts.partnerPrincipalId)],
    reference: shown(title),
    route: facts.routeKey === undefined ? undefined : shown(facts.routeKey),
    status: shown(statusText(facts.status)),
  };
  return {
    fields,
    legalEntityId: Option.getOrUndefined(facts.legalEntityId),
    listAccess: { recordKey: facts.jobId },
    resourceId: facts.jobId,
    title,
    version: String(facts.version),
  };
};

/** The staff entry of one synchronous admission. */
export const symmySyncAdmissionStaffIndexEntry = ({
  record,
  version,
}: SymmyStaffFacts<SymmySyncAdmissionStaffRecord>): SyncAdmissionStaffIndexEntry => {
  const title = `Symmy ${record.routeKey}`;
  return {
    fields: {
      admissionId: [shown(record.admissionId)],
      partner: [shown(record.partnerPrincipalId)],
      reference: shown(title),
      status: shown(record.status),
    },
    legalEntityId: Option.getOrUndefined(record.legalEntityId),
    listAccess: { recordKey: record.admissionId },
    resourceId: record.admissionId,
    title,
    version: String(version),
  };
};

/** The entry facts of a job staff opens. */
const recordFacts = ({ record, version }: SymmyStaffFacts<SymmyJobStaffRecord>): SymmyJobEntryFacts => ({
  jobId: record.jobId,
  legalEntityId: record.legalEntityId,
  partnerPrincipalId: record.partnerPrincipalId,
  routeKey: record.routeKey,
  status: record.status,
  version,
});

const readStaffFacts = defineScopedRoutine({
  name: 'read_symmy_job_staff_facts',
  ownerModuleKey: 'integration.symmy',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({
    legalEntityId: Schema.toEncoded(SymmyJobStaffRecordSchema.fields.legalEntityId),
    partnerPrincipalId: SymmyJobStaffRecordSchema.fields.partnerPrincipalId,
    routeKey: SymmyJobStaffRecordSchema.fields.routeKey,
    status: Schema.Union([SymmyJobStaffRecordSchema.fields.status, Schema.Literal('UNAVAILABLE')]),
    version: Schema.Int,
  }),
  routineKey: 'symmy-job.read-staff-facts',
  schema: 'symmy_integration',
});

const missing = (cause: unknown): SymmyStaffRecordUnavailable =>
  Object.defineProperty(new SymmyStaffRecordUnavailable({ reason: 'The record is missing' }), 'cause', {
    enumerable: false,
    value: cause,
  });

/** Why a Symmy record's staff entry was not written; the record's own write fails with it, so neither commits. */
export type SymmyStaffIndexWriteFailure = SymmyStaffRecordUnavailable;

/** A refused or failed staff write is logged by its tag and fails the business write that caused it. */
const staffWriteFailed = <Value, Failure extends { readonly _tag: string }, Requirements>(
  write: Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, SymmyStaffIndexWriteFailure, Requirements> =>
  write.pipe(
    Effect.tapError((failure) =>
      Effect.logWarning('A Symmy staff search write failed').pipe(
        Effect.annotateLogs({ staffSearchFailure: failure._tag }),
      ),
    ),
    Effect.mapError((failure) =>
      Object.defineProperty(
        new SymmyStaffRecordUnavailable({ reason: 'The staff search entry was not written' }),
        'cause',
        { enumerable: false, value: failure },
      ),
    ),
  );

/** Writes the entry of job `jobId` in the Action transaction that admitted or purged it. */
export const writeSymmyJobStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  jobId: string,
) =>
  staffWriteFailed(
    symmyJobStaffRecord(transaction, jobId).pipe(
      Effect.flatMap((found) => Effect.fromOption(found).pipe(Effect.mapError(missing))),
      Effect.flatMap((found) =>
        withStaffWriterOf(
          writerTransaction(transaction),
          upsertImportJobStaffIndexEntry(symmyJobStaffIndexEntry(recordFacts(found)), scope),
        ),
      ),
    ),
  );

/** Writes the entry of synchronous admission `admissionId` in the Action transaction that admitted or purged it. */
export const writeSymmySyncAdmissionStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  admissionId: string,
) =>
  staffWriteFailed(
    symmySyncAdmissionStaffRecord(transaction, admissionId).pipe(
      Effect.flatMap((found) => Effect.fromOption(found).pipe(Effect.mapError(missing))),
      Effect.flatMap((found) =>
        withStaffWriterOf(
          writerTransaction(transaction),
          upsertSyncAdmissionStaffIndexEntry(symmySyncAdmissionStaffIndexEntry(found), scope),
        ),
      ),
    ),
  );

/** Read the new phase and version in the transition transaction without restoring the execution plan. */
export const writeSymmyJobStaffEntryFromExecution = (jobId: string, invoker: ScopedRoutineInvoker, tenantId: string) =>
  staffWriteFailed(
    Effect.gen(function* writeExecutionEntry() {
      const [facts] = yield* invoker.invoke(readStaffFacts, [jobId]);
      if (facts === undefined) {
        return yield* Effect.void;
      }
      if (facts.status === 'UNAVAILABLE') {
        return yield* new SymmyStaffRecordUnavailable({ reason: 'The execution plan is unavailable' });
      }
      const system = yield* staffFirstBuildScope(importJobStaffIndexUnit.moduleId, WORKER_PRINCIPAL, tenantId);
      const entry = symmyJobStaffIndexEntry({
        ...facts,
        jobId,
        legalEntityId: Option.fromNullishOr(facts.legalEntityId),
      });
      return yield* withStaffWriterOf(
        { invoke: invoker.invoke, scope: { tenantId } },
        upsertImportJobStaffIndexEntry(entry, {
          ...system,
          correlationId: `${importJobStaffIndexUnit.moduleId}:job-staff-entry:${jobId}`,
        }),
      );
    }),
  );

/** The first build of the job unit in every Tenant Core provisioned it in, Tenant-wide. */
export const SymmyJobStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (found: SymmyStaffFacts<SymmyJobStaffRecord>, rebuildEpoch, scope) =>
    backfillImportJobStaffIndexEntry(symmyJobStaffIndexEntry(recordFacts(found)), rebuildEpoch, scope),
  pageSize: FIRST_BUILD_PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: symmyJobStaffPage,
  resourceId: ({ record }) => record.jobId,
  unit: importJobStaffIndexUnit,
});

/** The first build of the synchronous admission unit in every Tenant Core provisioned it in, Tenant-wide. */
export const SymmySyncAdmissionStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (found: SymmyStaffFacts<SymmySyncAdmissionStaffRecord>, rebuildEpoch, scope) =>
    backfillSyncAdmissionStaffIndexEntry(symmySyncAdmissionStaffIndexEntry(found), rebuildEpoch, scope),
  pageSize: FIRST_BUILD_PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: symmySyncAdmissionStaffPage,
  resourceId: ({ record }) => record.admissionId,
  unit: syncAdmissionStaffIndexUnit,
});
