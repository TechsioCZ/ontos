import { Clock, Effect, Option, Ref, Result, Schema, Semaphore, Struct } from 'effect';

import type { OperationalScope } from '../../operations/context.ts';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import { admitCoreSearchCatchUpCommand } from '../catch-up/admission.ts';
import {
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '../catch-up/contracts.ts';
import type {
  CoreSearchCatchUpStoreService,
  CoreSearchCoveredActivation,
  CoreSearchCoveredChange,
  CoreSearchStagingPatch,
} from '../catch-up/contracts.ts';
import {
  admitCoreSearchStaffRegistration,
  CORE_SEARCH_STAFF_NO_EPOCH,
  coreSearchDocumentOccurrences,
  CoreSearchStaffAliasWriteSchema,
  CoreSearchStaffEntryWriteSchema,
  CoreSearchStaffEpochCommandSchema,
  coreSearchStaffAuthorizationDigest,
  coreSearchStaffEffectiveAuthorization,
  coreSearchStaffLegalEntityFits,
  coreSearchStaffRegisteredAuthorization,
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffRelationDeclared,
  coreSearchStaffUnitKey,
  coreSearchStaffVisibleDocuments,
} from '../foundation/contracts.ts';
import type {
  CoreSearchStaffEntryWrite,
  CoreSearchStaffAliasWriteInput,
  CoreSearchStaffAliasWriteResult,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffEpochState,
  CoreSearchStaffLegalEntityScope,
  CoreSearchStaffPage,
  CoreSearchStaffRebuildTarget,
  CoreSearchStaffUnit,
  CoreSearchStaffUnitInput,
  CoreSearchStaffUnitRegistration,
  CoreSearchStaffVisibility,
} from '../foundation/contracts.ts';
import type { CoreSearchStaffCorpusService } from '../foundation/staff-corpus-service.ts';
import { CoreSearchStaffNotProvisioned } from '../foundation/staff-not-provisioned.ts';
import type { CoreSearchStaffWriterService } from '../foundation/staff-writer.ts';
import { MorphologyDictionary, MorphologyReadinessSchema } from '../lexical/contracts.ts';
import { sameMorphologyIdentity } from '../lexical/prepare.ts';
import {
  CoreSearchCheckpointSchema,
  CoreSearchGenerationCommandSchema,
  CoreSearchInvalidationSchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  coreSearchStructuredSliceReadable,
  decodeProjectionUnit,
  findCoreSearchProjectionRegistration,
  prepareCoreSearchProjectionChange,
  resolveCoreSearchStructuredProfile,
  validateCoreSearchProjectionDocument,
  validateCoreSearchStructuredDocument,
} from '../projection.ts';
import type {
  CoreSearchGenerationCommand,
  CoreSearchGenerationState,
  CoreSearchProjectionDocument,
  CoreSearchProjectionRegistration,
  CoreSearchProjectionStoreService,
  CoreSearchProjectionUnavailableError,
  CoreSearchProjectionUnit,
  CoreSearchStructuredBinding,
  InMemoryCoreSearchCatchUpTransitions,
} from '../projection.ts';
import { buildStructuredIndexDocument, structuredDocumentValueKeys } from './build.ts';
import { compileStructuredQuery, finalizeStructuredPrefilter } from './compile.ts';
import { emptyFacetManifest, facetManifestEntries, updateFacetManifest } from './facet-manifest.ts';
import type { FacetManifest } from './facet-manifest.ts';
import {
  compareCoreSearchText,
  CoreSearchPositiveBigintSchema,
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredGroupPageRequest,
  CoreSearchStructuredGroupPageRequestsSchema,
  CoreSearchStructuredPageRequestSchema,
  matchesStructuredReadFence,
} from './contracts.ts';
import type {
  CoreSearchStructuredDocument,
  CoreSearchStructuredGroupPage,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredProfile,
  CoreSearchStructuredReadConstraint,
  CoreSearchStructuredStoreService,
} from './contracts.ts';
import { evaluateStructuredPage } from './evaluate.ts';
import {
  STRUCTURED_GROUP_ONLY_REASON,
  STRUCTURED_MAX_PAGE_CODES,
  STRUCTURED_MAX_PAGE_MEMBERS,
  STRUCTURED_MAX_RETIRE_ROWS,
  STRUCTURED_WITHHELD_UNREQUIRED_REASON,
  StructuredMorphologyLexicons,
} from './model.ts';
import type { MorphologyLexicon, StructuredIndexDocument, TypoCandidateSource } from './model.ts';
import { decodeFacetRequest, snapshotStructuredReadConstraint } from './read-constraint.ts';
import { STRUCTURED_RETIRE_TABLES } from './sql/retire.ts';
import type { StructuredRetireTable } from './sql/retire.ts';
import { structuredDocumentRows } from './sql/write.ts';
import type { StructuredDocumentRows } from './sql/write.ts';
import { countTypoTerms, typoIndexKeys } from './typo.ts';

/*
 * In-memory structured store: the same builder, compiler and evaluator as the SQL path, over index
 * documents kept per projection unit and generation. It decorates the in-memory projection store,
 * which stays the single owner of the generation, invalidation and coverage fences; this module
 * never copies a fence, it reads the state the projection store reports and serves an index only
 * at the exact active revision it was committed at. Every transition of one unit (generation
 * command, change, checkpoint, retirement) runs under the lock of that unit, as the SQL store runs
 * them under the unit advisory lock. A write is detached from its caller once, on entry, and that
 * one snapshot is what is indexed and what the projection store commits. The index takes a write
 * exactly when the projection store reports it committed, however the write ended (success,
 * failure or interruption), so the two never commit apart.
 */

export interface InMemoryCoreSearchStructuredSearch {
  readonly coordinateCatchUp: (owner: InMemoryCoreSearchCatchUpTransitions) => CoreSearchCatchUpStoreService;
  readonly projectionStore: CoreSearchProjectionStoreService;
  readonly structuredStore: CoreSearchStructuredStoreService;
}

/** The physical child rows of one entry per table, as the SQL writer lays the entry out. */
type EntryLayout = Readonly<Record<Exclude<keyof StructuredDocumentRows, 'entry'>, number>>;

/** The structured rows of one generation. Never mutated: every write replaces it. */
interface Scope {
  readonly binding: CoreSearchStructuredBinding;
  /** The searchable entries: one per resource that currently has a document. */
  readonly documents: ReadonlyMap<string, StructuredIndexDocument>;
  /** Dictionary key id of every term value the scope has seen; ids are never reused. */
  readonly keyIds: ReadonlyMap<string, number>;
  /** The physical layout of every entry of `documents` (`structuredDocumentRows`), by resource id. */
  readonly layouts: ReadonlyMap<string, EntryLayout>;
  /** Every numeric facet and unit key the scope has seen; a key row outlives its documents. */
  readonly numberKeys: ReadonlySet<string>;
  readonly scopeId: string;
  /** Every typo term the scope has allocated; a term at frequency zero keeps its row. */
  readonly typoTerms: ReadonlySet<string>;
}
/** One generation of one registered unit; `scope` is undefined for an unstructured registration. */
interface Generation {
  /** Version by resource id of every index row, including tombstones. */
  readonly entryVersions: ReadonlyMap<string, string>;
  readonly generationKey: string;
  /** Resource ids with a live document; tombstones never count toward activation coverage. */
  readonly liveDocumentIds: ReadonlySet<string>;
  readonly scope?: Scope;
}
/**
 * A superseded or abandoned generation that still holds rows. It stays resident under its
 * generation key until retirement deleted every row, as the SQL scope and index rows do.
 */
interface RetiredGeneration {
  readonly generation: Generation;
  /**
   * Rows left, per table in deletion order: the structured tables in `STRUCTURED_RETIRE_TABLES`
   * order, then the index entries, then the scope row.
   */
  readonly remaining: readonly number[];
}
interface ScopeView {
  /** Sorted by resource id in `compareCoreSearchText` order. */
  readonly documents: readonly StructuredIndexDocument[];
  readonly facetManifest: FacetManifest | null;
  readonly typo: TypoCandidateSource;
  /** Term to document frequency, terms above zero only. */
  readonly typoTerms: ReadonlyMap<string, number>;
}
interface ActiveGeneration {
  readonly generation: Generation;
  /** Active revision of the projection store this state was committed at. */
  readonly revision: string;
  readonly view?: ScopeView;
}
type BeginCommand = Extract<CoreSearchGenerationCommand, { readonly kind: 'begin' }>;

const canIndexPage = (
  command: Extract<CoreSearchGenerationCommand, { readonly kind: 'stage' }>,
  before: CoreSearchGenerationState,
  manifest: BeginCommand,
): boolean =>
  before.stage?.status === 'staging' &&
  command.page === before.stage.nextPage &&
  before.activeRevision === manifest.expectedActiveRevision &&
  before.invalidationRevision === manifest.expectedInvalidationRevision &&
  (manifest.expectedDocumentCount === undefined ||
    before.stage.documentCount + command.documents.length <= manifest.expectedDocumentCount);

interface UnitState {
  readonly active?: ActiveGeneration;
  readonly retired: readonly RetiredGeneration[];
  readonly staging?: { readonly generation: Generation; readonly manifest: BeginCommand };
}

const UNAVAILABLE_REASON = 'Core Search projection is temporarily unavailable';
const ERROR_ON_EXCESS = { onExcessProperty: 'error' } as const;
const decodeReadiness = Schema.decodeUnknownOption(MorphologyReadinessSchema);
/** Rows written to a registered unit before its first generation belong to this generation key. */
const LIVE = 'live';
const LIVE_GENERATION: Generation = { entryVersions: new Map(), generationKey: LIVE, liveDocumentIds: new Set() };
const EMPTY_STATE: UnitState = { retired: [] };
const SCOPE_MISMATCH =
  'Core Search structured index does not hold this generation under its profile; rebuild the slice';
const SLICE_MISMATCH = 'Core Search structured slice differs from the one pinned to this generation; rebuild the slice';
const NOT_CLONEABLE = 'Core Search projection write must be cloneable boundary data';
const DUPLICATE_RESOURCE = 'Core Search generation contains a duplicate source resource';
const GENERATION_RETIRING =
  'Core Search generation key is being retired; finish its retirement or begin a new generation key';

const INVALID_CODE = 'core_search_projection_invalid';
const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: INVALID_CODE, reason });
const unavailable = (reason = UNAVAILABLE_REASON): CoreSearchProjectionUnavailableError =>
  new CoreSearchProjectionUnavailable({ code: 'core_search_projection_unavailable', reason });

const bindingMismatch = (
  pinned: CoreSearchStructuredBinding | undefined,
  current: CoreSearchStructuredBinding | undefined,
): string | undefined => {
  if (pinned?.fingerprint !== current?.fingerprint) {
    return SCOPE_MISMATCH;
  }
  return pinned?.slicePin === current?.slicePin ? undefined : SLICE_MISMATCH;
};

type ProjectionWrite = Parameters<CoreSearchProjectionStoreService['applyChange']>[0];
/** A private copy of a caller-owned write: nothing the caller does later can reach it. */
const detach = (input: ProjectionWrite): Result.Result<ProjectionWrite, CoreSearchProjectionInvalid> =>
  Result.try({
    catch: () => invalid(NOT_CLONEABLE),
    try: (): ProjectionWrite => structuredClone(input),
  });

/** The canonical projection unit of a command, a checkpoint or a coverage validation. */
const unitOf = ({
  moduleId,
  projection,
  resourceType,
  tenantId,
}: CoreSearchProjectionUnit): CoreSearchProjectionUnit => ({
  moduleId,
  projection: { ...projection },
  resourceType,
  tenantId,
});
const unitKeyOf = ({ moduleId, projection, resourceType, tenantId }: CoreSearchProjectionUnit): string =>
  coreSearchStableJson([
    tenantId,
    moduleId,
    resourceType,
    projection.writerModuleKey,
    projection.projectionKey,
    projection.sliceKey,
  ]);

