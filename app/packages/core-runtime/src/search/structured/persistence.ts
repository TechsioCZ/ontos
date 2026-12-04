import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { Effect, Option, Result, Schema } from 'effect';

import { LegalEntityIdSchema } from '../../access/ids.ts';
import { searchIndexEntries, searchStructuredScopes } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import type { OperationalScope } from '../../operations/context.ts';
import type { MorphologyIdentity } from '../lexical/contracts.ts';
import { sameMorphologyIdentity } from '../lexical/prepare.ts';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  validateCoreSearchStructuredPin,
} from '../projection.ts';
import type {
  CoreSearchProjectionDocument,
  CoreSearchProjectionHit,
  CoreSearchProjectionUnavailableError,
  CoreSearchStructuredBinding,
} from '../projection.ts';
import { buildStructuredIndexDocument, structuredDocumentValueKeys } from './build.ts';
import { compileStructuredQuery, finalizeStructuredPrefilter } from './compile.ts';
import {
  CORE_SEARCH_WEIGHT_CLASSES,
  CoreSearchModuleIdSchema,
  CoreSearchResourceIdSchema,
  CoreSearchResourceTypeSchema,
  CoreSearchRevisionSchema,
  CoreSearchTenantIdSchema,
  coreSearchStructuredCursorAfter,
} from './contracts.ts';
import type {
  CoreSearchStructuredCodeMatch,
  CoreSearchStructuredCount,
  CoreSearchStructuredCountBucket,
  CoreSearchStructuredHit,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageBasis,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredProfile,
  CoreSearchStructuredRetireResult,
  CoreSearchStructuredSlotEvidence,
} from './contracts.ts';
import {
  STRUCTURED_KEY_SEPARATOR,
  STRUCTURED_MAX_PAGE_CODES,
  STRUCTURED_MAX_PAGE_MEMBERS,
  StructuredMorphologyLexicons,
  structuredFacetUnitKey,
  structuredValueKey,
} from './model.ts';
import type {
  CompiledStructuredQuery,
  LexemePosition,
  LexemeVector,
  MorphologyLexicon,
  ResolvedCountRequest,
  StructuredCompiledEdge,
  StructuredIndexDocument,
  StructuredRoleSpan,
  TypoCandidateSource,
} from './model.ts';
import {
  STRUCTURED_KEY_KIND_NUMBER,
  STRUCTURED_KEY_KIND_TERM,
  structuredKeyLookupStatement,
  structuredMemberLevelFacetsStatement,
  structuredTypoLookupStatement,
} from './sql/candidates.ts';
import type { StructuredKeyReference, StructuredSqlPlan, StructuredSqlScope } from './sql/candidates.ts';
import { structuredCountColumn } from './sql/counts.ts';
import { structuredHitMetric, structuredPageStatement, structuredTierPriorities } from './sql/order.ts';
import { structuredSelectorValueKeys } from './sql/paths.ts';
import {
  STRUCTURED_RETIRE_TABLES,
  structuredRetireIndexEntriesStatement,
  structuredRetireScopeStatement,
  structuredRetireTableStatement,
} from './sql/retire.ts';
import {
  structuredAllocateIdsStatement,
  structuredCodesInsertStatement,
  structuredDocumentRows,
  structuredEntriesInsertStatement,
  structuredEntryCountStatement,
  structuredEntryDeleteStatement,
  structuredKeysInsertStatement,
  structuredKeysMemberLevelStatement,
  structuredMembersInsertStatement,
  structuredRoleSpansOf,
  structuredScopeInsertStatement,
  structuredScopeStatement,
  structuredTypoFrequencyStatement,
  structuredTypoTermsStatement,
  structuredTypoTermsUpsertStatement,
  structuredUnitPredicate,
} from './sql/write.ts';
import type { StructuredDocumentRows, StructuredUnitColumns } from './sql/write.ts';
import { evaluateTsQuery } from './tsquery.ts';
import { countTypoTerms, typoIndexKeys } from './typo.ts';

/*
 * The structured index inside the Core Search store transactions.
 *
 * Every function here runs inside a transaction its caller owns: the composition fence, the tenant
 * scope and, for a write, the unit advisory lock are already in place. Writes are the hooks of the
 * generation and change transactions (scope row at begin, structured rows per staged page, the
 * replaced rows of an applied change, the count and profile check before activation and
 * checkpoint). The read is one page statement inside the caller's REPEATABLE READ snapshot, and
 * retirement is one bounded batch.
 *
 * A generation is pinned to what it was begun under: the profile fingerprint on its scope row (no
 * scope row for an unstructured generation) and the owner's lexical scope of the slice. Every
 * write compares both pins with what the unit resolves to now: the profile pin in both directions,
 * so a registration that gained, changed or lost its structured declaration needs a new
 * generation, and the slice pin, so a unit rebound to another storefront or legal entity does too.
 *
 * A database or decoding failure can retain bound customer text, so only the kind of a failure is
 * kept. No query text reaches an error.
 */

