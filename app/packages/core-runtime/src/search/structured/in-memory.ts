import { Effect, Option, Result, Schema, Semaphore } from 'effect';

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
import { MorphologyDictionary, MorphologyReadinessSchema } from '../lexical/contracts.ts';
import { sameMorphologyIdentity } from '../lexical/prepare.ts';
import {
  CoreSearchCheckpointSchema,
  CoreSearchGenerationCommandSchema,
  CoreSearchInvalidationSchema,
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
import { compareCoreSearchText, coreSearchStableJson, CoreSearchStructuredPageRequestSchema } from './contracts.ts';
import type { CoreSearchStructuredProfile, CoreSearchStructuredStoreService } from './contracts.ts';
import { evaluateStructuredPage } from './evaluate.ts';
import {
  STRUCTURED_MAX_PAGE_CODES,
  STRUCTURED_MAX_PAGE_MEMBERS,
  STRUCTURED_MAX_RETIRE_ROWS,
  StructuredMorphologyLexicons,
} from './model.ts';
import type { MorphologyLexicon, StructuredIndexDocument, TypoCandidateSource } from './model.ts';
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

/** The structured rows of one generation. Never mutated: every write replaces it. */
interface Scope {
  readonly binding: CoreSearchStructuredBinding;
  /** The searchable entries: one per resource that currently has a document. */
  readonly documents: ReadonlyMap<string, StructuredIndexDocument>;
  /** Dictionary key id of every term value the scope has seen; ids are never reused. */
  readonly keyIds: ReadonlyMap<string, number>;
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
   * Rows left, per table in deletion order: codes, members, typo terms, keys, structured entries,
   * index entries, scope row.
   */
  readonly remaining: readonly number[];
}
interface ScopeView {
  /** Sorted by resource id in `compareCoreSearchText` order. */
  readonly documents: readonly StructuredIndexDocument[];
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

/** The slice dictionary is derived on the first typo lookup: most reads never probe it. */
const typoSourceOf = (scopeId: string, typoTerms: ReadonlyMap<string, number>): TypoCandidateSource => {
  let derived: ReadonlyMap<bigint, string[]> | undefined;
  return {
    lookup: (keys) =>
      Effect.sync(() => {
        derived ??= typoTermsByKey(scopeId, typoTerms);
        const termsByKey = derived;
        return [...new Set(keys.flatMap((key) => termsByKey.get(key) ?? []))].map((term) => ({
          documentFrequency: typoTerms.get(term) ?? 0,
          term,
        }));
      }),
  };
};

const viewOf = (scope: Scope): ScopeView => {
  const documents = [...scope.documents.values()].toSorted((left, right) =>
    compareCoreSearchText(left.resourceId, right.resourceId),
  );
  const typoTerms = countTypoTerms(documents.map((document) => document.typoTerms));
  return { documents, typo: typoSourceOf(scope.scopeId, typoTerms), typoTerms };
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
    for (const member of built.success.members) {
      for (const { facetUnit } of member.numbers) {
        numberKeys.add(facetUnit);
      }
    }
    for (const term of built.success.typoTerms) {
      typoTerms.add(term);
    }
    indexed.set(built.success.resourceId, built.success);
  }
  return Result.succeed({ ...scope, documents: indexed, keyIds, numberKeys, typoTerms });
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
  documents.delete(resourceId);
  return { ...generation, entryVersions, liveDocumentIds, scope: { ...scope, documents } };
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
      : { ...generation.scope, documents: new Map(generation.scope.documents) };
  for (const { resourceId, version } of removals) {
    if (version === undefined) {
      entryVersions.delete(resourceId);
    } else {
      entryVersions.set(resourceId, version);
    }
    liveDocumentIds.delete(resourceId);
    scope?.documents.delete(resourceId);
  }
  return scope === undefined
    ? { ...generation, entryVersions, liveDocumentIds }
    : { ...generation, entryVersions, liveDocumentIds, scope };
};

/** The physical rows of a generation, which are more than its searchable view after changes. */
const retiredRowsOf = ({ entryVersions, scope }: Generation): readonly number[] => {
  if (scope === undefined) {
    return [0, 0, 0, 0, 0, entryVersions.size, 0];
  }
  const documents = [...scope.documents.values()];
  return [
    sum(documents.map((document) => document.codes.length)),
    sum(documents.map((document) => document.members.length)),
    scope.typoTerms.size,
    scope.keyIds.size + scope.numberKeys.size,
    documents.length,
    entryVersions.size,
    1,
  ];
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
      const authenticated = yield* prepareCoreSearchProjectionChange(Result.getOrElse(detached, () => input));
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

    const queryPage: CoreSearchStructuredStoreService['queryPage'] = Effect.fn(
      'CoreSearchStructuredStore.queryPageMemory',
    )(function* queryStructuredPage(input, scope) {
      // A schema issue retains the submitted value; keep the error identity, not customer query text.
      const request = yield* decodeRequest(input).pipe(
        Effect.mapError(
          (failure) =>
            new CoreSearchProjectionInvalid({
              cause: { kind: failure._tag },
              code: INVALID_CODE,
              reason: 'Core Search structured page request is invalid',
            }),
        ),
      );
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
      const { keyIds, scopeId } = indexed;
      const { profile } = binding;
      const readiness = Option.getOrUndefined(decodeReadiness(dictionary?.readiness));
      if (
        profile.analyzer.kind === 'morphology' &&
        (readiness?.kind !== 'ready' || !sameMorphologyIdentity(readiness.identity, profile.analyzer.identity))
      ) {
        return yield* unavailable();
      }
      const lexicon = yield* Effect.fromResult(lexiconOf(profile));
      const compiled = yield* compileStructuredQuery({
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
            documents: view.documents,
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
      return { ...page, hits: structuredClone(page.hits) };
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
        readGenerationForWorker: inner.readGenerationForWorker,
        rebuildGeneration,
        replace: inner.replace,
      }),
      structuredStore: Object.freeze({ queryPage, retireGenerations }),
    });
  },
);
