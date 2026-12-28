import { and, asc, count, eq, getColumns, gte, isNull, lt, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Clock, DateTime, Effect, Layer, Option, Result, Schema } from 'effect';
import { isSqlError } from 'effect/sql/SqlError';

import { PrincipalIdSchema } from '../access/ids.ts';
import { CoreDatabase } from '../db/client.ts';
import {
  searchIndexEntries,
  searchStructuredEntries,
  searchStructuredScopes,
  searchProjectionRebuilds,
  searchProjectionInvalidations,
} from '../db/schema.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import { DatabaseIdentityEnrollmentContext } from '../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identities.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import { lockApplicationCompositionAuthority } from '../modules/application-composition-authority.ts';
import type { OperationalScope } from '../operations/context.ts';
import type { OutboxWorkerHandlerContext } from '../outbox/definition.ts';
import type {
  CoreSearchPageRequest,
  CoreSearchProjectionDocument,
  CoreSearchProjectionMutation,
  CoreSearchProjectionReplacement,
  CoreSearchProjectionStoreService,
  CoreSearchProjectionUnavailableError,
  CoreSearchQuery,
  CoreSearchResourceRef,
  CoreSearchProjectionIdentity,
  CoreSearchProjectionRegistration,
  CoreSearchGenerationCommand,
  CoreSearchGenerationProgress,
  CoreSearchGenerationState,
  CoreSearchProjectionUnit,
  CoreSearchCheckpoint,
  CoreSearchCoverageValidation,
  CoreSearchStructuredBinding,
} from './projection.ts';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchChangeKeySchema,
  CoreSearchGenerationCommandSchema,
  CoreSearchGenerationKeySchema,
  decodeProjectionUnit,
  decodeRebuildPageRequest,
  rebuildPageDocumentCount,
  CoreSearchInvalidationSchema,
  CoreSearchCheckpointSchema,
  coreSearchGenerationPageFingerprint,
  coreSearchGenerationDigest,
  coreSearchRegistrationAllowsRead,
  findCoreSearchProjectionRegistration,
  validateCoreSearchProjectionWriter,
  validateCoreSearchProjectionDocument,
  CoreSearchAliasSchema,
  CoreSearchFacetSchema,
  CoreSearchMetadataFieldSchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  CoreSearchQueryRuntime,
  CoreSearchResourceRefSchema,
  CoreSearchTemporalFacetSchema,
  CoreSearchTemporalSearchableTextSchema,
  coreSearchReplacementFingerprint,
  createCoreSearchQueryRuntime,
  decodeCoreSearchProjectionMutationEffect,
  decodeCoreSearchProjectionReplacementEffect,
  prepareCoreSearchProjectionChange,
  resolveCoreSearchStructuredProfile,
  validateCoreSearchProjectionWorkerContext,
  validateCoreSearchStructuredDocument,
} from './projection.ts';

import { encodeExactLexicalSurface } from './lexical/exact.ts';
import type { ExactLexicalSlots } from './lexical/exact.ts';
import { normalizeLexicalText } from './lexical/text.ts';
import { CORE_SEARCH_MAX_COVERED_CHANGE_KEYS } from './projection-coverage.ts';
import { coreSearchQueryMatchesScope } from './projection-store.ts';
import {
  CoreSearchDigestSchema,
  CoreSearchFacetDictionarySchema,
  coreSearchStableDigest,
} from './structured/contracts.ts';
import { FacetManifestSchema, emptyFacetManifest, updateFacetManifest } from './structured/facet-manifest.ts';

import {
  applyStructuredEntry,
  beginStructuredScope,
  removeStructuredEntry,
  stageStructuredPage,
  validateStructuredPageBudget,
  verifyStructuredScope,
} from './structured/persistence-write.ts';
import type { StructuredRetirement, StructuredWrite } from './structured/persistence-write.ts';
import {
  coreSearchStructuredEnvironment,
  readPinnedStructuredScope,
  readStructuredScope,
  resolveStructuredLexicon,
  validateStructuredSlicePin,
} from './structured/persistence.ts';
import type { CoreSearchStructuredEnvironment, StructuredScope } from './structured/persistence.ts';
import type { StructuredUnitColumns } from './structured/sql/write.ts';
import type { CoreSearchAuthorization } from './visibility.ts';
import { searchVisibilitySql, SearchTitleEvidenceSchema } from './visibility.ts';

const NormalizedTemporalTextSchema = Schema.Struct({
  validFrom: Schema.Number,
  validTo: Schema.optionalKey(Schema.Number),
  value: Schema.String,
});
const NormalizedSearchSurfacesSchema = Schema.Struct({
  aliases: Schema.Array(
    Schema.Struct({
      searchableText: Schema.Array(Schema.String),
      temporalSearchableText: Schema.Array(NormalizedTemporalTextSchema),
    }),
  ),
  searchableText: Schema.Array(Schema.String),
  temporalSearchableText: Schema.Array(NormalizedTemporalTextSchema),
  title: Schema.String,
});
const PersistedDocumentPayloadSchema = Schema.Struct({
  aliases: Schema.optionalKey(Schema.Array(CoreSearchAliasSchema).check(Schema.isMaxLength(100))),
  archived: Schema.Boolean,
  assignedPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  facetDictionary: Schema.optionalKey(CoreSearchFacetDictionarySchema),
  facets: Schema.Array(CoreSearchFacetSchema),
  lexicalTextV1: Schema.optionalKey(NormalizedSearchSurfacesSchema),
  matchedRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  matchedSubjectRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  metadata: Schema.Array(CoreSearchMetadataFieldSchema),
  normalizedTemporalFacets: Schema.Struct({
    key: Schema.String,
    validFrom: Schema.Number,
    validTo: Schema.optionalKey(Schema.Number),
    value: Schema.String,
  }).pipe(Schema.Array, Schema.optionalKey),
  normalizedText: Schema.optionalKey(NormalizedSearchSurfacesSchema),
  schemaVersion: Schema.Literal('1'),
  sourceRevision: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
  sourceSearchableText: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  /**
   * Digest of the structured content only, never of its profile; detects a reused version with
   * other structured content. The profile is pinned to each generation and checked there.
   */
  structuredFingerprint: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  subjectRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  temporalFacets: CoreSearchTemporalFacetSchema.pipe(Schema.Array, Schema.optionalKey),
  temporalSearchableText: Schema.optionalKey(
    Schema.Array(CoreSearchTemporalSearchableTextSchema).check(Schema.isMaxLength(100)),
  ),
});
const ProjectionUnitKeySchema = Schema.String.pipe(Schema.Array, Schema.fromJsonString);

type PersistedDocumentPayload = typeof PersistedDocumentPayloadSchema.Type;
type MutablePersistedDocumentPayload = {
  -readonly [Key in keyof PersistedDocumentPayload]: PersistedDocumentPayload[Key];
};
export type CoreSearchPersistenceDatabase = Readonly<{
  executor: CoreDatabaseExecutor;
}>;

type CoreSearchProjectionInput = Parameters<CoreSearchProjectionStoreService['apply']>[0];
type CoreSearchPersistenceCause = typeof Schema.Unknown.Type;
type SearchIndexEntry = typeof searchIndexEntries.$inferSelect;
/** The columns of an index row its document is decoded from. */
export type CoreSearchPersistedDocumentRow = Pick<
  SearchIndexEntry,
  | 'bodyText'
  | 'facetsJson'
  | 'legalEntityId'
  | 'sourceModuleKey'
  | 'sourceResourceId'
  | 'sourceResourceType'
  | 'tenantId'
  | 'title'
  | 'writerModuleKey'
> & { readonly projectionVersion: bigint | string };
/** What a structured unit adds to an index row: the scope it is indexed in and its content digest. */
interface StructuredIndexRow {
  readonly fingerprint: string;
  readonly scopeId: bigint;
}
/** Whether a write changed its index row, and the id of that row when the store knows it. */
interface PersistedWrite {
  readonly applied: boolean;
  readonly entryId: Option.Option<string>;
}
interface PersistedDocumentInput {
  aliases?: PersistedDocumentPayload['aliases'];
  archived: boolean;
  assignedPrincipalId?: string;
  facets: PersistedDocumentPayload['facets'];
  matchedRef?: PersistedDocumentPayload['matchedRef'];
  matchedSubjectRef?: PersistedDocumentPayload['matchedSubjectRef'];
  metadata: PersistedDocumentPayload['metadata'];
  projectionVersion: string;
  ref: Readonly<{
    moduleId: string;
    resourceId: string;
    resourceType: string;
    tenantId: string;
  }>;
  searchableText: readonly string[];
  selectedLegalEntityId?: string;
  sourceRevision?: string;
  subjectRef?: PersistedDocumentPayload['subjectRef'];
  temporalFacets?: PersistedDocumentPayload['temporalFacets'];
  temporalSearchableText?: PersistedDocumentPayload['temporalSearchableText'];
  title: string;
}

const invalid = (reason: string, cause?: CoreSearchPersistenceCause): CoreSearchProjectionInvalid =>
  cause === undefined
    ? new CoreSearchProjectionInvalid({
        code: 'core_search_projection_invalid',
        reason,
      })
    : new CoreSearchProjectionInvalid({
        cause,
        code: 'core_search_projection_invalid',
        reason,
      });
const unavailable = (cause?: CoreSearchPersistenceCause) =>
  cause === undefined
    ? new CoreSearchProjectionUnavailable({
        code: 'core_search_projection_unavailable',
        reason: 'Core Search projection is temporarily unavailable',
      })
    : new CoreSearchProjectionUnavailable({
        cause,
        code: 'core_search_projection_unavailable',
        reason: 'Core Search projection is temporarily unavailable',
      });

// Database and schema failures can retain bound customer text. Preserve the error kind only.
const privateQueryUnavailable = (failure: { readonly _tag: string }) => unavailable({ kind: failure._tag });
/** Unavailability that keeps only the kind of its cause, for every read that binds customer text. */
export const coreSearchPrivateQueryUnavailable = privateQueryUnavailable;
const encodeTitleEvidence = Schema.encodeUnknownEffect(Schema.fromJsonString(SearchTitleEvidenceSchema));
const normalize = (value: string): string => value.normalize('NFKC').toLocaleLowerCase('und');
const bodyText = (document: CoreSearchProjectionDocument): string =>
  [document.title, ...document.searchableText].map(normalize).join('\n');
// These periods have already passed validateCoreSearchProjectionDocument. Store epoch instants,
// not PostgreSQL timezone/parser interpretations of the owner's accepted source strings.
const periodInstant = (value: string): number =>
  DateTime.make(value).pipe(Option.map(DateTime.toEpochMillis), Option.getOrThrow);
const normalizedPeriod = (value: { readonly validFrom: string; readonly validTo?: string }) => {
  const validFrom = periodInstant(value.validFrom);
  return value.validTo === undefined
    ? {
        validFrom,
      }
    : {
        validFrom,
        validTo: periodInstant(value.validTo),
      };
};
const encodeSearchSurfaces = (document: CoreSearchProjectionDocument, encode: (text: string) => string) => ({
  aliases: (document.aliases ?? []).map((alias) => ({
    searchableText: alias.searchableText.map(encode),
    temporalSearchableText: (alias.temporalSearchableText ?? []).map((value) => ({
      ...normalizedPeriod(value),
      value: encode(value.value),
    })),
  })),
  searchableText: document.searchableText.map(encode),
  temporalSearchableText: (document.temporalSearchableText ?? []).map((value) => ({
    ...normalizedPeriod(value),
    value: encode(value.value),
  })),
  title: encode(document.title),
});
const payload = (
  document: CoreSearchProjectionDocument,
  registered = false,
  structuredFingerprint?: string,
): PersistedDocumentPayload => {
  const persisted: MutablePersistedDocumentPayload = {
    archived: document.archived,
    facets: document.facets,
    metadata: document.metadata,
    normalizedTemporalFacets: (document.temporalFacets ?? []).map((value) => ({
      key: value.key,
      value: value.value,
      ...normalizedPeriod(value),
    })),
    normalizedText: encodeSearchSurfaces(document, normalizeLexicalText),
    schemaVersion: '1',
    sourceSearchableText: document.searchableText,
  };
  if (registered) {
    persisted.lexicalTextV1 = encodeSearchSurfaces(document, encodeExactLexicalSurface);
  }
  if (structuredFingerprint !== undefined) {
    persisted.structuredFingerprint = structuredFingerprint;
    if (document.structured?.facetDictionary !== undefined) {
      persisted.facetDictionary = document.structured.facetDictionary;
    }
  }
  if (document.sourceRevision !== undefined) {
    persisted.sourceRevision = document.sourceRevision;
  }
  if (document.assignedPrincipalId !== undefined) {
    persisted.assignedPrincipalId = document.assignedPrincipalId;
  }
  if (document.aliases !== undefined) {
    persisted.aliases = document.aliases;
  }
  if (document.matchedRef !== undefined) {
    persisted.matchedRef = document.matchedRef;
  }
  if (document.matchedSubjectRef !== undefined) {
    persisted.matchedSubjectRef = document.matchedSubjectRef;
  }
  if (document.subjectRef !== undefined) {
    persisted.subjectRef = document.subjectRef;
  }
  if (document.temporalFacets !== undefined) {
    persisted.temporalFacets = document.temporalFacets;
  }
  if (document.temporalSearchableText !== undefined) {
    persisted.temporalSearchableText = document.temporalSearchableText;
  }
  return persisted;
};

const payloadEquivalence = Schema.toEquivalence(PersistedDocumentPayloadSchema);
const persistedPayloadEquivalence = (left: PersistedDocumentPayload, right: PersistedDocumentPayload): boolean => {
  const {
    lexicalTextV1: _leftLexical,
    normalizedTemporalFacets: _leftPeriods,
    normalizedText: _left,
    sourceSearchableText: _leftText,
    ...leftPayload
  } = left;
  const {
    lexicalTextV1: _rightLexical,
    normalizedTemporalFacets: _rightPeriods,
    normalizedText: _right,
    sourceSearchableText: _rightText,
    ...rightPayload
  } = right;
  return payloadEquivalence(leftPayload, rightPayload);
};
const decodePersistedPayload = Schema.decodeUnknownResult(PersistedDocumentPayloadSchema, {
  onExcessProperty: 'error',
});
const encodeProjectionUnitKey = Schema.encodeUnknownResult(ProjectionUnitKeySchema);

