import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { asc, eq, gt, and } from 'drizzle-orm';
import { Effect, Option } from 'effect';
import type { Schema } from 'effect';

import type { ContentUnavailable } from '../../shared/content-errors.ts';
import { contentPersistenceUnavailable } from '../database/persistence-failure.ts';
import { contentRevisions } from '../database/schema.ts';
import { storedDocument } from '../domain/stored-document.ts';
import {
  backfillContentRevisionStaffIndexEntry,
  contentRevisionStaffIndexUnit,
  upsertContentRevisionStaffIndexEntry,
} from '../search/content-revision.staff-index.ts';
import type { ContentRevisionStaffIndexEntry } from '../search/content-revision.staff-index.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The Content Revision unit (`commerce.content.content-revision`) of the OntOS Search staff corpus, decided under the
 * revision preview read `commerce.content.revision.preview`, whose access target is the revision's variant: an entry
 * carries the variant id as its record key and no legal entity. It holds the revision's document title (title and hit
 * title) and its editorial note (secondary), as the preview read shows them. A revision is immutable: saving it writes
 * its entry in the same transaction, and nothing changes it afterwards.
 */

/** Every indexed fact is shown by the preview read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;

/** One stored revision as its staff entry is made of it. */
export interface ContentRevisionStaffRow {
  readonly document: Schema.Json;
  readonly documentFormatVersion: number;
  readonly editorialNote: string | null;
  readonly revisionId: string;
  readonly variantId: string;
}

/** The staff entry of one revision: its stored document's title and its editorial note. */
export const contentRevisionStaffIndexEntry = (row: ContentRevisionStaffRow): ContentRevisionStaffIndexEntry => {
  const title = Option.match(storedDocument(row.documentFormatVersion, row.document), {
    onNone: () => '',
    onSome: (document) => document.title,
  });
  return {
    fields: {
      documentTitle: { grants: SHOWN, value: title },
      editorialNote: row.editorialNote === null ? undefined : { grants: SHOWN, value: row.editorialNote },
    },
    listAccess: { recordKey: row.variantId },
    resourceId: row.revisionId,
    title: title === '' ? 'Content revision' : title,
    version: '1',
  };
};

/**
 * Writes the staff entry of the revision the business transaction `transaction` just saved. A refused write fails
 * the save as Content unavailable, so the revision and its entry commit or roll back together.
 */
export const writeContentRevisionStaffEntry = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
  row: ContentRevisionStaffRow,
): Effect.Effect<void, InstanceType<typeof ContentUnavailable>, CoreSearchStaffWriters> =>
  withStaffWriterOf(transaction, upsertContentRevisionStaffIndexEntry(contentRevisionStaffIndexEntry(row), scope)).pipe(
    Effect.tapError((failure) =>
      Effect.logWarning('A Content revision staff search write failed').pipe(
        Effect.annotateLogs({ staffSearchFailure: failure._tag }),
      ),
    ),
    Effect.mapError((failure) => Object.defineProperty(contentPersistenceUnavailable(), 'cause', { value: failure })),
    Effect.asVoid,
  );

/** Revisions backfilled per short Tenant transaction of the first build. */
const PAGE_SIZE = 200;

/** The first build of the Content Revision unit in every Tenant Core provisioned it in. */
export const ContentRevisionStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: ContentRevisionStaffRow, rebuildEpoch, scope) =>
    backfillContentRevisionStaffIndexEntry(contentRevisionStaffIndexEntry(row), rebuildEpoch, scope),
  pageSize: PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c00a',
  readPage: (transaction, afterRevisionId, limit) =>
    transaction
      .select({
        document: contentRevisions.document,
        documentFormatVersion: contentRevisions.documentFormatVersion,
        editorialNote: contentRevisions.editorialNote,
        revisionId: contentRevisions.id,
        variantId: contentRevisions.variantId,
      })
      .from(contentRevisions)
      .where(
        and(
          eq(contentRevisions.tenantId, transaction.scope.tenantId),
          afterRevisionId === undefined ? undefined : gt(contentRevisions.id, afterRevisionId),
        ),
      )
      .orderBy(asc(contentRevisions.id))
      .limit(limit),
  resourceId: (row) => row.revisionId,
  unit: contentRevisionStaffIndexUnit,
});
