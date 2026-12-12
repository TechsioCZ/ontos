import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { Effect, Layer, Option, Result, Schema, Struct } from 'effect';

import { searchIndexEntries, searchStructuredScopes } from '../../db/schema.ts';
import { defineScopedRoutine } from '../../db/scoped-routine.ts';
import type {
  ScopedRoutineDefinition,
  ScopedRoutineInputValues,
  ScopedRoutineInvocationError,
  ScopedRoutineParameter,
} from '../../db/scoped-routine.ts';
import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
import type { CoreTransaction } from '../../db/types.ts';
import { decodeDatabaseDriverFailure, isDatabaseGuardRefusal } from '../../database/driver-failure.ts';
import type { OperationalScope } from '../../operations/context.ts';
import {
  CORE_SEARCH_STAFF_NO_EPOCH,
  CoreSearchStaffEntryWriteSchema,
  CoreSearchStaffAliasWriteSchema,
  CoreSearchStaffEpochCommandSchema,
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffUnitKey,
  CoreSearchStaffWriters,
} from '../foundation/contracts.ts';
import type {
  CoreSearchStaffEntryWrite,
  CoreSearchStaffEpochCommand,
  CoreSearchStaffEpochState,
  CoreSearchStaffUnit,
  CoreSearchStaffUnitRegistration,
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriteResult,
  CoreSearchStaffWritersService,
  CoreSearchStaffWriterTransaction,
} from '../foundation/contracts.ts';
import { ontosSearchCorpusDeployment } from '../foundation/staff-corpus.ts';
import { CoreSearchStaffNotProvisioned } from '../foundation/staff-not-provisioned.ts';
import type { CoreSearchStaffWriterService } from '../foundation/staff-writer.ts';
import { CoreSearchProjectionDocumentSchema, validateCoreSearchStructuredDocument } from '../projection.ts';
import type {
  CoreSearchProjectionDocument,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailableError,
  CoreSearchStructuredBinding,
} from '../projection.ts';
import { buildStructuredIndexDocument, structuredDocumentValueKeys } from './build.ts';
import { coreSearchStableDigest, CoreSearchStructuredScopeIdSchema } from './contracts.ts';
import type { CoreSearchStructuredDocument, CoreSearchStructuredRetireResult } from './contracts.ts';
import { STRUCTURED_MAX_PAGE_CODES, STRUCTURED_MAX_PAGE_MEMBERS, structuredFacetUnitKey } from './model.ts';
import type { MorphologyLexicon, StructuredIndexDocument } from './model.ts';
import {
  coreSearchStructuredEnvironment,
  distinctTexts,
  executeStructured,
  lookupStructuredKeys,
  readPinnedStructuredScope,
  readStructuredScope,
  resolveStructuredLexicon,
  structuredInvalid,
  structuredKeyReference,
  structuredPrivateUnavailable,
  structuredRowsDecoder,
  structuredUnavailable,
} from './persistence.ts';
import type { CoreSearchStructuredEnvironment, StructuredKeyKind, StructuredScope } from './persistence.ts';
import { STRUCTURED_KEY_KIND_NUMBER, STRUCTURED_KEY_KIND_TERM } from './sql/candidates.ts';
import type { StructuredSqlScope } from './sql/candidates.ts';
import {
  STRUCTURED_RETIRE_TABLES,
  structuredRetireIndexEntriesStatement,
  structuredRetireScopeStatement,
  structuredRetireStaffEpochsStatement,
  structuredRetireTableStatement,
  structuredStaffRetirableScopesStatement,
} from './sql/retire.ts';
import {
  structuredAllocateEntryOrdinalsStatement,
  structuredAllocateIdsStatement,
  structuredCodesInsertStatement,
  structuredDocumentRows,
  structuredEntriesInsertStatement,
  structuredEntryCountStatement,
  structuredEntryDeleteStatement,
  structuredKeysInsertStatement,
  structuredMembersInsertStatement,
  structuredOccurrencesInsertStatement,
  structuredScopeInsertStatement,
  structuredStaffEntryJson,
  structuredTextSegmentsInsertStatement,
  structuredTypoFrequencyStatement,
  structuredTypoTermsStatement,
  structuredTypoTermsUpsertStatement,
  structuredUnitPredicate,
  structuredValueSegmentsInsertStatement,
  structuredValueSummariesInsertStatement,
} from './sql/write.ts';
import type { StructuredDocumentRows, StructuredPublicEntryRow, StructuredUnitColumns } from './sql/write.ts';
import { countTypoTerms, typoIndexKeys } from './typo.ts';

/*
 * The write half of the structured index.
 *
 * Public slices: the hooks of the generation and change transactions (scope row at begin, the
 * physical rows of every staged page, the replaced rows of an applied change, the count check
 * before activation and checkpoint) and bounded retirement. Every function runs inside a
 * transaction its caller owns, under the unit advisory lock; postings, segments and occurrence
 * evidence of a document are written in that one transaction.
 *
 * The staff corpus: the live writer of one owner (`makeCoreSearchStaffWriter`), which writes
 * inside the owner's own business transaction through the Core definer routines, and bounded
 * retirement of abandoned and replaced unit epochs.
 */

const SCOPE_MISMATCH =
  'Core Search structured index does not hold this generation under its profile; rebuild the slice';
const PAGE_BUDGET = 'Core Search structured page exceeds its member or code budget; split the page';
const TYPO_TERM_MISSING = 'Core Search structured document names a typo term without an allocated id';

const decodeEntryCountRows = structuredRowsDecoder(Schema.Struct({ entries: Schema.Number }));
const decodeFirstIdRows = structuredRowsDecoder(Schema.Struct({ first_id: Schema.Number }));
const decodeFirstOrdinalRows = structuredRowsDecoder(Schema.Struct({ first_ordinal: Schema.Number }));
const decodeTypoTermRows = structuredRowsDecoder(Schema.Struct({ term: Schema.String, term_id: Schema.Number }));
const decodeRemovedEntryRows = structuredRowsDecoder(Schema.Struct({ typo_term_ids: Schema.Array(Schema.Number) }));
const decodeDeletedRows = structuredRowsDecoder(Schema.Struct({ deleted: Schema.Number }));
const decodeGenerationRows = structuredRowsDecoder(Schema.Struct({ generation_key: Schema.String }));

/** What a structured write of one generation needs besides its documents. */
export interface StructuredWrite {
  readonly binding: CoreSearchStructuredBinding;
  readonly lexicon: MorphologyLexicon | undefined;
  readonly scope: StructuredScope;
}

/** A document with the id of its `core.search_index_entries` row. */
export interface StructuredEntry {
  readonly document: CoreSearchProjectionDocument;
  readonly entryId: string;
}

/**
 * Begin hook of a fresh generation: allocates the scope row of a structured generation with the
 * profile and its fingerprint. A generation key that already has a scope keeps it, and is refused
 * under another profile or for a unit that no longer declares one. A replayed begin never comes
 * here: it reads the pin of the generation it replays (`readPinnedStructuredScope`), so a
 * generation begun without a scope never gains one.
 */
export const beginStructuredScope = Effect.fn('CoreSearchStructuredPersistence.beginScope')(
  function* beginStructuredScope(
    transaction: CoreTransaction,
    unit: StructuredUnitColumns,
    generationKey: string,
    binding: CoreSearchStructuredBinding | undefined,
  ) {
    if (binding !== undefined) {
      yield* executeStructured(transaction, structuredScopeInsertStatement(unit, generationKey, binding.profile));
    }
    return yield* readPinnedStructuredScope(transaction, unit, generationKey, binding);
  },
);

/**
 * Activation and checkpoint hook: the scope holds exactly one structured entry per document of
 * the generation. The profile was checked when the scope was required.
 */
