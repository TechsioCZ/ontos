import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { Context, Effect, Layer, Schema } from 'effect';

import { DsrCaseSchema } from '../../shared/domain/privacy-dsr.ts';
import type { DsrCase } from '../../shared/domain/privacy-dsr.ts';
import { PrivacyNoticeVersionSchema } from '../../shared/domain/privacy-notice-version.ts';
import type { PrivacyNoticeVersion } from '../../shared/domain/privacy-notice-version.ts';
import { dsrCases, noticeVersions, processingPurposes } from '../database/schema.ts';
import {
  backfillDsrCaseStaffIndexEntry,
  dsrCaseStaffIndexUnit,
  upsertDsrCaseStaffIndexEntry,
} from '../search/dsr-case.staff-index.ts';
import type { DsrCaseStaffIndexEntry } from '../search/dsr-case.staff-index.ts';
import {
  backfillPrivacyNoticeVersionStaffIndexEntry,
  privacyNoticeVersionStaffIndexUnit,
  upsertPrivacyNoticeVersionStaffIndexEntry,
} from '../search/privacy-notice-version.staff-index.ts';
import type { PrivacyNoticeVersionStaffIndexEntry } from '../search/privacy-notice-version.staff-index.ts';
import {
  backfillProcessingPurposeStaffIndexEntry,
  processingPurposeStaffIndexUnit,
  upsertProcessingPurposeStaffIndexEntry,
} from '../search/processing-purpose.staff-index.ts';
import type { ProcessingPurposeStaffIndexEntry } from '../search/processing-purpose.staff-index.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The Privacy records of the OntOS Search staff corpus, each decided by Core under its governed read in its Legal
 * Entity:
 * - a Data Subject Request Case (`privacy.core.dsr-case.read`) by its case reference (text, so a typed prefix finds
 *   it, and exact code), its status and its requested rights. Creating and updating a Case write its entry in the
 *   Action's transaction; the version is the Case's `staff_entry_revision`, raised by one under the Case's row lock;
 * - a Processing Purpose (`privacy.core.processing-purpose.read`) by its business code (text and exact code) and its
 *   lifecycle. Neither changes after the creating transaction, which writes the entry (version 1); the effective-dated
 *   meaning versions are not indexed, as their text depends on the instant asked;
 * - a Privacy Notice Version (`privacy.core.notice-version.read`) by its content identity, language and wording. A
 *   version is immutable, so the creating transaction writes the entry (version 1).
 */

const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

/** The facts of one Processing Purpose the entry is built from. */
export interface ProcessingPurposeStaffFacts {
  readonly businessCode: string;
  readonly legalEntityId: string;
  readonly lifecycle: string;
  readonly purposeId: string;
}

/** The staff entry of one Data Subject Request Case at the entry revision `version`. */
const dsrCaseStaffIndexEntry = (
  caseRecord: DsrCase,
  legalEntityId: string,
  version: string,
): DsrCaseStaffIndexEntry => ({
  fields: {
    caseCode: [shown(caseRecord.caseRef)],
    caseRef: shown(caseRecord.caseRef),
    rights: shown(caseRecord.requestedRights.join(' ')),
    status: shown(caseRecord.status),
  },
  legalEntityId,
  listAccess: { recordKey: caseRecord.caseRef },
  resourceId: caseRecord.caseRef,
  title: caseRecord.caseRef,
  version,
});

const processingPurposeStaffIndexEntry = (purpose: ProcessingPurposeStaffFacts): ProcessingPurposeStaffIndexEntry => ({
  fields: {
    businessCode: shown(purpose.businessCode),
    lifecycle: shown(purpose.lifecycle),
    purposeCode: [shown(purpose.businessCode)],
  },
  legalEntityId: purpose.legalEntityId,
  listAccess: { recordKey: purpose.purposeId },
  resourceId: purpose.purposeId,
  title: purpose.businessCode,
  version: '1',
});