const projectionUnitKey = (
  tenantId: string,
  moduleId: string,
  resourceType: string,
  projection?: CoreSearchProjectionIdentity,
): string =>
  Result.getOrThrow(
    encodeProjectionUnitKey([
      tenantId,
      moduleId,
      resourceType,
      projection?.writerModuleKey ?? '',
      projection?.projectionKey ?? 'owner',
      projection?.sliceKey ?? 'default',
    ]).pipe(Result.mapError((cause) => invalid('Core Search projection unit is invalid', cause))),
  );

interface ProjectionLocation {
  readonly generationKey: string;
  readonly projectionKey: string;
  readonly sliceKey: string;
  readonly writerModuleKey: string;
}
const projectionLocation = (projection?: CoreSearchProjectionIdentity, generation = 'live'): ProjectionLocation => ({
  generationKey: generation,
  projectionKey: projection?.projectionKey ?? 'owner',
  sliceKey: projection?.sliceKey ?? 'default',
  writerModuleKey: projection?.writerModuleKey ?? '',
});
interface ProjectionUnit {
  readonly moduleId: string;
  readonly projection?: CoreSearchProjectionIdentity | undefined;
  readonly resourceType: string;
  readonly tenantId: string;
}
const storedVersion = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u));
const storedCount = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({
    maximum: Number.MAX_SAFE_INTEGER,
    minimum: 0,
  }),
);
/** A generation key as stored on a row: also the key of rows a unit wrote before its first generation. */
const StoredGenerationKeySchema = Schema.String.pipe(Schema.brand('CoreSearchStoredGenerationKey'));
const stageFingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const StageStateSchema = Schema.Struct({
  /** Same hand-off as the lexical pin. A replacement must never serve its vocabulary before activation. */
  activeFacetManifest: Schema.optionalKey(FacetManifestSchema),
  facetManifest: Schema.optionalKey(FacetManifestSchema),
  /**
   * `lexicalScope` of the active generation while another generation is staged: a begin replaces
   * the stage of the active generation, and its pin is carried here.
   */
  activeLexicalScope: Schema.optionalKey(Schema.String),
  /**
   * The receipt of a covered promotion. The progress it produced (digest, documentCount,
   * generationKey, nextPage) is kept together or not at all: it carries the replay result across
   * a later begin.
   */
  coveredActivation: Schema.optionalKey(
    Schema.Struct({
      activeRevision: storedVersion,
      digest: Schema.optionalKey(stageFingerprint),
      documentCount: Schema.optionalKey(storedCount),
      fingerprint: stageFingerprint,
      generationKey: Schema.optionalKey(CoreSearchGenerationKeySchema),
      nextPage: Schema.optionalKey(storedCount),
    }).check(
      Schema.makeFilter(
        ({ digest, documentCount, generationKey, nextPage }) =>
          new Set([digest, documentCount, generationKey, nextPage].map((value) => value === undefined)).size === 1 ||
          'Covered activation progress must be complete or absent',
      ),
    ),
  ),
  digest: stageFingerprint,
  documentCount: storedCount,
  expectedActiveRevision: storedVersion,
  expectedDocumentCount: Schema.optionalKey(storedCount),
  expectedInvalidationRevision: storedVersion,
  generationKey: CoreSearchGenerationKeySchema,
  lastPageFingerprint: Schema.optionalKey(stageFingerprint),
  /**
   * The owner's lexical scope of the slice the staged structured generation began under, in stable
   * form. Absent for an unstructured generation only: a structured generation never begins
   * without it.
   */
  lexicalScope: Schema.optionalKey(Schema.String),
  nextPage: storedCount,
  patchReceipts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        changeKey: CoreSearchChangeKeySchema,
        fingerprint: stageFingerprint,
        revision: storedVersion,
      }),
    ).check(Schema.isMaxLength(CORE_SEARCH_MAX_COVERED_CHANGE_KEYS)),
  ),
  rebuildVersion: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
  /**
   * The superseded or abandoned generation whose retirement deleted rows and is not finished. Its
   * key cannot be begun again until its last row is retired. Any stored generation key: the rows a
   * unit wrote before its first generation are retired too.
   */
  retiringGenerationKey: Schema.optionalKey(StoredGenerationKeySchema),
});
type StageState = typeof StageStateSchema.Type;
type MutableStageState = { -readonly [Key in keyof StageState]: StageState[Key] };
/** What a new stage keeps of the unit beyond the generation it replaces. */
interface CarriedStageState {
  readonly activeFacetManifest: StageState['activeFacetManifest'];
  readonly activeLexicalScope: StageState['activeLexicalScope'] | undefined;
  readonly coveredActivation: StageState['coveredActivation'] | undefined;
  readonly facetDictionaryBinding: string | undefined;
  readonly lexicalScope: StageState['lexicalScope'] | undefined;
  readonly retiringGenerationKey: StageState['retiringGenerationKey'] | undefined;
}
const decodeStage = (input: CoreSearchPersistenceCause) =>
  Schema.decodeUnknownEffect(StageStateSchema)(input).pipe(Effect.mapError(unavailable));

export const unitPredicate = (unit: ProjectionUnit) => {
  const location = projectionLocation(unit.projection);
  return and(
    eq(searchProjectionRebuilds.tenantId, unit.tenantId),
    eq(searchProjectionRebuilds.sourceModuleKey, unit.moduleId),
    eq(searchProjectionRebuilds.sourceResourceType, unit.resourceType),
    eq(searchProjectionRebuilds.writerModuleKey, location.writerModuleKey),
    eq(searchProjectionRebuilds.projectionKey, location.projectionKey),
    eq(searchProjectionRebuilds.sliceKey, location.sliceKey),
  );
};

const facetMatchesSql = (key: string, value: string, at: number) => sql`(
  exists (select 1 from jsonb_array_elements(${searchIndexEntries.facetsJson}->'facets') as facet(value)
    where facet.value->>'key' = ${key} and (facet.value->'values') @> ${Result.getOrThrow(encodeProjectionUnitKey([value]))}::jsonb)
  or exists (
    select 1 from jsonb_array_elements(coalesce(${searchIndexEntries.facetsJson}->'normalizedTemporalFacets', '[]'::jsonb)) as facet(value)
    where facet.value->>'key' = ${key} and facet.value->>'value' = ${value}
      and (facet.value->>'validFrom')::numeric <= ${at}
      and (facet.value->>'validTo' is null or ${at} < (facet.value->>'validTo')::numeric)
  )
)`;

const searchSurfaces = (slots: ExactLexicalSlots | undefined) =>
  slots === undefined
    ? sql`${searchIndexEntries.facetsJson}->'normalizedText'`
    : sql`${searchIndexEntries.facetsJson}->'lexicalTextV1'`;

const searchMatchSql = (
  input: CoreSearchQuery,
  authorization: CoreSearchAuthorization | undefined,
  matchingAt: number,
  slots: ExactLexicalSlots | undefined,
) => {
  const archived = input.includeArchived
    ? undefined
    : sql`(${searchIndexEntries.facetsJson}->>'archived')::boolean = false`;
  if (input.projection === undefined) {
    return archived;
  }
  const at = input.effectiveAt === undefined ? matchingAt : DateTime.toEpochMillis(input.effectiveAt);
  const facets = (input.facets ?? []).flatMap(({ key, values }) =>
    values.map((value) => facetMatchesSql(key, value, at)),
  );
  if (input.mode === 'browse') {
    return and(archived, ...facets);
  }
  const hidden = new Set(authorization?.hiddenTextFields);
  const surfaces = searchSurfaces(slots);
  // The folded query against the folded surface: letter case and accents never decide a match.
  const required = slots ?? [[normalizeLexicalText(input.query)]];
  // One hit must cover all slots in the document or in ONE alias, never across aliases.
  const matches = (surface: SQL, hasTitle: boolean) =>
    and(
      ...required.map((alternatives) =>
        or(
          ...alternatives.map((needle) =>
            or(
              !hasTitle || hidden.has('title') ? undefined : sql`strpos(${surface}->>'title', ${needle}) > 0`,
              hidden.has('searchableText')
                ? undefined
                : sql`exists (
        select 1 from jsonb_array_elements_text(${surface}->'searchableText') as text(value)
        where strpos(text.value, ${needle}) > 0
      )`,
              hidden.has('temporalSearchableText')
                ? undefined
                : sql`exists (
        select 1 from jsonb_array_elements(${surface}->'temporalSearchableText') as temporal(value)
        where (temporal.value->>'validFrom')::numeric <= ${at}
          and (temporal.value->>'validTo' is null or ${at} < (temporal.value->>'validTo')::numeric)
          and strpos(temporal.value->>'value', ${needle}) > 0
      )`,
              sql`false`,
            ),
          ),
        ),
      ),
    ) ?? sql`false`;
  return and(
    archived,
    ...facets,
    sql`(
    ${surfaces} is null or ${matches(surfaces, true)} or exists (
      select 1 from jsonb_array_elements(${surfaces}->'aliases') as alias(value)
      where ${matches(sql`alias.value`, false)}
    )
  )`,
  );
};

const rowMatchesDocument = (
  row: SearchIndexEntry,
  document: CoreSearchProjectionDocument,
  structuredFingerprint?: string,
): Result.Result<boolean, InstanceType<typeof CoreSearchProjectionUnavailable>> =>
  row.deleted && structuredFingerprint !== undefined
    ? Result.succeed(false)
    : decodePersistedPayload(row.facetsJson).pipe(
        Result.map(
          (persistedPayload) =>
            !row.deleted &&
            row.legalEntityId === (document.selectedLegalEntityId ?? null) &&
            row.title === document.title &&
            row.bodyText === bodyText(document) &&
            (row.writerModuleKey === '' ||
              (persistedPayload.sourceSearchableText !== undefined &&
                persistedPayload.sourceSearchableText.length === document.searchableText.length &&
                persistedPayload.sourceSearchableText.every(
                  (text, index) => text === document.searchableText[index],
                ))) &&
            persistedPayloadEquivalence(persistedPayload, payload(document, false, structuredFingerprint)),
        ),
        Result.mapError(unavailable),
      );

const persistedDeleteMutation = (row: SearchIndexEntry, projectionVersion: string) =>
  Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)({
    moduleId: row.sourceModuleKey,
    resourceId: row.sourceResourceId,
    resourceType: row.sourceResourceType,
    tenantId: row.tenantId,
  }).pipe(
    Effect.mapError(unavailable),
    Effect.map((ref) => ({ kind: 'delete', projectionVersion, ref }) satisfies CoreSearchProjectionMutation),
  );

/**
 * `body_text` is the normalized title followed by the normalized searchable text (`bodyText()`), so
 * the title portion is recovered exactly. A denied title is then absent from the document instead of
 * being re-read as searchable text, and no stored row has to change shape (O25).
 */
const searchableTextOfRow = (row: Pick<SearchIndexEntry, 'bodyText' | 'title'>): readonly string[] => {
  const normalizedTitle = normalize(row.title);
  let remainder = row.bodyText;
  if (row.bodyText.startsWith(`${normalizedTitle}\n`)) {
    remainder = row.bodyText.slice(normalizedTitle.length + 1);
  } else if (row.bodyText === normalizedTitle) {
    remainder = '';
  }
  return remainder.length === 0 ? [] : [remainder];
};

const decodeRow = Effect.fn('CoreSearchPersistence.decodeRow')(function* decodePersistedRow(
  row: CoreSearchPersistedDocumentRow,
) {
  const decoded = yield* Effect.fromResult(decodePersistedPayload(row.facetsJson)).pipe(Effect.mapError(unavailable));
  const document: PersistedDocumentInput = {
    archived: decoded.archived,
    facets: decoded.facets,
    metadata: decoded.metadata,
    projectionVersion: row.projectionVersion.toString(),
    ref: {
      moduleId: row.sourceModuleKey,
      resourceId: row.sourceResourceId,
      resourceType: row.sourceResourceType,
      tenantId: row.tenantId,
    },
    searchableText:
      row.writerModuleKey === ''
        ? searchableTextOfRow(row)
        : (decoded.sourceSearchableText ?? searchableTextOfRow(row)),
    title: row.title,
  };
  if (decoded.assignedPrincipalId !== undefined) {
    document.assignedPrincipalId = decoded.assignedPrincipalId;
  }
  if (decoded.aliases !== undefined) {
    document.aliases = decoded.aliases;
  }
  if (decoded.matchedRef !== undefined) {
    document.matchedRef = decoded.matchedRef;
  }
  if (decoded.matchedSubjectRef !== undefined) {
    document.matchedSubjectRef = decoded.matchedSubjectRef;
  }
  if (row.legalEntityId !== null) {
    document.selectedLegalEntityId = row.legalEntityId;
  }
  if (decoded.sourceRevision !== undefined) {
    document.sourceRevision = decoded.sourceRevision;
  }
  if (decoded.subjectRef !== undefined) {
    document.subjectRef = decoded.subjectRef;
  }
  if (decoded.temporalFacets !== undefined) {
    document.temporalFacets = decoded.temporalFacets;
  }
  if (decoded.temporalSearchableText !== undefined) {
    document.temporalSearchableText = decoded.temporalSearchableText;
  }
  const parsed = yield* Schema.decodeUnknownEffect(CoreSearchProjectionDocumentSchema)(document).pipe(
    Effect.mapError(unavailable),
  );
  return yield* Effect.fromResult(validateCoreSearchProjectionDocument(parsed, parsed.ref)).pipe(
    Effect.mapError(unavailable),
    Effect.as(parsed),
  );
});

/** The document of an index row, as every Core Search read decodes it. */
export const decodeCoreSearchPersistedDocument = decodeRow;

const decodeMutation = decodeCoreSearchProjectionMutationEffect;
const decodeReplacement = decodeCoreSearchProjectionReplacementEffect;

const ensureProjectionUnit = (transaction: CoreTransaction, unit: ProjectionUnit) => {
  const location = projectionLocation(unit.projection);
  return transaction
    .insert(searchProjectionRebuilds)
    .values({
      fingerprint: CORE_SEARCH_EMPTY_GENERATION_DIGEST,
      projectionKey: location.projectionKey,
      rebuildVersion: 0n,
      sliceKey: location.sliceKey,
      sourceModuleKey: unit.moduleId,
      sourceResourceType: unit.resourceType,
      tenantId: unit.tenantId,
      writerModuleKey: location.writerModuleKey,
    })
    .onConflictDoNothing()
    .pipe(Effect.mapError(unavailable));
};