export const verifyStructuredScope = Effect.fn('CoreSearchStructuredPersistence.verifyScope')(
  function* verifyStructuredScope(transaction: CoreTransaction, scope: StructuredScope, documentCount: number) {
    const rows = yield* executeStructured(transaction, structuredEntryCountStatement(scope)).pipe(
      Effect.flatMap(decodeEntryCountRows),
    );
    if (rows[0]?.entries !== documentCount) {
      return yield* structuredInvalid(SCOPE_MISMATCH);
    }
    return yield* Effect.void;
  },
);

/** Takes `count` consecutive dense entry ordinals from the scope counter; the caller holds the unit lock. */
const allocateEntryOrdinals = Effect.fn('CoreSearchStructuredPersistence.allocateEntryOrdinals')(
  function* allocateEntryOrdinals(transaction: CoreTransaction, scope: StructuredSqlScope, count: number) {
    const rows = yield* executeStructured(transaction, structuredAllocateEntryOrdinalsStatement(scope, count)).pipe(
      Effect.flatMap(decodeFirstOrdinalRows),
    );
    return rows[0]?.first_ordinal ?? (yield* structuredUnavailable());
  },
);

/** Takes `count` consecutive ids from the scope counter; the caller holds the unit lock. */
const allocateIds = Effect.fn('CoreSearchStructuredPersistence.allocateIds')(function* allocateIds(
  transaction: CoreTransaction,
  scope: StructuredSqlScope,
  count: number,
) {
  const rows = yield* executeStructured(transaction, structuredAllocateIdsStatement(scope, count)).pipe(
    Effect.flatMap(decodeFirstIdRows),
  );
  return rows[0]?.first_id ?? (yield* structuredUnavailable());
});

/** Ids of the dictionary keys, allocating a row for every key the scope does not hold yet. */
const resolveKeys = Effect.fn('CoreSearchStructuredPersistence.resolveKeys')(function* resolveKeys(
  transaction: CoreTransaction,
  scope: StructuredSqlScope,
  kind: StructuredKeyKind,
  keys: readonly string[],
) {
  const ids = yield* lookupStructuredKeys(transaction, scope, kind, keys);
  const missing = keys.filter((key) => !ids.has(key));
  if (missing.length === 0) {
    return ids;
  }
  const first = yield* allocateIds(transaction, scope, missing.length);
  const rows = missing.map((key, index) => ({
    ...structuredKeyReference(kind, key),
    keyId: first + index,
    kind,
  }));
  yield* executeStructured(transaction, structuredKeysInsertStatement(scope, rows));
  return new Map([...ids, ...missing.map((key, index): [string, number] => [key, first + index])]);
});

/** Adds the documents to the typo dictionary of the scope and returns the id of every term. */
const upsertTypoTerms = Effect.fn('CoreSearchStructuredPersistence.upsertTypoTerms')(function* upsertTypoTerms(
  transaction: CoreTransaction,
  scope: StructuredSqlScope,
  documents: readonly StructuredIndexDocument[],
) {
  const frequencies = countTypoTerms(documents.map(({ typoTerms }) => typoTerms));
  const terms = [...frequencies.keys()];
  if (terms.length === 0) {
    return new Map<string, number>();
  }
  const held = yield* executeStructured(transaction, structuredTypoTermsStatement(scope, terms)).pipe(
    Effect.flatMap(decodeTypoTermRows),
  );
  const known = new Map(held.map((row) => [row.term, row.term_id]));
  const missing = terms.filter((term) => !known.has(term));
  const first = missing.length === 0 ? 0 : yield* allocateIds(transaction, scope, missing.length);
  const fresh = new Map(missing.map((term, index) => [term, first + index]));
  const upserted = yield* executeStructured(
    transaction,
    structuredTypoTermsUpsertStatement(
      scope,
      terms.map((term) => ({
        deleteKeys: typoIndexKeys(scope.scopeId, term),
        documents: frequencies.get(term) ?? 0,
        term,
        termId: known.get(term) ?? fresh.get(term) ?? 0,
      })),
    ),
  ).pipe(Effect.flatMap(decodeTypoTermRows));
  return new Map(upserted.map((row) => [row.term, row.term_id]));
});

/** A built document with the structured content it was built from. */
interface IndexedEntry {
  readonly document: StructuredIndexDocument;
  readonly entryId: string;
  readonly structured: CoreSearchStructuredDocument;
}

const indexedDocuments = (
  write: StructuredWrite,
  entries: readonly StructuredEntry[],
  keyIds: ReadonlyMap<string, number>,
): Result.Result<readonly IndexedEntry[], CoreSearchProjectionInvalid> =>
  Result.all(
    entries.map(({ document, entryId }) =>
      buildStructuredIndexDocument({ binding: write.binding, document, keyIds, lexicon: write.lexicon }).pipe(
        // The builder refuses a document without structured content, so `structured` is present here.
        Result.flatMap((index) =>
          document.structured === undefined
            ? Result.fail(structuredInvalid(SCOPE_MISMATCH))
            : Result.succeed<IndexedEntry>({ document: index, entryId, structured: document.structured }),
        ),
      ),
    ),
  );

interface AllocatedIds {
  readonly firstOrdinal: number;
  readonly numberKeyIds: ReadonlyMap<string, number>;
  readonly termKeyIds: ReadonlyMap<string, number>;
  readonly typoTermIds: ReadonlyMap<string, number>;
}

/** The rows of every document of a page, each entry with its dense ordinal and its typo term ids. */
const pageRows = (
  write: StructuredWrite,
  indexed: readonly IndexedEntry[],
  ids: AllocatedIds,
): Result.Result<
  readonly (StructuredDocumentRows & { readonly entry: StructuredPublicEntryRow })[],
  CoreSearchProjectionInvalid
> =>
  Result.all(
    indexed.map(({ document, entryId, structured }, index) =>
      structuredDocumentRows({
        document,
        entryId,
        entryOrdinal: ids.firstOrdinal + index,
        numberKeyIds: ids.numberKeyIds,
        profile: write.binding.profile,
        structured,
        termKeyIds: ids.termKeyIds,
      }).pipe(
        Result.flatMap((rows) => {
          const typoTermIds = rows.entry.typoTerms.flatMap((term) => {
            const id = ids.typoTermIds.get(term);
            return id === undefined ? [] : [id];
          });
          return typoTermIds.length === rows.entry.typoTerms.length
            ? Result.succeed({ ...rows, entry: { ...rows.entry, typoTermIds } })
            : Result.fail(structuredInvalid(TYPO_TERM_MISSING));
        }),
      ),
    ),
  );

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/**
 * The page budget, counted from the documents as the builder will index them: every member, one
 * virtual member for a document without members, and every code. A page over the budget is
 * invalid before any of it is persisted or built (the worker splits the page).
 */
export const validateStructuredPageBudget = (
  documents: readonly CoreSearchProjectionDocument[],
): Result.Result<true, CoreSearchProjectionInvalid> =>
  sum(documents.map(({ structured }) => Math.max(structured?.members.length ?? 0, 1))) > STRUCTURED_MAX_PAGE_MEMBERS ||
  sum(documents.map(({ structured }) => structured?.codes.length ?? 0)) > STRUCTURED_MAX_PAGE_CODES
    ? Result.fail(structuredInvalid(PAGE_BUDGET))
    : Result.succeed(true);

/** Runs `statement` for a non-empty batch of rows only. */
const insertRows = <Row>(
  transaction: CoreTransaction,
  rows: readonly Row[],
  statement: (rows: readonly Row[]) => SQL,
) => (rows.length === 0 ? Effect.void : Effect.asVoid(executeStructured(transaction, statement(rows))));

/**
 * Stage hook, and the insert half of the apply hook: builds the logical index documents with the
 * real builder, allocates the dictionary key ids, typo term ids and dense entry ordinals they need
 * from the scope counters, splits each document into its physical rows (`structuredDocumentRows`:
 * inline or segmented vectors and values, codes, occurrence evidence) and inserts every table in
 * one statement, all in the caller's transaction, so the postings and their evidence commit
 * together. The index rows of the documents already exist and name this scope. A page over the
 * member or code budget is invalid before anything of it is built or written
 * (`validateStructuredPageBudget`).
 */