const noticeVersionStaffIndexEntry = (
  version: PrivacyNoticeVersion,
  legalEntityId: string,
): PrivacyNoticeVersionStaffIndexEntry => ({
  fields: {
    contentIdentity: shown(version.contentIdentity),
    language: shown(version.language),
    noticeCode: [shown(version.contentIdentity)],
    wording: version.wording === null ? undefined : shown(version.wording),
  },
  legalEntityId,
  listAccess: { recordKey: version.versionId },
  resourceId: version.versionId,
  title: `${version.contentIdentity} v${String(version.versionNumber)} (${version.language})`,
  version: '1',
});

const logRefusal = (refusal: { readonly _tag: string }) =>
  Effect.logWarning('A Privacy staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: refusal._tag }),
  );

/** One staff write of a business transaction; a refusal fails the change with `unavailable`. */
const refusedAs = <Failure>(
  write: Effect.Effect<unknown, { readonly _tag: string }>,
  unavailable: (cause: { readonly _tag: string }) => Failure,
): Effect.Effect<void, Failure> => write.pipe(Effect.tapError(logRefusal), Effect.mapError(unavailable), Effect.asVoid);

/**
 * The Privacy staff writes of the business transaction `transaction`, bound to the staff writers of its deployment:
 * an Action's service factory provides them, so the Action and its entries commit or roll back together.
 */
export const privacyStaffEntries = (transaction: ScopedTransaction, scope: OperationalScope) =>
  CoreSearchStaffWriters.pipe(
    Effect.map((writers) => {
      const write = <Value, Failure>(operation: Effect.Effect<Value, Failure, CoreSearchStaffWriter>) =>
        withStaffWriterOf(transaction, operation).pipe(
          Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
        );
      return {
        /** Writes the entry of the Case `caseRecord` this transaction created or changed. */
        dsrCase: <Failure>(
          caseRecord: DsrCase,
          legalEntityId: string,
          unavailable: (cause: { readonly _tag: string }) => Failure,
        ) =>
          refusedAs(
            transaction
              .update(dsrCases)
              .set({ staffEntryRevision: sql`${dsrCases.staffEntryRevision} + 1` })
              .where(
                and(
                  eq(dsrCases.tenantId, scope.tenantId),
                  eq(dsrCases.legalEntityId, legalEntityId),
                  eq(dsrCases.caseRef, caseRecord.caseRef),
                ),
              )
              .returning({ revision: dsrCases.staffEntryRevision })
              .pipe(
                Effect.flatMap(([raised]) =>
                  raised === undefined
                    ? Effect.void
                    : write(
                        upsertDsrCaseStaffIndexEntry(
                          dsrCaseStaffIndexEntry(caseRecord, legalEntityId, String(raised.revision)),
                          scope,
                        ),
                      ),
                ),
              ),
            unavailable,
          ),
        /** Writes the entry of the Privacy Notice Version this transaction created. */
        noticeVersion: <Failure>(
          version: PrivacyNoticeVersion,
          legalEntityId: string,
          unavailable: (cause: { readonly _tag: string }) => Failure,
        ) =>
          refusedAs(
            write(
              upsertPrivacyNoticeVersionStaffIndexEntry(noticeVersionStaffIndexEntry(version, legalEntityId), scope),
            ),
            unavailable,
          ),
        /** Writes the entry of the Processing Purpose this transaction created. */
        processingPurpose: <Failure>(
          purpose: ProcessingPurposeStaffFacts,
          unavailable: (cause: { readonly _tag: string }) => Failure,
        ) =>
          refusedAs(
            write(upsertProcessingPurposeStaffIndexEntry(processingPurposeStaffIndexEntry(purpose), scope)),
            unavailable,
          ),
      };
    }),
  );

/** The Privacy staff writes of one business transaction. */
export type PrivacyStaffEntries = Effect.Success<ReturnType<typeof privacyStaffEntries>>;