const TERMS = 'terms';
const RANGE = 'range';
const METRIC_RANGE = 'metric-range';
const RELEVANCE = 'relevance';
const SYNONYM = 'synonym';
const OBJECTS = 'objects';
const INVALID_CODE = 'core_search_projection_invalid';
const CONTINUATION_REASON = 'Core Search continuation belongs to a changed projection generation or request';
const SCOPE_MISMATCH =
  'Core Search structured index does not hold this generation under its profile; rebuild the slice';
const PAGE_BUDGET = 'Core Search structured page exceeds its member or code budget; split the page';
const SLICE_MISMATCH = 'Core Search structured slice differs from the one pinned to this generation; rebuild the slice';
const UNSCORED_WEIGHT: LexemePosition['weight'] = 'D';

const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: INVALID_CODE, reason });
const unavailable = (kind?: string): CoreSearchProjectionUnavailableError =>
  kind === undefined
    ? new CoreSearchProjectionUnavailable({
        code: 'core_search_projection_unavailable',
        reason: 'Core Search projection is temporarily unavailable',
      })
    : new CoreSearchProjectionUnavailable({
        cause: { kind },
        code: 'core_search_projection_unavailable',
        reason: 'Core Search projection is temporarily unavailable',
      });
const privateUnavailable = (failure: { readonly _tag: string }): CoreSearchProjectionUnavailableError =>
  unavailable(failure._tag);

const execute = (transaction: CoreTransaction, statement: SQL) =>
  transaction.execute(statement, OBJECTS).pipe(Effect.mapError(privateUnavailable));

const rowsDecoder = <Row>(schema: Schema.Decoder<Row>) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(schema));
  return (rows: typeof Schema.Unknown.Type) => decode(rows).pipe(Effect.mapError(privateUnavailable));
};

const decodeScopeRows = rowsDecoder(Schema.Struct({ profile_fingerprint: Schema.String, scope_id: Schema.String }));
const decodeEntryCountRows = rowsDecoder(Schema.Struct({ entries: Schema.Number }));
const decodeFirstIdRows = rowsDecoder(Schema.Struct({ first_id: Schema.Number }));
const decodeKeyRows = rowsDecoder(
  Schema.Struct({
    facet_key: Schema.String,
    key_id: Schema.Number,
    unit_key: Schema.String,
    value_key: Schema.String,
  }),
);
const decodeTypoTermRows = rowsDecoder(Schema.Struct({ term: Schema.String, term_id: Schema.Number }));
const decodeRemovedEntryRows = rowsDecoder(Schema.Struct({ typo_term_ids: Schema.Array(Schema.Number) }));
const decodeDeletedRows = rowsDecoder(Schema.Struct({ deleted: Schema.Number }));
const decodeGenerationRows = rowsDecoder(Schema.Struct({ generation_key: Schema.String }));
const decodeTypoLookupRows = rowsDecoder(Schema.Struct({ doc_frequency: Schema.Number, term: Schema.String }));
const decodeFacetRows = rowsDecoder(Schema.Struct({ facet_key: Schema.String }));

/** The allocated scope of one generation of one projection unit, with the profile pinned to it. */
export interface StructuredScope extends StructuredSqlScope {
  readonly profileFingerprint: string;
}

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

/** What a store over one database is built with besides the registrations. */
export interface CoreSearchStructuredEnvironment {
  /**
   * The lexicon of an analyzer identity, a pure lookup. Without it a profile with a morphology
   * analyzer is neither built nor read.
   */
  readonly lexicon?: ((identity: MorphologyIdentity) => MorphologyLexicon | undefined) | undefined;
}

/**
 * The lexicons are taken once, from the context the layer is built in, never from the
 * fiber of a later request or worker.
 */
export const coreSearchStructuredEnvironment = Effect.fn('CoreSearchStructuredPersistence.environment')(
  function* structuredEnvironment() {
    const lexicons = Option.getOrUndefined(yield* Effect.serviceOption(StructuredMorphologyLexicons));
    const environment: CoreSearchStructuredEnvironment = {
      lexicon: lexicons === undefined ? undefined : (identity) => lexicons.resolve(identity),
    };
    return environment;
  },
);

/**
 * A generation is pinned to the slice it began under. `pinned` is that pin (`undefined` when the
 * generation has none) and `current` the pin the writer's deployment resolves now. A difference
 * means the unit was rebound and needs a new generation: nothing of another storefront or legal
 * entity is written into, attested for or activated from this one.
 */
export const validateStructuredSlicePin = (
  pinned: string | undefined,
  current: string,
): Result.Result<true, CoreSearchProjectionInvalid> =>
  pinned === current ? Result.succeed(true) : Result.fail(invalid(SLICE_MISMATCH));

/**
 * The lexicon of the profile's analyzer: none for a profile without one. Without a lookup, or
 * without a lexicon of exactly this identity, the result is `CoreSearchProjectionUnavailable`:
 * neither a build nor a read degrades to working without morphology.
 */
export const resolveStructuredLexicon = (
  profile: CoreSearchStructuredProfile,
  lexiconOf: CoreSearchStructuredEnvironment['lexicon'],
): Result.Result<Option.Option<MorphologyLexicon>, CoreSearchProjectionUnavailableError> => {
  if (profile.analyzer.kind === 'none') {
    return Result.succeed(Option.none());
  }
  const { identity } = profile.analyzer;
  const lexicon = lexiconOf?.(identity);
  return lexicon !== undefined && sameMorphologyIdentity(lexicon.identity, identity)
    ? Result.succeed(Option.some(lexicon))
    : Result.fail(unavailable());
};