export const stageStructuredPage = Effect.fn('CoreSearchStructuredPersistence.stagePage')(function* stageStructuredPage(
  transaction: CoreTransaction,
  write: StructuredWrite,
  entries: readonly StructuredEntry[],
) {
  if (entries.length === 0) {
    return yield* Effect.void;
  }
  yield* Effect.fromResult(validateStructuredPageBudget(entries.map(({ document }) => document)));
  const { scope } = write;
  const valueKeys = distinctTexts(
    entries.flatMap(({ document }) =>
      document.structured === undefined ? [] : structuredDocumentValueKeys(document.structured),
    ),
  );
  const termKeyIds = yield* resolveKeys(transaction, scope, STRUCTURED_KEY_KIND_TERM, valueKeys);
  const indexed = yield* Effect.fromResult(indexedDocuments(write, entries, termKeyIds));
  const members = indexed.flatMap(({ document }) => document.members);
  // All three draw from the scope row, one after the other.
  const { firstOrdinal, numberKeyIds, typoTermIds } = yield* Effect.all(
    {
      firstOrdinal: allocateEntryOrdinals(transaction, scope, indexed.length),
      numberKeyIds: resolveKeys(
        transaction,
        scope,
        STRUCTURED_KEY_KIND_NUMBER,
        distinctTexts(members.flatMap(({ numbers }) => numbers.map(({ facetUnit }) => facetUnit))),
      ),
      typoTermIds: upsertTypoTerms(
        transaction,
        scope,
        indexed.map(({ document }) => document),
      ),
    },
    { concurrency: 1 },
  );
  const rows = yield* Effect.fromResult(
    pageRows(write, indexed, { firstOrdinal, numberKeyIds, termKeyIds, typoTermIds }),
  );
  yield* executeStructured(
    transaction,
    structuredEntriesInsertStatement(
      scope,
      rows.map(({ entry }) => entry),
    ),
  );
  yield* executeStructured(
    transaction,
    structuredMembersInsertStatement(
      scope,
      rows.flatMap((row) => row.members),
    ),
  );
  // Occurrences reference codes, so codes go first.
  yield* insertRows(
    transaction,
    rows.flatMap((row) => row.codes),
    (codes) => structuredCodesInsertStatement(scope, codes),
  );
  yield* insertRows(
    transaction,
    rows.flatMap((row) => row.textSegments),
    (segments) => structuredTextSegmentsInsertStatement(scope, segments),
  );
  // Level-3 value segments reference their summary, so summaries go first.
  yield* insertRows(
    transaction,
    rows.flatMap((row) => row.summaries),
    (summaries) => structuredValueSummariesInsertStatement(scope, summaries),
  );
  yield* insertRows(
    transaction,
    rows.flatMap((row) => row.valueSegments),
    (segments) => structuredValueSegmentsInsertStatement(scope, segments),
  );
  yield* insertRows(
    transaction,
    rows.flatMap((row) => row.occurrences),
    (occurrences) => structuredOccurrencesInsertStatement(scope, occurrences),
  );
  return yield* Effect.void;
});

/**
 * Delete half of the apply hook: removes the structured rows of one entry of the active
 * generation (members and codes go with the entry) and takes one document from every typo term
 * the entry carried, by the term ids stored on it. Nothing is built, so no lexicon is needed: a
 * withdrawn document leaves the index while the analyzer of its profile is unavailable too.
 */
export const removeStructuredEntry = Effect.fn('CoreSearchStructuredPersistence.removeEntry')(
  function* removeStructuredEntry(transaction: CoreTransaction, scope: StructuredSqlScope, entryId: string) {
    const removed = yield* executeStructured(transaction, structuredEntryDeleteStatement(scope, entryId)).pipe(
      Effect.flatMap(decodeRemovedEntryRows),
    );
    const carried = removed.flatMap((row) => row.typo_term_ids);
    if (carried.length > 0) {
      yield* executeStructured(transaction, structuredTypoFrequencyStatement(scope, { added: [], removed: carried }));
    }
    return yield* Effect.void;
  },
);

/**
 * Apply hook of an upsert: replaces the structured rows of one entry of the active generation.
 * The old rows go (`removeStructuredEntry`), then `document` is indexed as a staged page of one,
 * which gives its typo terms their document back.
 */
export const applyStructuredEntry = Effect.fn('CoreSearchStructuredPersistence.applyEntry')(
  function* applyStructuredEntry(
    transaction: CoreTransaction,
    write: StructuredWrite,
    entryId: string,
    document: CoreSearchProjectionDocument,
  ) {
    yield* removeStructuredEntry(transaction, write.scope, entryId);
    return yield* stageStructuredPage(transaction, write, [{ document, entryId }]);
  },
);

const deletedBy = (transaction: CoreTransaction, statement: SQL) =>
  executeStructured(transaction, statement).pipe(
    Effect.flatMap(decodeDeletedRows),
    Effect.map((rows) => rows[0]?.deleted ?? 0),
  );

/** One bounded range probe: a generation key of the unit inside `range`, read through the unit index. */
const retirableRange = (relation: PgTable, unit: StructuredUnitColumns, range: SQL): SQL =>
  sql`(select t.generation_key from ${relation} t where ${structuredUnitPredicate(unit, 't')} and ${range} limit 1)`;

/**
 * One generation key of the unit, in the scope table or the index rows, that is not in `keep`
 * (the active and the staging generation, one or two keys). Column: `generation_key`. The kept
 * keys split the key order into three ranges and each range is probed for one row through the
 * unit index, so the probe reads neither the rows of a kept generation nor the whole backlog.
 */
const retirableGenerationStatement = (relation: PgTable, unit: StructuredUnitColumns, keep: readonly string[]): SQL => {
  const first = keep[0] ?? '';
  const second = keep[1] ?? first;
  const low = sql`least(${first}::text, ${second}::text)`;
  const high = sql`greatest(${first}::text, ${second}::text)`;
  const ranges = [
    sql`t.generation_key < ${low}`,
    sql`t.generation_key > ${low} and t.generation_key < ${high}`,
    sql`t.generation_key > ${high}`,
  ];
  return sql`select g.generation_key from (${sql.join(
    ranges.map((range) => retirableRange(relation, unit, range)),
    sql` union all `,
  )}) g limit 1`;
};

/** Whether the generation still holds an index row. Column: `generation_key`. */
const generationIndexRowStatement = (unit: StructuredUnitColumns, generationKey: string): SQL =>
  sql`select i.generation_key from ${searchIndexEntries} i where ${structuredUnitPredicate(unit, 'i')} and i.generation_key = ${generationKey}::text limit 1`;

const firstGenerationKey = (transaction: CoreTransaction, statement: SQL) =>
  executeStructured(transaction, statement).pipe(
    Effect.flatMap(decodeGenerationRows),
    Effect.map((rows) => Option.fromNullishOr(rows[0]?.generation_key)),
  );

/** What a retirement batch starts from: the generations to keep and the one already partly deleted. */
export interface StructuredRetirement {
  readonly keep: readonly string[];
  /** The generation whose retirement started and is not finished; it is continued before any other. */
  readonly retiring: Option.Option<string>;
}

/** The result of one batch and the generation it left partly deleted, for the caller to record. */
export interface StructuredRetirementBatch extends CoreSearchStructuredRetireResult {
  readonly retiring: Option.Option<string>;
}

/** A generation to retire; without a scope it has index rows only. */
interface RetireCandidate {
  readonly generationKey: string;
  readonly scope: Option.Option<StructuredScope>;
}

interface RetireProgress {
  readonly done: boolean;
  /** Rows of the batch budget not used. */
  readonly left: number;
  readonly retiring: Option.Option<string>;
}

/**
 * The next generation to retire: the one already partly deleted, else one with a scope row (a
 * structured generation keeps its scope until its last row), else one with index rows only. Each
 * lookup reads one row.
 */