const generationState = (active: typeof searchProjectionRebuilds.$inferSelect): CoreSearchGenerationState => ({
  activeGenerationKey: active.activeGenerationKey,
  activeRevision: active.activeRevision.toString(),
  coverageVerified: active.coverageVerified,
  coveredInvalidationRevision: active.coveredInvalidationRevision.toString(),
  invalidationRevision: active.invalidationRevision.toString(),
  latestProjectionVersion: active.latestProjectionVersion.toString(),
  rebuildVersion: active.rebuildVersion.toString(),
});
const invalidationPredicate = (unit: CoreSearchProjectionUnit) =>
  and(
    eq(searchProjectionInvalidations.tenantId, unit.tenantId),
    eq(searchProjectionInvalidations.sourceModuleKey, unit.moduleId),
    eq(searchProjectionInvalidations.sourceResourceType, unit.resourceType),
    eq(searchProjectionInvalidations.writerModuleKey, unit.projection.writerModuleKey),
    eq(searchProjectionInvalidations.projectionKey, unit.projection.projectionKey),
    eq(searchProjectionInvalidations.sliceKey, unit.projection.sliceKey),
  );

const persistedStructuredFingerprint = (row: SearchIndexEntry) =>
  Effect.fromResult(decodePersistedPayload(row.facetsJson)).pipe(
    Effect.map((stored) => stored.structuredFingerprint),
    Effect.mapError(unavailable),
  );

const activePins = (stage: StageState | undefined, generationKey: string) =>
  stage?.generationKey === generationKey
    ? { activeFacetManifest: stage.facetManifest, activeLexicalScope: stage.lexicalScope }
    : { activeFacetManifest: stage?.activeFacetManifest, activeLexicalScope: stage?.activeLexicalScope };

const initialGenerationStage = (
  command: Extract<
    CoreSearchGenerationCommand,
    {
      readonly kind: 'begin';
    }
  >,
  carried: CarriedStageState,
): StageState => {
  const stage: MutableStageState = {
    digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST,
    documentCount: 0,
    expectedActiveRevision: command.expectedActiveRevision,
    expectedInvalidationRevision: command.expectedInvalidationRevision,
    generationKey: command.generationKey,
    nextPage: 0,
    rebuildVersion: command.rebuildVersion,
  };
  if (command.expectedDocumentCount !== undefined) {
    stage.expectedDocumentCount = command.expectedDocumentCount;
  }
  if (carried.coveredActivation !== undefined) {
    stage.coveredActivation = carried.coveredActivation;
  }
  if (carried.activeFacetManifest !== undefined) {
    stage.activeFacetManifest = carried.activeFacetManifest;
  }
  if (carried.facetDictionaryBinding !== undefined) {
    stage.facetManifest = emptyFacetManifest(carried.facetDictionaryBinding);
  }
  if (carried.activeLexicalScope !== undefined) {
    stage.activeLexicalScope = carried.activeLexicalScope;
  }
  if (carried.lexicalScope !== undefined) {
    stage.lexicalScope = carried.lexicalScope;
  }
  if (carried.retiringGenerationKey !== undefined) {
    stage.retiringGenerationKey = carried.retiringGenerationKey;
  }
  return stage;
};
const generationProgress = (
  stage: StageState,
  activeRevision: bigint,
  status: 'active' | 'staging',
): CoreSearchGenerationProgress => ({
  activeRevision: activeRevision.toString(),
  digest: stage.digest,
  documentCount: stage.documentCount,
  generationKey: stage.generationKey,
  nextPage: stage.nextPage,
  status,
});

/** The state of a unit that has no rebuild row yet. */
const UNBUILT_GENERATION_STATE: CoreSearchGenerationState = {
  activeGenerationKey: 'live',
  activeRevision: '0',
  coverageVerified: false,
  coveredInvalidationRevision: '0',
  invalidationRevision: '0',
  latestProjectionVersion: '0',
  rebuildVersion: '0',
};

const stateIncludingStage = (active: ProjectionRebuild, stage: StageState): CoreSearchGenerationState => ({
  ...generationState(active),
  stage: generationProgress(
    stage,
    active.activeRevision,
    stage.generationKey === active.activeGenerationKey ? 'active' : 'staging',
  ),
});
const generationStateWithStage = Effect.fn('CoreSearchPersistence.generationStateWithStage')(
  function* generationStateWithStage(active: ProjectionRebuild) {
    if (active.stagingJson === null) {
      return generationState(active);
    }
    return stateIncludingStage(active, yield* decodeStage(active.stagingJson));
  },
);

/** The generation state of a unit from its rebuild row, if it has one: the one decoding every read shares. */
const generationStateOf = (rebuild: Option.Option<ProjectionRebuild>) =>
  Option.match(rebuild, {
    onNone: () => Effect.succeed(UNBUILT_GENERATION_STATE),
    onSome: generationStateWithStage,
  });
export const coreSearchReadTransaction = {
  accessMode: 'read only',
  isolationLevel: 'repeatable read',
} satisfies Parameters<CoreTransaction['setTransaction']>[0];

const facetCountSql = (request: Omit<CoreSearchPageRequest, 'lexicalSlots'>, matchingAt: number) => {
  const at = request.query.effectiveAt === undefined ? matchingAt : DateTime.toEpochMillis(request.query.effectiveAt);
  return sql.join(
    (request.countFacets ?? []).map(
      ({ key, value }) => sql`count(*) filter (where ${facetMatchesSql(key, value, at)})`,
    ),
    sql`, `,
  );
};

const titleEvidenceSql = Effect.fn('CoreSearchPersistence.titleEvidenceSql')(function* prepareTitleEvidenceSql(
  authorization: CoreSearchAuthorization | undefined,
) {
  if (authorization?.titleEvidence === undefined) {
    return null;
  }
  const evidenceJson = yield* encodeTitleEvidence(authorization.titleEvidence).pipe(
    Effect.mapError(privateQueryUnavailable),
  );
  return sql`exists (
    select 1 from jsonb_to_recordset(${evidenceJson}::jsonb) as approved("resourceId" text, "sourceRevision" text, title text)
    where ${searchIndexEntries.sourceResourceId} collate "C" = approved."resourceId"
      and ${searchIndexEntries.title} collate "C" = approved.title
      and (${searchIndexEntries.facetsJson}->>'sourceRevision') collate "C" = approved."sourceRevision"
      and (${searchIndexEntries.facetsJson}->>'archived')::boolean = false
  )`;
});

const pageOrdering = (after: CoreSearchPageRequest['after'], titleHidden: boolean) => {
  const title = sql`${searchIndexEntries.title} collate "C"`;
  const resource = sql`${searchIndexEntries.sourceResourceId} collate "C"`;
  const order = titleHidden ? [asc(resource)] : [asc(title), asc(resource)];
  if (after === undefined) {
    return { order };
  }
  const keyset = titleHidden
    ? sql`${resource} > ${after.resourceId} collate "C"`
    : sql`(${title}, ${resource}) > (${after.title} collate "C", ${after.resourceId} collate "C")`;
  return { keyset, order };
};

const decodeFacetCounts = Effect.fn('CoreSearchPersistence.decodeFacetCounts')(function* decodeFacetCountRows(
  requested: readonly NonNullable<CoreSearchPageRequest['countFacets']>[number][],
  raw: CoreSearchPersistenceCause,
) {
  const counts = yield* Schema.decodeUnknownEffect(Schema.Array(storedCount))(raw).pipe(
    Effect.mapError(privateQueryUnavailable),
  );
  const facetCounts = requested.flatMap(({ key, value }, index) => {
    const matchingCount = counts[index];
    return matchingCount === undefined ? [] : [{ count: matchingCount, key, value }];
  });
  if (facetCounts.length !== requested.length) {
    return yield* unavailable();
  }
  return facetCounts;
});

const installTenantScope = Effect.fn('CoreSearchPersistence.installTenantScope')(function* installTenantScopeEffect(
  transaction: CoreTransaction,
  tenantId: string,
  legalEntityId?: string,
) {
  const result = yield* transaction
    .execute(
      sql`
        select
          set_config('ontos.tenant_id', ${tenantId}, true) as tenant_id,
          set_config('ontos.legal_entity_id', ${legalEntityId ?? ''}, true) as legal_entity_id
      `,
      'objects',
    )
    .pipe(Effect.mapError(unavailable));
  const verified = Schema.decodeUnknownOption(
    Schema.Struct({
      legal_entity_id: Schema.String,
      tenant_id: Schema.String,
    }),
  )(result[0]);
  if (
    Option.isNone(verified) ||
    verified.value.tenant_id !== tenantId ||
    verified.value.legal_entity_id !== (legalEntityId ?? '')
  ) {
    return yield* unavailable();
  }
  return yield* Effect.void;
});