/** The scope row of (unit, generation); none when the generation has no structured index. */
export const readStructuredScope = Effect.fn('CoreSearchStructuredPersistence.readScope')(function* readStructuredScope(
  transaction: CoreTransaction,
  unit: StructuredUnitColumns,
  generationKey: string,
) {
  const rows = yield* execute(transaction, structuredScopeStatement(unit, generationKey)).pipe(
    Effect.flatMap(decodeScopeRows),
  );
  return Option.fromNullishOr(rows[0]).pipe(
    Option.map((row): StructuredScope => ({
      profileFingerprint: row.profile_fingerprint,
      scopeId: row.scope_id,
      tenantId: unit.tenantId,
    })),
  );
});

/**
 * The scope of the generation, checked against what the unit resolves to now in both directions:
 * a structured unit needs a scope pinned to its profile, and an unstructured one must not find a
 * scope. Any difference is `CoreSearchProjectionInvalid`: the slice needs a new generation. None
 * is an unstructured generation of an unstructured unit.
 */
export const readPinnedStructuredScope = Effect.fn('CoreSearchStructuredPersistence.readPinnedScope')(
  function* readPinnedStructuredScope(
    transaction: CoreTransaction,
    unit: StructuredUnitColumns,
    generationKey: string,
    binding: CoreSearchStructuredBinding | undefined,
  ) {
    const scope = yield* readStructuredScope(transaction, unit, generationKey);
    yield* Effect.fromResult(
      validateCoreSearchStructuredPin(Option.getOrUndefined(scope)?.profileFingerprint, binding),
    );
    return scope;
  },
);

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
      yield* execute(transaction, structuredScopeInsertStatement(unit, generationKey, binding.profile));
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
    const rows = yield* execute(transaction, structuredEntryCountStatement(scope)).pipe(
      Effect.flatMap(decodeEntryCountRows),
    );
    if (rows[0]?.entries !== documentCount) {
      return yield* invalid(SCOPE_MISMATCH);
    }
    return yield* Effect.void;
  },
);

type KeyKind = typeof STRUCTURED_KEY_KIND_NUMBER | typeof STRUCTURED_KEY_KIND_TERM;

const distinct = (values: readonly string[]): readonly string[] => [...new Set(values)];

/** A dictionary key split at its separator: the facet, and the value (term) or the unit (number). */
const keyReference = (kind: KeyKind, key: string): StructuredKeyReference => {
  const at = key.indexOf(STRUCTURED_KEY_SEPARATOR);
  const facetKey = at === -1 ? key : key.slice(0, at);
  const rest = at === -1 ? '' : key.slice(at + STRUCTURED_KEY_SEPARATOR.length);
  return kind === STRUCTURED_KEY_KIND_TERM
    ? { facetKey, unitKey: '', valueKey: rest }
    : { facetKey, unitKey: rest, valueKey: '' };
};

/** Ids of the named dictionary keys the scope has allocated; a key without an id is absent. */
const lookupKeys = Effect.fn('CoreSearchStructuredPersistence.lookupKeys')(function* lookupKeys(
  transaction: CoreTransaction,
  scope: StructuredSqlScope,
  kind: KeyKind,
  keys: readonly string[],
) {
  if (keys.length === 0) {
    return new Map<string, number>();
  }
  const rows = yield* execute(
    transaction,
    structuredKeyLookupStatement(
      scope,
      kind,
      keys.map((key) => keyReference(kind, key)),
    ),
  ).pipe(Effect.flatMap(decodeKeyRows));
  return new Map(
    rows.map((row) => [
      kind === STRUCTURED_KEY_KIND_TERM
        ? structuredValueKey(row.facet_key, row.value_key)
        : structuredFacetUnitKey(row.facet_key, row.unit_key),
      row.key_id,
    ]),
  );
});

/** Takes `count` consecutive ids from the scope counter; the caller holds the unit lock. */
const allocateIds = Effect.fn('CoreSearchStructuredPersistence.allocateIds')(function* allocateIds(
  transaction: CoreTransaction,
  scope: StructuredSqlScope,
  count: number,
) {
  const rows = yield* execute(transaction, structuredAllocateIdsStatement(scope, count)).pipe(
    Effect.flatMap(decodeFirstIdRows),
  );
  return rows[0]?.first_id ?? (yield* unavailable());
});

