import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

import { Clock, DateTime, Effect, Option, Order, Predicate, Ref, Result, Schema } from 'effect';
import { searchRowVisible, SearchTitleEvidenceSchema } from './visibility.ts';
import type { CoreSearchAuthorization, CoreSearchTextField } from './visibility.ts';
import { Hex } from 'effect/encoding';
import { PrincipalIdSchema } from '../access/ids.ts';
import type { OperationalScope } from '../operations/context.ts';
import { isVerifiedOutboxWorkerHandlerContext } from '../outbox/definition.ts';
import type { OutboxWorkerHandlerContext } from '../outbox/definition.ts';

import type {
  CoreSearchCoveredActivation,
  CoreSearchCoveredChange,
  CoreSearchStagingPatch,
} from './catch-up/contracts.ts';
import { LexicalScopeSchema, LexicalSlotSchema } from './lexical/contracts.ts';
import type { LexicalScope } from './lexical/contracts.ts';
import { encodeExactLexicalSurface, prepareExactLexicalSlots } from './lexical/exact.ts';
import type { ExactLexicalSlots } from './lexical/exact.ts';
import { normalizeLexicalText } from './lexical/text.ts';
import {
  CORE_SEARCH_MAX_COVERED_CHANGE_KEYS,
  CoreSearchProjectionInvalid,
  validatePatchedCoverage,
} from './projection-coverage.ts';
import type { CoreSearchCoverageInvalidation, CoreSearchStagingPatchReceipt } from './projection-coverage.ts';
import { CoreSearchProjectionStore, coreSearchQueryMatchesScope } from './projection-store.ts';
import type { CoreSearchProjectionStoreService } from './projection-store.ts';
import type { CoreSearchQueryRuntimeService } from './query-runtime.ts';
import {
  CoreSearchBoundedTextSchema,
  CoreSearchDigestSchema,
  CoreSearchModuleIdSchema,
  CoreSearchProjectionIdentitySchema,
  CoreSearchPositiveBigintSchema,
  CoreSearchProjectionUnitSchema,
  CoreSearchResourceIdSchema,
  CoreSearchResourceTypeSchema,
  CoreSearchRevisionSchema,
  CoreSearchStructuredDocumentSchema,
  compareCoreSearchText,
  coreSearchStableJson,
  coreSearchStructuredDocumentViolation,
  coreSearchStructuredProfileFingerprint,
  isCoreSearchPostgresText,
  CoreSearchTenantIdSchema,
  CoreSearchStructuredProfileSchema,
} from './structured/contracts.ts';
import type { CoreSearchStructuredProfile } from './structured/contracts.ts';

export {
  CoreSearchModuleIdSchema,
  CoreSearchProjectionIdentitySchema,
  CoreSearchProjectionUnitSchema,
} from './structured/contracts.ts';
export { CoreSearchProjectionInvalid } from './projection-coverage.ts';
export { CoreSearchProjectionStore } from './projection-store.ts';
export { CoreSearchQueryRuntime } from './query-runtime.ts';
export type { CoreSearchProjectionStoreService } from './projection-store.ts';
export type { CoreSearchQueryRuntimeService } from './query-runtime.ts';
export type { CoreSearchAuthorization, CoreSearchTextField } from './visibility.ts';

const boundedText = CoreSearchBoundedTextSchema;
const stableKey = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
);
const moduleId = CoreSearchModuleIdSchema;
const resourceId = CoreSearchResourceIdSchema;
const resourceType = CoreSearchResourceTypeSchema;
const selectedLegalEntityId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SelectedLegalEntityId'));
const tenantId = CoreSearchTenantIdSchema;
/** Projection, rebuild and expected versions: the one positive PostgreSQL `bigint` domain. */
const projectionVersion = CoreSearchPositiveBigintSchema;
type UnparsedCoreSearchInput = typeof Schema.Unknown.Type;

const projectionUnavailableReason = 'Core Search projection is temporarily unavailable';
const projectionUnavailableFields = {
  cause: Schema.optionalKey(Schema.Unknown),
  code: Schema.Literal('core_search_projection_unavailable'),
  reason: Schema.String,
};
const CoreSearchProjectionUnavailableSchema = Schema.TaggedStruct(
  'CoreSearchProjectionUnavailable',
  projectionUnavailableFields,
);
type CoreSearchProjectionUnavailableFields = typeof CoreSearchProjectionUnavailableSchema.Type;
export const CoreSearchProjectionUnavailable = Schema.TaggedError<CoreSearchProjectionUnavailableFields>()(
  'CoreSearchProjectionUnavailable',
  projectionUnavailableFields,
);
export type CoreSearchProjectionUnavailableError = InstanceType<typeof CoreSearchProjectionUnavailable>;

const invalid = (reason: string, cause?: unknown): CoreSearchProjectionInvalid => {
  if (cause === undefined) {
    return new CoreSearchProjectionInvalid({
      code: 'core_search_projection_invalid',
      reason,
    });
  }
  return new CoreSearchProjectionInvalid({
    cause,
    code: 'core_search_projection_invalid',
    reason,
  });
};

/** Search mutations retain the trusted worker's owner, tenant, and executable release. */
export const validateCoreSearchProjectionWorkerContext = (
  context: OutboxWorkerHandlerContext,
  owner: {
    readonly moduleId: string;
    readonly tenantId: string;
  },
): Effect.Effect<void, CoreSearchProjectionInvalid> =>
  isVerifiedOutboxWorkerHandlerContext(context) &&
  /^[a-f0-9]{64}$/u.test(context.compositionRevision) &&
  context.tenantId === owner.tenantId &&
  context.producerModuleKey === owner.moduleId &&
  context.consumerModuleKey === owner.moduleId
    ? Effect.void
    : Effect.fail(invalid('Core Search mutation requires its verified owner worker and Application Composition'));

export type CoreSearchProjectionIdentity = typeof CoreSearchProjectionIdentitySchema.Type;
const projectionIdentity = Schema.optionalKey(CoreSearchProjectionIdentitySchema);

export const CoreSearchResourceRefSchema = Schema.Struct({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
export type CoreSearchResourceRef = typeof CoreSearchResourceRefSchema.Type;

export const CoreSearchFacetSchema = Schema.Struct({
  key: stableKey,
  values: Schema.Array(boundedText).check(Schema.isMaxLength(50)),
});
export type CoreSearchFacet = typeof CoreSearchFacetSchema.Type;

export const CoreSearchMetadataFieldSchema = Schema.Union([
  Schema.Struct({
    key: stableKey,
    kind: Schema.Literal('boolean'),
    value: Schema.Boolean,
  }),
  Schema.Struct({
    key: stableKey,
    kind: Schema.Literal('string'),
    value: boundedText,
  }),
  Schema.Struct({
    key: stableKey,
    kind: Schema.Literal('strings'),
    value: Schema.Array(boundedText).check(Schema.isMaxLength(50)),
  }),
]);
export type CoreSearchMetadataField = typeof CoreSearchMetadataFieldSchema.Type;

export const CoreSearchTemporalFacetSchema = Schema.Struct({
  key: stableKey,
  validFrom: boundedText,
  validTo: Schema.optionalKey(boundedText),
  value: boundedText,
});
export type CoreSearchTemporalFacet = typeof CoreSearchTemporalFacetSchema.Type;

export const CoreSearchTemporalSearchableTextSchema = Schema.Struct({
  validFrom: boundedText,
  validTo: Schema.optionalKey(boundedText),
  value: boundedText,
});
const temporalSearchableText = Schema.optionalKey(
  Schema.Array(CoreSearchTemporalSearchableTextSchema).check(Schema.isMaxLength(100)),
);

export const CoreSearchAliasSchema = Schema.Struct({
  kind: Schema.Literals(['resource', 'subject']),
  ref: CoreSearchResourceRefSchema,
  searchableText: Schema.Array(boundedText).check(Schema.isMaxLength(100)),
  temporalSearchableText,
});

export const CoreSearchProjectionDocumentSchema = Schema.Struct({
  aliases: Schema.optionalKey(Schema.Array(CoreSearchAliasSchema).check(Schema.isMaxLength(100))),
  archived: Schema.Boolean,
  /** The owner-authored assignee; a private index fact used only for row visibility. */
  assignedPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  facets: Schema.Array(CoreSearchFacetSchema).check(Schema.isMaxLength(50)),
  matchedRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  matchedSubjectRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  metadata: Schema.Array(CoreSearchMetadataFieldSchema).check(Schema.isMaxLength(50)),
  projectionVersion,
  ref: CoreSearchResourceRefSchema,
  searchableText: Schema.Array(boundedText).check(Schema.isMaxLength(100)),
  selectedLegalEntityId: Schema.optionalKey(selectedLegalEntityId),
  sourceRevision: Schema.optionalKey(boundedText),
  /** Required by, and only admitted for, a registration that declares a structured profile. */
  structured: Schema.optionalKey(CoreSearchStructuredDocumentSchema),
  subjectRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  temporalFacets: Schema.optionalKey(Schema.Array(CoreSearchTemporalFacetSchema).check(Schema.isMaxLength(100))),
  temporalSearchableText,
  title: boundedText,
});
export type CoreSearchProjectionDocument = typeof CoreSearchProjectionDocumentSchema.Type;

export const CoreSearchProjectionHitSchema = Schema.Struct({
  archived: Schema.Boolean,
  facets: Schema.Array(CoreSearchFacetSchema).check(Schema.isMaxLength(50)),
  matchedRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  matchedSubjectRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  metadata: Schema.Array(CoreSearchMetadataFieldSchema).check(Schema.isMaxLength(50)),
  ref: CoreSearchResourceRefSchema,
  selectedLegalEntityId: Schema.optionalKey(selectedLegalEntityId),
  sourceRevision: Schema.optionalKey(boundedText),
  subjectRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  temporalFacets: Schema.optionalKey(Schema.Array(CoreSearchTemporalFacetSchema).check(Schema.isMaxLength(100))),
  /** The returned title: the document title, or empty where the caller's field grants hide it. */
  title: Schema.Union([Schema.Literal(''), boundedText]),
});
export type CoreSearchProjectionHit = typeof CoreSearchProjectionHitSchema.Type;

export const CoreSearchQuerySchema = Schema.Struct({
  effectiveAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  facets: Schema.optionalKey(Schema.Array(CoreSearchFacetSchema).check(Schema.isMaxLength(20))),
  includeArchived: Schema.Boolean,
  mode: Schema.optionalKey(Schema.Literals(['text', 'browse'])),
  moduleId,
  projection: projectionIdentity,
  query: Schema.Trim.check(Schema.isMaxLength(200)),
  resourceType,
  selectedLegalEntityId: Schema.optionalKey(selectedLegalEntityId),
  tenantId,
}).check(Schema.makeFilter((query) => (query.mode === 'browse' ? query.query.length === 0 : query.query.length > 0)));
export type CoreSearchQuery = typeof CoreSearchQuerySchema.Type;

export const CoreSearchCursorSchema = Schema.Struct({
  activeRevision: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u)),
  fingerprint: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  invalidationRevision: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u)),
  matchingAt: Schema.DateTimeUtcFromString,
  resourceId,
  title: Schema.String,
});
export type CoreSearchCursor = typeof CoreSearchCursorSchema.Type;
const CoreSearchFacetCountRequestSchema = Schema.Struct({ key: stableKey, value: boundedText });
export const CoreSearchPageRequestSchema = Schema.Struct({
  after: Schema.optionalKey(CoreSearchCursorSchema),
  countFacets: Schema.optionalKey(
    Schema.NonEmptyArray(CoreSearchFacetCountRequestSchema).check(Schema.isMaxLength(50)),
  ),
  lexicalSlots: Schema.optionalKey(Schema.NonEmptyArray(LexicalSlotSchema).check(Schema.isMaxLength(32))),
  pageSize: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({
      maximum: 200,
      minimum: 1,
    }),
  ),
  query: CoreSearchQuerySchema,
}).check(Schema.makeFilter(({ lexicalSlots, query }) => lexicalSlots === undefined || query.mode !== 'browse'));
export type CoreSearchPageRequest = typeof CoreSearchPageRequestSchema.Type;
export type CoreSearchFacetCount = typeof CoreSearchFacetCountRequestSchema.Type & { readonly count: number };
export interface CoreSearchPage {
  readonly facetCounts?: readonly CoreSearchFacetCount[];
  readonly hits: readonly CoreSearchProjectionHit[];
  readonly next?: typeof CoreSearchCursorSchema.Encoded;
  readonly total: number;
}
export const coreSearchQueryFingerprint = (
  query: CoreSearchQuery,
  scope: OperationalScope,
  authorization?: CoreSearchAuthorization,
  matchingAt?: string,
  options?: Pick<CoreSearchPageRequest, 'countFacets' | 'lexicalSlots'>,
): string =>
  Hex.encode(
    sha256(
      utf8ToBytes(
        coreSearchStableJson({
          authorization,
          countFacets: options?.countFacets,
          legalEntityId: scope.legalEntityId,
          lexicalSlots: options?.lexicalSlots,
          matchingAt,
          principalId: scope.principalId,
          query: {
            ...query,
            effectiveAt: query.effectiveAt === undefined ? undefined : DateTime.formatIso(query.effectiveAt),
          },
          tenantId: scope.tenantId,
          trustedStorefrontId: scope.trustedStorefrontId,
        }),
      ),
    ),
  );