const decodeCommand = Schema.decodeUnknownResult(CoreSearchGenerationCommandSchema, ERROR_ON_EXCESS);
const decodeInvalidation = Schema.decodeUnknownResult(CoreSearchInvalidationSchema, ERROR_ON_EXCESS);
const decodeCheckpoint = Schema.decodeUnknownResult(CoreSearchCheckpointSchema, ERROR_ON_EXCESS);
const decodeRequest = Schema.decodeUnknownEffect(CoreSearchStructuredPageRequestSchema, ERROR_ON_EXCESS);
const decodeGroups = Schema.decodeUnknownEffect(CoreSearchStructuredGroupPageRequestsSchema, ERROR_ON_EXCESS);

// A schema issue retains the submitted value; keep the error identity, not customer query text.
const invalidRequest =
  (reason: string) =>
  (failure: { readonly _tag: string }): CoreSearchProjectionInvalid =>
    new CoreSearchProjectionInvalid({ cause: { kind: failure._tag }, code: INVALID_CODE, reason });

/** A group page is the page's basis and the documents of its hits. */
const groupPageOf = ({ basis, hits }: CoreSearchStructuredPage): CoreSearchStructuredGroupPage => ({
  basis,
  hits: hits.map(({ document }) => document),
});

/** Every vocabulary term under each of its symmetric-delete keys, as the SQL typo table holds them. */
const typoTermsByKey = (scopeId: string, typoTerms: ReadonlyMap<string, number>): ReadonlyMap<bigint, string[]> => {
  const termsByKey = new Map<bigint, string[]>();
  for (const term of typoTerms.keys()) {
    for (const key of typoIndexKeys(scopeId, term)) {
      termsByKey.set(key, [...(termsByKey.get(key) ?? []), term]);
    }
  }
  return termsByKey;
};

/**
 * The terms sharing a delete key with their frequency, derived on the first typo lookup: most
 * reads never probe it. Only terms with a positive frequency are in `typoTerms`.
 */
const typoLookupOf = (scopeId: string, typoTerms: ReadonlyMap<string, number>) => {
  let derived: ReadonlyMap<bigint, string[]> | undefined;
  return (keys: readonly bigint[]) =>
    Effect.sync(() => {
      derived ??= typoTermsByKey(scopeId, typoTerms);
      const termsByKey = derived;
      return [...new Set(keys.flatMap((key) => termsByKey.get(key) ?? []))].map((term) => ({
        documentFrequency: typoTerms.get(term) ?? 0,
        term,
      }));
    });
};

/** The dictionary of a public slice. */
const typoSourceOf = (scopeId: string, typoTerms: ReadonlyMap<string, number>): TypoCandidateSource => ({
  mode: 'public',
  source: { lookup: typoLookupOf(scopeId, typoTerms) },
});

/**
 * The staff lookup of one page snapshot: candidate terms are discovered in the scope dictionary
 * (`dictionary`, the terms of every stored entry) without a frequency; only the terms the caller
 * asks for after verification are counted, over the caller-visible population as the caller sees
 * it (`visibleTerms`). A term no visible entry carries is absent from the count.
 */
const staffTypoSourceOf = (
  scopeId: string,
  dictionary: ReadonlySet<string>,
  visibleTerms: ReadonlyMap<string, number>,
): TypoCandidateSource => {
  let derived: ReadonlyMap<bigint, string[]> | undefined;
  return {
    mode: 'staff',
    source: {
      countVisible: (terms) =>
        Effect.sync(() =>
          [...new Set(terms)].flatMap((term) => {
            const documentFrequency = visibleTerms.get(term) ?? 0;
            return documentFrequency > 0 ? [{ documentFrequency, term }] : [];
          }),
        ),
      lookupTerms: (keys) =>
        Effect.sync(() => {
          derived ??= typoTermsByKey(scopeId, new Map([...dictionary].map((term) => [term, 0])));
          const termsByKey = derived;
          return [...new Set(keys.flatMap((key) => termsByKey.get(key) ?? []))];
        }),
    },
  };
};

const viewOf = (scope: Scope): ScopeView => {
  const documents = [...scope.documents.values()].toSorted((left, right) =>
    compareCoreSearchText(left.resourceId, right.resourceId),
  );
  const typoTerms = countTypoTerms(documents.map((document) => document.typoTerms));
  const binding = scope.binding.facetDictionaryBinding;
  const facetManifest =
    binding === undefined
      ? null
      : updateFacetManifest(
          emptyFacetManifest(binding),
          [],
          documents.map(({ facetDictionary }) => facetDictionary),
        );
  return { documents, facetManifest, typo: typoSourceOf(scope.scopeId, typoTerms), typoTerms };
};

const publicView = (indexed: Scope, view: ScopeView, constraint: CoreSearchStructuredReadConstraint | undefined) => {
  const { keyIds } = indexed;
  if (constraint === undefined) {
    return { keyIds, view };
  }
  const approved = new Set(constraint.resourceIds);
  const documents = new Map([...indexed.documents].filter(([id]) => approved.has(id)));
  const visible = viewOf({ ...indexed, documents });
  const visibleKeys = new Set(
    visible.documents.flatMap(({ members }) => members.flatMap(({ valueKeys }) => valueKeys)),
  );
  return { keyIds: new Map([...keyIds].filter(([key]) => visibleKeys.has(key))), view: visible };
};

const activate = (generation: Generation, revision: string): ActiveGeneration =>
  generation.scope === undefined ? { generation, revision } : { generation, revision, view: viewOf(generation.scope) };

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** Count the rows the builder will produce, including a virtual member for a memberless document. */
const validatePageBudget = (documents: readonly CoreSearchProjectionDocument[]) =>
  sum(documents.map(({ structured }) => Math.max(structured?.members.length ?? 0, 1))) > STRUCTURED_MAX_PAGE_MEMBERS ||
  sum(documents.map(({ structured }) => structured?.codes.length ?? 0)) > STRUCTURED_MAX_PAGE_CODES
    ? Result.fail(invalid('Core Search structured page exceeds its member or code budget; split the page'))
    : Result.succeed(true);

/** The index document with the occurrence rows of the fact sources its structured content declares. */
const withOccurrences = (
  index: StructuredIndexDocument,
  structured: CoreSearchStructuredDocument | undefined,
  profile: CoreSearchStructuredProfile,
): StructuredIndexDocument => {
  const occurrences = structured === undefined ? [] : coreSearchDocumentOccurrences(structured, profile);
  return occurrences.length === 0 ? index : { ...index, occurrences };
};

/**
 * The physical layout of one entry: the rows the SQL writer writes for it (`structuredDocumentRows`,
 * the one layout both stores account with), counted per table. A document the SQL writer cannot
 * lay out is refused here too.
 */
const entryLayoutOf = (
  document: StructuredIndexDocument,
  structured: CoreSearchStructuredDocument | undefined,
  profile: CoreSearchStructuredProfile,
  termKeyIds: ReadonlyMap<string, number>,
  numberKeys: ReadonlySet<string>,
): Result.Result<EntryLayout, CoreSearchProjectionInvalid> =>
  structured === undefined
    ? Result.fail(invalid('Core Search structured index needs structured content on the document'))
    : structuredDocumentRows({
        document,
        entryId: document.resourceId,
        entryOrdinal: null,
        numberKeyIds: new Map([...numberKeys].map((key, index) => [key, index + 1])),
        profile,
        structured,
        termKeyIds,
      }).pipe(
        Result.map((rows) => ({
          codes: rows.codes.length,
          members: rows.members.length,
          occurrences: rows.occurrences.length,
          summaries: rows.summaries.length,
          textSegments: rows.textSegments.length,
          valueSegments: rows.valueSegments.length,
        })),
      );

/**
 * The scope after the documents are indexed: key ids are allocated for new term values, each
 * document is built by the real builder and replaces the entry of its resource; the numeric keys
 * and typo terms it brings are kept for as long as the scope lives. Nothing is committed on failure.
 */
const indexDocuments = (
  scope: Scope,
  documents: readonly CoreSearchProjectionDocument[],
  lexicon: MorphologyLexicon | undefined,
): Result.Result<Scope, CoreSearchProjectionInvalid> => {
  const keyIds = new Map(scope.keyIds);
  const numberKeys = new Set(scope.numberKeys);
  const typoTerms = new Set(scope.typoTerms);
  const indexed = new Map(scope.documents);
  const layouts = new Map(scope.layouts);
  for (const document of documents) {
    const valueKeys = document.structured === undefined ? [] : structuredDocumentValueKeys(document.structured);
    for (const valueKey of valueKeys) {
      keyIds.set(valueKey, keyIds.get(valueKey) ?? keyIds.size + 1);
    }
    const built = buildStructuredIndexDocument({
      binding: scope.binding,
      document,
      keyIds,
      lexicon,
    });
    if (Result.isFailure(built)) {
      return Result.fail(built.failure);
    }
    const indexedDocument = withOccurrences(built.success, document.structured, scope.binding.profile);
    for (const member of built.success.members) {
      for (const { facetUnit } of member.numbers) {
        numberKeys.add(facetUnit);
      }
    }
    for (const term of built.success.typoTerms) {
      typoTerms.add(term);
    }
    const layout = entryLayoutOf(indexedDocument, document.structured, scope.binding.profile, keyIds, numberKeys);
    if (Result.isFailure(layout)) {
      return Result.fail(layout.failure);
    }
    indexed.set(indexedDocument.resourceId, indexedDocument);
    layouts.set(indexedDocument.resourceId, layout.success);
  }
  return Result.succeed({ ...scope, documents: indexed, keyIds, layouts, numberKeys, typoTerms });
};

/** The generation with an index row for every document, and their structured rows in a scope. */
const indexIn = (
  generation: Generation,
  documents: readonly CoreSearchProjectionDocument[],
  lexicon: MorphologyLexicon | undefined,
): Result.Result<Generation, CoreSearchProjectionInvalid> => {
  const resourceIds = documents.map(({ ref }): string => ref.resourceId);
  const entryVersions = new Map([
    ...generation.entryVersions,
    ...documents.map(({ projectionVersion, ref }): [string, string] => [ref.resourceId, projectionVersion]),
  ]);
  const liveDocumentIds = new Set([...generation.liveDocumentIds, ...resourceIds]);
  const { scope } = generation;
  if (scope === undefined) {
    return Result.succeed({ ...generation, entryVersions, liveDocumentIds });
  }
  return indexDocuments(scope, documents, lexicon).pipe(
    Result.map((indexed) => ({ ...generation, entryVersions, liveDocumentIds, scope: indexed })),
  );
};

/** The generation after a delete: the index row stays as a tombstone, the structured entry goes. */
const withoutDocument = (generation: Generation, resourceId: string, version: string): Generation => {
  const entryVersions = new Map(generation.entryVersions).set(resourceId, version);
  const liveDocumentIds = new Set(generation.liveDocumentIds);
  liveDocumentIds.delete(resourceId);
  const { scope } = generation;
  if (scope === undefined) {
    return { ...generation, entryVersions, liveDocumentIds };
  }
  const documents = new Map(scope.documents);
  const layouts = new Map(scope.layouts);
  documents.delete(resourceId);
  layouts.delete(resourceId);
  return { ...generation, entryVersions, liveDocumentIds, scope: { ...scope, documents, layouts } };
};