const nextRetireCandidate = Effect.fn('CoreSearchStructuredPersistence.nextRetireCandidate')(
  function* nextRetireCandidate(
    transaction: CoreTransaction,
    unit: StructuredUnitColumns,
    retirement: StructuredRetirement,
  ) {
    const { keep, retiring } = retirement;
    const kept = new Set(keep);
    const resumed = retiring.pipe(Option.filter((generationKey) => !kept.has(generationKey)));
    const scoped = Option.isSome(resumed)
      ? resumed
      : yield* firstGenerationKey(transaction, retirableGenerationStatement(searchStructuredScopes, unit, keep));
    if (Option.isSome(scoped)) {
      const candidate: RetireCandidate = {
        generationKey: scoped.value,
        scope: yield* readStructuredScope(transaction, unit, scoped.value),
      };
      return Option.some(candidate);
    }
    const plain = yield* firstGenerationKey(transaction, retirableGenerationStatement(searchIndexEntries, unit, keep));
    return plain.pipe(Option.map((generationKey): RetireCandidate => ({ generationKey, scope: Option.none() })));
  },
);

/**
 * Deletes at most `budget` rows of one generation and reports whether its last row went. A
 * structured generation goes in the order codes, members, typo terms, keys, structured entries,
 * its index rows, then its scope row; an unstructured one has index rows only. A table is reached
 * only when every table before it had nothing more to delete, so no delete cascades.
 */
const retireGeneration = Effect.fn('CoreSearchStructuredPersistence.retireGeneration')(function* retireGeneration(
  transaction: CoreTransaction,
  unit: StructuredUnitColumns,
  candidate: RetireCandidate,
  budget: number,
) {
  const { generationKey } = candidate;
  const indexRows = (limit: number) =>
    deletedBy(transaction, structuredRetireIndexEntriesStatement(unit, generationKey, limit));
  if (Option.isNone(candidate.scope)) {
    const deleted = yield* indexRows(budget);
    // A delete that used its whole limit may have taken the last row: look before asking for another batch.
    const finished =
      deleted < budget ||
      Option.isNone(yield* firstGenerationKey(transaction, generationIndexRowStatement(unit, generationKey)));
    return { deleted, finished };
  }
  const scope = candidate.scope.value;
  const tables = STRUCTURED_RETIRE_TABLES.map(
    (table) => (limit: number) => deletedBy(transaction, structuredRetireTableStatement(table, scope, limit)),
  );
  const left = yield* Effect.reduce(
    [...tables, indexRows],
    () => budget,
    (remaining, step) =>
      remaining <= 0 ? Effect.succeed(0) : step(remaining).pipe(Effect.map((deleted) => remaining - deleted)),
  );
  if (left <= 0) {
    // The scope row is a row of the generation: it waits for the next batch.
    return { deleted: budget, finished: false };
  }
  const removed = yield* deletedBy(transaction, structuredRetireScopeStatement(scope));
  // A scope row that stayed is still referenced; the generation is not finished.
  return { deleted: budget - left + removed, finished: removed > 0 };
});

/** Retires generation after generation until the budget is used or nothing is left. */
const retireWithin = Effect.fn('CoreSearchStructuredPersistence.retireWithin')(function* retireWithin(
  transaction: CoreTransaction,
  unit: StructuredUnitColumns,
  retirement: StructuredRetirement,
  budget: number,
): Effect.fn.Return<RetireProgress, CoreSearchProjectionUnavailableError> {
  const candidate = yield* nextRetireCandidate(transaction, unit, retirement);
  if (Option.isNone(candidate)) {
    return { done: true, left: budget, retiring: Option.none() };
  }
  if (budget <= 0) {
    // Another generation waits untouched: more work, and nothing of it started.
    return { done: false, left: 0, retiring: Option.none() };
  }
  const { deleted, finished } = yield* retireGeneration(transaction, unit, candidate.value, budget);
  const left = budget - deleted;
  return finished
    ? yield* retireWithin(transaction, unit, { keep: retirement.keep, retiring: Option.none() }, left)
    : { done: false, left, retiring: Option.some(candidate.value.generationKey) };
});

/**
 * One retirement batch of the unit: deletes at most `maxRows` rows of the generations that are
 * not in `keep` (the active and the staging generation). The work under the unit lock is bounded
 * by `maxRows`: a generation is looked up with single-row probes only when the budget can reach
 * it, and the batch stops where the budget ends. `done` is true when no retirable row is left,
 * also when the batch used its whole budget on the last rows. `retiring` names the generation
 * the batch left partly deleted; the caller records it under the unit lock, so that the next
 * batch continues it and a begin of that generation key is refused until its last row is gone.
 */
export const retireStructuredGenerations = Effect.fn('CoreSearchStructuredPersistence.retireGenerations')(
  function* retireStructuredGenerations(
    transaction: CoreTransaction,
    unit: StructuredUnitColumns,
    retirement: StructuredRetirement,
    maxRows: number,
  ) {
    const progress = yield* retireWithin(transaction, unit, retirement, maxRows);
    const batch: StructuredRetirementBatch = {
      deletedRows: maxRows - progress.left,
      done: progress.done,
      retiring: progress.retiring,
    };
    return batch;
  },
);

/**
 * One bounded retirement batch of a staff corpus scope: deletes at most `maxRows` version ledger
 * rows (each with the entry and child rows of its epoch) of epochs that are neither serving nor
 * building. The staff routines never delete an abandoned or replaced epoch; readers filter on the
 * serving epoch, so this is storage work only. Returns the ledger rows deleted; fewer than
 * `maxRows` means nothing retirable is left.
 */
export const retireStaffEpochs = Effect.fn('CoreSearchStructuredPersistence.retireStaffEpochs')(
  function* retireStaffEpochs(transaction: CoreTransaction, scope: StructuredSqlScope, maxRows: number) {
    return yield* deletedBy(transaction, structuredRetireStaffEpochsStatement(scope, maxRows));
  },
);

const decodeScopeIdRows = structuredRowsDecoder(Schema.Struct({ scope_id: CoreSearchStructuredScopeIdSchema }));

/**
 * The staff corpus scopes of the tenant that still hold a dead epoch: the cleanup an interrupted
 * or never-woken retirement left pending, rediscovered from the ledger itself.
 */
export const staffRetirableScopes = Effect.fn('CoreSearchStructuredPersistence.staffRetirableScopes')(
  function* staffRetirableScopes(transaction: CoreTransaction, tenantId: string) {
    const rows = yield* executeStructured(transaction, structuredStaffRetirableScopesStatement(tenantId)).pipe(
      Effect.flatMap(decodeScopeIdRows),
    );
    return rows.map(({ scope_id: scopeId }) => scopeId);
  },
);

/* The staff corpus writer ------------------------------------------------------------------ */

const STAFF_OWNER_MODULE = 'core.search';
/** The staff write routine assigns the entry id of every epoch it writes; the rows carry none. */
const STAFF_ENTRY_ID = '';
const STAFF_ROUTINE_SCHEMA = 'core';
const TENANT_PARAMETER = { source: 'tenantId', type: 'uuid' } as const;
const BIGINT_PARAMETER = { source: 'input', type: 'bigint' } as const;
const TEXT_PARAMETER = { source: 'input', type: 'text' } as const;
const NULLABLE_BIGINT_PARAMETER = { nullable: true, source: 'input', type: 'bigint' } as const;
const NULLABLE_UUID_PARAMETER = { nullable: true, source: 'input', type: 'uuid' } as const;
/** A unit's serving epoch as the Core driver decodes the `bigint` column: `0n` until the first flip. */
const ServingEpochColumnSchema = Schema.BigInt.check(Schema.isGreaterThanOrEqualToBigInt(0n));
/**
 * The epoch state row of `core.search_structured_staff_change_epoch` in its wire representation
 * (the invoker decodes the row type): either no open building epoch (SQL null) or a positive one.
 */
const StaffEpochRowSchema = Schema.Union([
  Schema.Struct({ building_epoch: Schema.Null, serving_epoch: ServingEpochColumnSchema }),
  Schema.Struct({
    building_epoch: Schema.BigInt.check(Schema.isGreaterThanBigInt(0n)),
    serving_epoch: ServingEpochColumnSchema,
  }),
]);