export const CoreSearchProjectionReplacementSchema = Schema.Struct({
  documents: Schema.Array(CoreSearchProjectionDocumentSchema).check(Schema.isMaxLength(10_000)),
  moduleId,
  projection: projectionIdentity,
  rebuildVersion: projectionVersion,
  resourceType,
  tenantId,
});
export type CoreSearchProjectionReplacement = typeof CoreSearchProjectionReplacementSchema.Type;

export const CoreSearchProjectionMutationSchema = Schema.Union([
  Schema.Struct({
    document: CoreSearchProjectionDocumentSchema,
    kind: Schema.Literal('upsert'),
    projection: projectionIdentity,
  }),
  Schema.Struct({
    kind: Schema.Literal('delete'),
    projection: projectionIdentity,
    projectionVersion,
    ref: CoreSearchResourceRefSchema,
  }),
]);
export type CoreSearchProjectionMutation = typeof CoreSearchProjectionMutationSchema.Type;

export const CoreSearchGenerationKeySchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('CoreSearchGenerationKey'),
);
export const CoreSearchChangeKeySchema = boundedText
  .check(Schema.makeFilter(isCoreSearchPostgresText))
  .pipe(Schema.brand('CoreSearchChangeKey'));
const generationKey = CoreSearchGenerationKeySchema;
const nonNegativeVersion = CoreSearchRevisionSchema;
const digest = CoreSearchDigestSchema;
export type CoreSearchProjectionUnit = typeof CoreSearchProjectionUnitSchema.Type;
const generationUnit = {
  moduleId,
  projection: CoreSearchProjectionIdentitySchema,
  resourceType,
  tenantId,
};
export const CoreSearchGenerationCommandSchema = Schema.Union([
  Schema.Struct({
    ...generationUnit,
    expectedActiveRevision: nonNegativeVersion,
    expectedDocumentCount: Schema.optionalKey(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({
          maximum: Number.MAX_SAFE_INTEGER,
          minimum: 0,
        }),
      ),
    ),
    expectedInvalidationRevision: nonNegativeVersion,
    generationKey,
    kind: Schema.Literal('begin'),
    rebuildVersion: projectionVersion,
  }),
  Schema.Struct({
    ...generationUnit,
    documents: Schema.Array(CoreSearchProjectionDocumentSchema).check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
    generationKey,
    kind: Schema.Literal('stage'),
    page: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    ...generationUnit,
    coverage: Schema.Unknown,
    expectedActiveRevision: nonNegativeVersion,
    expectedDigest: digest,
    expectedDocumentCount: Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({
        maximum: Number.MAX_SAFE_INTEGER,
        minimum: 0,
      }),
    ),
    expectedInvalidationRevision: nonNegativeVersion,
    generationKey,
    kind: Schema.Literal('activate'),
  }),
]);
export type CoreSearchGenerationCommand = typeof CoreSearchGenerationCommandSchema.Type;
export const CoreSearchGenerationProgressSchema = Schema.Struct({
  activeRevision: nonNegativeVersion,
  digest,
  documentCount: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  generationKey,
  nextPage: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  status: Schema.Literals(['staging', 'active']),
});
export type CoreSearchGenerationProgress = typeof CoreSearchGenerationProgressSchema.Type;

export const CoreSearchInvalidationSchema = Schema.Struct({
  ...generationUnit,
  changeKey: CoreSearchChangeKeySchema,
});
/** Authenticate only physical/source identity before malformed content can reject a known change. */
export const CoreSearchProjectionMutationIdentitySchema = Schema.Union([
  Schema.Struct({
    document: Schema.Struct({
      ref: CoreSearchResourceRefSchema,
    }),
    kind: Schema.Literal('upsert'),
    projection: projectionIdentity,
  }),
  Schema.Struct({
    kind: Schema.Literal('delete'),
    projection: projectionIdentity,
    ref: CoreSearchResourceRefSchema,
  }),
]);
export const CoreSearchApplyChangeEnvelopeSchema = Schema.Struct({
  changeKey: CoreSearchChangeKeySchema,
  expectedProjectionVersion: Schema.optionalKey(Schema.Unknown),
  mutation: Schema.Unknown,
});
export const CoreSearchApplyChangeSchema = Schema.Struct({
  changeKey: CoreSearchChangeKeySchema,
  expectedProjectionVersion: Schema.optionalKey(projectionVersion),
  mutation: CoreSearchProjectionMutationSchema,
});
export const CoreSearchCheckpointSchema = Schema.Struct({
  ...generationUnit,
  coverage: Schema.Unknown,
  expectedActiveRevision: nonNegativeVersion,
  expectedInvalidationRevision: nonNegativeVersion,
});
export type CoreSearchCheckpoint = typeof CoreSearchCheckpointSchema.Type;
export interface CoreSearchGenerationState {
  readonly activeGenerationKey: string;
  readonly activeRevision: string;
  readonly coverageVerified: boolean;
  readonly coveredInvalidationRevision: string;
  /** Worker-visible document layout of the current generation, not a source of values or grants. */
  readonly facetDictionaryBinding?: string;
  readonly invalidationRevision: string;
  readonly latestProjectionVersion: string;
  readonly rebuildVersion: string;
  readonly stage?: CoreSearchGenerationProgress;
}
type ActivationCoverage = Extract<CoreSearchGenerationCommand, { readonly kind: 'activate' }>;

interface NoCoveredInterval {
  readonly coveredChangeKeys?: never;
  readonly coveredInvalidationRevision?: never;
}

export type CoreSearchCoverageValidation = (
  | (ActivationCoverage & NoCoveredInterval)
  | (ActivationCoverage & Pick<CoreSearchCoveredActivation, 'coveredChangeKeys' | 'coveredInvalidationRevision'>)
  | (CoreSearchCheckpoint &
      NoCoveredInterval & {
        readonly expectedDigest: string;
        readonly generationKey: string;
        readonly kind: 'checkpoint';
      })
) & {
  readonly documentCount: number;
  readonly rebuildVersion: string;
};