const removeGenerationDocuments = (
  generation: Generation,
  removals: readonly { readonly resourceId: string; readonly version?: string }[],
): Generation => {
  if (removals.length === 0) {
    return generation;
  }
  const entryVersions = new Map(generation.entryVersions);
  const liveDocumentIds = new Set(generation.liveDocumentIds);
  const scope =
    generation.scope === undefined
      ? undefined
      : {
          ...generation.scope,
          documents: new Map(generation.scope.documents),
          layouts: new Map(generation.scope.layouts),
        };
  for (const { resourceId, version } of removals) {
    if (version === undefined) {
      entryVersions.delete(resourceId);
    } else {
      entryVersions.set(resourceId, version);
    }
    liveDocumentIds.delete(resourceId);
    scope?.documents.delete(resourceId);
    scope?.layouts.delete(resourceId);
  }
  return scope === undefined
    ? { ...generation, entryVersions, liveDocumentIds }
    : { ...generation, entryVersions, liveDocumentIds, scope };
};

/**
 * The physical rows of the structured tables of a scope: the entries with their laid-out child rows,
 * and the dictionary and typo rows, which outlive their documents. Only rows the writer creates are
 * counted: no member posting or keyed set is written.
 */
const scopeRows = (scope: Scope) => {
  const layouts = [...scope.layouts.values()];
  const total = (table: keyof EntryLayout): number => sum(layouts.map((layout) => layout[table]));
  return {
    codes: total('codes'),
    entries: layouts.length,
    'keyed-set-segments': 0,
    'keyed-sets': 0,
    keys: scope.keyIds.size + scope.numberKeys.size,
    'member-postings': 0,
    members: total('members'),
    occurrences: total('occurrences'),
    'text-segments': total('textSegments'),
    'typo-terms': scope.typoTerms.size,
    'value-segments': total('valueSegments'),
    'value-summaries': total('summaries'),
  } as const satisfies Record<StructuredRetireTable, number>;
};

/**
 * The physical rows of a generation, which are more than its searchable view after changes, per
 * table in the deletion order of the SQL retirement: the structured tables, the index rows, the
 * scope row.
 */
const retiredRowsOf = ({ entryVersions, scope }: Generation): readonly number[] => {
  if (scope === undefined) {
    return [...STRUCTURED_RETIRE_TABLES.map(() => 0), entryVersions.size, 0];
  }
  const rows = scopeRows(scope);
  return [...STRUCTURED_RETIRE_TABLES.map((table) => rows[table]), entryVersions.size, 1];
};

/** The retirement queue once `generation` is superseded or abandoned; a rowless one adds nothing. */
const withRetired = (
  retired: readonly RetiredGeneration[],
  generation: Generation | undefined,
): readonly RetiredGeneration[] => {
  const remaining = generation === undefined ? [] : retiredRowsOf(generation);
  return generation === undefined || sum(remaining) === 0 ? retired : [...retired, { generation, remaining }];
};

/** Whether retirement already deleted rows of the generation. */
const retirementStarted = ({ generation, remaining }: RetiredGeneration): boolean =>
  sum(remaining) !== sum(retiredRowsOf(generation));

/** Deletes up to `maxRows` rows, oldest generation first, tables in deletion order. */
const retireRows = (retired: readonly RetiredGeneration[], maxRows: number) => {
  let budget = maxRows;
  const left = retired.map(({ generation, remaining }) => ({
    generation,
    remaining: remaining.map((rows) => {
      const deleted = Math.min(rows, budget);
      budget -= deleted;
      return rows - deleted;
    }),
  }));
  return { deletedRows: maxRows - budget, retired: left.filter(({ remaining }) => sum(remaining) > 0) };
};

/** The fences of the projection store, and the index committed at exactly its active revision. */
const fenceOpen = (generation: CoreSearchGenerationState, active: ActiveGeneration): boolean =>
  generation.coverageVerified &&
  BigInt(generation.invalidationRevision) <= BigInt(generation.coveredInvalidationRevision) &&
  active.generation.generationKey === generation.activeGenerationKey &&
  active.revision === generation.activeRevision;

/**
 * Decorates the in-memory projection store of the context with the structured engine. The store
 * must be built from the same `registrations`, be new, and take every write through the returned
 * `projectionStore` only: an index the decorator did not commit at the store's active revision is
 * never served, so a write that went around it closes the reads of that unit until its next
 * generation.
 *
 * `projectionStore` takes every write as the in-memory projection store does, from one detached
 * snapshot of the caller's input; a write that cannot be copied is refused. A staged page or a
 * change of a registered unit is indexed after the worker is authenticated and committed exactly
 * when the projection store committed it. Activation and checkpoint are refused unless the index
 * holds the generation under the profile the unit resolves to now. `structuredStore` reads the
 * active generation behind the same fences as the SQL path: verified coverage, covered
 * invalidation revision, the active revision the index was committed at, the profile pinned to
 * the generation, the request's profile fingerprint, the lexicon of the profile's analyzer and the
 * lexical scope of the slice, which must be the one the generation began under, the unit's tenant,
 * the profile's language and one the principal may read; a closed fence is
 * `CoreSearchProjectionUnavailable`. Returned hits are copies: a reader cannot change the index.
 *
 * A unit that cannot be indexed (the lexicon of its analyzer is missing, a vector exceeds its
 * storage bound, a page exceeds its budget) refuses the write. A refused change still closes the
 * read fence, as a durable invalidation does before a failed SQL change.
 *
 * Retirement counts the physical rows of superseded and abandoned generations of every registered
 * unit, structured or not, and never those of the active or the staging generation. A generation
 * stays resident under its key until its last row is retired: beginning that key again resumes
 * the resident rows (a resource they hold is a duplicate, and activation needs exactly the staged
 * documents), under the profile they were built with. Once retirement deleted some of its rows
 * the key is refused until retirement is done; which rows remain is an order the SQL store does
 * not define.
 */