const lockProjectionUnit = Effect.fn('CoreSearchPersistence.lockProjectionUnit')(function* lockProjectionUnitEffect(
  transaction: CoreTransaction,
  tenantId: string,
  moduleId: string,
  resourceType: string,
  projection?: CoreSearchProjectionIdentity,
) {
  yield* transaction
    .execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${projectionUnitKey(tenantId, moduleId, resourceType, projection)}, 0))`,
    )
    .pipe(Effect.mapError(unavailable));
});

const currentRebuild = Effect.fn('CoreSearchPersistence.currentRebuild')(function* currentRebuildEffect(
  transaction: CoreTransaction,
  unit: ProjectionUnit,
) {
  const location = projectionLocation(unit.projection);
  const query = transaction.query.searchProjectionRebuilds.findFirst({
    where: {
      projectionKey: location.projectionKey,
      sliceKey: location.sliceKey,
      sourceModuleKey: unit.moduleId,
      sourceResourceType: unit.resourceType,
      tenantId: unit.tenantId,
      writerModuleKey: location.writerModuleKey,
    },
  });
  const rebuild = yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
  return Option.fromNullishOr(rebuild);
});

/** Tenant scope of a worker transaction; the read path installs the operational scope instead. */
export const installCoreSearchTenantScope = installTenantScope;
/** The advisory lock every writer, invalidation and retirement of one projection unit holds. */
export const lockCoreSearchProjectionUnit = lockProjectionUnit;
/** The rebuild row of a projection unit: its active generation, revisions and read fence. */
export const readCoreSearchProjectionRebuild = currentRebuild;

type ProjectionRebuild = typeof searchProjectionRebuilds.$inferSelect;

/** Capture the old evidence before an upsert or tombstone replaces the index row. */
type ReplacedEntry = Pick<SearchIndexEntry, 'deleted' | 'facetsJson'>;
const removedDictionaries = (removed: readonly ReplacedEntry[]) =>
  removed.flatMap(({ deleted, facetsJson }) =>
    deleted ? [] : [Result.getOrUndefined(decodePersistedPayload(facetsJson))?.facetDictionary],
  );

export const stagedFacetUpdate = (
  stage: StageState,
  removed: readonly ReplacedEntry[],
  added: readonly CoreSearchProjectionDocument[],
) =>
  stage.facetManifest === undefined
    ? {}
    : {
        facetManifest: updateFacetManifest(
          stage.facetManifest,
          removedDictionaries(removed),
          added.map((document) => document.structured?.facetDictionary),
        ),
      };

/** A covered change, or a registered mutation before checkpoint, moves the active side only. */
export const activeFacetUpdate = Effect.fnUntraced(function* activeFacetUpdate(
  active: Pick<ProjectionRebuild, 'activeGenerationKey' | 'stagingJson'>,
  removed: readonly ReplacedEntry[],
  added: readonly CoreSearchProjectionDocument[],
) {
  if (active.stagingJson === null) {
    return {};
  }
  const stage = yield* decodeStage(active.stagingJson);
  const field = stage.generationKey === active.activeGenerationKey ? 'facetManifest' : 'activeFacetManifest';
  const prior = stage[field];
  if (prior === undefined) {
    return {};
  }
  const next = updateFacetManifest(
    prior,
    removedDictionaries(removed),
    added.map((document) => document.structured?.facetDictionary),
  );
  return { stagingJson: { ...stage, [field]: next } };
});

const table = searchProjectionRebuilds;
const currentStage = sql`${table.stagingJson}->>'generationKey' = ${table.activeGenerationKey}`;
const activeManifest =
  sql`case when ${currentStage} then ${table.stagingJson}->'facetManifest' else ${table.stagingJson}->'activeFacetManifest' end`.mapWith(
    table.stagingJson,
  );
/** A release or progress recheck never needs either vocabulary, even inside a scoped owner transaction. */
const generationColumns = {
  ...getColumns(table),
  stagingJson: sql`${table.stagingJson} - array['facetManifest', 'activeFacetManifest']::text[]`.mapWith(
    table.stagingJson,
  ),
};

/** A constrained dictionary needs the active layout pin but must never read the full vocabulary. */
export const readCoreSearchPublicFence = Effect.fnUntraced(function* readCoreSearchPublicFence(
  transaction: CoreTransaction,
  unit: CoreSearchProjectionUnit,
  facets: 'manifest' | 'binding' | 'none',
) {
  const [row] = yield* transaction
    .select({
      ...generationColumns,
      layout: facets === 'binding' ? sql<string | null>`(${activeManifest})->>'binding'` : sql<null>`null`,
      manifest: facets === 'manifest' ? activeManifest : sql<null>`null`,
    })
    .from(table)
    .where(unitPredicate(unit))
    .pipe(Effect.mapError(unavailable));
  return row;
});

/** The read fence of a registered unit: verified coverage that no later invalidation has outrun. */
export const coreSearchReadFenceOpen = (rebuild: ProjectionRebuild): boolean =>
  rebuild.coverageVerified && rebuild.invalidationRevision <= rebuild.coveredInvalidationRevision;

/** The unit columns of the structured scope and index rows of a projection unit. */
export const coreSearchStructuredUnitColumns = (unit: ProjectionUnit): StructuredUnitColumns => {
  const location = projectionLocation(unit.projection);
  return {
    projectionKey: location.projectionKey,
    sliceKey: location.sliceKey,
    sourceModuleKey: unit.moduleId,
    sourceResourceType: unit.resourceType,
    tenantId: unit.tenantId,
    writerModuleKey: location.writerModuleKey,
  };
};

/**
 * The lexical scope pin of the active generation of a unit: none for an unstructured generation.
 * The stage of the active generation holds it until another generation is staged, whose stage
 * then carries it.
 */
export const coreSearchActiveLexicalScope = Effect.fn('CoreSearchPersistence.activeLexicalScope')(
  function* activeLexicalScope(rebuild: ProjectionRebuild) {
    if (rebuild.stagingJson === null) {
      return Option.none<string>();
    }
    const stage = yield* decodeStage(rebuild.stagingJson);
    return Option.fromNullishOr(
      stage.generationKey === rebuild.activeGenerationKey ? stage.lexicalScope : stage.activeLexicalScope,
    );
  },
);

/**
 * What a retirement batch of a unit starts from: the generations it must keep (the active one and
 * the staged one; a unit without a rebuild row writes to the live generation) and the generation
 * an earlier batch left partly deleted.
 */
export const coreSearchRetirementState = Effect.fn('CoreSearchPersistence.retirementState')(function* retirementState(
  rebuild: Option.Option<ProjectionRebuild>,
) {
  if (Option.isNone(rebuild)) {
    const live: StructuredRetirement = { keep: [projectionLocation().generationKey], retiring: Option.none() };
    return live;
  }
  const active = rebuild.value;
  if (active.stagingJson === null) {
    const unstaged: StructuredRetirement = { keep: [active.activeGenerationKey], retiring: Option.none() };
    return unstaged;
  }
  const stage = yield* decodeStage(active.stagingJson);
  const staged: StructuredRetirement = {
    keep: [active.activeGenerationKey, stage.generationKey],
    retiring: Option.fromNullishOr(stage.retiringGenerationKey),
  };
  return staged;
});

/**
 * Records, under the unit lock of the retirement transaction, the generation a batch left partly
 * deleted (none once its last row is gone). A begin of that generation key is refused
 * while it is recorded. Only a staged unit has generations to retire, so a unit without a stage
 * has nowhere to record one and the batch is refused.
 */
export const recordCoreSearchRetirement = Effect.fn('CoreSearchPersistence.recordRetirement')(
  function* recordRetirement(
    transaction: CoreTransaction,
    unit: ProjectionUnit,
    rebuild: Option.Option<ProjectionRebuild>,
    retiring: Option.Option<string>,
  ) {
    const staged = Option.flatMapNullishOr(rebuild, (row) => row.stagingJson);
    if (Option.isNone(staged)) {
      return Option.isNone(retiring) ? yield* Effect.void : yield* unavailable();
    }
    const { retiringGenerationKey: recorded, ...stage } = yield* decodeStage(staged.value);
    if (recorded === Option.getOrUndefined(retiring)) {
      return yield* Effect.void;
    }
    const next = yield* decodeStage(
      Option.isNone(retiring) ? stage : { ...stage, retiringGenerationKey: retiring.value },
    );
    return yield* transaction
      .update(searchProjectionRebuilds)
      .set({ stagingJson: next })
      .where(unitPredicate(unit))
      .pipe(Effect.mapError(unavailable));
  },
);

/** A write that left its index row as it was. */
const NOT_APPLIED: PersistedWrite = { applied: false, entryId: Option.none() };

/**
 * The stored structured fingerprint of a document: its structured content only. Two rows of one
 * resource version written under different profiles agree exactly when their content does.
 */
const structuredContentFingerprint = (document: CoreSearchProjectionDocument): string =>
  coreSearchStableDigest({ structured: document.structured });

const structuredIndexRow = (
  structured: StructuredWrite | undefined,
  document: CoreSearchProjectionDocument,
): StructuredIndexRow | undefined =>
  structured === undefined
    ? undefined
    : {
        fingerprint: structuredContentFingerprint(document),
        scopeId: BigInt(structured.scope.scopeId),
      };

/** What a begin did: a fresh stage, or the replay of the staged generation with the pin it holds. */
interface BegunGeneration {
  readonly fresh: boolean;
  readonly lexicalScope: string | undefined;
  readonly progress: CoreSearchGenerationProgress;
}

/** The structured generation a change lands in, with both of its pins checked. */
interface PinnedStructuredScope {
  readonly binding: CoreSearchStructuredBinding;
  readonly scope: StructuredScope;
}

/** The unit of a command, change or checkpoint, without anything else it carries. */
export const projectionUnitOf = (unit: CoreSearchProjectionUnit): CoreSearchProjectionUnit => ({
  moduleId: unit.moduleId,
  projection: { ...unit.projection },
  resourceType: unit.resourceType,
  tenantId: unit.tenantId,
});

export const freezePersistenceCoverageEvidence = (
  evidence: CoreSearchCoverageValidation,
): CoreSearchCoverageValidation =>
  Object.freeze({ ...evidence, projection: Object.freeze({ ...evidence.projection }) });

type CatchUpFailure = CoreSearchProjectionInvalid | InstanceType<typeof CoreSearchProjectionUnavailable>;

interface CatchUpPersistenceSteps {
  readonly bindingOf: (unit: CoreSearchProjectionUnit) => ReturnType<typeof resolveCoreSearchStructuredProfile>;
  readonly checkpointDocumentCount: (
    transaction: CoreTransaction,
    input: CoreSearchProjectionUnit,
    active: ProjectionRebuild,
  ) => Effect.Effect<number, CatchUpFailure>;
  readonly currentRebuild: typeof currentRebuild;
  readonly currentRow: (
    transaction: CoreTransaction,
    ref: CoreSearchResourceRef,
    location?: ProjectionLocation,
  ) => Effect.Effect<Option.Option<SearchIndexEntry>, CatchUpFailure>;
  readonly decodeStage: typeof decodeStage;
  readonly ensureProjectionUnit: typeof ensureProjectionUnit;
  readonly generationDocumentCount: (
    transaction: CoreTransaction,
    unit: CoreSearchProjectionUnit,
    generationKey: string,
  ) => Effect.Effect<number, CatchUpFailure>;
  readonly generationProgress: typeof generationProgress;
  readonly generationState: typeof generationStateWithStage;
  readonly installTenantScope: typeof installTenantScope;
  readonly invalid: typeof invalid;
  readonly invalidationPredicate: typeof invalidationPredicate;
  readonly lockProjectionUnit: typeof lockProjectionUnit;
  readonly persistDelete: (
    transaction: CoreTransaction,
    mutation: Extract<CoreSearchProjectionMutation, { readonly kind: 'delete' }>,
    updatedAt: Date,
    location?: ProjectionLocation,
  ) => Effect.Effect<PersistedWrite, CatchUpFailure>;
  readonly persistedStructuredFingerprint: typeof persistedStructuredFingerprint;
  readonly persistMutation: (
    transaction: CoreTransaction,
    mutation: CoreSearchProjectionMutation,
    updatedAt: Date,
    location: ProjectionLocation,
    pinned: Option.Option<PinnedStructuredScope>,
  ) => Effect.Effect<boolean, CatchUpFailure>;
  readonly persistStructuredUpsert: (
    transaction: CoreTransaction,
    document: CoreSearchProjectionDocument,
    updatedAt: Date,
    location: ProjectionLocation,
    structured: StructuredWrite | undefined,
  ) => Effect.Effect<boolean, CatchUpFailure>;
  readonly projectionLocation: typeof projectionLocation;
  readonly readPinnedStructuredScope: typeof readPinnedStructuredScope;
  readonly registrations: readonly CoreSearchProjectionRegistration[];
  readonly requireSlicePin: (
    binding: CoreSearchStructuredBinding | undefined,
    pinned: string | undefined,
  ) => Effect.Effect<void, CatchUpFailure>;
  readonly rowMatchesDocument: typeof rowMatchesDocument;
  readonly structuredChangeOf: (
    transaction: CoreTransaction,
    mutation: CoreSearchProjectionMutation,
    rebuild: Option.Option<ProjectionRebuild>,
    generationKey: string,
  ) => Effect.Effect<Option.Option<PinnedStructuredScope>, CatchUpFailure>;
  readonly structuredContentFingerprint: typeof structuredContentFingerprint;
  readonly structuredWriteOf: (
    scope: Option.Option<StructuredScope>,
    binding: CoreSearchStructuredBinding | undefined,
  ) => Effect.Effect<Option.Option<StructuredWrite>, CatchUpFailure>;
  readonly unavailable: typeof unavailable;
  readonly unitPredicate: typeof unitPredicate;
  readonly verifyStructuredScope: typeof verifyStructuredScope;
}

/** What a deployment's store knows: its structured units and the database identities its composition enrolls. */
export interface CoreSearchProjectionEnvironment extends CoreSearchStructuredEnvironment {
  readonly enrollment: DatabaseIdentityEnrollment;
}

const makeTransactionOperations = (
  registrations: readonly CoreSearchProjectionRegistration[],
  environment: CoreSearchProjectionEnvironment,
) => {
  /** The structured profile of the unit; `undefined` for a registration without one. */
  const bindingOf = (unit: CoreSearchProjectionUnit) =>
    resolveCoreSearchStructuredProfile(
      findCoreSearchProjectionRegistration(registrations, unit.projection, unit),
      projectionUnitOf(unit),
    );
  /**
   * The slice fence of every structured write, under the unit lock: the slice the writer's
   * deployment resolves now must be the one pinned to the generation when it began. A unit
   * rebound to another storefront or legal entity without a profile change is refused here and
   * needs a new generation. An unstructured unit has no slice pin.
   */
  const requireSlicePin = Effect.fn('CoreSearchPersistence.requireSlicePin')(function* requireSlicePinEffect(
    binding: CoreSearchStructuredBinding | undefined,
    pinned: string | undefined,
  ) {
    const current = binding?.slicePin;
    return current === undefined
      ? yield* Effect.void
      : yield* validateStructuredSlicePin(pinned, current).pipe(Effect.fromResult, Effect.asVoid);
  });
  /**
   * The structured write into a generation whose pins were checked: none for an unstructured
   * generation, else its scope with the lexicon the analyzer of the pinned profile names.
   */
  const structuredWriteOf = Effect.fn('CoreSearchPersistence.structuredWriteOf')(function* structuredWriteOfEffect(
    scope: Option.Option<StructuredScope>,
    binding: CoreSearchStructuredBinding | undefined,
  ) {
    if (binding === undefined || Option.isNone(scope)) {
      return Option.none<StructuredWrite>();
    }
    const lexicon = yield* Effect.fromResult(resolveStructuredLexicon(binding.profile, environment.lexicon));
    const write: StructuredWrite = { binding, lexicon: Option.getOrUndefined(lexicon), scope: scope.value };
    return Option.some(write);
  });
  const currentRow = Effect.fn('CoreSearchPersistence.currentRow')(function* currentRowEffect(
    transaction: CoreTransaction,
    ref: CoreSearchResourceRef,
    location: ProjectionLocation = projectionLocation(),
  ) {
    const query = transaction.query.searchIndexEntries.findFirst({
      where: {
        ...location,
        sourceModuleKey: ref.moduleId,
        sourceResourceId: ref.resourceId,
        sourceResourceType: ref.resourceType,
        tenantId: ref.tenantId,
      },
    });
    const row = yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
    return Option.fromNullishOr(row);
  });

  const persistUpsert = Effect.fn('CoreSearchPersistence.persistUpsert')(function* persistUpsertEffect(
    transaction: CoreTransaction,
    document: CoreSearchProjectionDocument,
    updatedAt: Date,
    location: ProjectionLocation = projectionLocation(),
    structured?: StructuredIndexRow,
  ) {
    const current = yield* currentRow(transaction, document.ref, location);
    const version = BigInt(document.projectionVersion);
    const facetsJson = payload(document, location.writerModuleKey !== '', structured?.fingerprint);
    const structuredColumns = structured === undefined ? {} : { structuredScopeId: structured.scopeId };
    if (Option.isSome(current)) {
      const existing = current.value;
      if (existing.projectionVersion > version) {
        return NOT_APPLIED;
      }
      if (existing.projectionVersion === version) {
        if (!(yield* Effect.fromResult(rowMatchesDocument(existing, document, structured?.fingerprint)))) {
          return yield* invalid('Core Search mutation reuses a version for different content');
        }
        return NOT_APPLIED;
      }
      const query = transaction
        .update(searchIndexEntries)
        .set({
          ...structuredColumns,
          bodyText: bodyText(document),
          deleted: false,
          facetsJson,
          legalEntityId: document.selectedLegalEntityId ?? null,
          projectionVersion: version,
          title: document.title,
          updatedAt,
        })
        .where(eq(searchIndexEntries.searchIndexEntryId, existing.searchIndexEntryId));
      yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
      const updated: PersistedWrite = { applied: true, entryId: Option.some(existing.searchIndexEntryId) };
      return updated;
    }
    const query = transaction
      .insert(searchIndexEntries)
      .values({
        ...location,
        ...structuredColumns,
        bodyText: bodyText(document),
        deleted: false,
        facetsJson,
        legalEntityId: document.selectedLegalEntityId ?? null,
        projectionVersion: version,
        sourceModuleKey: document.ref.moduleId,
        sourceResourceId: document.ref.resourceId,
        sourceResourceType: document.ref.resourceType,
        tenantId: document.ref.tenantId,
        title: document.title,
      })
      .returning({ entryId: searchIndexEntries.searchIndexEntryId });
    const inserted = yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
    const created: PersistedWrite = { applied: true, entryId: Option.fromNullishOr(inserted[0]?.entryId) };
    return created;
  });

  const persistDelete = Effect.fn('CoreSearchPersistence.persistDelete')(function* persistDeleteEffect(
    transaction: CoreTransaction,
    mutation: Extract<
      CoreSearchProjectionMutation,
      {
        readonly kind: 'delete';
      }
    >,
    updatedAt: Date,
    location: ProjectionLocation = projectionLocation(),
  ) {
    const current = yield* currentRow(transaction, mutation.ref, location);
    const version = BigInt(mutation.projectionVersion);
    if (Option.isSome(current) && current.value.projectionVersion > version) {
      return NOT_APPLIED;
    }
    if (Option.isSome(current) && current.value.projectionVersion === version) {
      if (!current.value.deleted) {
        return yield* invalid('Core Search mutation reuses a version for different content');
      }
      return NOT_APPLIED;
    }
    if (Option.isNone(current)) {
      const query = transaction.insert(searchIndexEntries).values({
        ...location,
        bodyText: '',
        deleted: true,
        facetsJson: {
          schemaVersion: '1',
        },
        projectionVersion: version,
        sourceModuleKey: mutation.ref.moduleId,
        sourceResourceId: mutation.ref.resourceId,
        sourceResourceType: mutation.ref.resourceType,
        tenantId: mutation.ref.tenantId,
        title: '',
      });
      yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
      // A new tombstone has no structured rows to remove.
      const tombstone: PersistedWrite = { applied: true, entryId: Option.none() };
      return tombstone;
    }
    const query = transaction
      .update(searchIndexEntries)
      .set({
        bodyText: '',
        deleted: true,
        facetsJson: {
          schemaVersion: '1',
        },
        legalEntityId: null,
        projectionVersion: version,
        title: '',
        updatedAt,
      })
      .where(eq(searchIndexEntries.searchIndexEntryId, current.value.searchIndexEntryId));
    yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
    const deleted: PersistedWrite = { applied: true, entryId: Option.some(current.value.searchIndexEntryId) };
    return deleted;
  });

  const persistRebuildFloor = Effect.fn('CoreSearchPersistence.persistRebuildFloor')(
    function* persistRebuildFloorEffect(
      transaction: CoreTransaction,
      replacement: CoreSearchProjectionReplacement,
      fingerprint: string,
      updatedAt: Date,
    ) {
      const rebuildVersion = BigInt(replacement.rebuildVersion);
      const query = transaction
        .insert(searchProjectionRebuilds)
        .values({
          activeRevision: 1n,
          fingerprint,
          projectionKey: 'owner',
          rebuildVersion,
          sliceKey: 'default',
          sourceModuleKey: replacement.moduleId,
          sourceResourceType: replacement.resourceType,
          tenantId: replacement.tenantId,
          writerModuleKey: '',
        })
        .onConflictDoUpdate({
          set: {
            activeRevision: sql`${searchProjectionRebuilds.activeRevision} + 1`,
            fingerprint,
            rebuildVersion,
            updatedAt,
          },
          target: [
            searchProjectionRebuilds.tenantId,
            searchProjectionRebuilds.sourceModuleKey,
            searchProjectionRebuilds.sourceResourceType,
            searchProjectionRebuilds.writerModuleKey,
            searchProjectionRebuilds.projectionKey,
            searchProjectionRebuilds.sliceKey,
          ],
        });
      yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
    },
  );

  const replacementRows = Effect.fn('CoreSearchPersistence.replacementRows')(function* replacementRowsEffect(
    transaction: CoreTransaction,
    replacement: CoreSearchProjectionReplacement,
  ) {
    const current = yield* currentRebuild(transaction, replacement);
    const version = BigInt(replacement.rebuildVersion);
    const fingerprint = coreSearchReplacementFingerprint(replacement);
    if (Option.isSome(current) && version < current.value.rebuildVersion) {
      return Option.none();
    }
    if (Option.isSome(current) && version === current.value.rebuildVersion) {
      const prior = current.value;
      if (fingerprint !== prior.fingerprint) {
        return yield* invalid('Core Search rebuild reuses a version for different content');
      }
      return Option.none();
    }
    const query = transaction.query.searchIndexEntries.findMany({
      where: {
        ...projectionLocation(),
        sourceModuleKey: replacement.moduleId,
        sourceResourceType: replacement.resourceType,
        tenantId: replacement.tenantId,
      },
    });
    const existing = yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
    return Option.some({
      existing,
      fingerprint,
    });
  });

  const replaceProjection = Effect.fn('CoreSearchPersistence.replaceProjection')(function* replaceProjectionEffect(
    transaction: CoreTransaction,
    replacement: CoreSearchProjectionReplacement,
    updatedAt: Date,
  ) {
    yield* lockProjectionUnit(transaction, replacement.tenantId, replacement.moduleId, replacement.resourceType);
    const work = yield* replacementRows(transaction, replacement);
    if (Option.isNone(work)) {
      return;
    }
    const { existing, fingerprint } = work.value;
    yield* Effect.forEach(replacement.documents, (document) => persistUpsert(transaction, document, updatedAt), {
      concurrency: 1,
      discard: true,
    });
    const nextIds = new Set<string>(replacement.documents.map(({ ref }) => ref.resourceId));
    const staleRows = existing.filter(
      (row) => !nextIds.has(row.sourceResourceId) && row.projectionVersion < BigInt(replacement.rebuildVersion),
    );
    yield* Effect.forEach(
      staleRows,
      (row) =>
        persistedDeleteMutation(row, replacement.rebuildVersion).pipe(
          Effect.flatMap((mutation) => persistDelete(transaction, mutation, updatedAt)),
        ),
      {
        concurrency: 1,
        discard: true,
      },
    );
    yield* persistRebuildFloor(transaction, replacement, fingerprint, updatedAt);
  });

  /**
   * The structured generation of a registered change: none for an unstructured unit. A change
   * lands in the active generation, whose pins must be what the unit resolves to now: the profile
   * in both directions (a unit that gained, changed or lost its structured declaration takes no
   * change until it is rebuilt) and the slice the generation began under. An unregistered change
   * has no generation, and its decoder already refused structured content.
   */
  const structuredChangeOf = Effect.fn('CoreSearchPersistence.structuredChangeOf')(function* structuredChangeOfEffect(
    transaction: CoreTransaction,
    mutation: CoreSearchProjectionMutation,
    rebuild: Option.Option<ProjectionRebuild>,
    generationKey: string,
  ) {
    const { projection } = mutation;
    if (projection === undefined) {
      return Option.none<PinnedStructuredScope>();
    }
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    const unit = { ...ref, projection };
    const binding = yield* Effect.fromResult(bindingOf(unit));
    const scope = yield* readPinnedStructuredScope(
      transaction,
      coreSearchStructuredUnitColumns(unit),
      generationKey,
      binding,
    );
    if (mutation.kind === 'upsert') {
      yield* Effect.fromResult(validateCoreSearchStructuredDocument(mutation.document, binding));
    }
    if (binding === undefined || Option.isNone(scope)) {
      return Option.none<PinnedStructuredScope>();
    }
    const pinned = Option.isNone(rebuild) ? Option.none<string>() : yield* coreSearchActiveLexicalScope(rebuild.value);
    yield* requireSlicePin(binding, Option.getOrUndefined(pinned));
    const structured: PinnedStructuredScope = { binding, scope: scope.value };
    return Option.some(structured);
  });

  /**
   * Writes the index row of an upsert and, with a structured write whose lexicon is already
   * resolved, its structured rows. True when applied.
   */
  const persistStructuredUpsert = Effect.fn('CoreSearchPersistence.persistStructuredUpsert')(
    function* persistStructuredUpsertEffect(
      transaction: CoreTransaction,
      document: CoreSearchProjectionDocument,
      updatedAt: Date,
      location: ProjectionLocation,
      structured: StructuredWrite | undefined,
    ) {
      const written = yield* persistUpsert(
        transaction,
        document,
        updatedAt,
        location,
        structuredIndexRow(structured, document),
      );
      if (written.applied && structured !== undefined) {
        if (Option.isNone(written.entryId)) {
          return yield* unavailable();
        }
        yield* applyStructuredEntry(transaction, structured, written.entryId.value, document);
      }
      return written.applied;
    },
  );

  /**
   * Writes the index row of a change and, for a structured unit, its structured rows. True when
   * applied. A delete removes the structured rows of its entry from what is stored and resolves
   * no lexicon; only an upsert builds rows and needs the lexicon of the pinned profile.
   */
  const persistMutation = Effect.fn('CoreSearchPersistence.persistMutation')(function* persistMutationEffect(
    transaction: CoreTransaction,
    mutation: CoreSearchProjectionMutation,
    updatedAt: Date,
    location: ProjectionLocation,
    pinned: Option.Option<PinnedStructuredScope>,
  ) {
    if (mutation.kind === 'delete') {
      const deleted = yield* persistDelete(transaction, mutation, updatedAt, location);
      // A new tombstone has no entry id and no structured rows to remove.
      if (deleted.applied && Option.isSome(pinned) && Option.isSome(deleted.entryId)) {
        yield* removeStructuredEntry(transaction, pinned.value.scope, deleted.entryId.value);
      }
      return deleted.applied;
    }
    const structured = Option.isNone(pinned)
      ? undefined
      : Option.getOrUndefined(yield* structuredWriteOf(Option.some(pinned.value.scope), pinned.value.binding));
    return yield* persistStructuredUpsert(transaction, mutation.document, updatedAt, location, structured);
  });

  const applyMutationTransaction = Effect.fn('CoreSearchPersistence.applyMutationTransaction')(
    function* applyMutationTransactionEffect(
      transaction: CoreTransaction,
      mutation: CoreSearchProjectionMutation,
      updatedAt: Date,
      expectedInvalidationRevision?: string,
    ) {
      const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
      yield* installTenantScope(transaction, ref.tenantId);
      yield* lockProjectionUnit(transaction, ref.tenantId, ref.moduleId, ref.resourceType, mutation.projection);
      const unit = {
        ...ref,
        projection: mutation.projection,
      };
      yield* ensureProjectionUnit(transaction, unit);
      const rebuild = yield* currentRebuild(transaction, unit);
      if (
        expectedInvalidationRevision !== undefined &&
        (Option.isNone(rebuild) || rebuild.value.invalidationRevision.toString() !== expectedInvalidationRevision)
      ) {
        return yield* invalid('Core Search change lost its invalidation fence to a newer observation');
      }
      const location = projectionLocation(
        mutation.projection,
        Option.isSome(rebuild) ? rebuild.value.activeGenerationKey : 'live',
      );
      const version = BigInt(
        mutation.kind === 'upsert' ? mutation.document.projectionVersion : mutation.projectionVersion,
      );
      if (Option.isSome(rebuild) && version <= rebuild.value.rebuildVersion) {
        if (mutation.projection !== undefined) {
          return yield* invalid('Core Search registered change has a stale technical projection version');
        }
        return yield* Effect.void;
      }
      const pinned = yield* structuredChangeOf(transaction, mutation, rebuild, location.generationKey);
      const prior = mutation.projection === undefined ? Option.none() : yield* currentRow(transaction, ref, location);
      if (Option.isSome(prior) && prior.value.projectionVersion > version) {
        return yield* invalid('Core Search registered change is older than its persisted technical version');
      }
      const applied = yield* persistMutation(transaction, mutation, updatedAt, location, pinned);
      if (applied && Option.isSome(rebuild)) {
        const facets = yield* activeFacetUpdate(
          rebuild.value,
          Option.toArray(prior),
          mutation.kind === 'upsert' ? [mutation.document] : [],
        );
        const query = transaction
          .update(searchProjectionRebuilds)
          .set({
            ...facets,
            activeRevision: sql`${searchProjectionRebuilds.activeRevision} + 1`,
            latestProjectionVersion: sql`greatest(${searchProjectionRebuilds.latestProjectionVersion}, ${version})`,
            updatedAt,
          })
          .where(unitPredicate(unit));
        yield* query.pipe(Effect.mapError(unavailable));
      }
      return yield* Effect.void;
    },
  );

  const beginGenerationTransaction = Effect.fn('CoreSearchPersistence.beginGenerationTransaction')(
    function* beginGenerationTransaction(
      transaction: CoreTransaction,
      command: Extract<
        CoreSearchGenerationCommand,
        {
          readonly kind: 'begin';
        }
      >,
      active: typeof searchProjectionRebuilds.$inferSelect,
      lexicalScope: string | undefined,
      facetDictionaryBinding: string | undefined,
    ) {
      if (
        command.generationKey === active.activeGenerationKey ||
        BigInt(command.expectedActiveRevision) !== active.activeRevision ||
        BigInt(command.expectedInvalidationRevision) !== active.invalidationRevision ||
        BigInt(command.rebuildVersion) <= active.latestProjectionVersion
      ) {
        return yield* invalid('Core Search generation begin has a stale active fence or version');
      }
      const previous = active.stagingJson === null ? undefined : yield* decodeStage(active.stagingJson);
      if (previous?.generationKey === command.generationKey) {
        if (
          previous.rebuildVersion !== command.rebuildVersion ||
          previous.expectedDocumentCount !== command.expectedDocumentCount ||
          previous.expectedActiveRevision !== command.expectedActiveRevision ||
          previous.expectedInvalidationRevision !== command.expectedInvalidationRevision
        ) {
          return yield* invalid('Core Search generation identity is reused for different coverage');
        }
        const replayed: BegunGeneration = {
          fresh: false,
          lexicalScope: previous.lexicalScope,
          progress: generationProgress(previous, active.activeRevision, 'staging'),
        };
        return replayed;
      }
      const begunKey: string = command.generationKey;
      if (previous?.retiringGenerationKey === begunKey) {
        // Some of its rows are deleted: what is left is neither the staged generation nor an empty
        // one. Retryable: the key can be begun again once retirement deleted its last row.
        return yield* unavailable({ kind: 'generation_retiring' });
      }
      // A fresh generation at current fences supersedes incomplete staging, never active rows.
      const stage = initialGenerationStage(command, {
        ...activePins(previous, active.activeGenerationKey),
        coveredActivation: previous?.coveredActivation,
        facetDictionaryBinding,
        lexicalScope,
        retiringGenerationKey: previous?.retiringGenerationKey,
      });
      yield* transaction
        .update(searchProjectionRebuilds)
        .set({
          stagingJson: stage,
        })
        .where(unitPredicate(command))
        .pipe(Effect.mapError(unavailable));
      const begun: BegunGeneration = {
        fresh: true,
        lexicalScope,
        progress: generationProgress(stage, active.activeRevision, 'staging'),
      };
      return begun;
    },
  );
  const stageGenerationTransaction = Effect.fn('CoreSearchPersistence.stageGenerationTransaction')(
    function* stageGenerationTransaction(
      transaction: CoreTransaction,
      command: Extract<
        CoreSearchGenerationCommand,
        {
          readonly kind: 'stage';
        }
      >,
      active: typeof searchProjectionRebuilds.$inferSelect,
      stage: StageState,
      binding: CoreSearchStructuredBinding | undefined,
      scope: Option.Option<StructuredScope>,
    ) {
      const fingerprint = coreSearchGenerationPageFingerprint(command.documents);
      // The pin of the generation was checked before this point: a replayed page writes nothing.
      if (command.page === stage.nextPage - 1 && stage.lastPageFingerprint === fingerprint) {
        return generationProgress(stage, active.activeRevision, 'staging');
      }
      if (
        command.page !== stage.nextPage ||
        (stage.expectedDocumentCount !== undefined &&
          stage.documentCount + command.documents.length > stage.expectedDocumentCount)
      ) {
        return yield* invalid('Core Search generation page is out of order or exceeds declared coverage');
      }
      const stagedLocation = projectionLocation(command.projection, command.generationKey);
      if (Option.isSome(scope)) {
        // Before any row of the page is written or built: the worker splits a page over the budget.
        yield* Effect.fromResult(validateStructuredPageBudget(command.documents));
      }
      const structured = Option.getOrUndefined(yield* structuredWriteOf(scope, binding));
      const staged = yield* Effect.forEach(
        command.documents,
        Effect.fn('CoreSearchPersistence.stageDocument')(function* stageDocument(
          document: CoreSearchProjectionDocument,
        ) {
          yield* Effect.fromResult(validateCoreSearchProjectionDocument(document, command));
          yield* Effect.fromResult(validateCoreSearchStructuredDocument(document, binding));
          if (BigInt(document.projectionVersion) > BigInt(stage.rebuildVersion)) {
            return yield* invalid('Core Search staged document exceeds the generation version');
          }
          const prior = yield* currentRow(transaction, document.ref, stagedLocation);
          if (Option.isSome(prior)) {
            return yield* invalid('Core Search generation contains a duplicate source resource');
          }
          const written = yield* persistUpsert(
            transaction,
            document,
            DateTime.toDateUtc(yield* DateTime.now),
            stagedLocation,
            structuredIndexRow(structured, document),
          );
          return { document, entryId: written.entryId };
        }),
        {
          concurrency: 1,
        },
      );
      if (structured !== undefined) {
        // Structured rows are written once per page, after every index row of the page exists.
        const entries = staged.flatMap(({ document, entryId }) =>
          Option.isNone(entryId) ? [] : [{ document, entryId: entryId.value }],
        );
        if (entries.length !== staged.length) {
          return yield* unavailable();
        }
        yield* stageStructuredPage(transaction, structured, entries);
      }
      const next: StageState = {
        ...stage,
        ...stagedFacetUpdate(stage, [], command.documents),
        digest: coreSearchGenerationDigest(stage.digest, fingerprint),
        documentCount: stage.documentCount + command.documents.length,
        lastPageFingerprint: fingerprint,
        nextPage: stage.nextPage + 1,
      };
      yield* transaction
        .update(searchProjectionRebuilds)
        .set({
          stagingJson: next,
        })
        .where(unitPredicate(command))
        .pipe(Effect.mapError(unavailable));
      return generationProgress(next, active.activeRevision, 'staging');
    },
  );
  const activateGenerationTransaction = Effect.fn('CoreSearchPersistence.activateGenerationTransaction')(
    function* activateGenerationTransaction(
      transaction: CoreTransaction,
      command: Extract<
        CoreSearchGenerationCommand,
        {
          readonly kind: 'activate';
        }
      >,
      active: typeof searchProjectionRebuilds.$inferSelect,
      stage: StageState,
      context: OutboxWorkerHandlerContext,
      scope: Option.Option<StructuredScope>,
    ) {
      if (
        command.expectedActiveRevision !== stage.expectedActiveRevision ||
        command.expectedInvalidationRevision !== stage.expectedInvalidationRevision ||
        command.expectedDigest !== stage.digest ||
        stage.documentCount !== command.expectedDocumentCount ||
        (stage.expectedDocumentCount !== undefined && stage.documentCount !== stage.expectedDocumentCount)
      ) {
        return yield* invalid('Core Search generation requires complete coverage, digest and expected active fence');
      }
      const actual = yield* transaction
        .select({
          total: count(),
        })
        .from(searchIndexEntries)
        .where(
          and(
            eq(searchIndexEntries.tenantId, command.tenantId),
            eq(searchIndexEntries.sourceModuleKey, command.moduleId),
            eq(searchIndexEntries.sourceResourceType, command.resourceType),
            eq(searchIndexEntries.writerModuleKey, command.projection.writerModuleKey),
            eq(searchIndexEntries.projectionKey, command.projection.projectionKey),
            eq(searchIndexEntries.sliceKey, command.projection.sliceKey),
            eq(searchIndexEntries.generationKey, command.generationKey),
            eq(searchIndexEntries.deleted, false),
          ),
        )
        .pipe(Effect.mapError(unavailable));
      if (actual[0]?.total !== stage.documentCount) {
        return yield* invalid('Core Search staged physical coverage differs from its manifest');
      }
      const registration = findCoreSearchProjectionRegistration(registrations, command.projection, command);
      if (registration === undefined) {
        return yield* invalid('Core Search generation writer is not registered');
      }
      if (Option.isSome(scope)) {
        // One structured entry per staged document, in the scope whose pin was checked.
        yield* verifyStructuredScope(transaction, scope.value, stage.documentCount);
      }
      // Registration owns the proof decoder and Current owner inventory/change reconciliation.
      // Neither a page count nor a caller boolean is authority to activate a destructive replacement.
      yield* registration.validateCoverage(
        freezePersistenceCoverageEvidence({
          ...command,
          documentCount: stage.documentCount,
          rebuildVersion: stage.rebuildVersion,
        }),
        context,
      );
      const { activeFacetManifest: _retired, ...activated } = stage;
      yield* transaction
        .update(searchProjectionRebuilds)
        .set({
          activeGenerationKey: command.generationKey,
          activeRevision: active.activeRevision + 1n,
          coverageVerified: true,
          coveredInvalidationRevision: active.invalidationRevision,
          fingerprint: stage.digest,
          latestProjectionVersion: BigInt(stage.rebuildVersion),
          rebuildVersion: BigInt(stage.rebuildVersion),
          stagingJson: activated,
          updatedAt: DateTime.toDateUtc(yield* DateTime.now),
        })
        .where(unitPredicate(command))
        .pipe(Effect.mapError(unavailable));
      return generationProgress(stage, active.activeRevision + 1n, 'active');
    },
  );
  const rebuildGenerationTransaction = Effect.fn('CoreSearchPersistence.rebuildGenerationTransaction')(
    function* rebuildGenerationTransactionEffect(
      transaction: CoreTransaction,
      command: CoreSearchGenerationCommand,
      context: OutboxWorkerHandlerContext,
    ) {
      yield* installTenantScope(transaction, command.tenantId);
      yield* lockProjectionUnit(
        transaction,
        command.tenantId,
        command.moduleId,
        command.resourceType,
        command.projection,
      );
      yield* ensureProjectionUnit(transaction, command);
      const current = yield* currentRebuild(transaction, command);
      if (Option.isNone(current)) {
        return yield* unavailable();
      }
      const active = current.value;
      const binding = yield* Effect.fromResult(bindingOf(command));
      if (command.kind === 'begin') {
        // Before the stage is written: a structured generation is never begun for a slice the
        // deployment cannot resolve, so it never replaces a readable generation with an unreadable one.
        const lexicalScope = binding?.slicePin;
        const begun = yield* beginGenerationTransaction(
          transaction,
          command,
          active,
          lexicalScope,
          binding?.facetDictionaryBinding,
        );
        const columns = coreSearchStructuredUnitColumns(command);
        if (begun.fresh) {
          // The scope row pins the profile to the generation. A key that holds a scope is refused
          // for a unit that no longer declares a structured profile.
          yield* beginStructuredScope(transaction, columns, command.generationKey, binding);
          return begun.progress;
        }
        // A replay allocates nothing: the generation keeps the pins of its first begin, and a unit
        // that gained, changed or lost its declaration or its slice since then is refused.
        yield* readPinnedStructuredScope(transaction, columns, command.generationKey, binding);
        if (lexicalScope !== undefined) {
          yield* Effect.fromResult(validateStructuredSlicePin(begun.lexicalScope, lexicalScope));
        }
        return begun.progress;
      }
      const stage = yield* decodeStage(active.stagingJson);
      if (stage.generationKey !== command.generationKey) {
        return yield* invalid('Core Search generation does not match the staged scope');
      }
      const alreadyActive = active.activeGenerationKey === command.generationKey;
      if (alreadyActive) {
        if (
          command.kind !== 'activate' ||
          command.expectedDigest !== active.fingerprint ||
          command.expectedDocumentCount !== stage.documentCount ||
          command.expectedActiveRevision !== stage.expectedActiveRevision ||
          command.expectedInvalidationRevision !== stage.expectedInvalidationRevision ||
          active.activeRevision !== BigInt(stage.expectedActiveRevision) + 1n ||
          active.invalidationRevision.toString() !== stage.expectedInvalidationRevision
        ) {
          return yield* invalid('Core Search generation is already active');
        }
      } else if (
        BigInt(stage.expectedActiveRevision) !== active.activeRevision ||
        BigInt(stage.expectedInvalidationRevision) !== active.invalidationRevision
      ) {
        return yield* invalid('Core Search active projection changed during generation; rebuild must be reconciled');
      }
      // Both directions: a staged generation is neither continued nor activated under another
      // profile, nor after the unit gained or lost its structured declaration.
      const scope = yield* readPinnedStructuredScope(
        transaction,
        coreSearchStructuredUnitColumns(command),
        command.generationKey,
        binding,
      );
      // And the slice: neither a page nor an activation of another storefront or legal entity.
      yield* requireSlicePin(binding, stage.lexicalScope);
      if (alreadyActive) {
        const activated: CoreSearchGenerationProgress = {
          ...generationProgress(stage, active.activeRevision, 'staging'),
          status: 'active',
        };
        return activated;
      }
      return command.kind === 'stage'
        ? yield* stageGenerationTransaction(transaction, command, active, stage, binding, scope)
        : yield* activateGenerationTransaction(transaction, command, active, stage, context, scope);
    },
  );
  const invalidateTransaction = Effect.fn('CoreSearchPersistence.invalidateTransaction')(
    function* invalidateTransactionEffect(
      transaction: CoreTransaction,
      input: typeof CoreSearchInvalidationSchema.Type,
    ) {
      yield* installTenantScope(transaction, input.tenantId);
      yield* lockProjectionUnit(transaction, input.tenantId, input.moduleId, input.resourceType, input.projection);
      const existing = yield* transaction
        .select()
        .from(searchProjectionInvalidations)
        .where(and(invalidationPredicate(input), eq(searchProjectionInvalidations.changeKey, input.changeKey)))
        .pipe(Effect.mapError(unavailable));
      if (existing[0] !== undefined) {
        if (existing[0].coveredFingerprint !== null) {
          return yield* invalid('Core Search invalidation key belongs to a covered change');
        }
        return {
          invalidationRevision: existing[0].revision.toString(),
        };
      }
      yield* ensureProjectionUnit(transaction, input);
      const current = yield* currentRebuild(transaction, input);
      if (Option.isNone(current)) {
        return yield* unavailable();
      }
      const revision = current.value.invalidationRevision + 1n;
      yield* transaction
        .insert(searchProjectionInvalidations)
        .values({
          changeKey: input.changeKey,
          projectionKey: input.projection.projectionKey,
          revision,
          sliceKey: input.projection.sliceKey,
          sourceModuleKey: input.moduleId,
          sourceResourceType: input.resourceType,
          tenantId: input.tenantId,
          writerModuleKey: input.projection.writerModuleKey,
        })
        .pipe(Effect.mapError(unavailable));
      yield* transaction
        .update(searchProjectionRebuilds)
        .set({
          invalidationRevision: revision,
          updatedAt: DateTime.toDateUtc(yield* DateTime.now),
        })
        .where(unitPredicate(input))
        .pipe(Effect.mapError(unavailable));
      return {
        invalidationRevision: revision.toString(),
      };
    },
  );
  const generationDocumentCount = Effect.fn('CoreSearchPersistence.generationDocumentCount')(
    function* generationDocumentCountEffect(
      transaction: CoreTransaction,
      input: CoreSearchProjectionUnit,
      generationKey: string,
    ) {
      const totals = yield* transaction
        .select({
          total: count(),
        })
        .from(searchIndexEntries)
        .where(
          and(
            eq(searchIndexEntries.tenantId, input.tenantId),
            eq(searchIndexEntries.sourceModuleKey, input.moduleId),
            eq(searchIndexEntries.sourceResourceType, input.resourceType),
            eq(searchIndexEntries.writerModuleKey, input.projection.writerModuleKey),
            eq(searchIndexEntries.projectionKey, input.projection.projectionKey),
            eq(searchIndexEntries.sliceKey, input.projection.sliceKey),
            eq(searchIndexEntries.generationKey, generationKey),
            eq(searchIndexEntries.deleted, false),
          ),
        )
        .pipe(Effect.mapError(unavailable));
      const documentCount = totals[0]?.total;
      if (documentCount === undefined) {
        return yield* unavailable();
      }
      return documentCount;
    },
  );
  const checkpointDocumentCount = Effect.fn('CoreSearchPersistence.checkpointDocumentCount')(
    function* checkpointDocumentCountEffect(
      transaction: CoreTransaction,
      input: CoreSearchProjectionUnit,
      active: ProjectionRebuild,
    ) {
      const documentCount = yield* generationDocumentCount(transaction, input, active.activeGenerationKey);
      const binding = yield* Effect.fromResult(bindingOf(input));
      // Both directions: coverage is not attested for a generation pinned to another declaration.
      const scope = yield* readPinnedStructuredScope(
        transaction,
        coreSearchStructuredUnitColumns(input),
        active.activeGenerationKey,
        binding,
      );
      if (Option.isSome(scope)) {
        // Nor for a generation of another slice than the one the unit resolves to now.
        yield* requireSlicePin(binding, Option.getOrUndefined(yield* coreSearchActiveLexicalScope(active)));
        yield* verifyStructuredScope(transaction, scope.value, documentCount);
      }
      return documentCount;
    },
  );
  const checkpointTransaction = Effect.fn('CoreSearchPersistence.checkpointTransaction')(
    function* checkpointTransactionEffect(
      transaction: CoreTransaction,
      input: CoreSearchCheckpoint,
      context: OutboxWorkerHandlerContext,
    ) {
      const unit = projectionUnitOf(input);
      yield* installTenantScope(transaction, unit.tenantId);
      yield* lockProjectionUnit(transaction, unit.tenantId, unit.moduleId, unit.resourceType, unit.projection);
      const current = yield* currentRebuild(transaction, unit);
      if (
        Option.isNone(current) ||
        current.value.activeRevision.toString() !== input.expectedActiveRevision ||
        current.value.invalidationRevision.toString() !== input.expectedInvalidationRevision
      ) {
        return yield* invalid('Core Search checkpoint lost its active or invalidation fence');
      }
      const active = current.value;
      const registration = findCoreSearchProjectionRegistration(registrations, unit.projection, unit);
      if (registration === undefined) {
        return yield* invalid('Core Search checkpoint writer is not registered');
      }
      const documentCount = yield* checkpointDocumentCount(transaction, unit, active);
      yield* registration.validateCoverage(
        freezePersistenceCoverageEvidence({
          ...input,
          ...unit,
          documentCount,
          expectedDigest: active.fingerprint,
          generationKey: active.activeGenerationKey,
          kind: 'checkpoint',
          rebuildVersion: active.rebuildVersion.toString(),
        }),
        context,
      );
      // All writers and invalidations hold this unit lock. A late job cannot clear a newer fence.
      yield* transaction
        .update(searchProjectionRebuilds)
        .set({
          coverageVerified: true,
          coveredInvalidationRevision: active.invalidationRevision,
          updatedAt: DateTime.toDateUtc(yield* DateTime.now),
        })
        .where(unitPredicate(unit))
        .pipe(Effect.mapError(unavailable));
      return yield* generationStateWithStage({
        ...active,
        coverageVerified: true,
        coveredInvalidationRevision: active.invalidationRevision,
      });
    },
  );
  const readGenerationState = Effect.fn('CoreSearchPersistence.readGenerationState')(
    function* readGenerationStateEffect(
      transaction: CoreTransaction,
      input: CoreSearchProjectionUnit,
      worker: boolean,
    ) {
      // A release recheck needs progress but neither vocabulary. Workers additionally check the active layout pin.
      const [row] = yield* transaction
        .select({
          ...generationColumns,
          layout: worker ? sql<string | null>`(${activeManifest})->>'binding'` : sql<null>`null`,
        })
        .from(table)
        .where(unitPredicate(input))
        .pipe(Effect.mapError(unavailable));
      const state = yield* generationStateOf(Option.fromUndefinedOr(row));
      return worker && Schema.is(CoreSearchDigestSchema)(row?.layout)
        ? { ...state, facetDictionaryBinding: row.layout }
        : state;
    },
  );
  const readGenerationTransaction = Effect.fn('CoreSearchPersistence.readGenerationTransaction')(
    function* readGenerationTransactionEffect(
      transaction: CoreTransaction,
      input: CoreSearchProjectionUnit,
      scope: OperationalScope,
    ) {
      if (
        scope.tenantId !== input.tenantId ||
        findCoreSearchProjectionRegistration(registrations, input.projection, input) === undefined
      ) {
        return yield* unavailable();
      }
      yield* transaction.setTransaction(coreSearchReadTransaction).pipe(Effect.mapError(unavailable));
      yield* installOperationalScope(transaction, scope, environment.enrollment).pipe(
        Effect.catchTag('OperationContextUnavailable', (failure) => failure.pipe(unavailable, Effect.fail)),
      );
      return yield* readGenerationState(transaction, input, false);
    },
  );
  const readWorkerGenerationTransaction = Effect.fn('CoreSearchPersistence.readWorkerGenerationTransaction')(
    function* readWorkerGenerationTransactionEffect(transaction: CoreTransaction, input: CoreSearchProjectionUnit) {
      yield* installTenantScope(transaction, input.tenantId);
      return yield* readGenerationState(transaction, input, true);
    },
  );

  const prepareQueryRelation = Effect.fn('CoreSearchPersistence.prepareQueryRelation')(
    function* prepareQueryRelationEffect(
      transaction: CoreTransaction,
      input: CoreSearchQuery,
      scope: OperationalScope,
      authorization: CoreSearchAuthorization | undefined,
      matchingAt: number,
      mode: { readonly kind: 'candidates' } | { readonly kind: 'page'; readonly slots: ExactLexicalSlots | undefined },
    ) {
      if (
        !coreSearchQueryMatchesScope(input, scope) ||
        !coreSearchRegistrationAllowsRead(
          registrations,
          input,
          mode.kind === 'page' && authorization?.titleEvidence !== undefined,
        )
      ) {
        return yield* unavailable();
      }
      yield* installOperationalScope(transaction, scope, environment.enrollment).pipe(
        Effect.catchTag('OperationContextUnavailable', (failure) => failure.pipe(unavailable, Effect.fail)),
      );
      // Existing Party request roles intentionally have no projection administration privilege.
      const rebuild = input.projection === undefined ? Option.none() : yield* currentRebuild(transaction, input);
      if (input.projection !== undefined && (Option.isNone(rebuild) || !coreSearchReadFenceOpen(rebuild.value))) {
        return yield* unavailable();
      }
      if (Option.isSome(rebuild)) {
        // In the snapshot of the fence: a legacy read serves only a generation built unstructured.
        // A registration that dropped its structured declaration stays unavailable until an
        // unstructured generation is activated; the structured one has pins this read cannot check.
        const structuredScope = yield* readStructuredScope(
          transaction,
          coreSearchStructuredUnitColumns(input),
          rebuild.value.activeGenerationKey,
        );
        if (Option.isSome(structuredScope)) {
          return yield* unavailable();
        }
      }
      const location = projectionLocation(
        input.projection,
        Option.isSome(rebuild) ? rebuild.value.activeGenerationKey : 'live',
      );
      const listAccess = authorization?.listAccess;
      const evidencePredicate = yield* titleEvidenceSql(authorization);
      return {
        activeRevision: Option.isSome(rebuild) ? rebuild.value.activeRevision.toString() : '0',
        evidencePredicate,
        invalidationRevision: Option.isSome(rebuild) ? rebuild.value.invalidationRevision.toString() : '0',
        matchPredicate: searchMatchSql(input, authorization, matchingAt, mode.kind === 'page' ? mode.slots : undefined),
        scopePredicate: and(
          eq(searchIndexEntries.deleted, false),
          eq(searchIndexEntries.writerModuleKey, location.writerModuleKey),
          eq(searchIndexEntries.projectionKey, location.projectionKey),
          eq(searchIndexEntries.sliceKey, location.sliceKey),
          eq(searchIndexEntries.generationKey, location.generationKey),
          input.selectedLegalEntityId === undefined
            ? isNull(searchIndexEntries.legalEntityId)
            : eq(searchIndexEntries.legalEntityId, input.selectedLegalEntityId),
          eq(searchIndexEntries.sourceModuleKey, input.moduleId),
          eq(searchIndexEntries.sourceResourceType, input.resourceType),
          eq(searchIndexEntries.tenantId, input.tenantId),
          listAccess === undefined
            ? undefined
            : searchVisibilitySql(listAccess, {
                assignedPrincipalId: sql`${searchIndexEntries.facetsJson}->>'assignedPrincipalId'`,
                recordKey: searchIndexEntries.sourceResourceId,
              }),
        ),
      };
    },
  );
  const queryCandidatesTransaction = Effect.fn('CoreSearchPersistence.queryCandidatesTransaction')(
    function* queryCandidatesTransactionEffect(
      transaction: CoreTransaction,
      input: CoreSearchQuery,
      scope: OperationalScope,
      authorization?: CoreSearchAuthorization,
      matchingAt?: number,
    ) {
      // Legacy Search runs inside an admitted ReadRuntime transaction. Its single authorized
      // SELECT inherits that transaction; SET TRANSACTION cannot change isolation in a savepoint.
      // Registered projections also read generation fences, so they still need one stable snapshot.
      if (input.projection !== undefined) {
        yield* transaction.setTransaction(coreSearchReadTransaction).pipe(Effect.mapError(unavailable));
      }
      const relation = yield* prepareQueryRelation(
        transaction,
        input,
        scope,
        authorization,
        matchingAt ?? (yield* Clock.currentTimeMillis),
        { kind: 'candidates' },
      );
      const rows = yield* transaction
        .select()
        .from(searchIndexEntries)
        .where(and(relation.scopePredicate, relation.matchPredicate))
        .pipe(Effect.mapError(unavailable));
      return yield* Effect.forEach(rows, decodeRow, { concurrency: 1 });
    },
  );
  const queryPageTransaction = Effect.fn('CoreSearchPersistence.queryPageTransaction')(
    function* queryPageTransactionEffect(
      transaction: CoreTransaction,
      request: Parameters<CoreSearchProjectionStoreService['queryPage']>[0],
      scope: OperationalScope,
      authorization: CoreSearchAuthorization | undefined,
      matchingAt: number,
      slots: ExactLexicalSlots | undefined,
    ) {
      if (request.query.projection === undefined) {
        return yield* invalid('Core Search paged queries require a registered projection');
      }
      yield* transaction.setTransaction(coreSearchReadTransaction).pipe(Effect.mapError(privateQueryUnavailable));
      const relation = yield* prepareQueryRelation(transaction, request.query, scope, authorization, matchingAt, {
        kind: 'page',
        slots,
      });
      if (
        request.after !== undefined &&
        (request.after.activeRevision !== relation.activeRevision ||
          request.after.invalidationRevision !== relation.invalidationRevision)
      ) {
        return yield* invalid('Core Search continuation belongs to a changed projection generation');
      }
      const titleHidden = authorization?.hiddenTextFields?.includes('title') === true;
      const { keyset, order } = pageOrdering(request.after, titleHidden);
      const authorized = and(relation.scopePredicate, relation.evidencePredicate ?? undefined);
      if (authorization?.titleEvidence !== undefined) {
        const covered = yield* transaction
          .select({ total: count() })
          .from(searchIndexEntries)
          .where(authorized)
          .pipe(Effect.mapError(privateQueryUnavailable));
        if (covered[0]?.total !== authorization.titleEvidence.length) {
          return yield* unavailable();
        }
      }
      const matching = and(authorized, relation.matchPredicate);
      const requestedCounts = request.countFacets ?? [];
      const { rows, totals } = yield* Effect.all(
        {
          rows: transaction
            .select()
            .from(searchIndexEntries)
            .where(and(matching, keyset))
            .orderBy(...order)
            .limit(request.pageSize + 1)
            .pipe(Effect.mapError(privateQueryUnavailable)),
          totals: transaction
            .select({
              facetCounts: sql`jsonb_build_array(${facetCountSql(request, matchingAt)})`,
              total: count(),
              unmigrated: sql`count(*) filter (where ${searchSurfaces(slots)} is null)`.mapWith(Number),
            })
            .from(searchIndexEntries)
            .where(matching)
            .pipe(Effect.mapError(privateQueryUnavailable)),
        },
        {
          concurrency: 1,
        },
      );
      const [aggregate] = totals;
      if (aggregate === undefined || aggregate.unmigrated !== 0 || !Number.isSafeInteger(aggregate.total)) {
        return yield* unavailable();
      }
      const { total } = aggregate;
      const documents = yield* Effect.forEach(rows.slice(0, request.pageSize), decodeRow, { concurrency: 1 });
      const facetCounts = yield* decodeFacetCounts(requestedCounts, aggregate.facetCounts);
      const countResult = request.countFacets === undefined ? {} : { facetCounts };
      const last = documents.at(-1);
      return rows.length <= request.pageSize || last === undefined
        ? {
            ...countResult,
            documents,
            total,
          }
        : {
            ...countResult,
            documents,
            next: {
              activeRevision: relation.activeRevision,
              invalidationRevision: relation.invalidationRevision,
              resourceId: last.ref.resourceId,
              title: titleHidden ? '' : last.title,
            },
            total,
          };
    },
  );

  const replaceProjectionTransaction = Effect.fn('CoreSearchPersistence.replaceProjectionTransaction')(
    function* replaceProjectionTransactionEffect(
      transaction: CoreTransaction,
      replacement: CoreSearchProjectionReplacement,
      updatedAt: Date,
    ) {
      yield* installTenantScope(transaction, replacement.tenantId);
      yield* replaceProjection(transaction, replacement, updatedAt);
    },
  );

  return Object.freeze({
    applyMutationTransaction,
    catchUp: Object.freeze<CatchUpPersistenceSteps>({
      bindingOf,
      checkpointDocumentCount,
      currentRebuild,
      currentRow,
      decodeStage,
      ensureProjectionUnit,
      generationDocumentCount,
      generationProgress,
      generationState: generationStateWithStage,
      installTenantScope,
      invalid,
      invalidationPredicate,
      lockProjectionUnit,
      persistDelete,
      persistedStructuredFingerprint,
      persistMutation,
      persistStructuredUpsert,
      projectionLocation,
      readPinnedStructuredScope,
      registrations,
      requireSlicePin,
      rowMatchesDocument,
      structuredChangeOf,
      structuredContentFingerprint,
      structuredWriteOf,
      unavailable,
      unitPredicate,
      verifyStructuredScope,
    }),
    checkpointTransaction,
    decodeMutation,
    decodeReplacement,
    invalidateTransaction,
    queryCandidatesTransaction,
    queryPageTransaction,
    readGenerationTransaction,
    readWorkerGenerationTransaction,
    rebuildGenerationTransaction,
    replaceProjectionTransaction,
  });
};

export const coreSearchCatchUpPersistence = (
  registrations: readonly CoreSearchProjectionRegistration[],
  environment: CoreSearchProjectionEnvironment,
): CoreSearchCatchUpPersistence => makeTransactionOperations(registrations, environment).catchUp;

export type CoreSearchCatchUpPersistence = CatchUpPersistenceSteps;

/**
 * The transaction entry points of the Core Search store over one database: a plain transaction, the
 * top-level ownership check and an owned transaction, which registered operations require.
 */
export const coreSearchTransactionRunner = (database: CoreSearchPersistenceDatabase) => {
  const runTransaction = <Value, Failure>(body: (transaction: CoreTransaction) => Effect.Effect<Value, Failure>) =>
    database.executor.transaction(body).pipe(
      Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
      Effect.catchTag('SqlError', (failure) => Effect.fail(unavailable(failure))),
    );
  // Savepoints cannot provide a durable fence: registered entry points must own BEGIN/COMMIT.
  const requireTransactionOwnership = Effect.gen(function* requireSearchTransactionOwnership() {
    const ambient = yield* Effect.serviceOption(database.executor.$client.transactionService);
    if (Option.isSome(ambient)) {
      return yield* unavailable('Registered Core Search operations require top-level SQL transaction ownership');
    }
    return yield* Effect.void;
  });
  const runOwnedTransaction = <Value, Failure>(body: (transaction: CoreTransaction) => Effect.Effect<Value, Failure>) =>
    requireTransactionOwnership.pipe(Effect.andThen(runTransaction(body)));
  return { requireTransactionOwnership, runOwnedTransaction, runTransaction };
};

/** The registrations of a deployment with what it knows about its structured units. */
export interface CoreSearchProjectionDeployment extends CoreSearchProjectionEnvironment {
  readonly registrations: readonly CoreSearchProjectionRegistration[];
}

/**
 * The projection store of a deployment. For its structured units it is built with the lexicon
 * lookup of their morphology profiles (without one such an upsert is refused as unavailable) and
 * the lexical scope of their slices (without one no structured generation is begun or written).
 */
export const makePostgresCoreSearchDeploymentStore = (
  database: CoreSearchPersistenceDatabase,
  deployment: CoreSearchProjectionDeployment,
): CoreSearchProjectionStoreService => {
  const { registrations } = deployment;
  const transactionOperations = makeTransactionOperations(registrations, deployment);
  const { requireTransactionOwnership, runOwnedTransaction, runTransaction } = coreSearchTransactionRunner(database);
  const apply: CoreSearchProjectionStoreService['apply'] = Effect.fn('CoreSearchProjectionStore.applyPostgres')(
    function* applyCoreSearchProjection(input: CoreSearchProjectionInput, context: OutboxWorkerHandlerContext) {
      const mutation = yield* transactionOperations.decodeMutation(input);
      if (mutation.projection !== undefined) {
        return yield* invalid('Registered Core Search changes require applyChange and a durable invalidation');
      }
      const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
      yield* validateCoreSearchProjectionWriter(registrations, mutation.projection, ref, context);
      const updatedAt = DateTime.toDateUtc(yield* DateTime.now);
      const transactionBody = Effect.fn('CoreSearchProjectionStore.applyFencedTransaction')(
        function* applyFencedProjectionTransaction(transaction: CoreTransaction) {
          yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
            Effect.mapError(unavailable),
          );
          return yield* transactionOperations.applyMutationTransaction(transaction, mutation, updatedAt);
        },
      );
      yield* runTransaction(transactionBody);
      return yield* Effect.void;
    },
  );
  const queryCandidates: CoreSearchProjectionStoreService['queryCandidates'] = Effect.fn(
    'CoreSearchProjectionStore.queryCandidatesPostgres',
  )(function* queryCoreSearchCandidates(
    input: CoreSearchQuery,
    scope: OperationalScope,
    authorization?: CoreSearchAuthorization,
    matchingAt?: number,
  ) {
    const transactionBody = (transaction: CoreTransaction) =>
      transactionOperations.queryCandidatesTransaction(transaction, input, scope, authorization, matchingAt);
    return yield* (input.projection === undefined ? runTransaction : runOwnedTransaction)(transactionBody);
  });
  const queryPage: CoreSearchProjectionStoreService['queryPage'] = (input, scope, authorization, matchingAt, slots) =>
    runOwnedTransaction((transaction) =>
      transactionOperations.queryPageTransaction(transaction, input, scope, authorization, matchingAt, slots),
    ).pipe(
      Effect.catchTag('CoreSearchProjectionUnavailable', (failure) =>
        failure.pipe(privateQueryUnavailable, Effect.fail),
      ),
    );
  const replace: CoreSearchProjectionStoreService['replace'] = Effect.fn('CoreSearchProjectionStore.replacePostgres')(
    function* replaceCoreSearchProjection(input: CoreSearchProjectionInput, context: OutboxWorkerHandlerContext) {
      const replacement = yield* transactionOperations.decodeReplacement(input);
      if (replacement.projection !== undefined) {
        return yield* invalid('Registered projections require staged complete-generation activation');
      }
      yield* validateCoreSearchProjectionWorkerContext(context, replacement);
      const updatedAt = DateTime.toDateUtc(yield* DateTime.now);
      const transactionBody = Effect.fn('CoreSearchProjectionStore.replaceFencedTransaction')(
        function* replaceFencedProjectionTransaction(transaction: CoreTransaction) {
          yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
            Effect.mapError(unavailable),
          );
          return yield* transactionOperations.replaceProjectionTransaction(transaction, replacement, updatedAt);
        },
      );
      yield* runTransaction(transactionBody);
      return yield* Effect.void;
    },
  );
  const rebuildGeneration: CoreSearchProjectionStoreService['rebuildGeneration'] = Effect.fn(
    'CoreSearchProjectionStore.rebuildGenerationPostgres',
  )(function* rebuildCoreSearchGeneration(input: CoreSearchProjectionInput, context: OutboxWorkerHandlerContext) {
    const command = yield* Schema.decodeUnknownEffect(CoreSearchGenerationCommandSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search generation command is invalid', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, command.projection, command, context);
    return yield* runOwnedTransaction(
      Effect.fn('CoreSearchPersistence.fencedGeneration')(function* fencedGeneration(transaction: CoreTransaction) {
        yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
          Effect.mapError(unavailable),
        );
        return yield* transactionOperations.rebuildGenerationTransaction(transaction, command, context);
      }),
    );
  });
  const invalidate: CoreSearchProjectionStoreService['invalidate'] = Effect.fn(
    'CoreSearchProjectionStore.invalidatePostgres',
  )(function* invalidateProjection(input: CoreSearchProjectionInput, context: OutboxWorkerHandlerContext) {
    const parsed = yield* Schema.decodeUnknownEffect(CoreSearchInvalidationSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search invalidation is invalid', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, parsed.projection, parsed, context);
    return yield* runOwnedTransaction(
      Effect.fn('CoreSearchPersistence.fencedInvalidation')(function* fencedInvalidation(transaction: CoreTransaction) {
        yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
          Effect.mapError(unavailable),
        );
        return yield* transactionOperations.invalidateTransaction(transaction, parsed);
      }),
    );
  });
  const applyChange: CoreSearchProjectionStoreService['applyChange'] = Effect.fn(
    'CoreSearchProjectionStore.applyChangePostgres',
  )(function* applyProjectionChange(input: CoreSearchProjectionInput, context: OutboxWorkerHandlerContext) {
    yield* requireTransactionOwnership;
    const authenticated = yield* prepareCoreSearchProjectionChange(input);
    const { changeKey, projection, ref } = authenticated;
    const fence = yield* invalidate(
      { changeKey, moduleId: ref.moduleId, projection, resourceType: ref.resourceType, tenantId: ref.tenantId },
      context,
    );
    // Ownership above guarantees this fence committed, even if body validation or the next commit fails.
    const decoded = yield* authenticated.decode;
    yield* runOwnedTransaction(
      Effect.fn('CoreSearchPersistence.fencedChange')(function* fencedChange(transaction: CoreTransaction) {
        yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
          Effect.mapError(unavailable),
        );
        yield* transactionOperations.applyMutationTransaction(
          transaction,
          decoded,
          DateTime.toDateUtc(yield* DateTime.now),
          fence.invalidationRevision,
        );
      }),
    );
    return fence;
  });

  const checkpoint: CoreSearchProjectionStoreService['checkpoint'] = Effect.fn(
    'CoreSearchProjectionStore.checkpointPostgres',
  )(function* checkpointProjection(input: CoreSearchProjectionInput, context: OutboxWorkerHandlerContext) {
    const parsed = yield* Schema.decodeUnknownEffect(CoreSearchCheckpointSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search checkpoint is invalid', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, parsed.projection, parsed, context);
    return yield* runOwnedTransaction(
      Effect.fn('CoreSearchPersistence.fencedCheckpoint')(function* fencedCheckpoint(transaction: CoreTransaction) {
        yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
          Effect.mapError(unavailable),
        );
        return yield* transactionOperations.checkpointTransaction(transaction, parsed, context);
      }),
    );
  });
  const readGeneration: CoreSearchProjectionStoreService['readGeneration'] = Effect.fn(
    'CoreSearchProjectionStore.readGenerationPostgres',
  )(function* readProjectionGeneration(input: CoreSearchProjectionInput, scope: OperationalScope) {
    const parsed = yield* decodeProjectionUnit(input);
    return yield* runOwnedTransaction((transaction) =>
      transactionOperations.readGenerationTransaction(transaction, parsed, scope),
    );
  });
  const readGenerationForWorker: CoreSearchProjectionStoreService['readGenerationForWorker'] = Effect.fn(
    'CoreSearchProjectionStore.readGenerationForWorkerPostgres',
  )(function* readWorkerGeneration(input, context) {
    const parsed = yield* decodeProjectionUnit(input);
    yield* validateCoreSearchProjectionWriter(registrations, parsed.projection, parsed, context);
    return yield* runOwnedTransaction(
      Effect.fn('CoreSearchPersistence.fencedWorkerGenerationRead')(function* fencedRead(transaction: CoreTransaction) {
        yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
          Effect.mapError(unavailable),
        );
        return yield* transactionOperations.readWorkerGenerationTransaction(transaction, parsed);
      }),
    );
  });
  const readRebuildPageForWorker: CoreSearchProjectionStoreService['readRebuildPageForWorker'] = Effect.fn(
    'CoreSearchProjectionStore.readRebuildPageForWorkerPostgres',
  )(function* readWorkerRebuildPage(input, context) {
    const request = yield* decodeRebuildPageRequest(input);
    const { limit, offset, unit } = request;
    yield* validateCoreSearchProjectionWriter(registrations, unit.projection, unit, context);
    return yield* runOwnedTransaction(
      Effect.fn('CoreSearchPersistence.fencedWorkerRebuildPage')(function* fencedPage(transaction: CoreTransaction) {
        yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
          Effect.mapError(unavailable),
        );
        yield* installTenantScope(transaction, unit.tenantId);
        const [row] = yield* transaction
          .select(generationColumns)
          .from(table)
          .where(unitPredicate(unit))
          .for('share')
          .pipe(Effect.mapError(unavailable));
        if (row === undefined || row.stagingJson === null) {
          return yield* unavailable();
        }
        const stage = yield* decodeStage(row.stagingJson);
        const state = stateIncludingStage(row, stage);
        const documentCount = yield* rebuildPageDocumentCount(
          request,
          state,
          stage.coveredActivation?.activeRevision === state.activeRevision,
        );
        const scopes = searchStructuredScopes;
        const [scope] = yield* transaction
          .select({ nextEntryOrdinal: scopes.nextEntryOrdinal, scopeId: scopes.scopeId })
          .from(scopes)
          .where(
            and(
              eq(scopes.tenantId, unit.tenantId),
              eq(scopes.sourceModuleKey, unit.moduleId),
              eq(scopes.sourceResourceType, unit.resourceType),
              eq(scopes.writerModuleKey, unit.projection.writerModuleKey),
              eq(scopes.projectionKey, unit.projection.projectionKey),
              eq(scopes.sliceKey, unit.projection.sliceKey),
              eq(scopes.generationKey, state.activeGenerationKey),
              eq(scopes.corpusKind, 'public'),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError(unavailable));
        if (scope?.nextEntryOrdinal !== documentCount) {
          return 'drift' as const;
        }
        const entries = searchStructuredEntries;
        const inScope = and(eq(entries.tenantId, unit.tenantId), eq(entries.scopeId, scope.scopeId));
        // A terminal page must also prove no extra entry sits past the sealed ordinal range.
        if (offset + limit >= documentCount) {
          const overflow = yield* transaction
            .select({ entryOrdinal: entries.entryOrdinal })
            .from(entries)
            .where(and(inScope, gte(entries.entryOrdinal, documentCount)))
            .limit(1)
            .pipe(Effect.mapError(unavailable));
          if (overflow.length !== 0) {
            return 'drift' as const;
          }
        }
        const index = searchIndexEntries;
        const rows = yield* transaction
          .select({
            resourceId: entries.resourceId,
            sourceRevision: sql<string | null>`${index.facetsJson}->>'sourceRevision'`,
          })
          .from(entries)
          .innerJoin(
            index,
            and(
              eq(index.tenantId, entries.tenantId),
              eq(index.structuredScopeId, entries.scopeId),
              eq(index.searchIndexEntryId, entries.entryId),
              eq(index.sourceResourceId, entries.resourceId),
              eq(index.deleted, false),
            ),
          )
          .where(
            and(
              inScope,
              gte(entries.entryOrdinal, offset),
              lt(entries.entryOrdinal, Math.min(documentCount, offset + limit)),
            ),
          )
          .orderBy(asc(entries.entryOrdinal))
          .limit(limit)
          .pipe(Effect.mapError(unavailable));
        return rows.length === Math.min(limit, Math.max(0, documentCount - offset)) ? rows : ('drift' as const);
      }),
    );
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
    readRebuildPageForWorker,
    rebuildGeneration,
    replace,
  });
};

/** The projection store of registrations without structured slices or morphology lexicons. */
export const makePostgresCoreSearchProjectionStore = (
  database: CoreSearchPersistenceDatabase,
  {
    enrollment,
    registrations = [],
  }: {
    readonly enrollment: DatabaseIdentityEnrollment;
    readonly registrations?: readonly CoreSearchProjectionRegistration[];
  },
): CoreSearchProjectionStoreService => makePostgresCoreSearchDeploymentStore(database, { enrollment, registrations });

/**
 * Bind deployment-owned projection registrations without exposing the Core database service. A
 * deployment with structured projections declares its slice bindings on the registrations and
 * provides `StructuredMorphologyLexicons` for morphology profiles, taken here when the layer is built.
 */
export const makeCoreSearchProjectionStoreLive = (
  registrations: readonly CoreSearchProjectionRegistration[],
): Layer.Layer<CoreSearchProjectionStore, never, CoreDatabase | DatabaseIdentityEnrollmentContext> =>
  Layer.effect(
    CoreSearchProjectionStore,
    Effect.gen(function* makeRegisteredCoreSearchProjectionStore() {
      const database = yield* CoreDatabase;
      const enrollment = yield* DatabaseIdentityEnrollmentContext;
      const structured = yield* coreSearchStructuredEnvironment();
      return makePostgresCoreSearchDeploymentStore(database, { ...structured, enrollment, registrations });
    }),
  );

export const CoreSearchProjectionStoreLive = makeCoreSearchProjectionStoreLive([]);

/**
 * The generation read of one owner transaction Core already scoped: `readGeneration(unit)` with the
 * registration and tenant checks and the result of `CoreSearchProjectionStoreService.readGeneration`
 * for the transaction's own tenant, observed inside that transaction (same snapshot as the rest of
 * its body). It opens no transaction, changes no isolation and installs no scope.
 */
export interface CoreSearchScopedGenerationReader {
  readonly readGeneration: (
    input: CoreSearchProjectionInput,
  ) => Effect.Effect<CoreSearchGenerationState, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError>;
}

/**
 * Binds the generation read of the deployment registrations to a scoped transaction; an owner's
 * scoped service factory calls it with the transaction Core gives the factory, never with an
 * executor a request supplies.
 */
export const makeCoreSearchScopedGenerationReader =
  (registrations: readonly CoreSearchProjectionRegistration[]) =>
  (transaction: ScopedTransactionExecutor): CoreSearchScopedGenerationReader => ({
    readGeneration: Effect.fn('CoreSearchScopedGeneration.read')(function* readScopedGeneration(
      input: CoreSearchProjectionInput,
    ) {
      const unit = yield* decodeProjectionUnit(input);
      if (
        unit.tenantId !== transaction.scope.tenantId ||
        findCoreSearchProjectionRegistration(registrations, unit.projection, unit) === undefined
      ) {
        return yield* unavailable();
      }
      const rows = yield* transaction
        .select(generationColumns)
        .from(searchProjectionRebuilds)
        .where(unitPredicate(unit))
        .limit(1)
        .pipe(Effect.mapError(privateQueryUnavailable));
      return yield* generationStateOf(Option.fromNullishOr(rows[0]));
    }),
  });

/** Query layer exposes its store requirement for composition at the application boundary. */
export const CoreSearchQueryRuntimeLive = Layer.effect(CoreSearchQueryRuntime, createCoreSearchQueryRuntime);