/** Bound in the trusted deployment root, not supplied by an observation or public query. */
export interface CoreSearchProjectionRegistration {
  readonly projectionKey: string;
  /** Only the paged title-evidence relation may read this projection. */
  readonly requiresTitleEvidence?: true;
  readonly sources: readonly {
    readonly moduleId: string;
    readonly resourceType: string;
  }[];
  /**
   * Declares the structured engine for every slice of this projection. Writer authorization stays
   * on the registration; the index-time profile is resolved per projection unit, so slices that
   * share a writer and a source (a Czech and an English slice) keep their own language, analyzer
   * and field configuration. `profile` returns the trusted profile of one unit, or `undefined`
   * for a slice the deployment does not configure (every write to it is refused). Every document
   * must carry `structured` and reads go through `CoreSearchStructuredStore` only. The fingerprint
   * of the resolved profile is pinned to a generation when it begins: staging, activation and
   * every later change are refused once the resolved profile differs, so a profile change needs a
   * new generation of that slice only. A profile must satisfy `CoreSearchStructuredProfileSchema`
   * and the declaration cannot be combined with `requiresTitleEvidence`
   * (`resolveCoreSearchStructuredProfile`).
   */
  readonly structured?: {
    /** Pinned to a fresh generation, separate from the lexical profile. */
    readonly facetDictionaryBinding?: string;
    /** Owner-issued lexical scope of the slice; `undefined` means not configured. */
    readonly lexicalScope: (unit: CoreSearchProjectionUnit) => LexicalScope | undefined;
    readonly profile: (unit: CoreSearchProjectionUnit) => CoreSearchStructuredProfile | undefined;
  };
  /** Owner client must verify inventory AND reconciled changes for this exact digest/scope. */
  readonly validateCoverage: (
    input: CoreSearchCoverageValidation,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<void, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError>;
  readonly workers: readonly {
    readonly producerModuleKey: string;
    readonly topic: string;
    readonly workerKey: string;
  }[];
  readonly writerModuleKey: string;
}

export const findCoreSearchProjectionRegistration = (
  registrations: readonly CoreSearchProjectionRegistration[],
  projection: CoreSearchProjectionIdentity,
  source: {
    readonly moduleId: string;
    readonly resourceType: string;
  },
): CoreSearchProjectionRegistration | undefined => {
  const matches = registrations.filter(
    (registration) =>
      registration.projectionKey === projection.projectionKey &&
      registration.writerModuleKey === projection.writerModuleKey &&
      registration.sources.some(
        (candidate) => candidate.moduleId === source.moduleId && candidate.resourceType === source.resourceType,
      ),
  );
  return matches.length === 1 ? matches[0] : undefined;
};

export const coreSearchRegistrationAllowsRead = (
  registrations: readonly CoreSearchProjectionRegistration[],
  query: CoreSearchQuery,
  titleEvidencePresent: boolean,
): boolean => {
  if (query.projection === undefined) {
    return true;
  }
  const registration = findCoreSearchProjectionRegistration(registrations, query.projection, query);
  // A structured projection has one read path; its unstructured rows never answer a legacy query.
  return (
    registration !== undefined &&
    registration.structured === undefined &&
    (registration.requiresTitleEvidence !== true || titleEvidencePresent)
  );
};

export const validateCoreSearchProjectionWriter = (
  registrations: readonly CoreSearchProjectionRegistration[],
  projection: CoreSearchProjectionIdentity | undefined,
  source: {
    readonly moduleId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  },
  context: OutboxWorkerHandlerContext,
): Effect.Effect<void, CoreSearchProjectionInvalid> => {
  if (projection === undefined) {
    return validateCoreSearchProjectionWorkerContext(context, source);
  }
  const registration = findCoreSearchProjectionRegistration(registrations, projection, source);
  return isVerifiedOutboxWorkerHandlerContext(context) &&
    /^[a-f0-9]{64}$/u.test(context.compositionRevision) &&
    context.tenantId === source.tenantId &&
    context.consumerModuleKey === projection.writerModuleKey &&
    registration?.workers.some(
      (worker) =>
        worker.producerModuleKey === context.producerModuleKey &&
        worker.topic === context.topic &&
        worker.workerKey === context.workerKey,
    ) === true
    ? Effect.void
    : Effect.fail(invalid('Core Search mutation requires its registered projection writer and verified worker'));
};

export const coreSearchGenerationPageFingerprint = (documents: readonly CoreSearchProjectionDocument[]): string =>
  Hex.encode(sha256(utf8ToBytes(coreSearchStableJson(documents))));
export const coreSearchGenerationDigest = (previous: string, pageFingerprint: string): string =>
  Hex.encode(sha256(utf8ToBytes(`${previous}:${pageFingerprint}`)));
export const CORE_SEARCH_EMPTY_GENERATION_DIGEST = Hex.encode(sha256(utf8ToBytes('')));

const projectionUnitKeyCodec = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeProjectionUnitKey = Schema.encodeUnknownResult(projectionUnitKeyCodec);
const projectionUnitKey = (
  tenant: string,
  module: string,
  type: string,
  projection?: CoreSearchProjectionIdentity,
): string =>
  Result.getOrThrow(
    encodeProjectionUnitKey([
      tenant,
      module,
      type,
      projection?.writerModuleKey ?? '',
      projection?.projectionKey ?? 'owner',
      projection?.sliceKey ?? 'default',
    ]),
  );
const documentKey = ({ ref }: CoreSearchProjectionDocument): string => ref.resourceId;

const hasUniqueKeys = (
  values: readonly {
    readonly key: string;
  }[],
): boolean => new Set(values.map(({ key }) => key)).size === values.length;

const toEpochMillis = (value: string): number | undefined =>
  DateTime.make(value).pipe(Option.map(DateTime.toEpochMillis), Option.getOrUndefined);

const invalidPeriod = ({
  validFrom,
  validTo,
}: Readonly<{
  validFrom: string;
  validTo?: string;
}>): boolean => {
  const from = toEpochMillis(validFrom);
  const to = validTo === undefined ? undefined : toEpochMillis(validTo);
  return from === undefined || (validTo !== undefined && (to === undefined || to <= from));
};

const hasForeignDocumentReference = (document: CoreSearchProjectionDocument, tenant: string): boolean =>
  [document.matchedRef, document.subjectRef, document.matchedSubjectRef].some(
    (ref) => ref !== undefined && ref.tenantId !== tenant,
  );

const hasInvalidDocumentFacets = (document: CoreSearchProjectionDocument): boolean =>
  !hasUniqueKeys(document.facets) ||
  !hasUniqueKeys(document.metadata) ||
  document.facets.some(({ values }) => values.length === 0 || new Set(values).size !== values.length);

const hasInvalidDocumentPeriods = (document: CoreSearchProjectionDocument): boolean =>
  (document.temporalFacets ?? []).some(invalidPeriod) || (document.temporalSearchableText ?? []).some(invalidPeriod);

const hasInvalidDocumentAliases = (document: CoreSearchProjectionDocument, tenant: string): boolean =>
  (document.aliases ?? []).some(
    (alias) => alias.ref.tenantId !== tenant || (alias.temporalSearchableText ?? []).some(invalidPeriod),
  );

export const validateCoreSearchProjectionDocument = (
  document: CoreSearchProjectionDocument,
  expected: Readonly<{
    moduleId: string;
    resourceType: string;
    tenantId: string;
  }>,
): Result.Result<true, CoreSearchProjectionInvalid> => {
  if (
    document.ref.tenantId !== expected.tenantId ||
    document.ref.moduleId !== expected.moduleId ||
    document.ref.resourceType !== expected.resourceType ||
    hasForeignDocumentReference(document, expected.tenantId) ||
    hasInvalidDocumentFacets(document) ||
    hasInvalidDocumentPeriods(document) ||
    hasInvalidDocumentAliases(document, expected.tenantId)
  ) {
    return Result.fail(invalid('Core Search replacement contains an inconsistent document'));
  }
  return Result.succeed(true);
};

const STRUCTURED_REQUIRES_REGISTRATION =
  'Core Search structured content requires a registration with a structured profile';

type StructuredRegistration = Pick<CoreSearchProjectionRegistration, 'requiresTitleEvidence' | 'structured'>;

/** The trusted profile of one projection unit and the fingerprint its generations are pinned to. */
export interface CoreSearchStructuredBinding {
  readonly facetDictionaryBinding?: string;
  /** Profile fingerprint stored on the scope row. */
  readonly fingerprint: string;
  /** Strictly decoded with LexicalScopeSchema. */
  readonly lexicalScope: LexicalScope;
  /** Strictly decoded with CoreSearchStructuredProfileSchema. */
  readonly profile: CoreSearchStructuredProfile;
  /** Stable JSON of the lexical scope, pinned to the generation. */
  readonly slicePin: string;
}

/**
 * Resolves the structured profile of one projection unit: `undefined` for a registration without
 * a structured declaration (or no registration). A registration literal is typed but never
 * decoded, so the resolved profile is checked against the schema here. Title evidence is a legacy
 * read requirement the structured read cannot enforce, so the two cannot be declared together. A
 * unit the declaration has no profile for, an invalid profile or a declaration that also requires
 * title evidence is `CoreSearchProjectionInvalid`.
 */
const copyProjectionUnit = (unit: CoreSearchProjectionUnit) => ({
  moduleId: unit.moduleId,
  projection: {
    projectionKey: unit.projection.projectionKey,
    sliceKey: unit.projection.sliceKey,
    writerModuleKey: unit.projection.writerModuleKey,
  },
  resourceType: unit.resourceType,
  tenantId: unit.tenantId,
});

const freezeCoverageEvidence = (evidence: CoreSearchCoverageValidation): CoreSearchCoverageValidation =>
  Object.freeze({ ...evidence, projection: Object.freeze({ ...evidence.projection }) });

export const resolveCoreSearchStructuredProfile = (
  registration: StructuredRegistration | undefined,
  unit: CoreSearchProjectionUnit,
): Result.Result<CoreSearchStructuredBinding | undefined, CoreSearchProjectionInvalid> => {
  const declaration = registration?.structured;
  if (declaration === undefined) {
    return Result.succeed(declaration);
  }
  if (registration?.requiresTitleEvidence === true) {
    return Result.fail(invalid('Core Search structured registration cannot require title evidence'));
  }
  const ownerUnit = copyProjectionUnit(unit);
  Object.freeze(ownerUnit.projection);
  Object.freeze(ownerUnit);
  const profile = declaration.profile(ownerUnit);
  if (profile === undefined) {
    return Result.fail(invalid('Core Search structured registration has no profile for this projection unit'));
  }
  const decodedProfile = Schema.decodeUnknownResult(CoreSearchStructuredProfileSchema, { onExcessProperty: 'error' })(
    profile,
  );
  if (Result.isFailure(decodedProfile)) {
    return Result.fail(invalid('Core Search structured registration declares an invalid profile'));
  }
  const lexicalScope = declaration.lexicalScope(ownerUnit);
  if (lexicalScope === undefined) {
    return Result.fail(invalid('Core Search structured registration has no lexical scope for this projection unit'));
  }
  const decodedScope = Schema.decodeUnknownResult(LexicalScopeSchema, { onExcessProperty: 'error' })(lexicalScope);
  if (Result.isFailure(decodedScope)) {
    return Result.fail(invalid('Core Search structured registration declares an invalid lexical scope'));
  }
  const lexicalTenant: string = decodedScope.success.tenantId;
  if (lexicalTenant !== unit.tenantId) {
    return Result.fail(invalid('Core Search structured lexical scope tenant differs from the projection unit tenant'));
  }
  if (decodedScope.success.actualLanguage !== decodedProfile.success.language) {
    return Result.fail(invalid('Core Search structured lexical scope language differs from the profile language'));
  }
  const { facetDictionaryBinding } = declaration;
  if (facetDictionaryBinding !== undefined && !Schema.is(CoreSearchDigestSchema)(facetDictionaryBinding)) {
    return Result.fail(invalid('Invalid structured facet dictionary binding'));
  }
  const binding = {
    fingerprint: coreSearchStructuredProfileFingerprint(decodedProfile.success),
    lexicalScope: decodedScope.success,
    profile: decodedProfile.success,
    slicePin: coreSearchStableJson(decodedScope.success),
  };
  return Result.succeed(facetDictionaryBinding === undefined ? binding : { ...binding, facetDictionaryBinding });
};

/** Checks the tenant and any storefront or legal-entity restriction of the reader. */
export const coreSearchStructuredSliceReadable = (lexicalScope: LexicalScope, scope: OperationalScope): boolean => {
  const tenant: string = lexicalScope.tenantId;
  if (tenant !== scope.tenantId) {
    return false;
  }
  if (lexicalScope.consumer === 'commerce-search') {
    const storefront: string = lexicalScope.storefrontId;
    return scope.trustedStorefrontId === undefined || scope.trustedStorefrontId === storefront;
  }
  return lexicalScope.legalEntityId === undefined || lexicalScope.legalEntityId === scope.legalEntityId;
};

/**
 * The structured read takes no authorization, legal entity, archive or effective-time input: the
 * slice key is the visibility partition. A document that carries a row-visibility fact of the
 * legacy read would be served to every reader of the slice, so it is refused.
 */
const carriesLegacyVisibility = (document: CoreSearchProjectionDocument): boolean =>
  document.archived ||
  document.assignedPrincipalId !== undefined ||
  document.selectedLegalEntityId !== undefined ||
  (document.aliases ?? []).length > 0 ||
  (document.temporalFacets ?? []).length > 0 ||
  (document.temporalSearchableText ?? []).length > 0;

type ProjectionDocumentValue =
  | string
  | boolean
  | number
  | undefined
  | readonly ProjectionDocumentValue[]
  | {
      readonly [key: string]: ProjectionDocumentValue;
    };

const holdsUnrepresentableText = (value: ProjectionDocumentValue): boolean => {
  if (Predicate.isString(value)) {
    return !isCoreSearchPostgresText(value);
  }
  return Predicate.isObjectOrArray(value) && Object.values(value).some(holdsUnrepresentableText);
};

const codePointLength = (text: string): number => text.match(/./gsu)?.length ?? 0;

const fitsSearchIndexRowText = (document: CoreSearchProjectionDocument): boolean => {
  // PostgreSQL btrim(title) removes only ASCII spaces; length counts Unicode code points.
  if (!/[^ ]/u.test(document.title) || codePointLength(document.title) > 300) {
    return false;
  }
  // Match the index row's bodyText in persistence.ts, including the title and separators.
  const body = [document.title, ...document.searchableText]
    .map((value) => value.normalize('NFKC').toLocaleLowerCase('und'))
    .join('\n');
  return codePointLength(body) <= 40_000;
};

export const isCoreSearchIndexRowDocument = (document: CoreSearchProjectionDocument): boolean =>
  !holdsUnrepresentableText(document) && fitsSearchIndexRowText(document);

/**
 * Binds a document to the structured profile resolved for its projection unit
 * (`resolveCoreSearchStructuredProfile`): with a binding the document requires `structured` within
 * the profile's bounds and no legacy row-visibility fact (archived, assignee, legal entity,
 * aliases, temporal facets or text); without one it must not carry `structured`.
 */
export const validateCoreSearchStructuredDocument = (
  document: CoreSearchProjectionDocument,
  binding?: CoreSearchStructuredBinding,
): Result.Result<true, CoreSearchProjectionInvalid> => {
  if (binding === undefined) {
    return document.structured === undefined
      ? Result.succeed(true)
      : Result.fail(invalid(STRUCTURED_REQUIRES_REGISTRATION));
  }
  if (holdsUnrepresentableText(document)) {
    return Result.fail(invalid('Core Search structured document holds text PostgreSQL cannot store'));
  }
  if (!fitsSearchIndexRowText(document)) {
    return Result.fail(
      invalid('Core Search structured document exceeds the index row text limits or has a blank title'),
    );
  }
  if (document.structured === undefined) {
    return Result.fail(invalid('Core Search structured registration requires structured content on every document'));
  }
  if (carriesLegacyVisibility(document)) {
    return Result.fail(
      invalid('Core Search structured document carries a row-visibility fact the structured read cannot enforce'),
    );
  }
  if (
    binding.facetDictionaryBinding !== undefined &&
    document.structured.facetDictionary?.binding !== binding.facetDictionaryBinding
  ) {
    return Result.fail(invalid('The document does not attest the registered facet dictionary binding'));
  }
  const violation = coreSearchStructuredDocumentViolation(document.structured, binding.profile);
  return violation === undefined ? Result.succeed(true) : Result.fail(invalid(violation));
};

/**
 * A generation is pinned to the profile fingerprint resolved when it began. `pinned` is that
 * fingerprint (`undefined` for an unstructured generation); `binding` is what the unit resolves
 * to now. A difference means the slice's profile changed and the slice needs a new generation.
 */
export const validateCoreSearchStructuredPin = (
  pinned: string | undefined,
  binding: CoreSearchStructuredBinding | undefined,
): Result.Result<true, CoreSearchProjectionInvalid> =>
  pinned === binding?.fingerprint
    ? Result.succeed(true)
    : Result.fail(
        invalid('Core Search structured profile differs from the one pinned to this generation; rebuild the slice'),
      );

const validateReplacement = (
  input: typeof CoreSearchProjectionReplacementSchema.Type,
): Result.Result<typeof CoreSearchProjectionReplacementSchema.Type, CoreSearchProjectionInvalid> => {
  const seen = new Set<string>();
  const rebuildVersion = BigInt(input.rebuildVersion);
  for (const document of input.documents) {
    const validity = validateCoreSearchProjectionDocument(document, input);
    if (Result.isFailure(validity)) {
      return Result.fail(validity.failure);
    }
    // A replacement is the owner path; structured content exists only in a registered generation.
    if (document.structured !== undefined) {
      return Result.fail(invalid(STRUCTURED_REQUIRES_REGISTRATION));
    }
    if (BigInt(document.projectionVersion) > rebuildVersion) {
      return Result.fail(invalid('Core Search replacement contains an inconsistent document'));
    }
    const key = documentKey(document);
    if (seen.has(key)) {
      return Result.fail(invalid('Core Search replacement contains a duplicate resource'));
    }
    seen.add(key);
  }
  return Result.succeed(input);
};

const validateMutation = (
  mutation: typeof CoreSearchProjectionMutationSchema.Type,
): Result.Result<typeof CoreSearchProjectionMutationSchema.Type, CoreSearchProjectionInvalid> => {
  if (mutation.kind === 'upsert') {
    const validity = validateCoreSearchProjectionDocument(mutation.document, mutation.document.ref);
    if (Result.isFailure(validity)) {
      return Result.fail(validity.failure);
    }
    if (mutation.projection === undefined && mutation.document.structured !== undefined) {
      return Result.fail(invalid(STRUCTURED_REQUIRES_REGISTRATION));
    }
  } else if (!isCoreSearchPostgresText(mutation.ref.resourceId)) {
    return Result.fail(invalid('Core Search delete resource ID holds text PostgreSQL cannot store'));
  }
  return Result.succeed(mutation);
};

export const decodeCoreSearchProjectionReplacement = (
  input: UnparsedCoreSearchInput,
): CoreSearchProjectionReplacement =>
  Result.getOrThrow(
    Result.flatMap(
      Schema.decodeUnknownResult(CoreSearchProjectionReplacementSchema, {
        onExcessProperty: 'error',
      })(input),
      validateReplacement,
    ),
  );

export const decodeCoreSearchProjectionMutation = (input: UnparsedCoreSearchInput): CoreSearchProjectionMutation =>
  Result.getOrThrow(
    Result.flatMap(
      Schema.decodeUnknownResult(CoreSearchProjectionMutationSchema, {
        onExcessProperty: 'error',
      })(input),
      validateMutation,
    ),
  );

/**
 * Private persistence identity using code-unit total order, never locale collation.
 * Previously persisted locale-ordered hashes are not rewritten or accepted as equivalent:
 * a changed same-version hash fails closed; the owner must submit a newer rebuild version.
 */
export const coreSearchReplacementFingerprint = (replacement: CoreSearchProjectionReplacement): string =>
  Hex.encode(
    sha256(
      utf8ToBytes(
        coreSearchStableJson({
          ...replacement,
          documents: replacement.documents.toSorted((left, right) =>
            Order.String(left.ref.resourceId, right.ref.resourceId),
          ),
        }),
      ),
    ),
  );

const projectionDocumentEquivalence = Schema.toEquivalence(CoreSearchProjectionDocumentSchema);

export const decodeCoreSearchProjectionMutationEffect = (input: UnparsedCoreSearchInput) =>
  Schema.decodeUnknownEffect(CoreSearchProjectionMutationSchema, {
    onExcessProperty: 'error',
  })(input).pipe(
    Effect.mapError((cause) => invalid('Core Search mutation does not match its declared contract', cause)),
    Effect.flatMap((mutation) => Effect.fromResult(validateMutation(mutation))),
  );

export const decodeCoreSearchProjectionReplacementEffect = (input: UnparsedCoreSearchInput) =>
  Schema.decodeUnknownEffect(CoreSearchProjectionReplacementSchema, {
    onExcessProperty: 'error',
  })(input).pipe(
    Effect.mapError((cause) => invalid('Core Search replacement does not match its declared contract', cause)),
    Effect.flatMap((replacement) => Effect.fromResult(validateReplacement(replacement))),
  );

/** Detach caller-owned data before the durable fence can yield; body validation still follows it. */
export const prepareCoreSearchProjectionChange = Effect.fn('CoreSearch.prepareChange')(function* prepareChange(
  input: UnparsedCoreSearchInput,
) {
  // Capture identity synchronously. A body snapshot failure is retained, not raised, until
  // the caller has authenticated and committed the invalidation for this exact identity.
  const prepared = Schema.decodeUnknownResult(CoreSearchApplyChangeEnvelopeSchema, {
    onExcessProperty: 'error',
  })(input).pipe(
    Result.mapError((cause) => invalid('Core Search change is invalid', cause)),
    Result.flatMap((envelope) =>
      Schema.decodeUnknownResult(CoreSearchProjectionMutationIdentitySchema)(envelope.mutation).pipe(
        Result.mapError((cause) => invalid('Core Search change identity is invalid', cause)),
        Result.map((identity) => ({
          changeKey: envelope.changeKey,
          kind: identity.kind,
          projection: identity.projection === undefined ? undefined : Object.freeze({ ...identity.projection }),
          ref: Object.freeze({ ...(identity.kind === 'upsert' ? identity.document.ref : identity.ref) }),
          snapshot: Result.try({
            catch: (cause) => invalid('Core Search change must be cloneable boundary data', cause),
            try: () => structuredClone(input),
          }),
        })),
      ),
    ),
  );
  const captured = yield* Effect.fromResult(prepared);
  const { changeKey, projection, ref } = captured;
  if (projection === undefined) {
    return yield* invalid('Core Search applyChange requires a registered projection');
  }
  const decode = Effect.fromResult(captured.snapshot).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(CoreSearchApplyChangeSchema, { onExcessProperty: 'error' })),
    Effect.mapError((cause) => invalid('Core Search change does not match its declared contract', cause)),
    Effect.flatMap(
      Effect.fn('CoreSearch.validateFencedChange')(function* validateFencedChange({
        changeKey: decodedChangeKey,
        expectedProjectionVersion,
        mutation,
      }: typeof CoreSearchApplyChangeSchema.Type) {
        const decodedRef = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
        const version = mutation.kind === 'upsert' ? mutation.document.projectionVersion : mutation.projectionVersion;
        if (
          decodedChangeKey !== changeKey ||
          mutation.kind !== captured.kind ||
          !Schema.toEquivalence(CoreSearchResourceRefSchema)(ref, decodedRef) ||
          mutation.projection === undefined ||
          !Schema.toEquivalence(CoreSearchProjectionIdentitySchema)(projection, mutation.projection) ||
          (expectedProjectionVersion !== undefined && expectedProjectionVersion !== version)
        ) {
          return yield* invalid('Core Search change differs from its authenticated fence or observation version');
        }
        return yield* Effect.fromResult(validateMutation(mutation));
      }),
    ),
  );
  return Object.freeze({ changeKey, decode, projection, ref });
});