export const makeInMemoryCoreSearchStructuredSearch = Effect.fn('CoreSearchStructuredStore.makeInMemory')(
  function* makeInMemoryStructuredSearch(
    registrations: readonly CoreSearchProjectionRegistration[],
  ): Effect.fn.Return<InMemoryCoreSearchStructuredSearch, never, CoreSearchProjectionStore> {
    const inner = yield* CoreSearchProjectionStore;
    const lexicons = Option.getOrUndefined(yield* Effect.serviceOption(StructuredMorphologyLexicons));
    const dictionary = Option.getOrUndefined(yield* Effect.serviceOption(MorphologyDictionary));
    const units = new Map<string, UnitState>();
    const locks = new Map<string, Semaphore.Semaphore>();
    let allocatedScopes = 0;

    const stateOf = (key: string): UnitState => units.get(key) ?? EMPTY_STATE;
    /** One transition of a unit at a time, as under the unit advisory lock of the SQL store. */
    const locked = <Value, Failure>(key: string, transition: Effect.Effect<Value, Failure>) => {
      const lock = locks.get(key) ?? Semaphore.makeUnsafe(1);
      locks.set(key, lock);
      return lock.withPermits(1)(transition);
    };
    /**
     * The write, and then the index commit decided from the state the projection store reports
     * after it. The commit runs however the write ended, and cannot be interrupted: a write the
     * projection store committed is never left without its index.
     */
    const settled = <Value, Failure>(
      write: Effect.Effect<Value, Failure>,
      unit: CoreSearchProjectionUnit,
      context: OutboxWorkerHandlerContext,
      commit: (after: CoreSearchGenerationState) => void,
    ) =>
      write.pipe(
        Effect.onExit(() => inner.readGenerationForWorker(unit, context).pipe(Effect.map(commit), Effect.ignore)),
      );
    const bindingOf = (unit: CoreSearchProjectionUnit) =>
      resolveCoreSearchStructuredProfile(
        findCoreSearchProjectionRegistration(registrations, unit.projection, unit),
        unit,
      );
    /** Scope ids come from one counter and are never reused. */
    const beginGeneration = (generationKey: string, binding: CoreSearchStructuredBinding | undefined): Generation => {
      if (binding === undefined) {
        return { entryVersions: new Map(), generationKey, liveDocumentIds: new Set() };
      }
      allocatedScopes += 1;
      return {
        entryVersions: new Map(),
        generationKey,
        liveDocumentIds: new Set(),
        scope: {
          binding,
          documents: new Map(),
          keyIds: new Map(),
          layouts: new Map(),
          numberKeys: new Set(),
          scopeId: allocatedScopes.toString(),
          typoTerms: new Set(),
        },
      };
    };

    /** A missing or foreign lexicon never degrades to indexing or reading without morphology. */
    const lexiconOf = (
      profile: CoreSearchStructuredProfile,
    ): Result.Result<Option.Option<MorphologyLexicon>, CoreSearchProjectionUnavailableError> => {
      if (profile.analyzer.kind === 'none') {
        return Result.succeed(Option.none());
      }
      const lexicon = lexicons?.resolve(profile.analyzer.identity);
      return lexicon !== undefined && sameMorphologyIdentity(lexicon.identity, profile.analyzer.identity)
        ? Result.succeed(Option.some(lexicon))
        : Result.fail(unavailable());
    };

    const generationLexicon = (generation: Generation) =>
      generation.scope === undefined ? Result.succeed(Option.none()) : lexiconOf(generation.scope.binding.profile);

    /**
     * The active generation the decorator committed at the revision the projection store reports;
     * a unit without any generation writes to the live generation. Undefined once the two differ.
     */
    const trackedOf = (
      key: string,
      generation: Pick<CoreSearchGenerationState, 'activeGenerationKey' | 'activeRevision'>,
    ): ActiveGeneration | undefined => {
      const active = stateOf(key).active ?? { generation: LIVE_GENERATION, revision: generation.activeRevision };
      return active.generation.generationKey === generation.activeGenerationKey &&
        active.revision === generation.activeRevision
        ? active
        : undefined;
    };

    /**
     * The check of a structured scope before a checkpoint is accepted: the index holds the active
     * generation at its revision, which is every entry of it, under the profile the unit resolves
     * to now.
     */
    const verifyActive = (
      unit: CoreSearchProjectionUnit,
      generation: CoreSearchGenerationState,
    ): Result.Result<true, CoreSearchProjectionInvalid> =>
      bindingOf(unit).pipe(
        Result.flatMap((binding) => {
          const scope = trackedOf(unitKeyOf(unit), generation)?.generation.scope;
          const pinned = scope?.binding ?? stateOf(unitKeyOf(unit)).active?.generation.scope?.binding;
          const mismatch = bindingMismatch(pinned, binding);
          return mismatch === undefined && (binding === undefined || scope !== undefined)
            ? Result.succeed(true as const)
            : Result.fail(invalid(mismatch ?? SCOPE_MISMATCH));
        }),
      );

    /**
     * Begins a generation key that is not the staged one. A key whose rows are still resident
     * resumes them, as the SQL scope and index rows of that key are still there.
     */
    const beginTransition = Effect.fn('CoreSearchStructuredStore.beginMemory')(function* beginMemoryGeneration(
      command: BeginCommand,
      snapshot: ProjectionWrite,
      context: OutboxWorkerHandlerContext,
      binding: CoreSearchStructuredBinding | undefined,
      before: CoreSearchGenerationState,
    ) {
      const unit = unitOf(command);
      const key = unitKeyOf(unit);
      const state = stateOf(key);
      const resident = state.retired.find(({ generation }) => generation.generationKey === command.generationKey);
      if (
        command.generationKey === before.activeGenerationKey ||
        BigInt(command.expectedActiveRevision) !== BigInt(before.activeRevision) ||
        BigInt(command.expectedInvalidationRevision) !== BigInt(before.invalidationRevision) ||
        BigInt(command.rebuildVersion) <= BigInt(before.latestProjectionVersion)
      ) {
        return yield* invalid('Core Search generation begin has a stale active fence or version');
      }
      if (resident !== undefined && retirementStarted(resident)) {
        return yield* unavailable(GENERATION_RETIRING);
      }
      if (resident !== undefined && resident.generation.scope?.binding.fingerprint !== binding?.fingerprint) {
        // The resident rows were built under another profile than the one this begin would pin.
        return yield* invalid(SCOPE_MISMATCH);
      }
      return yield* settled(inner.rebuildGeneration(snapshot, context), unit, context, (after) => {
        if (after.stage?.generationKey === command.generationKey && after.stage.status === 'staging') {
          // A new generation key supersedes an incomplete staging; its rows wait for retirement.
          const resumed = resident?.generation;
          let staging = resumed ?? beginGeneration(command.generationKey, binding);
          if (binding !== undefined && resumed?.scope !== undefined) {
            staging = { ...resumed, scope: { ...resumed.scope, binding } };
          }
          units.set(key, {
            ...state,
            retired: withRetired(
              state.retired.filter((retired) => retired !== resident),
              state.staging?.generation,
            ),
            staging: { generation: staging, manifest: command },
          });
        }
      });
    });

    const stageTransition = Effect.fn('CoreSearchStructuredStore.stageMemory')(function* stageMemoryGeneration(
      command: Extract<CoreSearchGenerationCommand, { readonly kind: 'stage' }>,
      snapshot: ProjectionWrite,
      context: OutboxWorkerHandlerContext,
      before: CoreSearchGenerationState,
    ) {
      const unit = unitOf(command);
      const key = unitKeyOf(unit);
      const state = stateOf(key);
      const staged = state.staging;
      if (staged?.generation.generationKey !== command.generationKey) {
        return yield* inner.rebuildGeneration(snapshot, context);
      }
      const newPage = canIndexPage(command, before, staged.manifest);
      const possibleReplay = before.stage !== undefined && command.page === before.stage.nextPage - 1;
      if (!newPage && !possibleReplay) {
        return yield* inner.rebuildGeneration(snapshot, context);
      }
      if (newPage && staged.generation.scope !== undefined) {
        yield* Effect.fromResult(validatePageBudget(command.documents));
      }
      const binding = yield* Effect.fromResult(bindingOf(unit));
      const { generation: staging, manifest } = staged;
      const mismatch = bindingMismatch(staging.scope?.binding, binding);
      if (mismatch !== undefined) {
        return yield* invalid(mismatch);
      }
      if (!newPage) {
        return yield* inner.rebuildGeneration(snapshot, context);
      }
      const { page } = command;
      const lexicon = yield* Effect.fromResult(generationLexicon(staging));
      const pageResources = new Set<string>();
      yield* Effect.forEach(
        command.documents,
        Effect.fn('CoreSearchStructuredStore.validateStagedDocument')(function* validateStagedDocument(document) {
          yield* Effect.fromResult(validateCoreSearchProjectionDocument(document, command));
          yield* Effect.fromResult(validateCoreSearchStructuredDocument(document, binding));
          if (BigInt(document.projectionVersion) > BigInt(manifest.rebuildVersion)) {
            return yield* invalid('Core Search staged document exceeds the generation version');
          }
          const { resourceId } = document.ref;
          if (staging.entryVersions.has(resourceId) || pageResources.has(resourceId)) {
            return yield* invalid(DUPLICATE_RESOURCE);
          }
          pageResources.add(resourceId);
          return true;
        }),
        { concurrency: 1, discard: true },
      );
      const next = yield* Effect.fromResult(indexIn(staging, command.documents, Option.getOrUndefined(lexicon)));
      return yield* settled(inner.rebuildGeneration(snapshot, context), unit, context, (after) => {
        if (after.stage?.generationKey === command.generationKey && after.stage.nextPage === page + 1) {
          units.set(key, { ...state, staging: { ...staged, generation: next } });
        }
      });
    });

    const transition = Effect.fn('CoreSearchStructuredStore.transitionMemory')(function* transitionMemoryGeneration(
      command: CoreSearchGenerationCommand,
      snapshot: ProjectionWrite,
      context: OutboxWorkerHandlerContext,
    ) {
      const unit = unitOf(command);
      const key = unitKeyOf(unit);
      // The worker is authenticated before any profile, lexicon or document of the slice is used.
      const before = yield* inner.readGenerationForWorker(unit, context);
      if (command.kind === 'stage') {
        return yield* stageTransition(command, snapshot, context, before);
      }
      const state = stateOf(key);
      const staged = state.staging;
      const binding = yield* Effect.fromResult(bindingOf(unit));
      if (staged === undefined || staged.generation.generationKey !== command.generationKey) {
        if (command.kind === 'activate' && state.active?.generation.generationKey === command.generationKey) {
          const mismatch = bindingMismatch(state.active.generation.scope?.binding, binding);
          if (mismatch !== undefined) {
            return yield* invalid(mismatch);
          }
        }
        return command.kind === 'begin'
          ? yield* beginTransition(command, snapshot, context, binding, before)
          : yield* inner.rebuildGeneration(snapshot, context);
      }
      const { generation: staging } = staged;
      const mismatch = bindingMismatch(staging.scope?.binding, binding);
      if (mismatch !== undefined) {
        return yield* invalid(mismatch);
      }
      if (command.kind === 'begin') {
        return yield* inner.rebuildGeneration(snapshot, context);
      }
      // Every live document and structured entry of the generation is one of the staged documents.
      if (
        staging.liveDocumentIds.size !== command.expectedDocumentCount ||
        (staging.scope !== undefined && staging.scope.documents.size !== command.expectedDocumentCount)
      ) {
        return yield* invalid(SCOPE_MISMATCH);
      }
      const { active, retired } = state;
      return yield* settled(inner.rebuildGeneration(snapshot, context), unit, context, (after) => {
        if (
          after.activeGenerationKey === command.generationKey &&
          BigInt(after.activeRevision) === BigInt(before.activeRevision) + 1n
        ) {
          units.set(key, {
            active: activate(staging, after.activeRevision),
            retired: withRetired(retired, active?.generation),
          });
        }
      });
    });

    const rebuildGeneration: CoreSearchProjectionStoreService['rebuildGeneration'] = (input, context) =>
      Effect.suspend(() => Effect.fromResult(detach(input))).pipe(
        Effect.flatMap((snapshot) => {
          const decoded = decodeCommand(snapshot);
          // A command that does not decode is refused by the projection store with its own reason.
          return Result.isFailure(decoded)
            ? inner.rebuildGeneration(snapshot, context)
            : locked(unitKeyOf(decoded.success), transition(decoded.success, snapshot, context));
        }),
      );

    const change = Effect.fn('CoreSearchStructuredStore.changeMemory')(function* changeMemoryProjection(
      authenticated: Effect.Success<ReturnType<typeof prepareCoreSearchProjectionChange>>,
      unit: CoreSearchProjectionUnit,
      detached: Result.Result<ProjectionWrite, CoreSearchProjectionInvalid>,
      context: OutboxWorkerHandlerContext,
    ) {
      const key = unitKeyOf(unit);
      // Invalidation authenticates the worker and closes reads before the change is decoded.
      const fence = yield* inner.invalidate({ ...unit, changeKey: authenticated.changeKey }, context);
      const mutation = yield* authenticated.decode;
      // The change decoded from this snapshot, so the projection store commits what is indexed.
      const snapshot = yield* Effect.fromResult(detached);
      const before = yield* inner.readGenerationForWorker(unit, context);
      if (fence.invalidationRevision !== before.invalidationRevision) {
        return yield* invalid('Core Search change lost its invalidation fence to a newer observation');
      }
      const { projectionVersion, ref } = mutation.kind === 'upsert' ? mutation.document : mutation;
      if (BigInt(projectionVersion) <= BigInt(before.rebuildVersion)) {
        return yield* inner.applyChange(snapshot, context);
      }
      const binding = yield* Effect.fromResult(bindingOf(unit));
      const mismatch = bindingMismatch(stateOf(key).active?.generation.scope?.binding, binding);
      if (mismatch !== undefined) {
        return yield* invalid(mismatch);
      }
      const tracked = trackedOf(key, before);
      if (tracked === undefined) {
        // The index is not the store's active generation: nothing to keep, and reads stay closed.
        return yield* inner.applyChange(snapshot, context);
      }
      if (mutation.kind === 'upsert') {
        yield* Effect.fromResult(
          validateCoreSearchStructuredDocument(mutation.document, tracked.generation.scope?.binding),
        );
      }
      const priorVersion = tracked.generation.entryVersions.get(ref.resourceId);
      if (priorVersion !== undefined && BigInt(priorVersion) > BigInt(projectionVersion)) {
        return yield* invalid('Core Search registered change is older than its persisted technical version');
      }
      let next: Generation;
      if (mutation.kind === 'upsert') {
        const lexicon = yield* Effect.fromResult(generationLexicon(tracked.generation));
        next = yield* Effect.fromResult(
          indexIn(tracked.generation, [mutation.document], Option.getOrUndefined(lexicon)),
        );
      } else {
        next = withoutDocument(tracked.generation, ref.resourceId, projectionVersion);
      }
      return yield* settled(inner.applyChange(snapshot, context), unit, context, (after) => {
        // The active revision advances by one exactly when the projection store applied the mutation.
        if (BigInt(after.activeRevision) === BigInt(before.activeRevision) + 1n) {
          units.set(key, { ...stateOf(key), active: activate(next, after.activeRevision) });
        }
      });
    });

    const applyChange: CoreSearchProjectionStoreService['applyChange'] = Effect.fn(
      'CoreSearchStructuredStore.applyChangeMemory',
    )(function* applyStructuredChange(input, context) {
      const detached = detach(input);
      // A write that cannot be copied still names its change: it is authenticated, closes reads and fails.
      const authenticated = yield* detached.pipe(
        Result.getOrElse(() => input),
        prepareCoreSearchProjectionChange,
      );
      const { projection, ref } = authenticated;
      const unit = { moduleId: ref.moduleId, projection, resourceType: ref.resourceType, tenantId: ref.tenantId };
      return yield* locked(unitKeyOf(unit), change(authenticated, unit, detached, context));
    });

    const invalidate: CoreSearchProjectionStoreService['invalidate'] = (input, context) =>
      Effect.suspend(() => Effect.fromResult(detach(input))).pipe(
        Effect.flatMap((snapshot) => {
          const parsed = decodeInvalidation(snapshot);
          const write = inner.invalidate(snapshot, context);
          return Result.isFailure(parsed) ? write : locked(unitKeyOf(parsed.success), write);
        }),
      );

    const verifiedCheckpoint = Effect.fn('CoreSearchStructuredStore.checkpointMemory')(
      function* checkpointMemoryProjection(
        unit: CoreSearchProjectionUnit,
        snapshot: ProjectionWrite,
        context: OutboxWorkerHandlerContext,
      ) {
        // Authenticates the worker; the fence only advances for a scope that passes `verifyActive`.
        const generation = yield* inner.readGenerationForWorker(unit, context);
        yield* Effect.fromResult(verifyActive(unit, generation));
        return yield* inner.checkpoint(snapshot, context);
      },
    );

    const checkpoint: CoreSearchProjectionStoreService['checkpoint'] = (input, context) =>
      Effect.suspend(() => Effect.fromResult(detach(input))).pipe(
        Effect.flatMap((snapshot) => {
          const decoded = decodeCheckpoint(snapshot);
          // A checkpoint that does not decode is refused by the projection store with its own reason.
          return Result.isFailure(decoded)
            ? inner.checkpoint(snapshot, context)
            : locked(unitKeyOf(decoded.success), verifiedCheckpoint(unitOf(decoded.success), snapshot, context));
        }),
      );

    const openPublicScope = Effect.fnUntraced(function* openPublicScope(
      request: Pick<typeof CoreSearchStructuredPageRequestSchema.Type, 'unit' | 'profileFingerprint'>,
      scope: OperationalScope,
      constraint: CoreSearchStructuredReadConstraint | undefined,
    ) {
      const generation = yield* inner.readGeneration(request.unit, scope);
      const { active } = stateOf(unitKeyOf(request.unit));
      const binding = Result.getOrUndefined(bindingOf(request.unit));
      const indexed = active?.generation.scope;
      const view = active?.view;
      if (
        active === undefined ||
        indexed === undefined ||
        view === undefined ||
        binding === undefined ||
        !fenceOpen(generation, active) ||
        request.profileFingerprint !== binding.fingerprint
      ) {
        return yield* unavailable();
      }
      const mismatch = bindingMismatch(indexed.binding, binding);
      if (mismatch !== undefined) {
        return yield* unavailable(mismatch);
      }
      if (!coreSearchStructuredSliceReadable(binding.lexicalScope, scope)) {
        return yield* unavailable();
      }
      if (
        constraint !== undefined &&
        (!matchesStructuredReadFence(constraint, generation) ||
          constraint.publishedResourceIds.length !== indexed.documents.size ||
          !constraint.publishedResourceIds.every((id) => indexed.documents.has(id)))
      ) {
        return yield* unavailable();
      }
      const { scopeId } = indexed;
      const { profile } = binding;
      const readiness = Option.getOrUndefined(decodeReadiness(dictionary?.readiness));
      if (
        profile.analyzer.kind === 'morphology' &&
        (readiness?.kind !== 'ready' || !sameMorphologyIdentity(readiness.identity, profile.analyzer.identity))
      ) {
        return yield* unavailable();
      }
      const lexicon = yield* Effect.fromResult(lexiconOf(profile));
      return { binding, generation, lexicon, profile, scopeId, ...publicView(indexed, view, constraint) };
    });

    const readFacetDictionary: CoreSearchStructuredStoreService['readFacetDictionary'] = Effect.fn(
      'CoreSearchStructuredStore.readFacetDictionaryMemory',
    )(function* readFacetDictionary(input, scope, supplied) {
      const [constraint, request] = yield* Effect.all(
        [snapshotStructuredReadConstraint(supplied), decodeFacetRequest(input)],
        { concurrency: 1 },
      );
      const { generation, scopeId, view } = yield* openPublicScope(request, scope, constraint);
      const { activeRevision, invalidationRevision } = generation;
      const basis = { activeRevision, invalidationRevision, scopeId };
      return { basis, entries: facetManifestEntries(view.facetManifest, request.binding) };
    });

    /**
     * One page of a public unit at its active revision, and the resource ids of the entries it read from; the hits are
     * the reader's own copies. A group read beside a page names that page's entries (`pageEntries`): a document is a
     * candidate only while each resource id it requires is one of them and none is one the group withholds
     * (`withheld`). A unit that requires page entries is never read as the page, and only such a unit withholds any.
     */
    const readPublicPage = Effect.fnUntraced(function* readPublicPage(
      request: CoreSearchStructuredPageRequest,
      scope: OperationalScope,
      constraint?: CoreSearchStructuredReadConstraint,
      beside?: { readonly pageEntries: ReadonlySet<string>; readonly withheld: ReadonlySet<string> | undefined },
    ) {
      const { binding, generation, keyIds, lexicon, profile, scopeId, view } = yield* openPublicScope(
        request,
        scope,
        constraint,
      );
      if (profile.requiresPageEntries === true && beside === undefined) {
        return yield* invalid(STRUCTURED_GROUP_ONLY_REASON);
      }
      if (profile.requiresPageEntries !== true && beside?.withheld !== undefined) {
        return yield* invalid(STRUCTURED_WITHHELD_UNREQUIRED_REASON);
      }
      const documents =
        beside === undefined
          ? view.documents
          : view.documents.filter(
              ({ requiredResourceIds }) =>
                requiredResourceIds.every((id) => beside.pageEntries.has(id)) &&
                !requiredResourceIds.some((id) => beside.withheld?.has(id) === true),
            );
      const compiled = yield* compileStructuredQuery({
        approvedResourceIds: constraint?.resourceIds,
        lexicalScope: binding.lexicalScope,
        lexicon: Option.getOrUndefined(lexicon),
        profile,
        request,
        scope,
        scopeId,
        typo: view.typo,
      });
      // The SQL path refuses a candidate query over its caps; the evaluator itself needs no prefilter.
      yield* Effect.fromResult(finalizeStructuredPrefilter({ compiled, keyIds }));
      const page = yield* Effect.fromResult(
        evaluateStructuredPage(
          {
            activeRevision: generation.activeRevision,
            documents,
            invalidationRevision: generation.invalidationRevision,
            profile,
            scopeId,
            typoTerms: view.typoTerms,
          },
          compiled,
          request,
        ),
      );
      // The evaluator returns the documents of the index itself; a reader gets its own copies.
      return {
        entries: new Set(view.documents.map(({ resourceId }) => resourceId)),
        page: { ...page, hits: structuredClone(page.hits) },
      };
    });

    const queryPage: CoreSearchStructuredStoreService['queryPage'] = Effect.fn(
      'CoreSearchStructuredStore.queryPageMemory',
    )(function* queryStructuredPage(input, scope, supplied, groupInput) {
      const [constraint, request, groups] = yield* Effect.all(
        [
          snapshotStructuredReadConstraint(supplied),
          decodeRequest(input).pipe(Effect.mapError(invalidRequest('Core Search structured page request is invalid'))),
          decodeGroups(groupInput ?? []).pipe(
            Effect.mapError(invalidRequest('Core Search structured group page request is invalid')),
          ),
        ],
        { concurrency: 1 },
      );
      const { entries, page } = yield* readPublicPage(request, scope, constraint);
      if (groups.length === 0) {
        return page;
      }
      const groupPages = yield* Effect.forEach(
        groups,
        (group) =>
          readPublicPage(coreSearchStructuredGroupPageRequest(group), scope, undefined, {
            pageEntries: entries,
            withheld: group.withheld === undefined ? undefined : new Set(group.withheld),
          }).pipe(Effect.map((read) => groupPageOf(read.page))),
        { concurrency: 1 },
      );
      return { ...page, groups: groupPages };
    });

    const retire = Effect.fn('CoreSearchStructuredStore.retireMemory')(function* retireMemoryGenerations(
      unit: CoreSearchProjectionUnit,
      maxRows: number,
      context: OutboxWorkerHandlerContext,
    ) {
      // Same registered worker authority as every generation write.
      yield* inner.readGenerationForWorker(unit, context);
      const key = unitKeyOf(unit);
      const state = stateOf(key);
      // The queue holds superseded and abandoned generations only, never the active or staging one.
      const { deletedRows, retired } = retireRows(state.retired, maxRows);
      units.set(key, { ...state, retired });
      return { deletedRows, done: retired.length === 0 };
    });

    const retireGenerations: CoreSearchStructuredStoreService['retireGenerations'] = Effect.fn(
      'CoreSearchStructuredStore.retireGenerationsMemory',
    )(function* retireStructuredGenerations(input, context) {
      const { maxRows } = input;
      if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > STRUCTURED_MAX_RETIRE_ROWS) {
        return yield* invalid('Core Search generation retirement needs a row bound between 1 and 10000');
      }
      const unit = yield* decodeProjectionUnit(input.unit);
      return yield* locked(unitKeyOf(unit), retire(unit, maxRows, context));
    });

    const verifyBinding = (unit: CoreSearchProjectionUnit, generation: Generation) =>
      bindingOf(unit).pipe(
        Result.flatMap((binding): Result.Result<true, CoreSearchProjectionInvalid> => {
          const mismatch = bindingMismatch(generation.scope?.binding, binding);
          return mismatch === undefined ? Result.succeed(true) : Result.fail(invalid(mismatch));
        }),
      );

    const prepareCoveredActivation = (
      unit: CoreSearchProjectionUnit,
      command: CoreSearchCoveredActivation,
      revision: string,
      tombstones: ReadonlyMap<string, string>,
    ) => {
      const key = unitKeyOf(unit);
      const { active, retired, staging } = stateOf(key);
      if (
        staging?.generation.generationKey !== command.generationKey ||
        staging.generation.liveDocumentIds.size !== command.expectedDocumentCount ||
        (staging.generation.scope !== undefined &&
          staging.generation.scope.documents.size !== command.expectedDocumentCount)
      ) {
        return Result.fail(invalid(SCOPE_MISMATCH));
      }
      const binding = verifyBinding(unit, staging.generation);
      if (Result.isFailure(binding)) {
        return Result.fail(binding.failure);
      }
      const generation = {
        ...staging.generation,
        entryVersions: new Map([...staging.generation.entryVersions, ...tombstones]),
      };
      return Result.succeed(() => {
        units.set(key, {
          active: activate(generation, revision),
          retired: withRetired(retired, active?.generation),
        });
      });
    };

    const prepareCoveredChange = (
      unit: CoreSearchProjectionUnit,
      advanced: readonly CoreSearchCoveredChange['mutations'][number][],
      revision: string | undefined,
      before: CoreSearchGenerationState,
    ) => {
      const key = unitKeyOf(unit);
      const state = stateOf(key);
      const tracked = trackedOf(key, before);
      if (tracked === undefined) {
        return Result.fail(invalid(SCOPE_MISMATCH));
      }
      const binding = verifyBinding(unit, tracked.generation);
      if (Result.isFailure(binding)) {
        return Result.fail(binding.failure);
      }
      if (revision === undefined) {
        return Result.succeed(null);
      }
      const removals = advanced.flatMap((mutation) =>
        mutation.kind === 'delete'
          ? [{ resourceId: mutation.ref.resourceId, version: mutation.projectionVersion }]
          : [],
      );
      const generation = removeGenerationDocuments(tracked.generation, removals);
      const upserts = advanced.flatMap((mutation) => (mutation.kind === 'upsert' ? [mutation.document] : []));
      const next =
        upserts.length === 0
          ? Result.succeed(generation)
          : generationLexicon(generation).pipe(
              Result.flatMap((lexicon) => indexIn(generation, upserts, Option.getOrUndefined(lexicon))),
            );
      return next.pipe(
        Result.map((nextGeneration) => {
          const prepared = { ...state, active: activate(nextGeneration, revision) };
          return () => {
            units.set(key, prepared);
          };
        }),
      );
    };

    const prepareStagingPatch = (unit: CoreSearchProjectionUnit, patch: CoreSearchStagingPatch) => {
      const key = unitKeyOf(unit);
      const state = stateOf(key);
      const { staging } = state;
      if (staging?.generation.generationKey !== patch.generationKey) {
        return Result.fail(invalid(SCOPE_MISMATCH));
      }
      const binding = verifyBinding(unit, staging.generation);
      if (Result.isFailure(binding)) {
        return Result.fail(binding.failure);
      }
      const generation = removeGenerationDocuments(staging.generation, patch.deletes);
      if (generation.scope !== undefined) {
        const budget = validatePageBudget(patch.documents);
        if (Result.isFailure(budget)) {
          return Result.fail(budget.failure);
        }
      }
      return generationLexicon(generation).pipe(
        Result.flatMap((lexicon) => indexIn(generation, patch.documents, Option.getOrUndefined(lexicon))),
        Result.map((next) => () => {
          units.set(key, { ...state, staging: { ...staging, generation: next } });
        }),
      );
    };

    const coordinateCatchUp: InMemoryCoreSearchStructuredSearch['coordinateCatchUp'] = (owner) => ({
      activateCovered: Effect.fn('CoreSearchStructuredStore.activateCoveredMemory')(
        function* activateCovered(input, context) {
          const command = yield* admitCoreSearchCatchUpCommand(CoreSearchCoveredActivationSchema, input);
          const unit = unitOf(command);
          const key = unitKeyOf(unit);
          return yield* locked(
            key,
            owner.activateCovered(
              command,
              context,
              (revision, tombstones) => prepareCoveredActivation(unit, command, revision, tombstones),
              (state) => {
                const tracked = trackedOf(key, state);
                return tracked === undefined
                  ? Result.fail(invalid(SCOPE_MISMATCH))
                  : verifyBinding(unit, tracked.generation);
              },
            ),
          );
        },
      ),
      applyCoveredChange: Effect.fn('CoreSearchStructuredStore.applyCoveredChangeMemory')(
        function* applyCoveredChange(input, context) {
          const command = yield* admitCoreSearchCatchUpCommand(CoreSearchCoveredChangeSchema, input);
          const [first] = command.mutations;
          const ref = first.kind === 'upsert' ? first.document.ref : first.ref;
          const unit = unitOf({ ...ref, projection: first.projection });
          return yield* locked(unitKeyOf(unit), owner.applyCoveredChange(command, context, prepareCoveredChange));
        },
      ),
      patchStaging: Effect.fn('CoreSearchStructuredStore.patchStagingMemory')(function* patchStaging(input, context) {
        const patch = yield* admitCoreSearchCatchUpCommand(CoreSearchStagingPatchSchema, input);
        const unit = unitOf(patch);
        return yield* locked(
          unitKeyOf(unit),
          owner.patchStaging(patch, context, () => prepareStagingPatch(unit, patch)),
        );
      }),
    });

    return Object.freeze({
      coordinateCatchUp,
      projectionStore: Object.freeze({
        apply: inner.apply,
        applyChange,
        checkpoint,
        invalidate,
        queryCandidates: inner.queryCandidates,
        queryPage: inner.queryPage,
        readGeneration: inner.readGeneration,
        readGenerationForWorker: Effect.fnUntraced(function* readGenerationForWorker(
          input: ProjectionWrite,
          context: OutboxWorkerHandlerContext,
        ) {
          const unit = yield* decodeProjectionUnit(input);
          const state = yield* inner.readGenerationForWorker(unit, context);
          const manifest = trackedOf(unitKeyOf(unit), state)?.view?.facetManifest;
          return manifest !== null && manifest !== undefined && manifest.kind !== 'invalid'
            ? { ...state, facetDictionaryBinding: manifest.binding }
            : state;
        }),
        readRebuildPageForWorker: inner.readRebuildPageForWorker,
        rebuildGeneration,
        replace: inner.replace,
      }),
      structuredStore: Object.freeze({ queryPage, readFacetDictionary, retireGenerations }),
    });
  },
);

