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

import { LexicalSlotSchema } from './lexical/contracts.ts';
import { encodeExactLexicalSurface, prepareExactLexicalSlots } from './lexical/exact.ts';
import type { ExactLexicalSlots } from './lexical/exact.ts';
import { CoreSearchProjectionStore, coreSearchQueryMatchesScope } from './projection-store.ts';
import type { CoreSearchProjectionStoreService } from './projection-store.ts';
import type { CoreSearchQueryRuntimeService } from './query-runtime.ts';

export { CoreSearchProjectionStore } from './projection-store.ts';
export { CoreSearchQueryRuntime } from './query-runtime.ts';
export type { CoreSearchProjectionStoreService } from './projection-store.ts';
export type { CoreSearchQueryRuntimeService } from './query-runtime.ts';
export type { CoreSearchAuthorization, CoreSearchTextField } from './visibility.ts';

const boundedText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const stableKey = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
);
export const CoreSearchModuleIdSchema = stableKey.pipe(Schema.brand('ModuleId'));
const moduleId = CoreSearchModuleIdSchema;
const resourceId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('ResourceId'));
const resourceType = stableKey.pipe(Schema.brand('ResourceType'));
const selectedLegalEntityId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SelectedLegalEntityId'));
const tenantId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));
const projectionVersion = Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u));
type UnparsedCoreSearchInput = typeof Schema.Unknown.Type;

export class CoreSearchProjectionInvalid extends Schema.TaggedError<CoreSearchProjectionInvalid>()(
  'CoreSearchProjectionInvalid',
  {
    cause: Schema.optionalKey(Schema.Unknown),
    code: Schema.Literal('core_search_projection_invalid'),
    reason: Schema.String,
  },
) {}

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

const encodeJsonValue = Schema.encodeUnknownResult(Schema.fromJsonString(Schema.Any));