type Stored = Readonly<{
  readonly document?: CoreSearchProjectionDocument;
  readonly projectionVersion: string;
}>;

const sameStoredDocument = (current: Stored, next: CoreSearchProjectionDocument | undefined): boolean =>
  current.document === undefined
    ? next === undefined
    : next !== undefined && projectionDocumentEquivalence(current.document, next);

const shouldApplyMutation = (
  current: Stored | undefined,
  next: Stored,
): Result.Result<boolean, CoreSearchProjectionInvalid> => {
  if (current === undefined) {
    return Result.succeed(true);
  }
  const order = BigInt(next.projectionVersion) - BigInt(current.projectionVersion);
  if (order < 0n) {
    return Result.succeed(false);
  }
  if (order > 0n) {
    return Result.succeed(true);
  }
  return sameStoredDocument(current, next.document)
    ? Result.succeed(false)
    : Result.fail(invalid('Core Search mutation reuses a version for different content'));
};

const shouldReplaceProjection = (
  prior:
    | Readonly<{
        fingerprint: string;
        version: bigint;
      }>
    | undefined,
  version: bigint,
  fingerprint: string,
): Result.Result<boolean, CoreSearchProjectionInvalid> => {
  if (prior === undefined || version > prior.version) {
    return Result.succeed(true);
  }
  if (version < prior.version) {
    return Result.succeed(false);
  }
  return fingerprint === prior.fingerprint
    ? Result.succeed(false)
    : Result.fail(invalid('Core Search rebuild reuses a version for different content'));
};

const mergeReplacementDocuments = (
  current: Map<string, Stored>,
  documents: readonly CoreSearchProjectionDocument[],
): Result.Result<true, CoreSearchProjectionInvalid> => {
  for (const document of documents) {
    const existing = current.get(document.ref.resourceId);
    if (existing === undefined || BigInt(existing.projectionVersion) < BigInt(document.projectionVersion)) {
      current.set(document.ref.resourceId, {
        document,
        projectionVersion: document.projectionVersion,
      });
    } else if (existing.projectionVersion === document.projectionVersion && !sameStoredDocument(existing, document)) {
      return Result.fail(invalid('Core Search rebuild reuses a version for different content'));
    }
  }
  return Result.succeed(true);
};

const retireMissingDocuments = (current: Map<string, Stored>, replacement: CoreSearchProjectionReplacement): void => {
  const nextIds = new Set<string>(replacement.documents.map(({ ref }) => ref.resourceId));
  for (const [id, existing] of current) {
    if (!nextIds.has(id) && BigInt(existing.projectionVersion) < BigInt(replacement.rebuildVersion)) {
      current.set(id, {
        projectionVersion: replacement.rebuildVersion,
      });
    }
  }
};

const isEffectiveTemporalFacet = (temporal: CoreSearchTemporalFacet, key: string, effectiveAt: number): boolean => {
  const from = toEpochMillis(temporal.validFrom);
  const to = temporal.validTo === undefined ? undefined : toEpochMillis(temporal.validTo);
  return temporal.key === key && from !== undefined && from <= effectiveAt && (to === undefined || effectiveAt < to);
};

const matchesFacets = (
  document: CoreSearchProjectionDocument,
  requested: readonly CoreSearchFacet[],
  effectiveAt: number | undefined,
): boolean =>
  requested.every(({ key, values }) => {
    const available = new Set(document.facets.find((candidate) => candidate.key === key)?.values);
    if (effectiveAt !== undefined) {
      for (const temporal of document.temporalFacets ?? []) {
        if (isEffectiveTemporalFacet(temporal, key, effectiveAt)) {
          available.add(temporal.value);
        }
      }
    }
    return values.every((value) => available.has(value));
  });

type MutableProjectionHit = {
  -readonly [Key in keyof CoreSearchProjectionHit]: CoreSearchProjectionHit[Key];
};

/**
 * Result metadata never repeats text the caller's field grants deny (O17, O25). The placeholder keeps
 * the declared hit shape so the owner's read decodes, and the read's own field projection removes it
 * for the caller who lacks the grant.
 */
const REDACTED_SEARCH_TITLE = '[redacted]';

const toHit = (document: CoreSearchProjectionDocument, titleVisible: boolean): CoreSearchProjectionHit => {
  const hit: MutableProjectionHit = {
    archived: document.archived,
    facets: document.facets,
    metadata: document.metadata,
    ref: document.ref,
    title: titleVisible ? document.title : REDACTED_SEARCH_TITLE,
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
  if (document.subjectRef !== undefined) {
    hit.subjectRef = document.subjectRef;
  }
  if (document.temporalFacets !== undefined) {
    hit.temporalFacets = document.temporalFacets;
  }
  return hit;
};

const substringMatcher =
  (needle: string) =>
  (values: readonly string[]): boolean =>
    values.some((value) => normalizeLexicalText(value).includes(needle));

const projectionTextMatcher = (query: CoreSearchQuery, slots?: ExactLexicalSlots) => {
  if (slots === undefined) {
    // Search folding: letter case and accents never decide a match (`Novak` finds `Novák`, `novák` finds `NOVAK`).
    return substringMatcher(normalizeLexicalText(query.query));
  }
  return (values: readonly string[]): boolean => {
    const surfaces = values.map(encodeExactLexicalSurface);
    const matchesPhrase = (phrase: string) => surfaces.some((text) => text.includes(phrase));
    return slots.every((alternatives) => alternatives.some(matchesPhrase));
  };
};

const matchDocument = (
  document: CoreSearchProjectionDocument,
  matches: (values: readonly string[]) => boolean,
  effectiveAt: number,
  hiddenTextFields: ReadonlySet<CoreSearchTextField>,
): CoreSearchProjectionHit | undefined => {
  const hit = toHit(document, !hiddenTextFields.has('title'));
  const activeValues = (
    values: readonly (typeof CoreSearchTemporalSearchableTextSchema.Type)[] = [],
  ): readonly string[] => {
    const active: string[] = [];
    for (const { validFrom, validTo, value } of values) {
      const from = toEpochMillis(validFrom);
      const to = validTo === undefined ? undefined : toEpochMillis(validTo);
      if (from !== undefined && from <= effectiveAt && (to === undefined || effectiveAt < to)) {
        active.push(value);
      }
    }
    return active;
  };
  // A denied surface is not a surface: it never contributes a matching term, so a hidden name
  // cannot be guessed, narrowed by prefix or confirmed through the result count.
  const visibleText = [
    ...(hiddenTextFields.has('title') ? [] : [document.title]),
    ...(hiddenTextFields.has('searchableText') ? [] : document.searchableText),
    ...(hiddenTextFields.has('temporalSearchableText') ? [] : activeValues(document.temporalSearchableText)),
  ];
  if (matches(visibleText)) {
    return hit;
  }
  const alias = document.aliases?.find((candidate) =>
    matches([
      ...(hiddenTextFields.has('searchableText') ? [] : candidate.searchableText),
      ...(hiddenTextFields.has('temporalSearchableText') ? [] : activeValues(candidate.temporalSearchableText)),
    ]),
  );
  if (alias === undefined) {
    return undefined;
  }
  return alias.kind === 'resource'
    ? {
        ...hit,
        matchedRef: alias.ref,
      }
    : {
        ...hit,
        matchedSubjectRef: alias.ref,
      };
};

export const decodeProjectionUnit = (input: UnparsedCoreSearchInput) =>
  Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError((cause) => invalid('Core Search projection unit is invalid', cause)),
  );

const RebuildPageRequestSchema = Schema.Struct({
  expectedActiveRevision: nonNegativeVersion,
  expectedInvalidationRevision: nonNegativeVersion,
  limit: Schema.Int.check(Schema.isBetween({ maximum: 200, minimum: 1 })),
  offset: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 })),
  unit: CoreSearchProjectionUnitSchema,
});

export const decodeRebuildPageRequest = (input: UnparsedCoreSearchInput) =>
  Schema.decodeUnknownEffect(RebuildPageRequestSchema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError((cause) => invalid('Core Search rebuild page request is invalid', cause)),
  );

/** A moved pin or a successor in staging is not evidence that the serving generation lost documents. */
export const rebuildPageDocumentCount = (
  request: typeof RebuildPageRequestSchema.Type,
  state: CoreSearchGenerationState,
  coveredActivation: boolean,
) => {
  const { stage } = state;
  if (
    coveredActivation ||
    state.activeRevision !== request.expectedActiveRevision ||
    state.invalidationRevision !== request.expectedInvalidationRevision ||
    !state.coverageVerified ||
    state.coveredInvalidationRevision !== state.invalidationRevision ||
    state.latestProjectionVersion !== state.rebuildVersion ||
    stage?.status !== 'active' ||
    stage.generationKey !== state.activeGenerationKey ||
    stage.activeRevision !== state.activeRevision
  ) {
    return Effect.fail(
      new CoreSearchProjectionUnavailable({
        code: 'core_search_projection_unavailable',
        reason: projectionUnavailableReason,
      }),
    );
  }
  return Effect.succeed(stage.documentCount);
};

const keyOf = (unit: CoreSearchProjectionUnit) =>
  projectionUnitKey(unit.tenantId, unit.moduleId, unit.resourceType, unit.projection);

interface CoveredChangeReceipt {
  readonly advanced: boolean;
  readonly commandText: string;
}
const patchedDocuments = (
  current: ReadonlyMap<string, CoreSearchProjectionDocument>,
  patch: CoreSearchStagingPatch,
) => {
  const documents = new Map(current);
  for (const ref of patch.deletes) {
    documents.delete(ref.resourceId);
  }
  for (const document of patch.documents) {
    documents.set(document.ref.resourceId, document);
  }
  return documents;
};

const latestDocumentVersion = (documents: Iterable<CoreSearchProjectionDocument>, floor: bigint) => {
  let latest = floor;
  for (const document of documents) {
    const version = BigInt(document.projectionVersion);
    if (version > latest) {
      latest = version;
    }
  }
  return latest;
};