const staffKeysRoutine = defineScopedRoutine({
  name: 'search_structured_staff_keys',
  ownerModuleKey: STAFF_OWNER_MODULE,
  parameters: [
    TENANT_PARAMETER,
    BIGINT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    { source: 'input', type: 'jsonb' },
  ] as const,
  resultSchema: Schema.Struct({ key_id: Schema.Number, key_ordinal: Schema.Number }),
  routineKey: 'core.search-structured.staff-keys',
  schema: STAFF_ROUTINE_SCHEMA,
});

/**
 * The locked preflight of one staff write (`core.search_structured_staff_prepare`): it verifies
 * the established scope, the writer, the unit and the expected profile, locks the unit against
 * epoch changes and the resource in the order of `core.search_structured_staff_write`, and judges
 * the logical write against every target epoch without changing anything. `takes_write` is true
 * when at least one target epoch would take it.
 */
const staffPrepareRoutine = defineScopedRoutine({
  name: 'search_structured_staff_prepare',
  ownerModuleKey: STAFF_OWNER_MODULE,
  parameters: [
    TENANT_PARAMETER,
    BIGINT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    NULLABLE_BIGINT_PARAMETER,
    TEXT_PARAMETER,
    BIGINT_PARAMETER,
    { nullable: true, source: 'input', type: 'text' },
    NULLABLE_UUID_PARAMETER,
  ] as const,
  resultSchema: Schema.Struct({ takes_write: Schema.Boolean }),
  routineKey: 'core.search-structured.staff-prepare',
  schema: STAFF_ROUTINE_SCHEMA,
});

const staffWriteRoutine = defineScopedRoutine({
  name: 'search_structured_staff_write',
  ownerModuleKey: STAFF_OWNER_MODULE,
  parameters: [
    TENANT_PARAMETER,
    BIGINT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    NULLABLE_BIGINT_PARAMETER,
    TEXT_PARAMETER,
    BIGINT_PARAMETER,
    NULLABLE_UUID_PARAMETER,
    { nullable: true, source: 'input', type: 'jsonb' },
  ] as const,
  resultSchema: Schema.Struct({ applied: Schema.Boolean }),
  routineKey: 'core.search-structured.staff-write',
  schema: STAFF_ROUTINE_SCHEMA,
});

const staffChangeEpochRoutine = defineScopedRoutine({
  name: 'search_structured_staff_change_epoch',
  ownerModuleKey: STAFF_OWNER_MODULE,
  parameters: [
    TENANT_PARAMETER,
    BIGINT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    NULLABLE_BIGINT_PARAMETER,
    NULLABLE_BIGINT_PARAMETER,
  ] as const,
  resultSchema: StaffEpochRowSchema,
  routineKey: 'core.search-structured.staff-change-epoch',
  schema: STAFF_ROUTINE_SCHEMA,
});

const TEXT_ARRAY_PARAMETER = { nullable: true, source: 'input', type: 'text[]' } as const;
const NULLABLE_TEXT_PARAMETER = { nullable: true, source: 'input', type: 'text' } as const;

/**
 * The alias keys of a unit's records (`core.search_structured_staff_alias`): written and moved under the admission
 * of every staff routine and the unit's registration; it answers whether the unit's aliases are complete.
 */
const staffAliasRoutine = defineScopedRoutine({
  name: 'search_structured_staff_alias',
  ownerModuleKey: STAFF_OWNER_MODULE,
  parameters: [
    TENANT_PARAMETER,
    BIGINT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_PARAMETER,
    TEXT_ARRAY_PARAMETER,
    TEXT_ARRAY_PARAMETER,
    NULLABLE_TEXT_PARAMETER,
    NULLABLE_TEXT_PARAMETER,
    { source: 'input', type: 'boolean' },
  ] as const,
  resultSchema: Schema.Struct({ search_structured_staff_alias: Schema.Boolean }),
  routineKey: 'core.search-structured.staff-alias',
  schema: STAFF_ROUTINE_SCHEMA,
});

/**
 * The SQLSTATE every staff routine raises for a unit Core has not provisioned (no unit row of the
 * writer in the scope): the typed refusal `CoreSearchStaffNotProvisioned`, never a retry.
 */
export const CORE_SEARCH_STAFF_NOT_PROVISIONED_SQLSTATE = 'P7S01';

/**
 * The staff corpus scope of a writer (`core.search_structured_staff_scope`): the scope of the
 * writer's provisioned units in the named corpus generation under the expected profile, resolved
 * by a definer routine with the admission of every staff routine, so a dedicated owner login reads
 * no Core table. No row: Core has not provisioned the writer's units in that generation and profile.
 */
const staffScopeRoutine = defineScopedRoutine({
  name: 'search_structured_staff_scope',
  ownerModuleKey: STAFF_OWNER_MODULE,
  parameters: [TENANT_PARAMETER, TEXT_PARAMETER, TEXT_PARAMETER, TEXT_PARAMETER] as const,
  resultSchema: Schema.Struct({ scope_id: Schema.BigInt.check(Schema.isGreaterThanBigInt(0n)) }),
  routineKey: 'core.search-structured.staff-scope',
  schema: STAFF_ROUTINE_SCHEMA,
});

const STAFF_REFUSED = 'Core Search staff corpus refused the write';
const STAFF_NOT_PROVISIONED = 'Core Search staff corpus has not provisioned this unit';
const STAFF_INVALID_WRITE = 'Core Search staff write is invalid';
const STAFF_OUTSIDE_LEGAL_ENTITY = 'Core Search staff entry is outside the established legal entity';
const STAFF_OUTSIDE_TRANSACTION = 'Core Search staff write names another tenant or legal entity than its transaction';
const ERROR_ON_EXCESS = { onExcessProperty: 'error' } as const;
const decodeStaffWrite = Schema.decodeUnknownResult(CoreSearchStaffEntryWriteSchema, ERROR_ON_EXCESS);
const decodeStaffEpochCommand = Schema.decodeUnknownResult(CoreSearchStaffEpochCommandSchema, ERROR_ON_EXCESS);
const decodeStaffAliasWrite = Schema.decodeUnknownResult(CoreSearchStaffAliasWriteSchema, ERROR_ON_EXCESS);
const decodeProjectionDocument = Schema.decodeUnknownResult(CoreSearchProjectionDocumentSchema, ERROR_ON_EXCESS);

/** The typed refusal of a write to `unit` (or of a writer without any unit) before Core provisioned it. */
const notProvisioned = (unit?: CoreSearchStaffUnit): CoreSearchStaffNotProvisioned =>
  unit === undefined
    ? new CoreSearchStaffNotProvisioned({ code: 'core_search_staff_not_provisioned', reason: STAFF_NOT_PROVISIONED })
    : new CoreSearchStaffNotProvisioned({
        code: 'core_search_staff_not_provisioned',
        reason: STAFF_NOT_PROVISIONED,
        unit,
      });

/**
 * A refusal of a staff routine for `unit`: `CoreSearchStaffNotProvisioned` when Core has not
 * provisioned the unit (`CORE_SEARCH_STAFF_NOT_PROVISIONED_SQLSTATE`); otherwise
 * `CoreSearchProjectionInvalid`: the writer is outside the established tenant or legal entity, the
 * write is malformed, contradicts its unit's company scope, is older than or conflicts with the
 * stored version, the epoch changed (the guard state) or the epoch space is exhausted. A failure the
 * Core driver decoder classifies as a transaction, connection or availability failure, or one
 * without a database state, is `CoreSearchProjectionUnavailable`.
 */