/** Ids of the dictionary keys, allocating a row for every key the scope does not hold yet. */
const resolveKeys = Effect.fn('CoreSearchStructuredPersistence.resolveKeys')(function* resolveKeys(
  transaction: CoreTransaction,
  scope: StructuredSqlScope,
  kind: KeyKind,
  keys: readonly string[],
) {
  const ids = yield* lookupKeys(transaction, scope, kind, keys);
  const missing = keys.filter((key) => !ids.has(key));
  if (missing.length === 0) {
    return ids;
  }
  const first = yield* allocateIds(transaction, scope, missing.length);
  const rows = missing.map((key, index) => ({
    ...keyReference(kind, key),
    keyId: first + index,
    kind,
    memberLevel: false,
  }));
  yield* execute(transaction, structuredKeysInsertStatement(scope, rows));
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
  const held = yield* execute(transaction, structuredTypoTermsStatement(scope, terms)).pipe(
    Effect.flatMap(decodeTypoTermRows),
  );
  const known = new Map(held.map((row) => [row.term, row.term_id]));
  const missing = terms.filter((term) => !known.has(term));
  const first = missing.length === 0 ? 0 : yield* allocateIds(transaction, scope, missing.length);
  const fresh = new Map(missing.map((term, index) => [term, first + index]));
  const upserted = yield* execute(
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

const indexedDocuments = (
  write: StructuredWrite,
  entries: readonly StructuredEntry[],
  keyIds: ReadonlyMap<string, number>,
): Result.Result<readonly StructuredIndexDocument[], CoreSearchProjectionInvalid> => {
  const built: StructuredIndexDocument[] = [];
  for (const { document } of entries) {
    const index = buildStructuredIndexDocument({
      binding: write.binding,
      document,
      keyIds,
      lexicon: write.lexicon,
    });
    if (Result.isFailure(index)) {
      return Result.fail(index.failure);
    }
    built.push(index.success);
  }
  return Result.succeed(built);
};

interface AllocatedIds {
  readonly numberKeyIds: ReadonlyMap<string, number>;
  readonly termKeyIds: ReadonlyMap<string, number>;
  readonly typoTermIds: ReadonlyMap<string, number>;
}

const documentRows = (
  write: StructuredWrite,
  entries: readonly StructuredEntry[],
  documents: readonly StructuredIndexDocument[],
  ids: AllocatedIds,
): Result.Result<readonly StructuredDocumentRows[], CoreSearchProjectionInvalid> => {
  const roles = write.binding.profile.roles.map(({ key }): string => key);
  const rows: StructuredDocumentRows[] = [];
  for (const [index, document] of documents.entries()) {
    const entryId = entries[index]?.entryId;
    const built =
      entryId === undefined
        ? Result.fail(invalid(SCOPE_MISMATCH))
        : structuredDocumentRows({ ...ids, document, entryId, roles, scopeId: write.scope.scopeId });
    if (Result.isFailure(built)) {
      return Result.fail(built.failure);
    }
    rows.push(built.success);
  }
  return Result.succeed(rows);
};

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
    ? Result.fail(invalid(PAGE_BUDGET))
    : Result.succeed(true);

/**
 * Stage hook, and the insert half of the apply hook: builds the index documents with the real
 * builder, allocates the dictionary key ids and typo term ids they need from the scope counter
 * and inserts their entries, members and codes in one statement per table. The index rows of the
 * documents already exist and name this scope. A page over the member or code budget is invalid
 * before anything of it is built or written (`validateStructuredPageBudget`).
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
  const valueKeys = distinct(
    entries.flatMap(({ document }) =>
      document.structured === undefined ? [] : structuredDocumentValueKeys(document.structured),
    ),
  );
  const termKeyIds = yield* resolveKeys(transaction, scope, STRUCTURED_KEY_KIND_TERM, valueKeys);
  const documents = yield* Effect.fromResult(indexedDocuments(write, entries, termKeyIds));
  const members = documents.flatMap((document) => document.members);
  const ownKeyIds = distinct(members.flatMap(({ ownValueKeys }) => ownValueKeys)).flatMap((key) => {
    const id = termKeyIds.get(key);
    return id === undefined ? [] : [id];
  });
  if (ownKeyIds.length > 0) {
    yield* execute(transaction, structuredKeysMemberLevelStatement(scope, ownKeyIds));
  }
  // Both draw ids from the scope counter, one after the other.
  const { numberKeyIds, typoTermIds } = yield* Effect.all(
    {
      numberKeyIds: resolveKeys(
        transaction,
        scope,
        STRUCTURED_KEY_KIND_NUMBER,
        distinct(members.flatMap(({ numbers }) => numbers.map(({ facetUnit }) => facetUnit))),
      ),
      typoTermIds: upsertTypoTerms(transaction, scope, documents),
    },
    { concurrency: 1 },
  );
  const rows = yield* Effect.fromResult(
    documentRows(write, entries, documents, { numberKeyIds, termKeyIds, typoTermIds }),
  );
  yield* execute(
    transaction,
    structuredEntriesInsertStatement(
      scope,
      rows.map(({ entry }) => entry),
    ),
  );
  yield* execute(
    transaction,
    structuredMembersInsertStatement(
      scope,
      rows.flatMap((row) => row.members),
    ),
  );
  const codes = rows.flatMap((row) => row.codes);
  if (codes.length > 0) {
    yield* execute(transaction, structuredCodesInsertStatement(scope, codes));
  }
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
    const removed = yield* execute(transaction, structuredEntryDeleteStatement(scope, entryId)).pipe(
      Effect.flatMap(decodeRemovedEntryRows),
    );
    const carried = removed.flatMap((row) => row.typo_term_ids);
    if (carried.length > 0) {
      yield* execute(transaction, structuredTypoFrequencyStatement(scope, { added: [], removed: carried }));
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
  execute(transaction, statement).pipe(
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
  execute(transaction, statement).pipe(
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

const WeightSchema = Schema.Literals(CORE_SEARCH_WEIGHT_CLASSES);
const LexemeRowSchema = Schema.Tuple([Schema.String, Schema.Array(Schema.Number), Schema.Array(WeightSchema)]);
const EvidenceRowSchema = Schema.Struct({
  document: Schema.Array(LexemeRowSchema),
  documentSpans: Schema.Array(Schema.Number),
  leafBits: Schema.Array(Schema.Boolean),
  member: Schema.Array(LexemeRowSchema),
  memberSpans: Schema.Array(Schema.Number),
});
/** The columns of a hit's index row; a structured document never carries a legal entity. */
const DocumentRowSchema = Schema.Struct({
  bodyText: Schema.String,
  facetsJson: Schema.Unknown,
  legalEntityId: Schema.OptionFromNullOr(LegalEntityIdSchema),
  projectionVersion: CoreSearchRevisionSchema,
  sourceModuleKey: CoreSearchModuleIdSchema,
  sourceResourceId: CoreSearchResourceIdSchema,
  sourceResourceType: CoreSearchResourceTypeSchema,
  tenantId: CoreSearchTenantIdSchema,
  title: Schema.String,
  writerModuleKey: CoreSearchModuleIdSchema,
});
const HitRowSchema = Schema.Struct({
  codes: Schema.OptionFromNullOr(
    Schema.Array(
      Schema.Tuple([
        Schema.String,
        Schema.OptionFromNullOr(Schema.String),
        Schema.Literals(['current', 'historical']),
        Schema.String,
      ]),
    ),
  ),
  document: DocumentRowSchema,
  evidence: Schema.OptionFromNullOr(EvidenceRowSchema),
  k1: Schema.Number,
  k2: Schema.Number,
  k3: Schema.String,
  k4: Schema.String,
  k5: Schema.String,
  matchedMembers: Schema.Array(Schema.String),
  metric: Schema.OptionFromNullOr(Schema.String),
  textLevel: Schema.OptionFromNullOr(Schema.Number),
  tierPosition: Schema.OptionFromNullOr(Schema.Number),
});
const PageRowSchema = Schema.Struct({
  hits: Schema.Array(HitRowSchema),
  total: Schema.OptionFromNullOr(Schema.Number),
});
const CountColumnsSchema = Schema.Record(Schema.String, Schema.Unknown);
const TermsCountRowSchema = Schema.Array(Schema.Tuple([Schema.String, Schema.Number]));
const RangeCountRowSchema = Schema.Struct({
  buckets: Schema.OptionFromNullOr(Schema.Array(Schema.Number)),
  max: Schema.OptionFromNullOr(Schema.String),
  min: Schema.OptionFromNullOr(Schema.String),
});

type HitRow = typeof HitRowSchema.Type;
type EvidenceRow = typeof EvidenceRowSchema.Type;
type LexemeRow = typeof LexemeRowSchema.Type;
type RangeCountRow = typeof RangeCountRowSchema.Type;
/** The columns of a hit's index row the Core Search store decodes its document from. */
export type StructuredHitDocumentRow = typeof DocumentRowSchema.Type;

const decodePageRow = Schema.decodeUnknownEffect(PageRowSchema);
const decodeCountColumns = Schema.decodeUnknownEffect(CountColumnsSchema);
const decodeTermsCount = Schema.decodeUnknownEffect(TermsCountRowSchema);
const decodeRangeCount = Schema.decodeUnknownEffect(RangeCountRowSchema);

type MutableDocumentHit = { -readonly [Key in keyof CoreSearchProjectionHit]: CoreSearchProjectionHit[Key] };
type MutableHit = { -readonly [Key in keyof CoreSearchStructuredHit]: CoreSearchStructuredHit[Key] };
type MutablePage = { -readonly [Key in keyof CoreSearchStructuredPage]: CoreSearchStructuredPage[Key] };
type MutableBucket = { -readonly [Key in keyof CoreSearchStructuredCountBucket]: CoreSearchStructuredCountBucket[Key] };
type RangeCount = Extract<CoreSearchStructuredCount, { readonly kind: 'range' }>;
type MetricCount = Extract<CoreSearchStructuredCount, { readonly kind: 'metric-range' }>;
type MutableRangeCount = { -readonly [Key in keyof RangeCount]: RangeCount[Key] };
type MutableMetricCount = { -readonly [Key in keyof MetricCount]: MetricCount[Key] };

/** The hit of a stored document: the same public parts the index builder puts on its hit. */
const hitDocument = (document: CoreSearchProjectionDocument): CoreSearchProjectionHit => {
  const hit: MutableDocumentHit = {
    archived: document.archived,
    facets: document.facets,
    metadata: document.metadata,
    ref: document.ref,
    title: document.title,
  };
  if (document.aliases === undefined && document.matchedRef !== undefined) {
    hit.matchedRef = document.matchedRef;
  }
  if (document.aliases === undefined && document.matchedSubjectRef !== undefined) {
    hit.matchedSubjectRef = document.matchedSubjectRef;
  }
  if (document.selectedLegalEntityId !== undefined) {
    hit.selectedLegalEntityId = document.selectedLegalEntityId;
  }
  if (document.sourceRevision !== undefined) {
    hit.sourceRevision = document.sourceRevision;
  }
  if (document.subjectRef !== undefined) {
    hit.subjectRef = document.subjectRef;
  }
  if (document.temporalFacets !== undefined) {
    hit.temporalFacets = document.temporalFacets;
  }
  return hit;
};

const vectorOf = (rows: readonly LexemeRow[]): LexemeVector =>
  new Map(
    rows.map(([lexeme, positions, weights]) => [
      lexeme,
      positions.map((position, index): LexemePosition => ({ position, weight: weights[index] ?? UNSCORED_WEIGHT })),
    ]),
  );

/** The vector restricted to the positions of one role. */
const withinSpan = (vector: LexemeVector, span: StructuredRoleSpan): LexemeVector => {
  const restricted = new Map<string, readonly LexemePosition[]>();
  for (const [lexeme, positions] of vector) {
    const kept = positions.filter(({ position }) => position >= span.from && position <= span.to);
    if (kept.length > 0) {
      restricted.set(lexeme, kept);
    }
  }
  return restricted;
};

/** The evidence path of a hit as the reference evaluator sees it. */
interface EvidencePath {
  readonly document: LexemeVector;
  readonly documentSpans: readonly StructuredRoleSpan[];
  readonly leafBits: readonly boolean[];
  readonly member: LexemeVector;
  readonly memberSpans: readonly StructuredRoleSpan[];
}

const evidencePath = (row: EvidenceRow, roles: readonly string[]): EvidencePath | undefined => {
  const documentSpans = structuredRoleSpansOf(row.documentSpans, roles);
  const memberSpans = structuredRoleSpansOf(row.memberSpans, roles);
  return documentSpans === undefined || memberSpans === undefined
    ? undefined
    : {
        document: vectorOf(row.document),
        documentSpans,
        leafBits: row.leafBits,
        member: vectorOf(row.member),
        memberSpans,
      };
};

const edgeLeafHolds = (edge: StructuredCompiledEdge, level: number, path: EvidencePath): boolean => {
  const leaf = edge.leaves[level] ?? null;
  return leaf !== null && path.leafBits[leaf] === true;
};

/** What one read of slot evidence is taken from: the compiled request, the profile roles and the path. */
interface EvidenceRead {
  readonly compiled: CompiledStructuredQuery;
  readonly path: EvidencePath;
  /** Keys of `profile.roles`, in profile order. */
  readonly roles: readonly string[];
}

const edgeEvidence = (
  { compiled, path, roles }: EvidenceRead,
  edge: StructuredCompiledEdge,
): CoreSearchStructuredSlotEvidence | undefined => {
  const level = compiled.tierFormulas.findIndex((_, index) => edgeLeafHolds(edge, index, path));
  const leafIndex = edge.leaves[level] ?? null;
  const leaf = leafIndex === null ? undefined : compiled.leaves[leafIndex];
  const mechanism = compiled.tierFormulas[level]?.mechanism;
  if (leaf === undefined || mechanism === undefined) {
    return undefined;
  }
  const satisfied = new Set<string>([
    ...path.documentSpans.flatMap((span) =>
      evaluateTsQuery(leaf, withinSpan(path.document, span)) ? [span.role] : [],
    ),
    ...path.memberSpans.flatMap((span) => (evaluateTsQuery(leaf, withinSpan(path.member, span)) ? [span.role] : [])),
  ]);
  const matched = roles.filter((role) => satisfied.has(role));
  return edge.synonym === undefined
    ? { mechanism, roles: matched }
    : { mechanism: SYNONYM, roles: matched, synonym: edge.synonym };
};

/**
 * Slot evidence by the rule of `CompiledStructuredQuery.edges`, on the evidence path the page
 * statement returned: from slot 0, the first edge that starts at the current slot, holds at the
 * hit's best lexical level and from whose end the remaining slots can still be covered.
 */
const slotEvidence = (read: EvidenceRead, level: number): readonly CoreSearchStructuredSlotEvidence[] | undefined => {
  const { compiled, path } = read;
  const slotCount = compiled.scoreQueries.length;
  const usable = compiled.edges.filter((edge) => edge.end > edge.start && edgeLeafHolds(edge, level, path));
  const coverable = new Set<number>();
  const reaches = (slot: number): boolean => slot >= slotCount || coverable.has(slot);
  let from = slotCount;
  while (from > 0) {
    from -= 1;
    const start = from;
    if (usable.some((edge) => edge.start === start && reaches(edge.end))) {
      coverable.add(start);
    }
  }
  const evidence: CoreSearchStructuredSlotEvidence[] = [];
  let slot = 0;
  while (slot < slotCount) {
    const current = slot;
    const edge = usable.find((candidate) => candidate.start === current && reaches(candidate.end));
    const found = edge === undefined ? undefined : edgeEvidence(read, edge);
    if (edge === undefined || found === undefined) {
      return undefined;
    }
    evidence.push(...Array.from({ length: Math.min(edge.end, slotCount) - current }, () => found));
    slot = edge.end;
  }
  return evidence;
};

/** What every hit of one page is assembled with. */
interface HitContext {
  readonly compiled: CompiledStructuredQuery;
  /** Keys of `profile.roles`, in profile order. */
  readonly roles: readonly string[];
}

const slotsOf = (
  { compiled, roles }: HitContext,
  row: HitRow,
): readonly CoreSearchStructuredSlotEvidence[] | undefined => {
  const path = Option.getOrUndefined(row.evidence.pipe(Option.map((evidence) => evidencePath(evidence, roles))));
  const level = Option.getOrUndefined(row.textLevel);
  return path === undefined || level === undefined ? undefined : slotEvidence({ compiled, path, roles }, level);
};

const codeMatchesOf = (row: HitRow): readonly CoreSearchStructuredCodeMatch[] =>
  Option.getOrElse(row.codes, () => []).map(([kind, member, state, target]) =>
    Option.match(member, {
      onNone: (): CoreSearchStructuredCodeMatch => ({ kind, state, target }),
      onSome: (key): CoreSearchStructuredCodeMatch => ({ kind, member: key, state, target }),
    }),
  );

const structuredHit = (
  context: HitContext,
  row: HitRow,
  document: CoreSearchProjectionDocument,
): CoreSearchStructuredHit => {
  const { compiled } = context;
  const hit: MutableHit = {
    codeMatches: codeMatchesOf(row),
    document: hitDocument(document),
    key: { k1: row.k1, k2: row.k2, k3: row.k3, k4: row.k4, k5: row.k5 },
    matchedMembers: row.matchedMembers,
    protected: compiled.order.kind === RELEVANCE && row.k1 === 0,
  };
  const use = structuredHitMetric(compiled);
  if (use !== undefined) {
    hit.metric = Option.match(row.metric, {
      onNone: () => ({ key: use.metric }),
      onSome: (value) => ({ key: use.metric, value }),
    });
  }
  const slots = slotsOf(context, row);
  if (slots !== undefined) {
    hit.slots = slots;
  }
  const tier = Option.getOrUndefined(
    Option.flatMapNullishOr(row.tierPosition, (position) => structuredTierPriorities(compiled)[position]),
  );
  if (tier !== undefined) {
    hit.tier = tier;
  }
  return hit;
};

/** Bucket i covers [b(i-1), b(i)); the first is unbounded below and the last unbounded above. */
const bucketsOf = (
  boundaries: readonly string[],
  counts: readonly number[],
): readonly CoreSearchStructuredCountBucket[] =>
  counts.map((count, index) => {
    const bucket: MutableBucket = { count };
    const from = boundaries[index - 1];
    const to = boundaries[index];
    if (from !== undefined) {
      bucket.from = from;
    }
    if (to !== undefined) {
      bucket.to = to;
    }
    return bucket;
  });

/** The extremes and buckets a range row carries, added to the count of its request. */
const withRangeRow = <Count extends MutableMetricCount | MutableRangeCount>(
  count: Count,
  row: RangeCountRow,
  boundaries: readonly string[] | undefined,
): Count => {
  const max = Option.getOrUndefined(row.max);
  const min = Option.getOrUndefined(row.min);
  const buckets = Option.getOrUndefined(row.buckets);
  if (max !== undefined) {
    count.max = max;
  }
  if (min !== undefined) {
    count.min = min;
  }
  if (boundaries !== undefined && buckets !== undefined) {
    count.buckets = bucketsOf(boundaries, buckets);
  }
  return count;
};

const countOf = Effect.fn('CoreSearchStructuredPersistence.countOf')(function* countOf(
  request: ResolvedCountRequest,
  column: typeof Schema.Unknown.Type,
) {
  if (request.kind === TERMS) {
    const pairs = yield* decodeTermsCount(column).pipe(Effect.mapError(privateUnavailable));
    const count: CoreSearchStructuredCount = {
      facet: request.facet,
      kind: TERMS,
      values: pairs.map(([value, total]) => ({ count: total, value })),
    };
    return count;
  }
  const row = yield* decodeRangeCount(column).pipe(Effect.mapError(privateUnavailable));
  const range: CoreSearchStructuredCount =
    request.kind === RANGE
      ? withRangeRow<MutableRangeCount>({ facet: request.facet, kind: RANGE, unit: request.unit }, row, request.buckets)
      : withRangeRow<MutableMetricCount>({ kind: METRIC_RANGE, metric: request.metric }, row, request.buckets);
  return range;
});

const facetOfValueKey = (valueKey: string): string => keyReference(STRUCTURED_KEY_KIND_TERM, valueKey).facetKey;

/** The dictionary ids and member-level facets of everything the compiled request names. */
const requestDictionary = Effect.fn('CoreSearchStructuredPersistence.requestDictionary')(function* requestDictionary(
  transaction: CoreTransaction,
  scope: StructuredSqlScope,
  compiled: CompiledStructuredQuery,
) {
  const selectors = structuredSelectorValueKeys(compiled);
  const named = [...compiled.filters, ...compiled.counts];
  const facets = distinct([
    ...named.flatMap((use) => (use.kind === TERMS ? [use.facet] : [])),
    ...selectors.map(facetOfValueKey),
  ]);
  // One snapshot and one connection: the lookups run one after another.
  const { memberLevel, numberKeyIds, termKeyIds } = yield* Effect.all(
    {
      memberLevel:
        facets.length === 0
          ? Effect.succeed([])
          : execute(transaction, structuredMemberLevelFacetsStatement(scope, facets)).pipe(
              Effect.flatMap(decodeFacetRows),
            ),
      numberKeyIds: lookupKeys(
        transaction,
        scope,
        STRUCTURED_KEY_KIND_NUMBER,
        distinct(named.flatMap((use) => (use.kind === RANGE ? [use.facetUnit] : []))),
      ),
      termKeyIds: lookupKeys(
        transaction,
        scope,
        STRUCTURED_KEY_KIND_TERM,
        distinct([...named.flatMap((use) => (use.kind === TERMS ? (use.valueKeys ?? []) : [])), ...selectors]),
      ),
    },
    { concurrency: 1 },
  );
  return { memberLevelFacets: new Set(memberLevel.map((row) => row.facet_key)), numberKeyIds, termKeyIds };
});

const continuationFits = (
  basis: CoreSearchStructuredPageBasis,
  after: NonNullable<CoreSearchStructuredPageRequest['after']>,
): boolean =>
  after.activeRevision === basis.activeRevision &&
  after.fingerprint === basis.fingerprint &&
  after.invalidationRevision === basis.invalidationRevision &&
  after.scopeId === basis.scopeId;

/** Everything one page read needs once the read gate of the unit is open. */
export interface StructuredPageRead {
  readonly activeRevision: string;
  readonly binding: CoreSearchStructuredBinding;
  /** `decodeRow` of the Core Search store for the index row of a hit. */
  readonly decodeDocument: (
    row: StructuredHitDocumentRow,
  ) => Effect.Effect<CoreSearchProjectionDocument, CoreSearchProjectionUnavailableError>;
  readonly invalidationRevision: string;
  readonly lexicon: MorphologyLexicon | undefined;
  readonly request: CoreSearchStructuredPageRequest;
  readonly scope: OperationalScope;
  readonly structuredScope: StructuredScope;
}

/**
 * One page of the active scope inside the caller's REPEATABLE READ transaction: the typo lookup,
 * the dictionary lookups and the single page statement (hits, total and counts) all read the same
 * snapshot. A cursor of another basis, or a key the order cannot emit, is
 * `CoreSearchProjectionInvalid` before the page statement runs.
 */
export const readStructuredPage = Effect.fn('CoreSearchStructuredPersistence.readPage')(function* readStructuredPage(
  transaction: CoreTransaction,
  read: StructuredPageRead,
) {
  const { binding, request, structuredScope } = read;
  const { profile } = binding;
  const { scopeId } = structuredScope;
  const typo: TypoCandidateSource = {
    lookup: (keys) =>
      execute(transaction, structuredTypoLookupStatement(structuredScope, keys)).pipe(
        Effect.flatMap(decodeTypoLookupRows),
        Effect.map((rows) => rows.map((row) => ({ documentFrequency: row.doc_frequency, term: row.term }))),
      ),
  };
  const compiled = yield* compileStructuredQuery({
    lexicalScope: binding.lexicalScope,
    lexicon: read.lexicon,
    profile,
    request,
    scope: read.scope,
    scopeId,
    typo,
  });
  const basis: CoreSearchStructuredPageBasis = {
    activeRevision: read.activeRevision,
    fingerprint: compiled.fingerprint,
    invalidationRevision: read.invalidationRevision,
    scopeId,
  };
  if (request.after !== undefined && !continuationFits(basis, request.after)) {
    return yield* invalid(CONTINUATION_REASON);
  }
  const dictionary = yield* requestDictionary(transaction, structuredScope, compiled);
  const prefilter = yield* Effect.fromResult(finalizeStructuredPrefilter({ compiled, keyIds: dictionary.termKeyIds }));
  const plan: StructuredSqlPlan = {
    ...dictionary,
    compiled,
    exactTitle: profile.exactTitle,
    prefilter,
    scope: structuredScope,
    window: request,
  };
  const rows = yield* execute(transaction, structuredPageStatement(plan));
  const [raw] = rows;
  if (raw === undefined) {
    return yield* unavailable();
  }
  const columns = yield* decodeCountColumns(raw).pipe(Effect.mapError(privateUnavailable));
  const row = yield* decodePageRow(columns).pipe(Effect.mapError(privateUnavailable));
  const total = Option.getOrUndefined(row.total);
  if (request.include.total && total === undefined) {
    return yield* unavailable();
  }
  const context: HitContext = { compiled, roles: profile.roles.map(({ key }): string => key) };
  const hits = yield* Effect.forEach(
    row.hits.slice(0, request.pageSize),
    (hit) => read.decodeDocument(hit.document).pipe(Effect.map((document) => structuredHit(context, hit, document))),
    { concurrency: 1 },
  );
  const counts = yield* Effect.forEach(
    compiled.counts,
    (count, index) => countOf(count, columns[structuredCountColumn(index)]),
    { concurrency: 1 },
  );
  const page: MutablePage = { basis, counts, hits };
  const last = hits.at(-1);
  if (last !== undefined && row.hits.length > request.pageSize) {
    page.next = coreSearchStructuredCursorAfter(basis, last.key);
  }
  if (request.include.total && total !== undefined) {
    page.total = total;
  }
  const result: CoreSearchStructuredPage = page;
  return result;
});