const stableJson = (value: UnparsedCoreSearchInput): string => {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (Predicate.isObject(value)) {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => Order.String(left, right))
      .map(([key, entry]) => `${Result.getOrThrow(encodeJsonValue(key))}:${stableJson(entry)}`)
      .join(',')}}`;
  }
  return Result.getOrThrow(encodeJsonValue(value));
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

/** Physical identity belongs to the registered writer, never to the source ResourceRef. */
export const CoreSearchProjectionIdentitySchema = Schema.Struct({
  projectionKey: stableKey.pipe(Schema.brand('CoreSearchProjectionKey')),
  sliceKey: boundedText.pipe(Schema.brand('CoreSearchSliceKey')),
  writerModuleKey: moduleId,
});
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
  title: boundedText,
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
        stableJson({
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
export const CoreSearchChangeKeySchema = boundedText.pipe(Schema.brand('CoreSearchChangeKey'));
const generationKey = CoreSearchGenerationKeySchema;
const nonNegativeVersion = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const CoreSearchProjectionUnitSchema = Schema.Struct({
  moduleId,
  projection: CoreSearchProjectionIdentitySchema,
  resourceType,
  tenantId,
});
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
  readonly invalidationRevision: string;
  readonly latestProjectionVersion: string;
  readonly rebuildVersion: string;
  readonly stage?: CoreSearchGenerationProgress;
}
export type CoreSearchCoverageValidation = (
  | Extract<
      CoreSearchGenerationCommand,
      {
        readonly kind: 'activate';
      }
    >
  | (CoreSearchCheckpoint & {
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
  return registration !== undefined && (registration.requiresTitleEvidence !== true || titleEvidencePresent);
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
  Hex.encode(sha256(utf8ToBytes(stableJson(documents))));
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
const normalize = (value: string): string => value.normalize('NFKC').toLocaleLowerCase('und');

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
        stableJson({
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
    values.some((value) => normalize(value).includes(needle));

const projectionTextMatcher = (query: CoreSearchQuery, slots?: ExactLexicalSlots) => {
  if (slots === undefined) {
    return substringMatcher(normalize(query.query));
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

const compareCoreSearchKeys = (left: string, right: string): number => {
  const a = Array.from(left, (character) => character.codePointAt(0) ?? 0);
  const b = Array.from(right, (character) => character.codePointAt(0) ?? 0);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = (a[index] ?? 0) - (b[index] ?? 0);
    if (order !== 0) {
      return order;
    }
  }
  return a.length - b.length;
};

export const decodeProjectionUnit = (input: UnparsedCoreSearchInput) =>
  Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError((cause) => invalid('Core Search projection unit is invalid', cause)),
  );

export const makeInMemoryCoreSearchProjectionStore = (
  registrations: readonly CoreSearchProjectionRegistration[] = [],
): CoreSearchProjectionStoreService => {
  const units = new Map<string, Map<string, Stored>>();
  const revisions = new Map<string, bigint>();
  const latestVersions = new Map<string, bigint>();
  const invalidationRevisions = new Map<string, bigint>();
  const coveredInvalidationRevisions = new Map<string, bigint>();
  const verifiedCoverage = new Set<string>();
  const invalidationKeys = new Map<string, Map<string, bigint>>();
  const activeGenerations = new Map<string, string>();
  interface StagedGeneration {
    readonly command: Extract<
      CoreSearchGenerationCommand,
      {
        readonly kind: 'begin';
      }
    >;
    readonly documents: Map<string, CoreSearchProjectionDocument>;
    readonly lastPageFingerprint?: string;
    readonly progress: CoreSearchGenerationProgress;
  }
  const stages = Ref.makeUnsafe(new Map<string, StagedGeneration>());
  const rebuilds = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly version: bigint;
    }
  >();
  const applyMutation = Effect.fn('CoreSearchProjectionStore.applyMutation')(function* applyCoreSearchProjection(
    mutation: CoreSearchProjectionMutation,
    context: OutboxWorkerHandlerContext,
    expectedInvalidationRevision?: string,
  ) {
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    yield* validateCoreSearchProjectionWriter(registrations, mutation.projection, ref, context);
    return yield* Effect.sync(() => {
      const version = mutation.kind === 'upsert' ? mutation.document.projectionVersion : mutation.projectionVersion;
      const unitKey = projectionUnitKey(ref.tenantId, ref.moduleId, ref.resourceType, mutation.projection);
      if (
        expectedInvalidationRevision !== undefined &&
        (invalidationRevisions.get(unitKey) ?? 0n).toString() !== expectedInvalidationRevision
      ) {
        return Result.fail(invalid('Core Search change lost its invalidation fence to a newer observation'));
      }
      const rebuild = rebuilds.get(unitKey);
      if (rebuild !== undefined && BigInt(version) <= rebuild.version) {
        return mutation.projection === undefined
          ? Result.void
          : Result.fail(invalid('Core Search registered change has a stale technical projection version'));
      }
      const unit = units.get(unitKey) ?? new Map<string, Stored>();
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
      if (
        mutation.projection !== undefined &&
        prior !== undefined &&
        BigInt(prior.projectionVersion) > BigInt(version)
      ) {
        return Result.fail(invalid('Core Search registered change is older than its persisted technical version'));
      }
      const decision = shouldApplyMutation(prior, next);
      if (Result.isFailure(decision)) {
        return Result.fail(decision.failure);
      }
      if (!decision.success) {
        return Result.void;
      }
      unit.set(ref.resourceId, next);
      units.set(unitKey, unit);
      latestVersions.set(
        unitKey,
        BigInt(version) > (latestVersions.get(unitKey) ?? 0n) ? BigInt(version) : (latestVersions.get(unitKey) ?? 0n),
      );
      revisions.set(unitKey, (revisions.get(unitKey) ?? 0n) + 1n);
      return Result.void;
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
    ) {
      if (
        BigInt(command.expectedActiveRevision) !== revision ||
        BigInt(command.expectedInvalidationRevision) !== (invalidationRevisions.get(key) ?? 0n) ||
        command.generationKey === activeGenerations.get(key) ||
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
        return existing.progress;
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
        return [true, new Map(current).set(key, { command, documents: new Map(), progress })];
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
    ) {
      const fingerprint = coreSearchGenerationPageFingerprint(command.documents);
      if (command.page === existing.progress.nextPage - 1 && fingerprint === existing.lastPageFingerprint) {
        return existing.progress;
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
    ) {
      if (
        existing.progress.documentCount !== command.expectedDocumentCount ||
        (existing.command.expectedDocumentCount !== undefined &&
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
      yield* registration.validateCoverage(
        {
          ...command,
          documentCount: existing.documents.size,
          rebuildVersion: existing.command.rebuildVersion,
        },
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
          (invalidationRevisions.get(key) ?? 0n).toString() !== existing.command.expectedInvalidationRevision
        ) {
          return [false, current];
        }
        units.set(
          key,
          new Map(
            [...existing.documents].map(([id, document]) => [
              id,
              {
                document,
                projectionVersion: document.projectionVersion,
              },
            ]),
          ),
        );
        rebuilds.set(key, {
          fingerprint: existing.progress.digest,
          version: BigInt(existing.command.rebuildVersion),
        });
        revisions.set(key, revision + 1n);
        latestVersions.set(key, BigInt(existing.command.rebuildVersion));
        activeGenerations.set(key, command.generationKey);
        verifiedCoverage.add(key);
        coveredInvalidationRevisions.set(key, invalidationRevisions.get(key) ?? 0n);
        return [true, new Map(current).set(key, { ...existing, progress })];
      });
      if (!committed) {
        return yield* invalid('Core Search generation changed while coverage was validated');
      }
      return progress;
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
    if (command.kind === 'begin') {
      return yield* beginMemoryGeneration(command, key, revision, existing);
    }
    if (existing === undefined || existing.command.generationKey !== command.generationKey) {
      return yield* invalid('Core Search generation does not match the staged scope');
    }
    if (existing.progress.status === 'active') {
      if (isActiveGenerationReplay(command, existing, revision, key)) {
        return existing.progress;
      }
      return yield* invalid('Core Search generation is already active');
    }
    if (
      BigInt(existing.command.expectedActiveRevision) !== revision ||
      BigInt(existing.command.expectedInvalidationRevision) !== (invalidationRevisions.get(key) ?? 0n)
    ) {
      return yield* invalid('Core Search active projection changed during generation; rebuild must be reconciled');
    }
    return command.kind === 'stage'
      ? yield* stageMemoryGeneration(command, key, existing)
      : yield* activateMemoryGeneration(command, key, revision, existing, context);
  });
  const stateFor = (key: string): CoreSearchGenerationState => {
    const state = {
      activeGenerationKey: activeGenerations.get(key) ?? 'live',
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
  const invalidate: CoreSearchProjectionStoreService['invalidate'] = Effect.fn(
    'CoreSearchProjectionStore.invalidateMemory',
  )(function* invalidateMemoryProjection(input: UnparsedCoreSearchInput, context: OutboxWorkerHandlerContext) {
    const parsed = yield* Schema.decodeUnknownEffect(CoreSearchInvalidationSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search invalidation is invalid', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, parsed.projection, parsed, context);
    const key = projectionUnitKey(parsed.tenantId, parsed.moduleId, parsed.resourceType, parsed.projection);
    const keys = invalidationKeys.get(key) ?? new Map<string, bigint>();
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
      {
        ...parsed,
        documentCount: [...(units.get(key)?.values() ?? [])].filter((row) => row.document !== undefined).length,
        expectedDigest: rebuild?.fingerprint ?? CORE_SEARCH_EMPTY_GENERATION_DIGEST,
        generationKey: state.activeGenerationKey,
        kind: 'checkpoint',
        rebuildVersion: rebuild?.version.toString() ?? '0',
      },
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
      (titleHidden ? 0 : compareCoreSearchKeys(left.title, right.title)) ||
      compareCoreSearchKeys(left.ref.resourceId, right.ref.resourceId);
    const sorted = matches.toSorted(compare);
    const { after } = request;
    const eligible =
      after === undefined
        ? sorted
        : sorted.filter((document) => {
            const titleOrder = titleHidden ? 0 : compareCoreSearchKeys(document.title, after.title);
            return (
              titleOrder > 0 ||
              (titleOrder === 0 && compareCoreSearchKeys(document.ref.resourceId, after.resourceId) > 0)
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
  return Object.freeze({
    apply,
    applyChange,
    checkpoint,
    invalidate,
    queryCandidates,
    queryPage,
    readGeneration,
    readGenerationForWorker,
    rebuildGeneration,
    replace,
  });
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
    titleEvidence: evidence.toSorted((left, right) => compareCoreSearchKeys(left.resourceId, right.resourceId)),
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