const staffRoutineFailure =
  (unit: CoreSearchStaffUnit) =>
  (failure: ScopedRoutineInvocationError): CoreSearchStaffWriteFailure =>
    Option.match(failure.postgresCode, {
      onNone: () => structuredUnavailable(failure.code),
      onSome: (code): CoreSearchStaffWriteFailure => {
        if (code === CORE_SEARCH_STAFF_NOT_PROVISIONED_SQLSTATE) {
          return notProvisioned(unit);
        }
        // The refusal names its SQLSTATE: it says which rule refused, never any data.
        return isDatabaseGuardRefusal({ code }) || Option.isNone(decodeDatabaseDriverFailure({ code }))
          ? structuredInvalid(`${STAFF_REFUSED} (SQLSTATE ${code})`)
          : structuredUnavailable(code);
      },
    });

/**
 * The epoch state `core.search_structured_staff_change_epoch` returned: the serving epoch (`0`
 * until the first flip) and the open building epoch, if any, as canonical decimal text.
 */
const staffEpochState = (row: typeof StaffEpochRowSchema.Type): CoreSearchStaffEpochState =>
  row.building_epoch === null
    ? { servingEpoch: row.serving_epoch.toString() }
    : { buildingEpoch: row.building_epoch.toString(), servingEpoch: row.serving_epoch.toString() };

/**
 * The expected serving epoch of an epoch command: a flip's compare-and-set operand, and for a first
 * build the epoch of a unit that never served, so the routine opens only while it serves and builds
 * nothing. A plain `begin` expects nothing.
 */
const expectedEpochOf = (command: CoreSearchStaffEpochCommand): string | null => {
  if (command.kind === 'flip') {
    return command.expectedEpoch;
  }
  return command.kind === 'begin-first' ? CORE_SEARCH_STAFF_NO_EPOCH : null;
};

/** The single row a staff routine answers with; anything else is an unavailable store. */
const singleRow = <Row>(rows: readonly Row[]): Result.Result<Row, CoreSearchProjectionUnavailableError> => {
  const [row] = rows;
  return rows.length === 1 && row !== undefined ? Result.succeed(row) : Result.fail(structuredUnavailable());
};

/**
 * What a staff writer runs on: the owner's own business transaction with its installed scope
 * (`ScopedTransactionExecutor`), so every staff write commits or rolls back with the owner's
 * facts. It only invokes the granted Core staff routines; it reads no Core table.
 */
export type CoreSearchStaffWriterExecutor = Pick<ScopedTransactionExecutor, 'invoke' | 'scope'>;

/**
 * The one trusted staff corpus deployment a writer addresses: one (tenant, staff corpus scope,
 * generation, profile, writer) and the registrations the writer was deployed with. Composition
 * binds it; no owner record or request names it.
 */
export interface CoreSearchStaffWriterDeployment {
  /** The neutral OntOS Search profile the scope is pinned to; the preflight verifies the pin. */
  readonly binding: CoreSearchStructuredBinding;
  /**
   * The registration fingerprint (`coreSearchStaffRegistrationFingerprint` under the binding's
   * profile) of every unit the writer is deployed for, by `coreSearchStaffUnitKey`: the mapping,
   * company scope and LIST authority its entries are built under. Every routine compares it with
   * the locked unit row before anything is read or written, so an entry built under another
   * registration never reaches a unit; a unit without one is `CoreSearchStaffNotProvisioned`.
   */
  readonly registrationFingerprints: ReadonlyMap<string, string>;
  /**
   * The units each deployed unit (by `coreSearchStaffUnitKey`) declares as related (`relations`), by unit key: an
   * upsert relates its entry only to entries of these units. Absent: no unit declares any.
   */
  readonly relations?: ReadonlyMap<string, ReadonlySet<string>>;
  /** The staff corpus scope (one generation) of the deployment. */
  readonly scopeId: typeof CoreSearchStructuredScopeIdSchema.Type;
  /** The one writer module key composition binds this writer to; no payload can name another. */
  readonly writerModuleKey: string;
}

export interface CoreSearchStaffWriterInput extends CoreSearchStaffWriterDeployment {
  readonly executor: CoreSearchStaffWriterExecutor;
}

type StaffUpsert = Extract<CoreSearchStaffEntryWrite, { readonly kind: 'upsert' }>;
type StaffUnit = CoreSearchStaffEntryWrite extends infer Write
  ? Write extends { readonly unit: infer Unit }
    ? Unit
    : never
  : never;
type ProjectionDocumentInput = {
  -readonly [
    Key in keyof typeof CoreSearchProjectionDocumentSchema.Encoded
  ]: (typeof CoreSearchProjectionDocumentSchema.Encoded)[Key];
};

/** The projection document an upsert is indexed as: its facts and title, nothing of the legacy envelope. */
const staffProjectionDocument = (write: StaffUpsert, tenantId: string) => {
  const document: ProjectionDocumentInput = {
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: write.version,
    ref: {
      moduleId: write.columns.unit.moduleId,
      resourceId: write.resourceId,
      resourceType: write.columns.unit.resourceType,
      tenantId,
    },
    searchableText: [],
    structured: write.structured,
    title: write.title,
  };
  if (write.sourceRevision !== undefined) {
    document.sourceRevision = write.sourceRevision;
  }
  return decodeProjectionDocument(document).pipe(Result.mapError(() => structuredInvalid(STAFF_INVALID_WRITE)));
};

/** One dictionary key as `core.search_structured_staff_keys` takes it. */
const staffKeyRequest = (kind: StructuredKeyKind, key: string) => {
  const reference = structuredKeyReference(kind, key);
  return {
    facet_key: reference.facetKey,
    kind,
    unit_key: reference.unitKey,
    value_key: reference.valueKey,
  };
};

/** The dictionary keys of an upsert as `core.search_structured_staff_keys` takes them, in key order. */
const staffKeyRequests = (structured: CoreSearchStructuredDocument) => {
  const units = distinctTexts(
    [structured.facets, ...structured.members.map(({ facets }) => facets)].flatMap((facets) =>
      facets.flatMap(({ facet, values }) =>
        values.flatMap((value) => (value.kind === 'number' ? [structuredFacetUnitKey(facet, value.unit)] : [])),
      ),
    ),
  );
  const terms = structuredDocumentValueKeys(structured);
  return {
    keys: [
      ...terms.map((key) => staffKeyRequest(STRUCTURED_KEY_KIND_TERM, key)),
      ...units.map((key) => staffKeyRequest(STRUCTURED_KEY_KIND_NUMBER, key)),
    ],
    terms,
    units,
  };
};

/** The unit a decoded write names. */
const writeUnit = (write: CoreSearchStaffEntryWrite): StaffUnit =>
  write.kind === 'upsert' ? write.columns.unit : write.unit;

/**
 * The company a write attributes its resource to (`p_legal_entity_id`; null: the tenant), sent to
 * the preparation and the write alike: the upsert's legal entity, or the stored owner a tombstone
 * names (absent: the tenant). The routines check it against the stored owner of every target before
 * any version.
 */
const writeAttribution = (write: CoreSearchStaffEntryWrite): string | undefined =>
  write.kind === 'upsert' ? write.columns.legalEntityId : write.legalEntityId;

/** The replay fingerprint of an upsert: the digest of the whole logical write without `rebuildEpoch`. */
const upsertFingerprint = (write: StaffUpsert): string => coreSearchStableDigest(Struct.omit(write, ['rebuildEpoch']));