/** Records backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;
const decodeCase = Schema.decodeUnknownEffect(DsrCaseSchema);
const decodeNoticeVersion = Schema.decodeUnknownEffect(PrivacyNoticeVersionSchema);

/** The first builds of the Privacy units in every Tenant Core provisioned them in, company by company. */
export const PrivacyStaffFirstBuildLive = Layer.mergeAll(
  staffOwnerFirstBuildSweep({
    backfill: (row: { readonly entry: DsrCaseStaffIndexEntry }, rebuildEpoch, scope) =>
      backfillDsrCaseStaffIndexEntry(row.entry, rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c015',
    readPage: (transaction, afterId, limit) =>
      transaction
        .select({
          caseRecord: dsrCases.caseRecord,
          caseRef: dsrCases.caseRef,
          legalEntityId: dsrCases.legalEntityId,
          revision: dsrCases.staffEntryRevision,
        })
        .from(dsrCases)
        .where(afterId === undefined ? undefined : gt(dsrCases.caseRef, afterId))
        .orderBy(asc(dsrCases.caseRef))
        .limit(limit)
        .pipe(
          Effect.flatMap((rows) =>
            Effect.all(
              rows.map((row) =>
                decodeCase(row.caseRecord).pipe(
                  Effect.map((caseRecord) => ({
                    entry: dsrCaseStaffIndexEntry(caseRecord, row.legalEntityId, String(row.revision)),
                  })),
                ),
              ),
              { concurrency: 1 },
            ),
          ),
        ),
    resourceId: ({ entry }) => entry.resourceId,
    unit: dsrCaseStaffIndexUnit,
  }),
  staffOwnerFirstBuildSweep({
    backfill: (purpose: ProcessingPurposeStaffFacts, rebuildEpoch, scope) =>
      backfillProcessingPurposeStaffIndexEntry(processingPurposeStaffIndexEntry(purpose), rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c016',
    readPage: (transaction, afterId, limit) =>
      transaction
        .select({
          businessCode: processingPurposes.businessCode,
          legalEntityId: processingPurposes.legalEntityId,
          lifecycle: processingPurposes.lifecycle,
          purposeId: processingPurposes.processingPurposeId,
        })
        .from(processingPurposes)
        .where(afterId === undefined ? undefined : gt(processingPurposes.processingPurposeId, afterId))
        .orderBy(asc(processingPurposes.processingPurposeId))
        .limit(limit),
    resourceId: ({ purposeId }) => purposeId,
    unit: processingPurposeStaffIndexUnit,
  }),
  staffOwnerFirstBuildSweep({
    backfill: (row: { readonly entry: PrivacyNoticeVersionStaffIndexEntry }, rebuildEpoch, scope) =>
      backfillPrivacyNoticeVersionStaffIndexEntry(row.entry, rebuildEpoch, scope),
    companyScoped: true,
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c017',
    readPage: (transaction, afterId, limit) =>
      transaction
        .select({
          legalEntityId: noticeVersions.legalEntityId,
          record: noticeVersions.noticeRecord,
          versionId: noticeVersions.noticeVersionId,
        })
        .from(noticeVersions)
        .where(afterId === undefined ? undefined : gt(noticeVersions.noticeVersionId, afterId))
        .orderBy(asc(noticeVersions.noticeVersionId))
        .limit(limit)
        .pipe(
          Effect.flatMap((rows) =>
            Effect.all(
              rows.map((row) =>
                decodeNoticeVersion(row.record).pipe(
                  Effect.map((version) => ({ entry: noticeVersionStaffIndexEntry(version, row.legalEntityId) })),
                ),
              ),
              { concurrency: 1 },
            ),
          ),
        ),
    resourceId: ({ entry }) => entry.resourceId,
    unit: privacyNoticeVersionStaffIndexUnit,
  }),
);