/*
 * The in-memory staff corpus: the oracle of the unified OntOS Search corpus. One scope holds the
 * entries of every registered unit, each with its unit epoch and visibility columns; the identity
 * of an entry is (unit, resource id). Each registered unit keeps its company scope (F-8) and its
 * registration fingerprint, and an entry whose legal entity presence contradicts its unit is
 * refused. A write is one atomic step, as the owner's write through the Core routine is part of
 * the owner's business transaction: a revoked or reassigned row is invisible from the write on, in
 * the serving and in the building epoch alike. A read applies the caller's authorization (only the
 * decisions taken under a unit's current registration), and hidden field parts first and then runs
 * the same compiler and evaluator as every other read, over the caller-visible population only:
 * typo statistics and dictionary ids come from that population, so hidden entries and hidden text
 * cannot change an answer.
 *
 * `provision` is the oracle of `provisionOntosSearchStaffCorpus`: it reconciles one module's units
 * with its complete current registration set. An identical registration keeps its unit, epochs and
 * entries; a changed one is a new incarnation without an epoch and without the old entries; a
 * withdrawn one is gone. Each provisioned incarnation has an id of its own, never reused within the
 * corpus. Epoch tokens come from one sequence shared by every unit of every in-memory staff corpus
 * (as the one PostgreSQL sequence serves every unit, tenant and corpus generation), so no token is
 * ever handed out twice, and a token of another incarnation, build or corpus never names a build.
 *
 * Company authority is judged before any version (F-8): every write names the owner of its
 * resource, fitting the unit's company scope; a stored resource keeps its owner after deletion; a
 * company-selected scope never touches a resource another company owns, and a tombstone must name
 * the stored owner in every target epoch. Backfill, begin and flip run tenant-wide.
 */