/** The staff writer of one deployment on one owner transaction, with the lexicons of the environment. */
const staffWriter = (
  environment: CoreSearchStructuredEnvironment,
  input: CoreSearchStaffWriterInput,
): CoreSearchStaffWriterService => {
  const { binding, executor, registrationFingerprints, scopeId, writerModuleKey } = input;
  const { profile } = binding;
  /** Whether every related entry of `upsert` is of a unit its registration declares. */
  const relationsDeclared = (upsert: StaffUpsert, unit: StaffUnit): boolean => {
    const declared = input.relations?.get(coreSearchStaffUnitKey(unit));
    return (upsert.columns.related ?? []).every(
      (related) => declared?.has(coreSearchStaffUnitKey(related.unit)) === true,
    );
  };

  const invoke = <
    RowSchema extends Schema.ConstraintDecoder<object>,
    const Parameters extends readonly ScopedRoutineParameter[],
  >(
    unit: CoreSearchStaffUnit,
    routine: ScopedRoutineDefinition<RowSchema, Parameters>,
    values: ScopedRoutineInputValues<Parameters>,
  ) => executor.invoke(routine, values).pipe(Effect.mapError(staffRoutineFailure(unit)));

  /**
   * The caller's scope is exactly the transaction's (tenant and legal entity, an absent legal
   * entity on either side included), the unit names the bound writer and the writer is deployed
   * with a registration of the unit: all before any call. The registration fingerprint goes to
   * every routine, which compares it with the locked unit.
   */
  const admit = (
    unit: StaffUnit,
    scope: OperationalScope,
  ): Result.Result<
    { readonly registrationFingerprint: string; readonly unit: StaffUnit },
    CoreSearchProjectionInvalid | CoreSearchStaffNotProvisioned
  > => {
    if (scope.tenantId !== executor.scope.tenantId || scope.legalEntityId !== executor.scope.legalEntityId) {
      return Result.fail(structuredInvalid(STAFF_OUTSIDE_TRANSACTION));
    }
    if (unit.writerModuleKey !== writerModuleKey) {
      return Result.fail(structuredInvalid('Core Search staff unit belongs to another writer'));
    }
    const registrationFingerprint = registrationFingerprints.get(coreSearchStaffUnitKey(unit));
    return registrationFingerprint === undefined
      ? Result.fail(notProvisioned(unit))
      : Result.succeed({ registrationFingerprint, unit });
  };

  /**
   * The `p_entry` of an upsert the preflight admitted: the document validated against the
   * binding, the lexicon of the profile resolved once, the dictionary keys allocated, the document
   * built and split into its physical rows.
   */
  const upsertEntry = Effect.fn('CoreSearchStaffWriter.upsertEntry')(function* upsertEntry(
    write: StaffUpsert,
    fingerprint: string,
    registrationFingerprint: string,
  ) {
    const document = yield* Effect.fromResult(
      staffProjectionDocument(write, executor.scope.tenantId).pipe(
        Result.flatMap((decoded) =>
          validateCoreSearchStructuredDocument(decoded, binding).pipe(Result.map(() => decoded)),
        ),
      ),
    );
    const lexicon = Option.getOrUndefined(
      yield* Effect.fromResult(resolveStructuredLexicon(profile, environment.lexicon)),
    );
    const { unit } = write.columns;
    const requests = staffKeyRequests(write.structured);
    const allocated =
      requests.keys.length === 0
        ? []
        : yield* invoke(unit, staffKeysRoutine, [
            scopeId,
            unit.moduleId,
            unit.resourceType,
            unit.writerModuleKey,
            registrationFingerprint,
            requests.keys,
          ]);
    const idOf = new Map(allocated.map(({ key_id: keyId, key_ordinal: ordinal }) => [ordinal, keyId]));
    const ids = (keys: readonly string[], offset: number) =>
      new Map(
        keys.flatMap((key, index): [string, number][] => {
          const id = idOf.get(offset + index);
          return id === undefined ? [] : [[key, id]];
        }),
      );
    const termKeyIds = ids(requests.terms, 0);
    const numberKeyIds = ids(requests.units, requests.terms.length);
    const index = yield* Effect.fromResult(
      buildStructuredIndexDocument({ binding, document, keyIds: termKeyIds, lexicon }),
    );
    const rows = yield* Effect.fromResult(
      structuredDocumentRows({
        document: index,
        entryId: STAFF_ENTRY_ID,
        entryOrdinal: null,
        numberKeyIds,
        profile,
        structured: write.structured,
        termKeyIds,
      }),
    );
    return structuredStaffEntryJson({
      columns: write.columns,
      fingerprint,
      rows,
      scopeId,
      sourceRevision: write.sourceRevision,
      typoTerms: index.typoTerms,
    });
  });

  const write: CoreSearchStaffWriterService['write'] = Effect.fn('CoreSearchStaffWriter.write')(
    function* writeStaff(writeInput, scope) {
      const decoded = yield* Effect.fromResult(
        decodeStaffWrite(writeInput).pipe(Result.mapError(() => structuredInvalid(STAFF_INVALID_WRITE))),
      );
      const { registrationFingerprint, unit } = yield* Effect.fromResult(admit(writeUnit(decoded), scope));
      const upsert = decoded.kind === 'upsert' ? decoded : undefined;
      if (upsert !== undefined && !relationsDeclared(upsert, unit)) {
        return yield* structuredInvalid(
          'Core Search staff entry names a related unit its registration does not declare',
        );
      }
      const attribution = writeAttribution(decoded) ?? null;
      // Under a company scope a write names that company or no company; its unit's company scope
      // and the stored owner of every target are judged by the routine on the locked rows.
      if (scope.legalEntityId !== undefined && attribution !== null && attribution !== scope.legalEntityId) {
        return yield* structuredInvalid(STAFF_OUTSIDE_LEGAL_ENTITY);
      }
      const fingerprint = upsert === undefined ? null : upsertFingerprint(upsert);
      const rebuildEpoch = upsert?.rebuildEpoch ?? null;
      // The locked preflight judges the logical write before anything profile-dependent is built.
      const prepared = yield* invoke(unit, staffPrepareRoutine, [
        scopeId,
        unit.moduleId,
        unit.resourceType,
        unit.writerModuleKey,
        registrationFingerprint,
        binding.fingerprint,
        rebuildEpoch,
        decoded.resourceId,
        decoded.version,
        fingerprint,
        attribution,
      ]).pipe(Effect.flatMap((rows) => Effect.fromResult(singleRow(rows))));
      if (!prepared.takes_write) {
        const skipped: CoreSearchStaffWriteResult = { applied: false };
        return skipped;
      }
      const entry =
        upsert === undefined || fingerprint === null
          ? null
          : yield* upsertEntry(upsert, fingerprint, registrationFingerprint);
      const results = yield* invoke(unit, staffWriteRoutine, [
        scopeId,
        unit.moduleId,
        unit.resourceType,
        unit.writerModuleKey,
        registrationFingerprint,
        rebuildEpoch,
        decoded.resourceId,
        decoded.version,
        attribution,
        entry,
      ]);
      const result: CoreSearchStaffWriteResult = { applied: results.some(({ applied }) => applied) };
      return result;
    },
  );

  const changeEpoch: CoreSearchStaffWriterService['changeEpoch'] = Effect.fn('CoreSearchStaffWriter.changeEpoch')(
    function* changeStaffEpoch(commandInput, scope) {
      const command = yield* Effect.fromResult(
        decodeStaffEpochCommand(commandInput).pipe(
          Result.mapError(() => structuredInvalid('Core Search staff epoch command is invalid')),
        ),
      );
      const { registrationFingerprint, unit } = yield* Effect.fromResult(admit(command.unit, scope));
      // An epoch change affects every legal entity of the unit.
      if (scope.legalEntityId !== undefined) {
        return yield* structuredInvalid('Core Search staff epoch change requires a tenant-wide scope');
      }
      const rows = yield* invoke(unit, staffChangeEpochRoutine, [
        scopeId,
        unit.moduleId,
        unit.resourceType,
        unit.writerModuleKey,
        registrationFingerprint,
        command.kind === 'flip' ? 'flip' : 'begin',
        command.kind === 'flip' ? command.nextEpoch : null,
        expectedEpochOf(command),
      ]);
      return staffEpochState(yield* Effect.fromResult(singleRow(rows)));
    },
  );

  const alias: CoreSearchStaffWriterService['alias'] = Effect.fn('CoreSearchStaffWriter.alias')(
    function* writeStaffAlias(aliasInput, scope) {
      const decoded = yield* Effect.fromResult(
        decodeStaffAliasWrite(aliasInput).pipe(
          Result.mapError(() => structuredInvalid('Core Search staff alias write is invalid')),
        ),
      );
      const aliases = decoded.aliases ?? [];
      if (new Set(aliases.map(({ aliasKey }) => aliasKey)).size !== aliases.length) {
        return yield* structuredInvalid('Core Search staff alias write names an alias key twice');
      }
      const { registrationFingerprint, unit } = yield* Effect.fromResult(admit(decoded.unit, scope));
      const rows = yield* invoke(unit, staffAliasRoutine, [
        scopeId,
        unit.moduleId,
        unit.resourceType,
        unit.writerModuleKey,
        registrationFingerprint,
        aliases.length === 0 ? null : aliases.map(({ aliasKey }) => aliasKey),
        aliases.length === 0 ? null : aliases.map(({ recordKey }) => recordKey),
        decoded.moved?.from ?? null,
        decoded.moved?.to ?? null,
        decoded.complete ?? false,
      ]);
      const [row] = rows;
      return { complete: row?.search_structured_staff_alias === true };
    },
  );

  return { alias, changeEpoch, write };
};

