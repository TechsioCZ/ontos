import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import {
  staffOwnerFirstBuildSweep,
  staffVersionFromZeroBasedRevision,
  withStaffWriterOf,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Option } from 'effect';

import type { SubjectKind, Tag, TaggingState } from '../../shared/apis/records.ts';
import { TaggingPersistenceUnavailable } from '../../shared/errors/tagging-persistence-unavailable.ts';
import {
  backfillTagStaffIndexEntry,
  tagStaffIndexUnit,
  tombstoneTagStaffIndexEntry,
  upsertTagStaffIndexEntry,
} from '../search/tag.staff-index.ts';
import type { TagStaffIndexContradictoryGrants, TagStaffIndexEntry } from '../search/tag.staff-index.ts';
import { loadCompanyTaggingState } from './company-tagging-state.ts';

/*
 * The Tag unit (`demo.tagging.tag`) of the OntOS Search staff corpus. A tag is decided under its staff read
 * `demo.tagging.tag.read` in its company, so an entry carries the company and the tag id as its record key. It shows
 * what that read opens: the name (title), the kinds of records it labels (secondary), the description (body) and the
 * tag id (exact code). Every tag command saves the company's one Tagging row; the save writes the entry of each tag
 * whose indexed facts it changed, in the same transaction, versioned by the row's new revision, and tombstones a
 * deleted tag. Assigning or unassigning a tag changes no indexed fact and writes nothing. A first build fills every
 * company's tags.
 */

/** Every indexed fact is shown by the tag read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

/** The kinds of records a tag labels, as the tag settings name them. */
const KIND_TEXT = {
  customer: 'Zákazníci',
  employee: 'Zaměstnanci',
  opportunity: 'Příležitosti',
  order: 'Objednávky',
  product: 'Produkty',
} as const satisfies Readonly<Record<SubjectKind, string>>;

/** The staff entry of one tag of the company `legalEntityId`, at the Tagging row revision `revision`. */
export const tagStaffIndexEntry = (tag: Tag, legalEntityId: string, revision: number): TagStaffIndexEntry => ({
  fields: {
    description: tag.description === undefined ? undefined : shown(tag.description),
    name: shown(tag.name),
    subjectKinds: shown(tag.subjectKinds.map((kind) => KIND_TEXT[kind]).join(', ')),
    tagId: [shown(tag.id)],
  },
  legalEntityId,
  listAccess: { recordKey: tag.id },
  resourceId: tag.id,
  title: tag.name,
  version: staffVersionFromZeroBasedRevision(revision),
});

/** What a tag's entry is made of, so a save that changes none of it writes nothing. */
const indexedFacts = (tag: Tag) => [tag.name, tag.description ?? '', ...tag.subjectKinds].join('\u001F');

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new TaggingPersistenceUnavailable({
      code: 'tagging_persistence_unavailable',
      reason: 'Tagging could not be written to staff search',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/** A refused staff write fails the tag change: the Tagging row and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | TagStaffIndexContradictoryGrants) =>
  Effect.logWarning('A tag staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes, in the business transaction `transaction` that saved the company's Tagging row at `revision`, the entry of
 * every tag whose indexed facts the save changed from `before` to `after`; a deleted tag is tombstoned.
 */
export const writeTagStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  change: { readonly after: TaggingState; readonly before: TaggingState; readonly revision: number },
): Effect.Effect<void, TaggingPersistenceUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(unavailable('A tag staff entry needs the company of its Tagging row'));
  }
  const previous = new Map(change.before.tags.map((tag) => [tag.id, indexedFacts(tag)]));
  const kept = new Set(change.after.tags.map((tag) => tag.id));
  const writes = [
    ...change.after.tags.flatMap((tag) =>
      previous.get(tag.id) === indexedFacts(tag)
        ? []
        : [upsertTagStaffIndexEntry(tagStaffIndexEntry(tag, legalEntityId, change.revision), scope)],
    ),
    ...change.before.tags.flatMap((tag) =>
      kept.has(tag.id)
        ? []
        : [
            tombstoneTagStaffIndexEntry(
              tag.id,
              staffVersionFromZeroBasedRevision(change.revision),
              legalEntityId,
              scope,
            ),
          ],
    ),
  ];
  return Effect.forEach(
    writes,
    (write) =>
      withStaffWriterOf(transaction, write).pipe(
        Effect.catchTags({
          CoreSearchProjectionInvalid: refused,
          CoreSearchProjectionUnavailable: refused,
          CoreSearchStaffNotProvisioned: refused,
          TagStaffIndexContradictoryGrants: refused,
        }),
      ),
    { concurrency: 1, discard: true },
  );
};

/** One company tag of a first build, with the Tagging row revision it was read at. */
interface TagStaffRow {
  readonly legalEntityId: string;
  readonly revision: number;
  readonly tag: Tag;
}

/** Tags backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The tags of the company `transaction` is scoped to, after `afterTagId` in id order. */
const tagPage = (transaction: ScopedTransactionExecutor, afterTagId: string | undefined, limit: number) =>
  loadCompanyTaggingState(transaction).pipe(
    Effect.map(
      Option.match({
        onNone: (): readonly TagStaffRow[] => [],
        onSome: ({ legalEntityId, revision, state }) =>
          state.tags
            .filter((tag) => afterTagId === undefined || tag.id > afterTagId)
            .toSorted((left, right) => (left.id < right.id ? -1 : 1))
            .slice(0, limit)
            .map((tag) => ({ legalEntityId, revision, tag })),
      }),
    ),
    Effect.mapError(unavailable),
  );

/** The first build of the Tag staff unit: every company's tags, read in that company's session. */
export const TagStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: TagStaffRow, rebuildEpoch, scope) =>
    backfillTagStaffIndexEntry(tagStaffIndexEntry(row.tag, row.legalEntityId, row.revision), rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: tagPage,
  resourceId: (row) => row.tag.id,
  unit: tagStaffIndexUnit,
});