export interface InMemoryCoreSearchStaffCorpusInput {
  /** The neutral OntOS Search profile of the corpus and its lexical scope (`ontos-search`, the corpus tenant). */
  readonly binding: CoreSearchStructuredBinding;
  /** Identity of the corpus scope; every page request names exactly this unit. */
  readonly corpus: CoreSearchProjectionUnit;
  /**
   * The in-memory stand-in of the owners' visibility functions: the record ids `sqlFunction` names
   * for `principalId` in `scope`. Absent: every owner function names nothing.
   */
  readonly ownerVisible?: (
    sqlFunction: string,
    principalId: string,
    scope: Pick<OperationalScope, 'legalEntityId' | 'tenantId'>,
  ) => ReadonlySet<string>;
  /**
   * The units offered to the corpus, as Core provisions them: only the admitted ones
   * (`admitCoreSearchStaffRegistration` is `indexed`) are registered, each with its declared
   * company scope and its registration fingerprint.
   */
  readonly units: readonly CoreSearchStaffUnitRegistration[];
}
/** One module's complete current registration set; an empty set withdraws every unit of the module. */
export interface InMemoryCoreSearchStaffProvisioning {
  readonly moduleKey: string;
  readonly registrations: readonly CoreSearchStaffUnitRegistration[];
}
export interface InMemoryCoreSearchStaffCorpus extends CoreSearchStaffCorpusService {
  /**
   * Reconciles the units of one module with its registration set and answers the admitted units of
   * the module without a serving epoch, in `coreSearchStaffUnitKey` order: the rebuild work the
   * reconciliation records. A registration of another module is invalid and changes nothing.
   */
  readonly provision: (
    input: InMemoryCoreSearchStaffProvisioning,
  ) => Effect.Effect<readonly CoreSearchStaffRebuildTarget[], CoreSearchProjectionInvalid>;
  /**
   * The writer service bound to one writer module key, as composition binds it: it carries the
   * registration fingerprints its units have when it is bound, and refuses every write and epoch
   * command of a unit registered under another one since (`CoreSearchStaffNotProvisioned`).
   */
  readonly writer: (writerModuleKey: string) => CoreSearchStaffWriterService;
}

interface StaffEntry {
  /** Canonical JSON of the decoded write without `rebuildEpoch`, to tell an exact replay from a conflicting one. */
  readonly content: string;
  /** Absent for a tombstone. */
  readonly document?: StructuredIndexDocument;
  readonly epoch: string;
  /** The legal entity owning the resource, kept on a tombstone as on an entry; absent: the tenant. */
  readonly owner?: string;
  readonly unitKey: string;
  readonly version: string;
}
interface StaffEpochs {
  readonly building?: string;
  readonly serving: string;
}
/** A registered unit: the module it belongs to, its company scope and its registration fingerprint. */
interface StaffRegistration {
  readonly fingerprint: string;
  readonly legalEntityScope: CoreSearchStaffLegalEntityScope;
  readonly moduleId: string;
  readonly unit: CoreSearchStaffUnitInput;
}
/** A provisioned incarnation of a unit: its registration and its own id. */
interface StaffIncarnation extends StaffRegistration {
  readonly incarnation: string;
}
type StaffUpsert = Extract<CoreSearchStaffEntryWrite, { readonly kind: 'upsert' }>;

const STAFF_SCOPE_ID = '1';
const STAFF_CONSUMER = 'ontos-search';
const NO_EPOCHS: StaffEpochs = { serving: CORE_SEARCH_STAFF_NO_EPOCH };
const decodeStaffWrite = Schema.decodeUnknownResult(CoreSearchStaffEntryWriteSchema, ERROR_ON_EXCESS);
const decodeStaffAliasWrite = Schema.decodeUnknownResult(CoreSearchStaffAliasWriteSchema, ERROR_ON_EXCESS);
const decodeStaffEpochCommand = Schema.decodeUnknownResult(CoreSearchStaffEpochCommandSchema, ERROR_ON_EXCESS);
const decodeProjectionDocument = Schema.decodeUnknownResult(CoreSearchProjectionDocumentSchema, ERROR_ON_EXCESS);
const staffEntryKey = (unitKey: string, epoch: string, resourceId: string): string =>
  coreSearchStableJson([unitKey, epoch, resourceId]);
const epochsOf = ({ building, serving }: StaffEpochs): CoreSearchStaffEpochState =>
  building === undefined ? { servingEpoch: serving } : { buildingEpoch: building, servingEpoch: serving };
/** The content a replay is compared on: the write without its backfill marker. */
const contentOf = (write: CoreSearchStaffEntryWrite): string =>
  coreSearchStableJson(write.kind === 'upsert' ? Struct.omit(write, ['rebuildEpoch']) : write);
const STALE_WRITE = 'Core Search staff write is older than the stored entry';
const FOREIGN_TOMBSTONE = 'Core Search staff tombstone names another owner than the stored one of its resource';
const TENANT_WIDE_BACKFILL = 'Core Search staff backfill requires a tenant-wide scope';
const OUTSIDE_LEGAL_ENTITY = 'Core Search staff entry is outside the established legal entity';
const SCOPE_CONTRADICTION = 'Core Search staff entry contradicts the company scope of its unit';
const isPositiveBigint = Schema.is(CoreSearchPositiveBigintSchema);

/**
 * Whether one epoch takes a write (true) or keeps what it holds (false); a failure refuses the
 * whole write. A newer version is taken. An equal version is kept when it is the same content and
 * refused otherwise. An older version is refused from a live write and kept from a backfill, which
 * never replaces a newer entry or tombstone.
 */
const epochTakes = (
  prior: StaffEntry | undefined,
  write: CoreSearchStaffEntryWrite,
  content: string,
  backfill: boolean,
): Result.Result<boolean, CoreSearchProjectionInvalid> => {
  if (prior === undefined || BigInt(prior.version) < BigInt(write.version)) {
    return Result.succeed(true);
  }
  const kept = prior.version === write.version ? prior.content === content : backfill;
  return kept ? Result.succeed(false) : Result.fail(invalid(STALE_WRITE));
};
const documentUnitKey = ({ staff }: StructuredIndexDocument): string =>
  staff === undefined ? '' : coreSearchStaffUnitKey(staff.unit);

/**
 * Whether a company-scoped scope may touch an entry of `legalEntityId`: its own company's entry or
 * an entry without a legal entity. A tenant-wide scope may touch any.
 */
const withinScope = (scope: OperationalScope, legalEntityId: string | undefined): boolean =>
  scope.legalEntityId === undefined || legalEntityId === undefined || legalEntityId === scope.legalEntityId;

/**
 * `epochTakes` behind company authority, whatever the version: under a company-scoped scope, the
 * stored resource (entry or tombstone) must belong to that legal entity or to the tenant; a
 * tenant-wide scope may replace any. A tombstone must name exactly the stored owner.
 */
const epochJudges = (
  prior: StaffEntry | undefined,
  write: CoreSearchStaffEntryWrite,
  owner: string | undefined,
  content: string,
  scope: OperationalScope,
): Result.Result<boolean, CoreSearchProjectionInvalid> => {
  if (prior !== undefined && !withinScope(scope, prior.owner)) {
    return Result.fail(invalid(OUTSIDE_LEGAL_ENTITY));
  }
  if (prior !== undefined && write.kind === 'tombstone' && prior.owner !== owner) {
    return Result.fail(invalid(FOREIGN_TOMBSTONE));
  }
  return epochTakes(prior, write, content, write.kind === 'upsert' && write.rebuildEpoch !== undefined);
};