/**
 * The live staff corpus writer of one trusted deployment (`CoreSearchStaffWriterService`) on the
 * owner's own business transaction. It addresses exactly the bound scope (one tenant, staff
 * corpus generation, profile and writer); it reads no Core table and never opens a transaction.
 * Every write and epoch command goes through the granted Core definer routines:
 *
 * - The write is decoded strictly first; a write outside its domain, of another writer, or under
 *   a scope whose tenant or legal entity differs from the transaction's is refused before any
 *   routine is called. Under a company scope an upsert must name the scope's legal entity or none.
 * - The routines judge the unit on its locked row: a unit Core has not provisioned is
 *   `CoreSearchStaffNotProvisioned`, an entry whose legal entity presence contradicts the unit's
 *   company scope (F-8) is `CoreSearchProjectionInvalid`.
 * - `core.search_structured_staff_prepare` then judges the logical write under the unit and
 *   resource locks (the replay fingerprint is the digest of the whole logical write without
 *   `rebuildEpoch`). A write no target epoch takes (a replay, a superseded backfill, a unit with
 *   no open epoch) answers `applied: false` and builds, allocates and resolves nothing.
 * - Only a taken upsert is validated against the binding, built with the lexicon of the profile,
 *   given its dictionary ids by `core.search_structured_staff_keys` (insert only), split into its
 *   physical rows (`structuredDocumentRows`, occurrences included) and stored by
 *   `core.search_structured_staff_write` with its visibility columns and typo terms (insert
 *   only). A tombstone stores no entry and removes the live one in the same commit as the owner's
 *   change.
 * - `begin` and `flip` go through `core.search_structured_staff_change_epoch` on the bound scope
 *   only (compare-and-set for `flip`); abandoned and replaced epochs are retired later by Core
 *   maintenance (`CoreSearchStaffEpochRetirement`), never in the owner's transaction.
 *
 * A refusal of a routine is `CoreSearchProjectionInvalid`; any other failure is
 * `CoreSearchProjectionUnavailable`.
 */
export const makeCoreSearchStaffWriter = Effect.fn('CoreSearchStaffWriter.make')(function* makeCoreSearchStaffWriter(
  input: CoreSearchStaffWriterInput,
) {
  const environment = yield* coreSearchStructuredEnvironment();
  return staffWriter(environment, input);
});

/** Decodes the scope id the definer routine returns. */
const decodeStaffScopeId = Schema.decodeUnknownEffect(CoreSearchStructuredScopeIdSchema);

/**
 * The staff corpus scope of the transaction's tenant for one writer: the binding and corpus
 * generation of `ontosSearchCorpusDeployment` and the scope Core provisioned the writer's units in
 * in that generation under that binding's profile, resolved by `core.search_structured_staff_scope`
 * in the owner's transaction (the owner's login reads no Core table). No such scope is
 * `CoreSearchStaffNotProvisioned`: Core provisions it when the contributing module is activated,
 * never here. Two scopes of one generation and profile are an unavailable store.
 */
const staffCorpusScope = Effect.fn('CoreSearchStaffWriters.corpusScope')(function* staffCorpusScope(
  transaction: CoreSearchStaffWriterTransaction,
  writerModuleKey: string,
) {
  const { binding, generationKey } = yield* ontosSearchCorpusDeployment(transaction.scope.tenantId).pipe(
    Effect.mapError(structuredPrivateUnavailable),
  );
  const scopes = yield* transaction
    .invoke(staffScopeRoutine, [writerModuleKey, generationKey, binding.fingerprint])
    .pipe(Effect.mapError(structuredPrivateUnavailable));
  const [scope] = scopes;
  if (scope === undefined) {
    return yield* notProvisioned();
  }
  if (scopes.length !== 1) {
    return yield* structuredUnavailable();
  }
  const scopeId = yield* decodeStaffScopeId(scope.scope_id.toString()).pipe(
    Effect.mapError(structuredPrivateUnavailable),
  );
  return { binding, scopeId };
});

/**
 * The deployment of one owner's staff writers: the writer module key composition binds and the
 * owner's own staff registrations (its manifest's `staffSearch`). Only the registrations of units
 * the bound writer writes are part of it.
 */
export interface CoreSearchStaffWritersDeployment {
  readonly registrations: readonly CoreSearchStaffUnitRegistration[];
  readonly writerModuleKey: string;
}

/**
 * The registration fingerprint of every unit of `writerModuleKey` under the profile
 * `profileFingerprint`, by `coreSearchStaffUnitKey`, as provisioning stores it on the unit.
 */
const deployedRegistrationFingerprints = (
  deployment: CoreSearchStaffWritersDeployment,
  profileFingerprint: string,
): ReadonlyMap<string, string> =>
  new Map(
    deployment.registrations.flatMap((registration): [string, string][] =>
      registration.unit.writerModuleKey === deployment.writerModuleKey
        ? [
            [
              coreSearchStaffUnitKey(registration.unit),
              coreSearchStaffRegistrationFingerprint(registration, profileFingerprint),
            ],
          ]
        : [],
    ),
  );

/** The units each unit of `writerModuleKey` declares as related, by `coreSearchStaffUnitKey`. */
const deployedRelations = (deployment: CoreSearchStaffWritersDeployment): ReadonlyMap<string, ReadonlySet<string>> =>
  new Map(
    deployment.registrations.flatMap((registration): [string, ReadonlySet<string>][] =>
      registration.unit.writerModuleKey === deployment.writerModuleKey
        ? [
            [
              coreSearchStaffUnitKey(registration.unit),
              new Set((registration.relations ?? []).map(coreSearchStaffUnitKey)),
            ],
          ]
        : [],
    ),
  );

/**
 * The staff writers of one owner (`CoreSearchStaffWritersService`), bound to the writer module key
 * and the registrations composition gives it and to the lexicons of the composition environment:
 * the writer of each business transaction addresses the staff corpus scope Core provisioned for
 * the writer in that transaction's tenant, under the registration fingerprints of its deployment.
 */
export const makeCoreSearchStaffWriters = Effect.fn('CoreSearchStaffWriters.make')(function* makeCoreSearchStaffWriters(
  deployment: CoreSearchStaffWritersDeployment,
) {
  const environment = yield* coreSearchStructuredEnvironment();
  const { writerModuleKey } = deployment;
  const writers: CoreSearchStaffWritersService = {
    forTransaction: (transaction) =>
      staffCorpusScope(transaction, writerModuleKey).pipe(
        Effect.map(({ binding, scopeId }) =>
          staffWriter(environment, {
            binding,
            executor: transaction,
            registrationFingerprints: deployedRegistrationFingerprints(deployment, binding.fingerprint),
            relations: deployedRelations(deployment),
            scopeId,
            writerModuleKey,
          }),
        ),
      ),
  };
  return writers;
});

/**
 * The live staff writers of one owner deployment (`CoreSearchStaffWriters`): composition provides
 * it once, bound to the owner's own writer module key and staff registrations; the database login
 * of the owner's business transaction is the identity the Core staff routines admit.
 */
export const CoreSearchStaffWritersLive = (deployment: CoreSearchStaffWritersDeployment) =>
  Layer.effect(CoreSearchStaffWriters, makeCoreSearchStaffWriters(deployment));