const intervalOf = (
  unit: CoreSearchProjectionUnit,
  keys: ReadonlyMap<CoreSearchCoveredChange['changeKey'], bigint> | undefined,
  start: bigint,
  end: bigint,
) => {
  const rows: CoreSearchCoverageInvalidation[] = [];
  for (const [changeKey, revision] of keys ?? []) {
    if (revision > start && revision <= end) {
      rows.push({ changeKey, revision: revision.toString(), unit });
    }
  }
  return rows;
};

const coveredChangeMatchesFence = (input: CoreSearchCoveredChange, before: CoreSearchGenerationState) =>
  before.activeRevision === input.expectedActiveRevision &&
  before.invalidationRevision === input.expectedInvalidationRevision &&
  before.coveredInvalidationRevision === input.expectedInvalidationRevision;

/** Prepare index rows without publishing them; commit both stores in the same synchronous step. */
type PrepareIndexCommit = (
  activeRevision: string,
  before: CoreSearchGenerationState,
) => Result.Result<() => void, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError>;

type CoreSearchCoveredMutation = CoreSearchCoveredChange['mutations'][number];

type PrepareCoveredChangeIndex = (
  unit: CoreSearchProjectionUnit,
  advanced: readonly CoreSearchCoveredMutation[],
  nextActiveRevision: string | undefined,
  before: CoreSearchGenerationState,
) => Result.Result<(() => void) | null, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError>;

type CatchUpResult<Value> = Effect.Effect<Value, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError>;
type CatchUpTransition<Command, Value> = (
  input: Command,
  context: OutboxWorkerHandlerContext,
  prepareIndex: PrepareIndexCommit,
) => CatchUpResult<Value>;

export interface InMemoryCoreSearchCatchUpTransitions {
  readonly activateCovered: (
    command: CoreSearchCoveredActivation,
    context: OutboxWorkerHandlerContext,
    prepareIndex: (revision: string, tombstones: ReadonlyMap<string, string>) => ReturnType<PrepareIndexCommit>,
    verifyReplay: (state: CoreSearchGenerationState) => Result.Result<true, CoreSearchProjectionInvalid>,
  ) => CatchUpResult<CoreSearchGenerationProgress>;
  readonly applyCoveredChange: (
    input: CoreSearchCoveredChange,
    context: OutboxWorkerHandlerContext,
    prepareIndex: PrepareCoveredChangeIndex,
  ) => CatchUpResult<CoreSearchGenerationState>;
  readonly patchStaging: CatchUpTransition<CoreSearchStagingPatch, CoreSearchGenerationProgress>;
}

// A private slot binds transitions to the factory instance, without a shared registry or a copyable brand.
class InMemoryProjectionOwner {
  readonly #transitions: InMemoryCoreSearchCatchUpTransitions;

  constructor(transitions: InMemoryCoreSearchCatchUpTransitions) {
    this.#transitions = Object.freeze(transitions);
    // Keep the service a plain object and do not expose the branding constructor.
    Object.setPrototypeOf(this, Object.prototype);
  }

  static transitionsOf(
    owner: Pick<CoreSearchProjectionStoreService, 'apply'>,
  ): InMemoryCoreSearchCatchUpTransitions | undefined {
    return #transitions in owner ? owner.#transitions : undefined;
  }
}

export const inMemoryCoreSearchCatchUpTransitions = (owner: Pick<CoreSearchProjectionStoreService, 'apply'>) =>
  InMemoryProjectionOwner.transitionsOf(owner);