/** The epoch state an epoch command answers. */
const stateOfCommand = ({ state }: { readonly state: CoreSearchStaffEpochState }): CoreSearchStaffEpochState => state;
/** The last building epoch handed out by any in-memory staff corpus, as by one PostgreSQL sequence. */
const staffEpochSequence = Ref.makeUnsafe(0n);

/** The projection document an upsert is indexed as: its facts, and nothing of the legacy envelope. */
type ProjectionDocumentInput = {
  -readonly [
    Key in keyof typeof CoreSearchProjectionDocumentSchema.Encoded
  ]: (typeof CoreSearchProjectionDocumentSchema.Encoded)[Key];
};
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
  return decodeProjectionDocument(document).pipe(
    Result.mapError(() => invalid('Core Search staff entry is not a valid projection document')),
  );
};

/**
 * Builds the in-memory staff corpus. It is refused unless the binding's lexical scope is an
 * `ontos-search` scope of the corpus tenant: public and staff corpora never share a scope, and
 * every read, browse and code-only included, is bound to the corpus tenant by that scope. Only
 * units whose declaration `admitCoreSearchStaffUnit` indexes are registered. `writer(key)` is the
 * writer service composition binds to one writer module key.
 */
export const makeInMemoryCoreSearchStaffCorpus = Effect.fn('CoreSearchStaffCorpus.makeInMemory')(
  function* makeInMemoryStaffCorpus(
    input: InMemoryCoreSearchStaffCorpusInput,
  ): Effect.fn.Return<InMemoryCoreSearchStaffCorpus, CoreSearchProjectionInvalid> {
    const lexicons = Option.getOrUndefined(yield* Effect.serviceOption(StructuredMorphologyLexicons));
    const { binding, corpus } = input;
    const { profile } = binding;
    const lexicalTenant: string = binding.lexicalScope.tenantId;
    if (binding.lexicalScope.consumer !== STAFF_CONSUMER || lexicalTenant !== corpus.tenantId) {
      return yield* invalid('Core Search staff corpus needs an ontos-search lexical scope of its own tenant');
    }
    const admittedOf = (registrations: readonly CoreSearchStaffUnitRegistration[]) =>
      registrations.flatMap((registration): [string, StaffRegistration][] =>
        admitCoreSearchStaffRegistration(registration).kind === 'indexed'
          ? [
              [
                coreSearchStaffUnitKey(registration.unit),
                {
                  fingerprint: coreSearchStaffRegistrationFingerprint(registration, binding.fingerprint),
                  legalEntityScope: registration.declaration.legalEntityScope,
                  moduleId: registration.unit.moduleId,
                  unit: registration.unit,
                },
              ],
            ]
          : [],
      );
    /** The last incarnation id handed out: every provisioned incarnation has its own. */
    let lastIncarnation = 0;
    const incarnate = (registration: StaffRegistration): StaffIncarnation => {
      lastIncarnation += 1;
      return { ...registration, incarnation: String(lastIncarnation) };
    };
    const registered = new Map<string, StaffIncarnation>(
      admittedOf(input.units).map(([unitKey, registration]) => [unitKey, incarnate(registration)]),
    );
    const epochs = new Map<string, StaffEpochs>();
    const entries = new Map<string, StaffEntry>();
    /** The alias keys of each unit (by unit key): alias key to record key. */
    const aliases = new Map<string, Map<string, string>>();
    const aliasesComplete = new Set<string>();
    let keyIds: ReadonlyMap<string, number> = new Map();

    /** A missing or foreign lexicon never degrades to indexing or reading without morphology. */
    const lexicon = (): Result.Result<Option.Option<MorphologyLexicon>, CoreSearchProjectionUnavailableError> => {
      if (profile.analyzer.kind === 'none') {
        return Result.succeed(Option.none());
      }
      const resolved = lexicons?.resolve(profile.analyzer.identity);
      return resolved !== undefined && sameMorphologyIdentity(resolved.identity, profile.analyzer.identity)
        ? Result.succeed(Option.some(resolved))
        : Result.fail(unavailable());
    };

    /** The writer deployment: what a unit is registered as, and the module key it is bound to. */
    interface WriterDeployment {
      readonly fingerprints: ReadonlyMap<string, string>;
      readonly writerModuleKey: string;
    }

    /**
     * The tenant, then the bound writer, then the provisioned unit under the registration the writer
     * was deployed with, and its company scope.
     */
    const admitUnit = (
      unit: CoreSearchStaffUnit,
      scope: OperationalScope,
      deployment: WriterDeployment,
    ): Result.Result<
      { readonly legalEntityScope: CoreSearchStaffLegalEntityScope; readonly unitKey: string },
      CoreSearchProjectionInvalid | CoreSearchStaffNotProvisioned
    > => {
      if (scope.tenantId !== corpus.tenantId) {
        return Result.fail(invalid('Core Search staff corpus belongs to another tenant'));
      }
      if (unit.writerModuleKey !== deployment.writerModuleKey) {
        return Result.fail(invalid('Core Search staff unit belongs to another writer'));
      }
      const unitKey = coreSearchStaffUnitKey(unit);
      const current = registered.get(unitKey);
      if (current === undefined) {
        return Result.fail(
          new CoreSearchStaffNotProvisioned({
            code: 'core_search_staff_not_provisioned',
            reason: 'Core Search staff corpus has not provisioned this unit',
            unit,
          }),
        );
      }
      return current.fingerprint === deployment.fingerprints.get(unitKey)
        ? Result.succeed({ legalEntityScope: current.legalEntityScope, unitKey })
        : Result.fail(
            new CoreSearchStaffNotProvisioned({
              code: 'core_search_staff_not_provisioned',
              reason: 'Core Search staff corpus has provisioned another registration of this unit',
              unit,
            }),
          );
    };

    /** Drops every entry of one epoch of one unit, or of every epoch when `epoch` is absent. */
    const dropEntries = (unitKey: string, epoch?: string): void => {
      for (const [key, entry] of entries) {
        if (entry.unitKey === unitKey && (epoch === undefined || entry.epoch === epoch)) {
          entries.delete(key);
        }
      }
    };
    /** Drops every entry of one epoch of one unit; nothing when the unit builds no epoch. */
    const dropEpoch = (unitKey: string, epoch: string | undefined): void => {
      if (epoch !== undefined) {
        dropEntries(unitKey, epoch);
      }
    };
    /** Retires an incarnation: its epochs and every entry of them; the epoch allocator stays. */
    const retireIncarnation = (unitKey: string): void => {
      dropEntries(unitKey);
      epochs.delete(unitKey);
    };

    const applyProvisioning = (provisioning: InMemoryCoreSearchStaffProvisioning) =>
      Result.gen(function* applyStaffProvisioning() {
        const { moduleKey } = provisioning;
        if (provisioning.registrations.some(({ unit }) => unit.moduleId !== moduleKey)) {
          return yield* Result.fail(invalid('Core Search staff registration belongs to another module'));
        }
        const desired = new Map(admittedOf(provisioning.registrations));
        for (const [unitKey, current] of registered) {
          const next = desired.get(unitKey);
          if (current.moduleId === moduleKey && next?.fingerprint !== current.fingerprint) {
            // Withdrawn, or another incarnation: the old one is neither served nor written from now on.
            retireIncarnation(unitKey);
            registered.delete(unitKey);
          }
        }
        for (const [unitKey, next] of desired) {
          if (!registered.has(unitKey)) {
            registered.set(unitKey, incarnate(next));
          }
        }
        return [...desired.keys()]
          .filter((unitKey) => (epochs.get(unitKey) ?? NO_EPOCHS).serving === CORE_SEARCH_STAFF_NO_EPOCH)
          .toSorted(compareCoreSearchText)
          .flatMap((unitKey): CoreSearchStaffRebuildTarget[] => {
            const current = registered.get(unitKey);
            return current === undefined
              ? []
              : [
                  {
                    incarnation: current.incarnation,
                    registrationFingerprint: current.fingerprint,
                    unit: current.unit,
                  },
                ];
          });
      });

    /** The index document of an upsert, built against the dictionary ids it allocates. */
    const indexUpsert = (write: StaffUpsert) =>
      Result.gen(function* indexStaffUpsert() {
        const document = yield* staffProjectionDocument(write, corpus.tenantId);
        const allocated = new Map(keyIds);
        for (const valueKey of structuredDocumentValueKeys(write.structured)) {
          allocated.set(valueKey, allocated.get(valueKey) ?? allocated.size + 1);
        }
        const built = yield* buildStructuredIndexDocument({
          binding,
          document,
          keyIds: allocated,
          lexicon: Option.getOrUndefined(yield* lexicon()),
        });
        return { allocated, index: withOccurrences(built, write.structured, profile) };
      });

    /** Stores one entry of a resource in every epoch that takes the write. */
    const storeIn = (
      applying: readonly string[],
      unitKey: string,
      resourceId: string,
      entryOf: (epoch: string) => StaffEntry,
    ): void => {
      for (const epoch of applying) {
        entries.set(staffEntryKey(unitKey, epoch, resourceId), entryOf(epoch));
      }
    };

    /** One alias write: the pairs, then a move, then completion, as `core.search_structured_staff_alias`. */
    const applyAlias = (
      aliasInput: CoreSearchStaffAliasWriteInput,
      scope: OperationalScope,
      deployment: WriterDeployment,
    ) =>
      Result.gen(function* applyStaffAlias() {
        const write = yield* decodeStaffAliasWrite(aliasInput).pipe(
          Result.mapError(() => invalid('Core Search staff alias write is invalid')),
        );
        const pairs = write.aliases ?? [];
        if (new Set(pairs.map(({ aliasKey }) => aliasKey)).size !== pairs.length) {
          return yield* Result.fail(invalid('Core Search staff alias write names an alias key twice'));
        }
        const { unitKey } = yield* admitUnit(write.unit, scope, deployment);
        const unitAliases = aliases.get(unitKey) ?? new Map<string, string>();
        aliases.set(unitKey, unitAliases);
        for (const { aliasKey, recordKey } of pairs) {
          unitAliases.set(aliasKey, recordKey);
        }
        const { moved } = write;
        if (moved !== undefined) {
          for (const [aliasKey, recordKey] of unitAliases) {
            if (recordKey === moved.from) {
              unitAliases.set(aliasKey, moved.to);
            }
          }
        }
        if (write.complete === true) {
          aliasesComplete.add(unitKey);
        }
        const result: CoreSearchStaffAliasWriteResult = { complete: aliasesComplete.has(unitKey) };
        return result;
      });

    /** The alias keys of every unit by record key, as the page statement reads them. */
    const aliasIndex = (): ReadonlyMap<string, ReadonlyMap<string, readonly string[]>> =>
      new Map(
        [...aliases].map(([unitKey, unitAliases]) => {
          const byRecord = new Map<string, string[]>();
          for (const [aliasKey, recordKey] of unitAliases) {
            byRecord.set(recordKey, [...(byRecord.get(recordKey) ?? []), aliasKey]);
          }
          return [unitKey, byRecord] as const;
        }),
      );

    const applyWrite = (
      writeInput: CoreSearchStaffEntryWriteInput,
      scope: OperationalScope,
      deployment: WriterDeployment,
    ) =>
      Result.gen(function* applyStaffWrite() {
        const write = yield* decodeStaffWrite(writeInput).pipe(
          Result.mapError(() => invalid('Core Search staff write is invalid')),
        );
        const unit = write.kind === 'upsert' ? write.columns.unit : write.unit;
        const owner = write.kind === 'upsert' ? write.columns.legalEntityId : write.legalEntityId;
        const backfill = write.kind === 'upsert' ? write.rebuildEpoch : undefined;
        // A backfill writes every legal entity of the unit.
        if (backfill !== undefined && scope.legalEntityId !== undefined) {
          return yield* Result.fail(invalid(TENANT_WIDE_BACKFILL));
        }
        const { legalEntityScope, unitKey } = yield* admitUnit(unit, scope, deployment);
        const registration = input.units.find((candidate) => coreSearchStaffUnitKey(candidate.unit) === unitKey);
        if (
          write.kind === 'upsert' &&
          (write.columns.related ?? []).some(
            (related) => registration === undefined || !coreSearchStaffRelationDeclared(registration, related.unit),
          )
        ) {
          return yield* Result.fail(
            invalid('Core Search staff entry names a related unit its registration does not declare'),
          );
        }
        if (!coreSearchStaffLegalEntityFits(legalEntityScope, owner)) {
          return yield* Result.fail(invalid(SCOPE_CONTRADICTION));
        }
        if (!withinScope(scope, owner)) {
          return yield* Result.fail(invalid(OUTSIDE_LEGAL_ENTITY));
        }
        const state = epochs.get(unitKey) ?? NO_EPOCHS;
        if (backfill !== undefined && backfill !== state.building) {
          return yield* Result.fail(invalid('Core Search staff backfill names an epoch its unit is not building'));
        }
        const serving = state.serving === CORE_SEARCH_STAFF_NO_EPOCH ? [] : [state.serving];
        const targets =
          backfill === undefined ? [...serving, ...(state.building === undefined ? [] : [state.building])] : [backfill];
        const content = contentOf(write);
        // Every epoch judges the write, company authority first, before any epoch takes it.
        const takes = yield* Result.all(
          targets.map((epoch) =>
            epochJudges(entries.get(staffEntryKey(unitKey, epoch, write.resourceId)), write, owner, content, scope),
          ),
        );
        const applying = targets.filter((_, index) => takes[index] === true);
        if (applying.length === 0) {
          return { applied: false };
        }
        const entryOf = (epoch: string): StaffEntry =>
          owner === undefined
            ? { content, epoch, unitKey, version: write.version }
            : { content, epoch, owner, unitKey, version: write.version };
        if (write.kind === 'upsert') {
          const { allocated, index } = yield* indexUpsert(write);
          keyIds = allocated;
          // The index document carries the epoch it is stored in.
          storeIn(applying, unitKey, write.resourceId, (epoch) => ({
            ...entryOf(epoch),
            document: { ...index, staff: { ...write.columns, unitEpoch: epoch } },
          }));
        } else {
          storeIn(applying, unitKey, write.resourceId, entryOf);
        }
        return { applied: true };
      });

    /** One epoch command; a `begin` opens `nextEpoch` and answers it as `issued`. */
    const applyEpochCommand = (
      commandInput: CoreSearchStaffEpochCommandInput,
      scope: OperationalScope,
      deployment: WriterDeployment,
      nextEpoch: bigint,
    ) =>
      Result.gen(function* applyStaffEpochCommand() {
        const command = yield* decodeStaffEpochCommand(commandInput).pipe(
          Result.mapError(() => invalid('Core Search staff epoch command is invalid')),
        );
        const { unitKey } = yield* admitUnit(command.unit, scope, deployment);
        // An epoch change affects every legal entity of the unit.
        if (scope.legalEntityId !== undefined) {
          return yield* Result.fail(invalid('Core Search staff epoch change requires a tenant-wide scope'));
        }
        const state = epochs.get(unitKey) ?? NO_EPOCHS;
        if (
          command.kind === 'begin-first' &&
          (state.serving !== CORE_SEARCH_STAFF_NO_EPOCH || state.building !== undefined)
        ) {
          return {
            issued: null,
            state: state.serving === CORE_SEARCH_STAFF_NO_EPOCH ? epochsOf(state) : { servingEpoch: state.serving },
          };
        }
        if (command.kind !== 'flip') {
          // The next token of the one sequence: never one any unit, incarnation, build or corpus was given.
          const building = String(nextEpoch);
          // An exhausted sequence is refused before the abandoned building epoch is dropped.
          if (!isPositiveBigint(building)) {
            return yield* Result.fail(invalid('Core Search staff epochs are exhausted'));
          }
          dropEpoch(unitKey, state.building);
          const next: StaffEpochs = { building, serving: state.serving };
          epochs.set(unitKey, next);
          return { issued: nextEpoch, state: epochsOf(next) };
        }
        if (command.expectedEpoch !== state.serving || command.nextEpoch !== state.building) {
          return yield* Result.fail(invalid('Core Search staff epoch flip lost its compare-and-set'));
        }
        dropEpoch(unitKey, state.serving);
        const next: StaffEpochs = { serving: command.nextEpoch };
        epochs.set(unitKey, next);
        return { issued: null, state: epochsOf(next) };
      });

    const writer: InMemoryCoreSearchStaffCorpus['writer'] = (writerModuleKey) => {
      const deployment: WriterDeployment = {
        fingerprints: new Map(
          [...registered].flatMap(([unitKey, { fingerprint, unit }]) =>
            unit.writerModuleKey === writerModuleKey ? [[unitKey, fingerprint] as const] : [],
          ),
        ),
        writerModuleKey,
      };
      return Object.freeze({
        // The sequence advances exactly when a begin opened its next value.
        alias: (aliasInput, scope) =>
          Effect.suspend(() => Effect.fromResult(applyAlias(aliasInput, scope, deployment))),
        changeEpoch: (commandInput, scope) =>
          Ref.modify(staffEpochSequence, (last) => {
            const applied = applyEpochCommand(commandInput, scope, deployment, last + 1n);
            return [applied, Result.isSuccess(applied) ? (applied.success.issued ?? last) : last] as const;
          }).pipe(Effect.flatMap(Effect.fromResult), Effect.map(stateOfCommand)),
        write: (writeInput, scope) =>
          Effect.suspend(() => Effect.fromResult(applyWrite(writeInput, scope, deployment))),
      } satisfies CoreSearchStaffWriterService);
    };

    const provision: InMemoryCoreSearchStaffCorpus['provision'] = (provisioning) =>
      Effect.suspend(() => Effect.fromResult(applyProvisioning(provisioning)));

    const queryPage: CoreSearchStaffCorpusService['queryPage'] = Effect.fn('CoreSearchStaffCorpus.queryPageMemory')(
      function* queryStaffPage(requestInput, authorization, scope) {
        const request = yield* decodeRequest(requestInput).pipe(
          Effect.mapError(
            (failure) =>
              new CoreSearchProjectionInvalid({
                cause: { kind: failure._tag },
                code: INVALID_CODE,
                reason: 'Core Search structured page request is invalid',
              }),
          ),
        );
        if (unitKeyOf(request.unit) !== unitKeyOf(corpus)) {
          return yield* invalid('Core Search staff page request names another corpus');
        }
        if (
          request.profileFingerprint !== binding.fingerprint ||
          !coreSearchStructuredSliceReadable(binding.lexicalScope, scope)
        ) {
          return yield* unavailable();
        }
        const resolved = yield* Effect.fromResult(lexicon());
        // The caller's authorization within the scope's legal entity decides everything below.
        const effective = coreSearchStaffEffectiveAuthorization(authorization, scope);
        // Only decisions taken under a unit's current registration serve, before anything is read.
        const servable = coreSearchStaffRegisteredAuthorization(
          effective,
          new Map([...registered].map(([unitKey, { fingerprint }]) => [unitKey, fingerprint])),
        );
        const servableUnits = new Set(servable.units.map(({ unit }) => coreSearchStaffUnitKey(unit)));
        // One snapshot of the epochs, rows and dictionary ids: hits, counts and cursor are taken from it alone.
        const visibility: CoreSearchStaffVisibility = {
          authorization: servable,
          ownerVisible: (sqlFunction) => input.ownerVisible?.(sqlFunction, scope.principalId, scope) ?? new Set(),
          servingEpochs: new Map([...epochs].map(([unitKey, { serving }]) => [unitKey, serving])),
        };
        const servingOf = (unitKey: string): string =>
          servableUnits.has(unitKey)
            ? (visibility.servingEpochs.get(unitKey) ?? CORE_SEARCH_STAFF_NO_EPOCH)
            : CORE_SEARCH_STAFF_NO_EPOCH;
        const allocatedKeyIds = keyIds;
        const now = yield* Clock.currentTimeMillis;
        const documents = [...entries.values()]
          .flatMap(({ document }) => {
            const expiresAt = document?.staff?.expiresAtEpochMillis;
            return document === undefined || (expiresAt !== undefined && expiresAt <= now) ? [] : [document];
          })
          .toSorted(
            (left, right) =>
              compareCoreSearchText(left.resourceId, right.resourceId) ||
              compareCoreSearchText(documentUnitKey(left), documentUnitKey(right)),
          );
        // Statistics the compiler sees come from the caller-visible population, as the caller sees it.
        const visible = coreSearchStaffVisibleDocuments(documents, visibility, profile);
        const typoTerms = countTypoTerms(visible.map((document) => document.typoTerms));
        const dictionary = new Set(documents.flatMap((document) => document.typoTerms));
        const visibleValueKeys = new Set(
          visible.flatMap((document) => document.members.flatMap(({ valueKeys }) => valueKeys)),
        );
        const compiled = yield* compileStructuredQuery({
          lexicalScope: binding.lexicalScope,
          lexicon: Option.getOrUndefined(resolved),
          profile,
          request,
          scope,
          scopeId: STAFF_SCOPE_ID,
          typo: staffTypoSourceOf(STAFF_SCOPE_ID, dictionary, typoTerms),
        });
        yield* Effect.fromResult(
          finalizeStructuredPrefilter({
            compiled,
            keyIds: new Map([...allocatedKeyIds].filter(([valueKey]) => visibleValueKeys.has(valueKey))),
          }),
        );
        // The cursor binds what decides the population: the authorization and the serving epoch of
        // every authorized unit. Nothing of an entry, unit or epoch the caller may not see enters it.
        const authorizedEpochs = [...new Set(effective.units.map(({ unit }) => coreSearchStaffUnitKey(unit)))]
          .toSorted(compareCoreSearchText)
          .map((unitKey) => [unitKey, servingOf(unitKey)]);
        const bound = {
          ...compiled,
          fingerprint: coreSearchStableDigest([
            compiled.fingerprint,
            coreSearchStaffAuthorizationDigest(effective),
            authorizedEpochs,
          ]),
        };
        const page = yield* Effect.fromResult(
          evaluateStructuredPage(
            {
              activeRevision: CORE_SEARCH_STAFF_NO_EPOCH,
              aliases: aliasIndex(),
              documents,
              invalidationRevision: CORE_SEARCH_STAFF_NO_EPOCH,
              profile,
              scopeId: STAFF_SCOPE_ID,
              typoTerms,
              visibility,
            },
            bound,
            request,
          ),
        );
        // Effectively authorized units that serve nothing: unregistered, registered under another
        // registration than the decision, or registered without a serving epoch.
        const unavailableUnits = [
          ...new Map(effective.units.map(({ unit }) => [coreSearchStaffUnitKey(unit), unit])).entries(),
        ]
          .filter(([unitKey]) => servingOf(unitKey) === CORE_SEARCH_STAFF_NO_EPOCH)
          .toSorted(([left], [right]) => compareCoreSearchText(left, right))
          .map(([, unit]) => ({
            moduleId: unit.moduleId,
            resourceType: unit.resourceType,
            writerModuleKey: unit.writerModuleKey,
          }));
        const result: CoreSearchStaffPage = { ...page, hits: structuredClone(page.hits), unavailableUnits };
        return result;
      },
    );

    const queryReferencePage: CoreSearchStaffCorpusService['queryReferencePage'] = (...args) =>
      queryPage(...args).pipe(
        Effect.map(({ hits, ...page }) => ({
          ...page,
          references: hits.map(({ document: { ref, title } }) => ({ ref, title })),
        })),
      );
    return Object.freeze({ provision, queryPage, queryReferencePage, writer });
  },
);