export const makeInMemoryCoreSearchProjectionStore = (
  registrations: readonly CoreSearchProjectionRegistration[] = [],
) => {
  const units = new Map<string, Map<string, Stored>>();
  const revisions = new Map<string, bigint>();
  const latestVersions = new Map<string, bigint>();
  const invalidationRevisions = new Map<string, bigint>();
  const coveredInvalidationRevisions = new Map<string, bigint>();
  const verifiedCoverage = new Set<string>();
  const invalidationKeys = new Map<string, Map<CoreSearchCoveredChange['changeKey'], bigint>>();
  const coveredChanges = new Map<string, Map<string, CoveredChangeReceipt>>();
  const activeGenerations = new Map<
    string,
    {
      readonly covered?: {
        readonly command: CoreSearchCoveredActivation;
        readonly progress: CoreSearchGenerationProgress;
      };
      readonly generationKey: string;
    }
  >();
  /** Profile fingerprint pinned to the active generation of a structured unit. */
  const activeStructuredFingerprints = new Map<string, string>();
  interface StagedGeneration {
    readonly command: Extract<
      CoreSearchGenerationCommand,
      {
        readonly kind: 'begin';
      }
    >;
    readonly documents: Map<string, CoreSearchProjectionDocument>;
    readonly lastPageFingerprint?: string;
    readonly patches?: ReadonlyMap<string, CoreSearchStagingPatchReceipt & { readonly fingerprint: string }>;
    readonly progress: CoreSearchGenerationProgress;
    /** Profile fingerprint resolved at begin; `undefined` for an unstructured generation. */
    readonly structuredFingerprint: string | undefined;
  }
  const stages = Ref.makeUnsafe(new Map<string, StagedGeneration>());
  const rebuilds = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly version: bigint;
    }
  >();
  const validateMemoryMutation = Effect.fn('CoreSearchProjectionStore.validateMemoryMutation')(
    function* validateMemoryMutation(mutation: CoreSearchProjectionMutation, context: OutboxWorkerHandlerContext) {
      const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
      yield* validateCoreSearchProjectionWriter(registrations, mutation.projection, ref, context);
      const binding =
        mutation.projection === undefined
          ? undefined
          : yield* Effect.fromResult(
              resolveCoreSearchStructuredProfile(
                findCoreSearchProjectionRegistration(registrations, mutation.projection, ref),
                {
                  moduleId: ref.moduleId,
                  projection: mutation.projection,
                  resourceType: ref.resourceType,
                  tenantId: ref.tenantId,
                },
              ),
            );
      if (binding !== undefined) {
        // A change lands in the active generation, which was built with the profile pinned to it.
        yield* Effect.fromResult(
          validateCoreSearchStructuredPin(
            activeStructuredFingerprints.get(
              projectionUnitKey(ref.tenantId, ref.moduleId, ref.resourceType, mutation.projection),
            ),
            binding,
          ),
        );
      }
      if (mutation.kind === 'upsert') {
        yield* Effect.fromResult(validateCoreSearchStructuredDocument(mutation.document, binding));
      }
    },
  );
  const planMemoryMutation = (
    mutation: CoreSearchProjectionMutation,
    unitKey: string,
    unit: ReadonlyMap<string, Stored>,
  ) => {
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    const version = mutation.kind === 'upsert' ? mutation.document.projectionVersion : mutation.projectionVersion;
    const rebuild = rebuilds.get(unitKey);
    if (rebuild !== undefined && BigInt(version) <= rebuild.version) {
      return mutation.projection === undefined
        ? Result.succeed(null)
        : Result.fail(invalid('Core Search registered change has a stale technical projection version'));
    }
    const next: Stored =
      mutation.kind === 'upsert'
        ? {
            document: mutation.document,
            projectionVersion: version,
          }
        : {
            projectionVersion: version,
          };
    const prior = unit.get(ref.resourceId);
    if (mutation.projection !== undefined && prior !== undefined && BigInt(prior.projectionVersion) > BigInt(version)) {
      return Result.fail(invalid('Core Search registered change is older than its persisted technical version'));
    }
    const decision = shouldApplyMutation(prior, next);
    if (Result.isFailure(decision)) {
      return Result.fail(decision.failure);
    }
    if (!decision.success) {
      return Result.succeed(null);
    }
    return Result.succeed({ id: ref.resourceId, row: next });
  };
  const applyMutation = Effect.fn('CoreSearchProjectionStore.applyMutation')(function* applyCoreSearchProjection(
    mutation: CoreSearchProjectionMutation,
    context: OutboxWorkerHandlerContext,
    expectedInvalidationRevision?: string,
  ) {
    yield* validateMemoryMutation(mutation, context);
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    const key = projectionUnitKey(ref.tenantId, ref.moduleId, ref.resourceType, mutation.projection);
    yield* Effect.sync(() => {
      if (
        expectedInvalidationRevision !== undefined &&
        (invalidationRevisions.get(key) ?? 0n).toString() !== expectedInvalidationRevision
      ) {
        return Result.fail(invalid('Core Search change lost its invalidation fence to a newer observation'));
      }
      const unit = units.get(key) ?? new Map<string, Stored>();
      return Result.map(planMemoryMutation(mutation, key, unit), (plan) => {
        if (plan === null) {
          return;
        }
        unit.set(plan.id, plan.row);
        units.set(key, unit);
        const latest = latestVersions.get(key) ?? 0n;
        const version = BigInt(plan.row.projectionVersion);
        latestVersions.set(key, version > latest ? version : latest);
        revisions.set(key, (revisions.get(key) ?? 0n) + 1n);
      });
    }).pipe(Effect.flatMap(Effect.fromResult));
  });

  const apply: CoreSearchProjectionStoreService['apply'] = (input, context) =>
    decodeCoreSearchProjectionMutationEffect(input).pipe(
      Effect.flatMap((mutation) =>
        mutation.projection === undefined
          ? applyMutation(mutation, context)
          : Effect.fail(invalid('Registered Core Search changes require applyChange and a durable invalidation')),
      ),
    );
  const loadCandidates = Effect.fn('CoreSearchProjectionStore.loadCandidatesMemory')(function* queryMemoryCandidates(
    input: CoreSearchQuery,
    scope: OperationalScope,
    authorization: CoreSearchAuthorization | undefined,
    mode: 'candidates' | 'page',
  ) {
    const key = projectionUnitKey(input.tenantId, input.moduleId, input.resourceType, input.projection);
    if (
      !coreSearchQueryMatchesScope(input, scope) ||
      !coreSearchRegistrationAllowsRead(
        registrations,
        input,
        mode === 'page' && authorization?.titleEvidence !== undefined,
      ) ||
      (invalidationRevisions.get(key) ?? 0n) > (coveredInvalidationRevisions.get(key) ?? 0n) ||
      (input.projection !== undefined && !verifiedCoverage.has(key))
    ) {
      return yield* new CoreSearchProjectionUnavailable({
        code: 'core_search_projection_unavailable',
        reason: projectionUnavailableReason,
      });
    }
    return [...(units.get(key)?.values() ?? [])].flatMap(({ document }) => {
      if (document === undefined || document.selectedLegalEntityId !== input.selectedLegalEntityId) {
        return [];
      }
      return authorization?.listAccess === undefined ||
        searchRowVisible(authorization.listAccess, {
          assignedPrincipalId: document.assignedPrincipalId,
          recordKey: document.ref.resourceId,
        })
        ? [document]
        : [];
    });
  });
  const queryCandidates: CoreSearchProjectionStoreService['queryCandidates'] = (input, scope, authorization) =>
    loadCandidates(input, scope, authorization, 'candidates');
  const replace: CoreSearchProjectionStoreService['replace'] = Effect.fn('CoreSearchProjectionStore.replace')(
    function* replaceCoreSearchProjection(input: UnparsedCoreSearchInput, context: OutboxWorkerHandlerContext) {
      const replacement = yield* decodeCoreSearchProjectionReplacementEffect(input);
      if (replacement.projection !== undefined) {
        return yield* invalid('Registered projections require staged complete-generation activation');
      }
      yield* validateCoreSearchProjectionWorkerContext(context, replacement);
      const unitKey = projectionUnitKey(replacement.tenantId, replacement.moduleId, replacement.resourceType);
      const prior = rebuilds.get(unitKey);
      const version = BigInt(replacement.rebuildVersion);
      const fingerprint = coreSearchReplacementFingerprint(replacement);
      const shouldReplace = yield* Effect.fromResult(shouldReplaceProjection(prior, version, fingerprint));
      if (!shouldReplace) {
        return yield* Effect.void;
      }
      const current = new Map(units.get(unitKey));
      yield* Effect.fromResult(mergeReplacementDocuments(current, replacement.documents));
      retireMissingDocuments(current, replacement);
      units.set(unitKey, current);
      rebuilds.set(unitKey, {
        fingerprint,
        version,
      });
      revisions.set(unitKey, (revisions.get(unitKey) ?? 0n) + 1n);
      return yield* Effect.void;
    },
  );
  const beginMemoryGeneration = Effect.fn('CoreSearchProjectionStore.beginMemoryGeneration')(
    function* beginMemoryGeneration(
      command: Extract<
        CoreSearchGenerationCommand,
        {
          readonly kind: 'begin';
        }
      >,
      key: string,
      revision: bigint,
      existing: StagedGeneration | undefined,
      binding: CoreSearchStructuredBinding | undefined,
    ) {
      if (
        BigInt(command.expectedActiveRevision) !== revision ||
        BigInt(command.expectedInvalidationRevision) !== (invalidationRevisions.get(key) ?? 0n) ||
        command.generationKey === activeGenerations.get(key)?.generationKey ||
        BigInt(command.rebuildVersion) <= (latestVersions.get(key) ?? 0n)
      ) {
        return yield* invalid('Core Search generation begin has a stale active fence or version');
      }
      if (existing?.command.generationKey === command.generationKey) {
        if (
          existing.command.rebuildVersion !== command.rebuildVersion ||
          existing.command.expectedActiveRevision !== command.expectedActiveRevision ||
          existing.command.expectedInvalidationRevision !== command.expectedInvalidationRevision ||
          existing.command.expectedDocumentCount !== command.expectedDocumentCount
        ) {
          return yield* invalid('Core Search generation identity is reused for different coverage');
        }
        return { ...existing.progress };
      }
      const progress: CoreSearchGenerationProgress = {
        activeRevision: revision.toString(),
        digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST,
        documentCount: 0,
        generationKey: command.generationKey,
        nextPage: 0,
        status: 'staging',
      };
      const committed = yield* Ref.modify(stages, (current): readonly [boolean, Map<string, StagedGeneration>] => {
        if (
          current.get(key) !== existing ||
          (revisions.get(key) ?? 0n) !== revision ||
          (invalidationRevisions.get(key) ?? 0n).toString() !== command.expectedInvalidationRevision
        ) {
          return [false, current];
        }
        return [
          true,
          new Map(current).set(key, {
            command,
            documents: new Map(),
            progress,
            structuredFingerprint: binding?.fingerprint,
          }),
        ];
      });
      if (!committed) {
        return yield* invalid('Core Search generation changed while its begin was validated');
      }
      return progress;
    },
  );
  const stageMemoryGeneration = Effect.fn('CoreSearchProjectionStore.stageMemoryGeneration')(
    function* stageMemoryGeneration(
      command: Extract<
        CoreSearchGenerationCommand,
        {
          readonly kind: 'stage';
        }
      >,
      key: string,
      existing: StagedGeneration,
      binding: CoreSearchStructuredBinding | undefined,
    ) {
      const fingerprint = coreSearchGenerationPageFingerprint(command.documents);
      if (command.page === existing.progress.nextPage - 1 && fingerprint === existing.lastPageFingerprint) {
        return { ...existing.progress };
      }
      if (
        command.page !== existing.progress.nextPage ||
        (existing.command.expectedDocumentCount !== undefined &&
          existing.progress.documentCount + command.documents.length > existing.command.expectedDocumentCount)
      ) {
        return yield* invalid('Core Search generation page is out of order or exceeds declared coverage');
      }
      const documents = new Map(existing.documents);
      yield* Effect.forEach(
        command.documents,
        Effect.fn('CoreSearchProjectionStore.stageMemoryDocument')(function* stageMemoryDocument(
          document: CoreSearchProjectionDocument,
        ) {
          yield* Effect.fromResult(validateCoreSearchProjectionDocument(document, command));
          yield* Effect.fromResult(validateCoreSearchStructuredDocument(document, binding));
          if (
            documents.has(document.ref.resourceId) ||
            BigInt(document.projectionVersion) > BigInt(existing.command.rebuildVersion)
          ) {
            return yield* invalid('Core Search generation contains a duplicate or newer source resource');
          }
          documents.set(document.ref.resourceId, document);
          return yield* Effect.void;
        }),
        {
          concurrency: 1,
          discard: true,
        },
      );
      const progress: CoreSearchGenerationProgress = {
        ...existing.progress,
        digest: coreSearchGenerationDigest(existing.progress.digest, fingerprint),
        documentCount: documents.size,
        nextPage: existing.progress.nextPage + 1,
      };
      const committed = yield* Ref.modify(stages, (current): readonly [boolean, Map<string, StagedGeneration>] => {
        if (
          current.get(key) !== existing ||
          (revisions.get(key) ?? 0n).toString() !== existing.command.expectedActiveRevision ||
          (invalidationRevisions.get(key) ?? 0n).toString() !== existing.command.expectedInvalidationRevision
        ) {
          return [false, current];
        }
        return [
          true,
          new Map(current).set(key, {
            ...existing,
            documents,
            lastPageFingerprint: fingerprint,
            progress,
          }),
        ];
      });
      if (!committed) {
        return yield* invalid('Core Search generation changed while its page was validated');
      }
      return progress;
    },
  );
  const activateMemoryGeneration = Effect.fn('CoreSearchProjectionStore.activateMemoryGeneration')(
    function* activateMemoryGeneration(
      command: Extract<
        CoreSearchGenerationCommand,
        {
          readonly kind: 'activate';
        }
      >,
      key: string,
      revision: bigint,
      existing: StagedGeneration,
      context: OutboxWorkerHandlerContext,
      covered?: CoreSearchCoveredActivation,
      publish?: () => void,
      tombstones?: ReadonlyMap<string, string>,
    ) {
      if (
        existing.progress.documentCount !== command.expectedDocumentCount ||
        (existing.patches === undefined &&
          existing.command.expectedDocumentCount !== undefined &&
          existing.progress.documentCount !== existing.command.expectedDocumentCount) ||
        command.expectedInvalidationRevision !== existing.command.expectedInvalidationRevision ||
        command.expectedActiveRevision !== existing.command.expectedActiveRevision ||
        command.expectedDigest !== existing.progress.digest
      ) {
        return yield* invalid('Core Search generation requires complete coverage, digest and expected active fence');
      }
      const registration = findCoreSearchProjectionRegistration(registrations, command.projection, command);
      if (registration === undefined) {
        return yield* invalid('Core Search generation writer is not registered');
      }
      const coveredActivation = covered === undefined ? undefined : structuredClone(covered);
      yield* registration.validateCoverage(
        freezeCoverageEvidence({
          ...(covered === undefined ? command : structuredClone(covered)),
          documentCount: existing.documents.size,
          rebuildVersion: existing.command.rebuildVersion,
        }),
        context,
      );
      const progress: CoreSearchGenerationProgress = {
        ...existing.progress,
        activeRevision: (revision + 1n).toString(),
        status: 'active',
      };
      const committed = yield* Ref.modify(stages, (current): readonly [boolean, Map<string, StagedGeneration>] => {
        if (
          (revisions.get(key) ?? 0n) !== revision ||
          current.get(key) !== existing ||
          (invalidationRevisions.get(key) ?? 0n).toString() !==
            (covered?.coveredInvalidationRevision ?? existing.command.expectedInvalidationRevision)
        ) {
          return [false, current];
        }
        const promoted = new Map<string, Stored>();
        for (const [id, version] of tombstones ?? []) {
          promoted.set(id, { projectionVersion: version });
        }
        for (const [id, document] of existing.documents) {
          promoted.set(id, { document, projectionVersion: document.projectionVersion });
        }
        units.set(key, promoted);
        rebuilds.set(key, {
          fingerprint: existing.progress.digest,
          version: BigInt(existing.command.rebuildVersion),
        });
        revisions.set(key, revision + 1n);
        const baseline = covered === undefined ? 0n : (latestVersions.get(key) ?? 0n);
        const rebuildVersion = BigInt(existing.command.rebuildVersion);
        latestVersions.set(
          key,
          latestDocumentVersion(existing.documents.values(), rebuildVersion > baseline ? rebuildVersion : baseline),
        );
        const pointer = { generationKey: command.generationKey };
        activeGenerations.set(
          key,
          coveredActivation === undefined ? pointer : { ...pointer, covered: { command: coveredActivation, progress } },
        );
        if (existing.structuredFingerprint === undefined) {
          activeStructuredFingerprints.delete(key);
        } else {
          activeStructuredFingerprints.set(key, existing.structuredFingerprint);
        }
        verifiedCoverage.add(key);
        coveredInvalidationRevisions.set(key, invalidationRevisions.get(key) ?? 0n);
        publish?.();
        return [true, new Map(current).set(key, { ...existing, progress })];
      });
      if (!committed) {
        return yield* invalid('Core Search generation changed while coverage was validated');
      }
      return covered === undefined ? progress : { ...progress };
    },
  );
  const isActiveGenerationReplay = (
    command: CoreSearchGenerationCommand,
    existing: StagedGeneration,
    revision: bigint,
    key: string,
  ): boolean =>
    command.kind === 'activate' &&
    command.expectedDigest === existing.progress.digest &&
    command.expectedActiveRevision === existing.command.expectedActiveRevision &&
    command.expectedDocumentCount === existing.progress.documentCount &&
    command.expectedInvalidationRevision === existing.command.expectedInvalidationRevision &&
    (invalidationRevisions.get(key) ?? 0n).toString() === command.expectedInvalidationRevision &&
    revision.toString() === existing.progress.activeRevision;
  const rebuildGeneration: CoreSearchProjectionStoreService['rebuildGeneration'] = Effect.fn(
    'CoreSearchProjectionStore.rebuildGeneration',
  )(function* rebuildCoreSearchGeneration(input: UnparsedCoreSearchInput, context: OutboxWorkerHandlerContext) {
    const command = yield* Schema.decodeUnknownEffect(CoreSearchGenerationCommandSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search generation command is invalid', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, command.projection, command, context);
    const key = projectionUnitKey(command.tenantId, command.moduleId, command.resourceType, command.projection);
    const revision = revisions.get(key) ?? 0n;
    const existing = Ref.getUnsafe(stages).get(key);
    const binding = yield* Effect.fromResult(
      resolveCoreSearchStructuredProfile(
        findCoreSearchProjectionRegistration(registrations, command.projection, command),
        {
          moduleId: command.moduleId,
          projection: command.projection,
          resourceType: command.resourceType,
          tenantId: command.tenantId,
        },
      ),
    );
    if (command.kind === 'begin') {
      return yield* beginMemoryGeneration(command, key, revision, existing, binding);
    }
    if (existing === undefined || existing.command.generationKey !== command.generationKey) {
      return yield* invalid('Core Search generation does not match the staged scope');
    }
    if (existing.progress.status === 'active') {
      if (isActiveGenerationReplay(command, existing, revision, key)) {
        return { ...existing.progress };
      }
      return yield* invalid('Core Search generation is already active');
    }
    if (
      BigInt(existing.command.expectedActiveRevision) !== revision ||
      BigInt(existing.command.expectedInvalidationRevision) !== (invalidationRevisions.get(key) ?? 0n)
    ) {
      return yield* invalid('Core Search active projection changed during generation; rebuild must be reconciled');
    }
    yield* Effect.fromResult(validateCoreSearchStructuredPin(existing.structuredFingerprint, binding));
    return command.kind === 'stage'
      ? yield* stageMemoryGeneration(command, key, existing, binding)
      : yield* activateMemoryGeneration(command, key, revision, existing, context);
  });
  const stateFor = (key: string): CoreSearchGenerationState => {
    const state = {
      activeGenerationKey: activeGenerations.get(key)?.generationKey ?? 'live',
      activeRevision: (revisions.get(key) ?? 0n).toString(),
      coverageVerified: verifiedCoverage.has(key),
      coveredInvalidationRevision: (coveredInvalidationRevisions.get(key) ?? 0n).toString(),
      invalidationRevision: (invalidationRevisions.get(key) ?? 0n).toString(),
      latestProjectionVersion: (latestVersions.get(key) ?? 0n).toString(),
      rebuildVersion: rebuilds.get(key)?.version.toString() ?? '0',
    };
    const stage = Ref.getUnsafe(stages).get(key);
    return stage === undefined
      ? state
      : {
          ...state,
          stage: {
            ...stage.progress,
            activeRevision: state.activeRevision,
          },
        };
  };
  const readGeneration: CoreSearchProjectionStoreService['readGeneration'] = Effect.fn(
    'CoreSearchProjectionStore.readGenerationMemory',
  )(function* readMemoryGeneration(input: UnparsedCoreSearchInput, scope: OperationalScope) {
    const unit = yield* Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search projection unit is invalid', cause)));
    if (
      unit.tenantId !== scope.tenantId ||
      findCoreSearchProjectionRegistration(registrations, unit.projection, unit) === undefined
    ) {
      return yield* new CoreSearchProjectionUnavailable({
        code: 'core_search_projection_unavailable',
        reason: projectionUnavailableReason,
      });
    }
    return stateFor(projectionUnitKey(unit.tenantId, unit.moduleId, unit.resourceType, unit.projection));
  });
  const readGenerationForWorker: CoreSearchProjectionStoreService['readGenerationForWorker'] = Effect.fn(
    'CoreSearchProjectionStore.readGenerationForWorkerMemory',
  )(function* readWorkerGeneration(input, context) {
    const unit = yield* decodeProjectionUnit(input);
    yield* validateCoreSearchProjectionWriter(registrations, unit.projection, unit, context);
    return stateFor(projectionUnitKey(unit.tenantId, unit.moduleId, unit.resourceType, unit.projection));
  });
  const readRebuildPageForWorker: CoreSearchProjectionStoreService['readRebuildPageForWorker'] = Effect.fn(
    'CoreSearchProjectionStore.readRebuildPageForWorkerMemory',
  )(function* readWorkerRebuildPage(input, context) {
    const request = yield* decodeRebuildPageRequest(input);
    const { limit, offset, unit } = request;
    yield* validateCoreSearchProjectionWriter(registrations, unit.projection, unit, context);
    const key = keyOf(unit);
    const documents = units.get(key);
    const structured = activeStructuredFingerprints.has(key);
    const count = yield* rebuildPageDocumentCount(
      request,
      stateFor(key),
      activeGenerations.get(key)?.covered !== undefined,
    );
    if (!structured || documents?.size !== count) {
      return 'drift' as const;
    }
    const rows: { resourceId: string; sourceRevision: string | null }[] = [];
    let ordinal = 0;
    for (const { document } of documents.values()) {
      if (ordinal < offset) {
        ordinal += 1;
        continue;
      }
      if (document === undefined) {
        return 'drift' as const;
      }
      rows.push({ resourceId: document.ref.resourceId, sourceRevision: document.sourceRevision ?? null });
      if (rows.length === limit) {
        return rows;
      }
    }
    return rows;
  });
  const invalidate: CoreSearchProjectionStoreService['invalidate'] = Effect.fn(
    'CoreSearchProjectionStore.invalidateMemory',
  )(function* invalidateMemoryProjection(input: UnparsedCoreSearchInput, context: OutboxWorkerHandlerContext) {
    const parsed = yield* Schema.decodeUnknownEffect(CoreSearchInvalidationSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search invalidation is invalid', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, parsed.projection, parsed, context);
    const key = projectionUnitKey(parsed.tenantId, parsed.moduleId, parsed.resourceType, parsed.projection);
    if (coveredChanges.get(key)?.has(parsed.changeKey) === true) {
      return yield* invalid('Core Search invalidation key was already used by a covered change');
    }
    const keys = invalidationKeys.get(key) ?? new Map<CoreSearchCoveredChange['changeKey'], bigint>();
    const prior = keys.get(parsed.changeKey);
    if (prior !== undefined) {
      return {
        invalidationRevision: prior.toString(),
      };
    }
    const revision = (invalidationRevisions.get(key) ?? 0n) + 1n;
    keys.set(parsed.changeKey, revision);
    invalidationKeys.set(key, keys);
    invalidationRevisions.set(key, revision);
    return {
      invalidationRevision: revision.toString(),
    };
  });
  const applyChange: CoreSearchProjectionStoreService['applyChange'] = Effect.fn(
    'CoreSearchProjectionStore.applyChangeMemory',
  )(function* applyMemoryChange(input: UnparsedCoreSearchInput, context: OutboxWorkerHandlerContext) {
    const authenticated = yield* prepareCoreSearchProjectionChange(input);
    const { changeKey, projection, ref } = authenticated;
    const fence = yield* invalidate(
      { changeKey, moduleId: ref.moduleId, projection, resourceType: ref.resourceType, tenantId: ref.tenantId },
      context,
    );
    const mutation = yield* authenticated.decode;
    yield* applyMutation(mutation, context, fence.invalidationRevision);
    return fence;
  });
  const checkpoint: CoreSearchProjectionStoreService['checkpoint'] = Effect.fn(
    'CoreSearchProjectionStore.checkpointMemory',
  )(function* checkpointMemoryProjection(input: UnparsedCoreSearchInput, context: OutboxWorkerHandlerContext) {
    const parsed = yield* Schema.decodeUnknownEffect(CoreSearchCheckpointSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search checkpoint is invalid', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, parsed.projection, parsed, context);
    const key = projectionUnitKey(parsed.tenantId, parsed.moduleId, parsed.resourceType, parsed.projection);
    const state = stateFor(key);
    if (
      (!units.has(key) && !Ref.getUnsafe(stages).has(key) && !invalidationRevisions.has(key)) ||
      state.activeRevision !== parsed.expectedActiveRevision ||
      state.invalidationRevision !== parsed.expectedInvalidationRevision
    ) {
      return yield* invalid('Core Search checkpoint lost its active or invalidation fence');
    }
    const registration = findCoreSearchProjectionRegistration(registrations, parsed.projection, parsed);
    if (registration === undefined) {
      return yield* invalid('Core Search checkpoint writer is not registered');
    }
    const rebuild = rebuilds.get(key);
    yield* registration.validateCoverage(
      freezeCoverageEvidence({
        ...parsed,
        documentCount: [...(units.get(key)?.values() ?? [])].filter((row) => row.document !== undefined).length,
        expectedDigest: rebuild?.fingerprint ?? CORE_SEARCH_EMPTY_GENERATION_DIGEST,
        generationKey: state.activeGenerationKey,
        kind: 'checkpoint',
        rebuildVersion: rebuild?.version.toString() ?? '0',
      }),
      context,
    );
    if (
      (revisions.get(key) ?? 0n).toString() !== parsed.expectedActiveRevision ||
      (invalidationRevisions.get(key) ?? 0n).toString() !== parsed.expectedInvalidationRevision
    ) {
      return yield* invalid('Core Search projection changed while checkpoint coverage was validated');
    }
    coveredInvalidationRevisions.set(key, BigInt(parsed.expectedInvalidationRevision));
    verifiedCoverage.add(key);
    return stateFor(key);
  });
  const planCoveredMutations = Effect.fn('CoreSearchProjectionStore.planCoveredMutations')(
    function* planCoveredMutations(
      mutations: readonly CoreSearchCoveredMutation[],
      key: string,
      binding: CoreSearchStructuredBinding | undefined,
    ) {
      const prospective = new Map(units.get(key));
      const advanced: CoreSearchCoveredMutation[] = [];
      let latest = latestVersions.get(key) ?? 0n;
      const planMember = Effect.fn('CoreSearchProjectionStore.planCoveredMember')(function* planMember(
        mutation: CoreSearchCoveredMutation,
      ) {
        if (mutation.kind === 'upsert') {
          yield* Effect.fromResult(validateCoreSearchStructuredDocument(mutation.document, binding));
        }
        const plan = yield* Effect.fromResult(planMemoryMutation(mutation, key, prospective));
        if (plan !== null) {
          prospective.set(plan.id, plan.row);
          advanced.push(mutation);
          const version = BigInt(plan.row.projectionVersion);
          latest = version > latest ? version : latest;
        }
      });
      yield* Effect.forEach(mutations, planMember, { concurrency: 1, discard: true });
      return { advanced, latest, prospective };
    },
  );
  const applyCoveredChange = Effect.fn('CoreSearchProjectionStore.applyCoveredChangeMemory')(
    function* applyCoveredChangeMemory(
      input: CoreSearchCoveredChange,
      context: OutboxWorkerHandlerContext,
      prepareIndex: PrepareCoveredChangeIndex,
    ) {
      const { changeKey, coverage, expectedActiveRevision, expectedInvalidationRevision, mutations } = input;
      const [first] = mutations;
      const ref = first.kind === 'upsert' ? first.document.ref : first.ref;
      const unit = copyProjectionUnit({ ...ref, projection: first.projection });
      const commandText = coreSearchStableJson(input);
      const key = keyOf(unit);
      yield* validateCoreSearchProjectionWriter(registrations, unit.projection, unit, context);
      const before = stateFor(key);
      const prior = coveredChanges.get(key)?.get(changeKey);
      if (prior !== undefined) {
        return prior.commandText === commandText
          ? before
          : yield* invalid('Core Search covered change key was reused with a different payload');
      }
      if (!coveredChangeMatchesFence(input, before) || invalidationKeys.get(key)?.has(changeKey) === true) {
        return yield* invalid('Core Search covered change differs from its active, invalidation, or observation fence');
      }
      const registration = findCoreSearchProjectionRegistration(registrations, unit.projection, unit);
      if (registration === undefined) {
        return yield* invalid('Core Search covered change writer is not registered');
      }
      const binding = yield* Effect.fromResult(resolveCoreSearchStructuredProfile(registration, unit));
      yield* Effect.fromResult(validateCoreSearchStructuredPin(activeStructuredFingerprints.get(key), binding));
      const { advanced, latest, prospective } = yield* planCoveredMutations(mutations, key, binding);
      const changed = advanced.length > 0;
      const activeRevision = BigInt(before.activeRevision) + BigInt(changed);
      const invalidationRevision = BigInt(before.invalidationRevision) + 1n;
      const publish = yield* Effect.fromResult(
        prepareIndex(unit, advanced, changed ? activeRevision.toString() : undefined, before),
      );
      const rebuild = rebuilds.get(key);
      yield* registration.validateCoverage(
        freezeCoverageEvidence({
          ...unit,
          coverage: structuredClone(coverage),
          documentCount: [...prospective.values()].filter((row) => row.document !== undefined).length,
          expectedActiveRevision: activeRevision.toString(),
          expectedDigest: rebuild?.fingerprint ?? CORE_SEARCH_EMPTY_GENERATION_DIGEST,
          expectedInvalidationRevision: invalidationRevision.toString(),
          generationKey: before.activeGenerationKey,
          kind: 'checkpoint',
          rebuildVersion: before.rebuildVersion,
        }),
        context,
      );
      if (
        (revisions.get(key) ?? 0n).toString() !== expectedActiveRevision ||
        (invalidationRevisions.get(key) ?? 0n).toString() !== expectedInvalidationRevision
      ) {
        return yield* invalid('Core Search projection changed while covered change was validated');
      }
      if (changed) {
        units.set(key, prospective);
        latestVersions.set(key, latest);
        revisions.set(key, activeRevision);
      }
      const keys = invalidationKeys.get(key) ?? new Map<CoreSearchCoveredChange['changeKey'], bigint>();
      invalidationKeys.set(key, keys.set(changeKey, invalidationRevision));
      invalidationRevisions.set(key, invalidationRevision);
      coveredInvalidationRevisions.set(key, invalidationRevision);
      verifiedCoverage.add(key);
      const receipts = coveredChanges.get(key) ?? new Map<string, CoveredChangeReceipt>();
      coveredChanges.set(key, receipts.set(changeKey, { advanced: changed, commandText }));
      publish?.();
      return stateFor(key);
    },
  );

  const patchStaging = Effect.fn('CoreSearchProjectionStore.patchStagingMemory')(function* patchStagingMemory(
    patch: CoreSearchStagingPatch,
    context: OutboxWorkerHandlerContext,
    prepareIndex: PrepareIndexCommit,
  ) {
    const unit = copyProjectionUnit(patch);
    yield* validateCoreSearchProjectionWriter(registrations, unit.projection, unit, context);
    const key = keyOf(unit);
    const existing = Ref.getUnsafe(stages).get(key);
    if (existing?.command.generationKey !== patch.generationKey || existing.progress.status !== 'staging') {
      return yield* invalid('Core Search patch requires the matching inactive generation');
    }
    const fingerprint = Hex.encode(
      sha256(utf8ToBytes(coreSearchStableJson({ deletes: patch.deletes, documents: patch.documents }))),
    );
    const prior = existing.patches?.get(patch.changeKey);
    if (prior !== undefined) {
      return prior.fingerprint === fingerprint
        ? { ...existing.progress }
        : yield* invalid('Core Search patch change key was reused with a different payload');
    }
    if ((existing.patches?.size ?? 0) >= CORE_SEARCH_MAX_COVERED_CHANGE_KEYS) {
      return yield* invalid('Core Search staging patch receipt limit reached');
    }
    const revision = invalidationKeys.get(key)?.get(patch.changeKey);
    if (revision === undefined || revision <= BigInt(existing.command.expectedInvalidationRevision)) {
      return yield* invalid('Core Search patch requires an intervening invalidation');
    }
    if (
      existing.patches !== undefined &&
      [...existing.patches.values()].some((receipt) => BigInt(receipt.revision) >= revision)
    ) {
      return yield* invalid('Core Search staging patch is older than a stored patch');
    }
    if (
      existing.patches === undefined &&
      existing.command.expectedDocumentCount !== undefined &&
      existing.progress.documentCount !== existing.command.expectedDocumentCount
    ) {
      return yield* invalid('Core Search patch requires complete staged pages');
    }
    const binding = yield* Effect.fromResult(
      resolveCoreSearchStructuredProfile(
        findCoreSearchProjectionRegistration(registrations, unit.projection, unit),
        unit,
      ),
    );
    yield* Effect.fromResult(validateCoreSearchStructuredPin(existing.structuredFingerprint, binding));
    yield* Effect.forEach(
      patch.documents,
      (document) => Effect.fromResult(validateCoreSearchStructuredDocument(document, binding)),
      { concurrency: 1, discard: true },
    );
    const documents = patchedDocuments(existing.documents, patch);
    const publish = yield* Effect.fromResult(prepareIndex((revisions.get(key) ?? 0n).toString(), stateFor(key)));
    const progress = {
      ...existing.progress,
      digest: coreSearchGenerationDigest(existing.progress.digest, fingerprint),
      documentCount: documents.size,
    };
    const patches = new Map(existing.patches).set(patch.changeKey, {
      changeKey: patch.changeKey,
      fingerprint,
      generationKey: patch.generationKey,
      revision: revision.toString(),
      unit,
    });
    const committed = yield* Ref.modify(stages, (current): readonly [boolean, Map<string, StagedGeneration>] => {
      if (current.get(key) !== existing) {
        return [false, current];
      }
      publish();
      return [true, new Map(current).set(key, { ...existing, documents, patches, progress })];
    });
    return committed ? { ...progress } : yield* invalid('Core Search staging changed while patch was validated');
  });

  const coveredVersionFences = (key: string, existing: StagedGeneration) => {
    const tombstones = new Map<string, string>();
    const floor = BigInt(existing.command.rebuildVersion);
    for (const [id, entry] of units.get(key) ?? []) {
      const version = BigInt(entry.projectionVersion);
      if (version <= floor) {
        continue;
      }
      const staged = existing.documents.get(id);
      if (staged === undefined) {
        tombstones.set(id, entry.projectionVersion);
      } else if (BigInt(staged.projectionVersion) < version) {
        return Result.fail(invalid('Core Search covered promotion would regress a persisted resource version'));
      } else if (BigInt(staged.projectionVersion) === version && !sameStoredDocument(entry, staged)) {
        return Result.fail(
          invalid('Core Search covered promotion would change content at a persisted resource version'),
        );
      }
    }
    return Result.succeed(tombstones);
  };

  const activateCovered = Effect.fn('CoreSearchProjectionStore.activateCoveredMemory')(function* activateCoveredMemory(
    command: CoreSearchCoveredActivation,
    context: OutboxWorkerHandlerContext,
    prepareIndex: Parameters<InMemoryCoreSearchCatchUpTransitions['activateCovered']>[2],
    verifyReplay: Parameters<InMemoryCoreSearchCatchUpTransitions['activateCovered']>[3],
  ) {
    const unit = copyProjectionUnit(command);
    yield* validateCoreSearchProjectionWriter(registrations, unit.projection, unit, context);
    const key = keyOf(unit);
    const existing = Ref.getUnsafe(stages).get(key);
    const committed = activeGenerations.get(key)?.covered;
    if (committed?.command.generationKey === command.generationKey) {
      const state = stateFor(key);
      if (
        state.activeGenerationKey !== command.generationKey ||
        state.activeRevision !== committed.progress.activeRevision ||
        state.invalidationRevision !== command.coveredInvalidationRevision ||
        state.coveredInvalidationRevision !== command.coveredInvalidationRevision ||
        coreSearchStableJson(committed.command) !== coreSearchStableJson(command)
      ) {
        return yield* invalid('Core Search covered activation replay no longer matches the committed promotion');
      }
      yield* Effect.fromResult(verifyReplay(state));
      return { ...committed.progress };
    }
    if (existing?.command.generationKey !== command.generationKey || existing.progress.status !== 'staging') {
      return yield* invalid('Core Search covered activation requires the matching inactive generation');
    }
    const start = BigInt(existing.command.expectedInvalidationRevision);
    const end = invalidationRevisions.get(key) ?? 0n;
    const invalidations = intervalOf(command, invalidationKeys.get(key), start, end);
    yield* Effect.fromResult(
      validatePatchedCoverage({
        activation: command,
        currentInvalidationRevision: end.toString(),
        invalidations,
        patches: [...(existing.patches?.values() ?? [])],
        stagingExpectedInvalidationRevision: existing.command.expectedInvalidationRevision,
      }),
    );
    const receipts = coveredChanges.get(key);
    const advances = invalidations.filter(({ changeKey }) => receipts?.get(changeKey)?.advanced === true).length;
    const expectedActive = BigInt(existing.command.expectedActiveRevision) + BigInt(advances);
    const revision = revisions.get(key) ?? 0n;
    if (revision !== expectedActive) {
      return yield* invalid('Core Search active projection changed outside the covered interval');
    }
    const binding = yield* Effect.fromResult(
      resolveCoreSearchStructuredProfile(
        findCoreSearchProjectionRegistration(registrations, unit.projection, unit),
        unit,
      ),
    );
    yield* Effect.fromResult(validateCoreSearchStructuredPin(existing.structuredFingerprint, binding));
    const tombstones = yield* Effect.fromResult(coveredVersionFences(key, existing));
    const publish = yield* Effect.fromResult(prepareIndex((revision + 1n).toString(), tombstones));
    return yield* activateMemoryGeneration(command, key, revision, existing, context, command, publish, tombstones);
  });

  const queryPage: CoreSearchProjectionStoreService['queryPage'] = Effect.fn(
    'CoreSearchProjectionStore.queryPageMemory',
  )(function* queryMemoryPage(
    request: CoreSearchPageRequest,
    scope: OperationalScope,
    authorization: CoreSearchAuthorization | undefined,
    matchingAt: number,
    slots: ExactLexicalSlots | undefined,
  ) {
    if (request.query.projection === undefined) {
      return yield* invalid('Core Search paged queries require a registered projection');
    }
    const key = projectionUnitKey(
      request.query.tenantId,
      request.query.moduleId,
      request.query.resourceType,
      request.query.projection,
    );
    const revision = (revisions.get(key) ?? 0n).toString();
    const candidates = yield* loadCandidates(request.query, scope, authorization, 'page');
    const evidence = authorization?.titleEvidence;
    const byId = evidence === undefined ? undefined : new Map(evidence.map((row) => [row.resourceId, row]));
    const documents =
      byId === undefined
        ? candidates
        : candidates.filter((document) => {
            const row = byId.get(document.ref.resourceId);
            return (
              row !== undefined &&
              !document.archived &&
              document.title === row.title &&
              document.sourceRevision === row.sourceRevision
            );
          });
    if (evidence !== undefined && evidence.length !== documents.length) {
      return yield* new CoreSearchProjectionUnavailable({
        code: 'core_search_projection_unavailable',
        reason: projectionUnavailableReason,
      });
    }
    if (
      request.after !== undefined &&
      (request.after.activeRevision !== revision ||
        request.after.invalidationRevision !== (invalidationRevisions.get(key) ?? 0n).toString())
    ) {
      return yield* invalid('Core Search continuation belongs to a changed projection generation');
    }
    const hidden = new Set(authorization?.hiddenTextFields);
    const titleHidden = hidden.has('title');
    const { query } = request;
    const matcher = projectionTextMatcher(query, slots);
    const matches = documents.filter(
      (document) =>
        (query.includeArchived || !document.archived) &&
        matchesFacets(document, query.facets ?? [], matchingAt) &&
        (query.mode === 'browse' || matchDocument(document, matcher, matchingAt, hidden) !== undefined),
    );
    const compare = (left: CoreSearchProjectionDocument, right: CoreSearchProjectionDocument) =>
      (titleHidden ? 0 : compareCoreSearchText(left.title, right.title)) ||
      compareCoreSearchText(left.ref.resourceId, right.ref.resourceId);
    const sorted = matches.toSorted(compare);
    const { after } = request;
    const eligible =
      after === undefined
        ? sorted
        : sorted.filter((document) => {
            const titleOrder = titleHidden ? 0 : compareCoreSearchText(document.title, after.title);
            return (
              titleOrder > 0 ||
              (titleOrder === 0 && compareCoreSearchText(document.ref.resourceId, after.resourceId) > 0)
            );
          });
    const selected = eligible.slice(0, request.pageSize);
    const facetCounts = request.countFacets?.map(({ key: facetKey, value }) => ({
      count: matches.filter((document) => matchesFacets(document, [{ key: facetKey, values: [value] }], matchingAt))
        .length,
      key: facetKey,
      value,
    }));
    const countResult = facetCounts === undefined ? {} : { facetCounts };
    const last = selected.at(-1);
    return eligible.length <= request.pageSize || last === undefined
      ? {
          ...countResult,
          documents: selected,
          total: matches.length,
        }
      : {
          ...countResult,
          documents: selected,
          next: {
            activeRevision: revision,
            invalidationRevision: (invalidationRevisions.get(key) ?? 0n).toString(),
            resourceId: last.ref.resourceId,
            title: titleHidden ? '' : last.title,
          },
          total: matches.length,
        };
  });
  return Object.freeze(
    Object.assign(new InMemoryProjectionOwner({ activateCovered, applyCoveredChange, patchStaging }), {
      apply,
      applyChange,
      checkpoint,
      invalidate,
      queryCandidates,
      queryPage,
      readGeneration,
      readGenerationForWorker,
      readRebuildPageForWorker,
      rebuildGeneration,
      replace,
    }),
  );
};

// Schema issues retain the submitted value; keep the error identity but not customer query text.
const invalidPrivateQuery = (reason: string) => (failure: { readonly _tag: string }) =>
  invalid(reason, { kind: failure._tag });

const pageAuthorization = Effect.fn('CoreSearch.pageAuthorization')(function* preparePageAuthorization(
  request: CoreSearchPageRequest,
  authorization: CoreSearchAuthorization | undefined,
): Effect.fn.Return<CoreSearchAuthorization | undefined, CoreSearchProjectionInvalid> {
  if (authorization?.titleEvidence === undefined) {
    return authorization;
  }
  if (
    request.countFacets !== undefined ||
    request.query.facets !== undefined ||
    authorization.hiddenTextFields?.includes('title') === true
  ) {
    return yield* invalid('Owner title evidence admits only visible titles, not facets');
  }
  const evidence = yield* Schema.decodeUnknownEffect(SearchTitleEvidenceSchema, { onExcessProperty: 'error' })(
    authorization.titleEvidence,
  ).pipe(Effect.mapError(invalidPrivateQuery('Core Search owner title evidence is invalid')));
  return {
    ...authorization,
    hiddenTextFields: ['searchableText', 'temporalSearchableText'],
    titleEvidence: evidence.toSorted((left, right) => compareCoreSearchText(left.resourceId, right.resourceId)),
  };
});

export const createCoreSearchQueryRuntime: Effect.Effect<
  CoreSearchQueryRuntimeService,
  never,
  CoreSearchProjectionStore
> = Effect.gen(function* createCoreSearchQueryRuntimeService() {
  const store = yield* CoreSearchProjectionStore;
  const search: CoreSearchQueryRuntimeService['search'] = Effect.fn('CoreSearchQueryRuntime.search')(
    function* searchCoreSearchProjection(
      input: UnparsedCoreSearchInput,
      scope: OperationalScope,
      authorization?: CoreSearchAuthorization,
    ) {
      const query = yield* Schema.decodeUnknownEffect(CoreSearchQuerySchema)(input).pipe(
        Effect.mapError((cause) => invalid('Core Search query does not match its declared contract', cause)),
      );
      if (authorization?.titleEvidence !== undefined) {
        return yield* invalid('Owner title evidence requires paged Core Search');
      }
      const hiddenTextFields = new Set(authorization?.hiddenTextFields);
      const titleVisible = !hiddenTextFields.has('title');
      const matcher = projectionTextMatcher(query);
      const requestedFacets = query.facets ?? [];
      const effectiveAt =
        query.effectiveAt === undefined ? yield* Clock.currentTimeMillis : DateTime.toEpochMillis(query.effectiveAt);
      const documents = yield* store.queryCandidates(query, scope, authorization, effectiveAt);
      const hits: CoreSearchProjectionHit[] = [];
      for (const document of documents) {
        if (
          (query.includeArchived || !document.archived) &&
          document.selectedLegalEntityId === query.selectedLegalEntityId &&
          matchesFacets(document, requestedFacets, effectiveAt)
        ) {
          const hit =
            query.mode === 'browse'
              ? toHit(document, titleVisible)
              : matchDocument(document, matcher, effectiveAt, hiddenTextFields);
          if (hit !== undefined) {
            hits.push(hit);
          }
        }
      }
      // Ordering is authority too: a hidden title may not decide which hit comes first, so a denied
      // title falls back to the resource key the caller may read.
      const byResourceKey = (left: CoreSearchProjectionHit, right: CoreSearchProjectionHit) =>
        Order.String(left.ref.resourceId, right.ref.resourceId);
      return hits.toSorted(
        titleVisible
          ? (left, right) => left.title.localeCompare(right.title) || byResourceKey(left, right)
          : byResourceKey,
      );
    },
  );
  const searchPage: CoreSearchQueryRuntimeService['searchPage'] = Effect.fn('CoreSearchQueryRuntime.searchPage')(
    function* searchCoreSearchPage(
      input: UnparsedCoreSearchInput,
      scope: OperationalScope,
      suppliedAuthorization?: CoreSearchAuthorization,
    ) {
      const request = yield* Schema.decodeUnknownEffect(CoreSearchPageRequestSchema, {
        onExcessProperty: 'error',
      })(input).pipe(Effect.mapError(invalidPrivateQuery('Core Search page request is invalid')));
      const slots =
        request.lexicalSlots === undefined
          ? undefined
          : yield* Effect.fromResult(prepareExactLexicalSlots(request.lexicalSlots)).pipe(
              Effect.mapError(invalidPrivateQuery('Core Search lexical slots are invalid')),
            );
      const authorization = yield* pageAuthorization(request, suppliedAuthorization);
      const matchingAt = request.after?.matchingAt ?? request.query.effectiveAt ?? (yield* DateTime.now);
      const matchingAtText = DateTime.formatIso(matchingAt);
      const fingerprint = coreSearchQueryFingerprint(request.query, scope, authorization, matchingAtText, request);
      if (request.after !== undefined && request.after.fingerprint !== fingerprint) {
        return yield* invalid('Core Search continuation is incompatible with its query or authorization');
      }
      const at = DateTime.toEpochMillis(matchingAt);
      const page = yield* store.queryPage(request, scope, authorization, at, slots);
      const matcher = projectionTextMatcher(request.query, slots);
      const hidden = new Set(authorization?.hiddenTextFields);
      const hits: CoreSearchProjectionHit[] = [];
      for (const document of page.documents) {
        const hit =
          request.query.mode === 'browse'
            ? toHit(document, !hidden.has('title'))
            : matchDocument(document, matcher, at, hidden);
        if (hit === undefined) {
          return yield* invalid('Core Search persisted matching semantics disagree with the query runtime');
        }
        if (authorization?.titleEvidence === undefined) {
          hits.push(hit);
        } else {
          if (document.sourceRevision === undefined) {
            return yield* invalid('Core Search indexed source revision is missing');
          }
          hits.push({
            archived: false,
            facets: [],
            metadata: [],
            ref: document.ref,
            sourceRevision: document.sourceRevision,
            title: hit.title,
          });
        }
      }
      const basis = { hits, total: page.total };
      const result: CoreSearchPage =
        page.facetCounts === undefined ? basis : { ...basis, facetCounts: page.facetCounts };
      if (page.next === undefined) {
        return result;
      }
      const next = yield* Schema.encodeEffect(CoreSearchCursorSchema)({
        ...page.next,
        fingerprint,
        matchingAt,
      }).pipe(Effect.mapError((cause) => invalid('Core Search continuation could not be encoded', cause)));
      return {
        ...result,
        next,
      };
    },
  );
  return Object.freeze({
    search,
    searchPage,
  });
});
