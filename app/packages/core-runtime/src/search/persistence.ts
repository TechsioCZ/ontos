import { and, asc, count, eq, isNull, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Clock, DateTime, Effect, Layer, Option, Result, Schema } from 'effect';
import { isSqlError } from 'effect/sql/SqlError';

import { PrincipalIdSchema } from '../access/ids.ts';
import { CoreDatabase } from '../db/client.ts';
import { searchIndexEntries, searchProjectionRebuilds, searchProjectionInvalidations } from '../db/schema.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import { lockApplicationCompositionAuthority } from '../modules/application-composition-authority.ts';
import type { OperationalScope } from '../operations/context.ts';
import type { OutboxWorkerHandlerContext } from '../outbox/definition.ts';
import type {
  CoreSearchProjectionDocument,
  CoreSearchProjectionMutation,
  CoreSearchProjectionReplacement,
  CoreSearchProjectionStoreService,
  CoreSearchQuery,
  CoreSearchResourceRef,
  CoreSearchProjectionIdentity,
  CoreSearchProjectionRegistration,
  CoreSearchGenerationCommand,
  CoreSearchGenerationProgress,
  CoreSearchGenerationState,
  CoreSearchProjectionUnit,
  CoreSearchPageRequest,
  CoreSearchCheckpoint,
} from './projection.ts';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchGenerationCommandSchema,
  CoreSearchGenerationKeySchema,
  CoreSearchProjectionUnitSchema,
  CoreSearchInvalidationSchema,
  CoreSearchApplyChangeEnvelopeSchema,
  CoreSearchProjectionMutationIdentitySchema,
  CoreSearchCheckpointSchema,
  coreSearchGenerationPageFingerprint,
  coreSearchGenerationDigest,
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
  decodeCoreSearchProjectionMutation,
  decodeCoreSearchProjectionReplacement,
  validateCoreSearchProjectionWorkerContext,
} from './projection.ts';

import { coreSearchQueryMatchesScope } from './projection-store.ts';
import type { CoreSearchAuthorization } from './visibility.ts';
import { searchVisibilitySql } from './visibility.ts';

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
  facets: Schema.Array(CoreSearchFacetSchema),
  matchedRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  matchedSubjectRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  metadata: Schema.Array(CoreSearchMetadataFieldSchema),
  normalizedTemporalFacets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        validFrom: Schema.Number,
        validTo: Schema.optionalKey(Schema.Number),
        value: Schema.String,
      }),
    ),
  ),
  normalizedText: Schema.optionalKey(NormalizedSearchSurfacesSchema),
  schemaVersion: Schema.Literal('1'),
  sourceSearchableText: Schema.optionalKey(Schema.Array(Schema.String)),
  subjectRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  temporalFacets: Schema.optionalKey(Schema.Array(CoreSearchTemporalFacetSchema)),
  temporalSearchableText: Schema.optionalKey(
    Schema.Array(CoreSearchTemporalSearchableTextSchema).check(Schema.isMaxLength(100)),
  ),
});
const ProjectionUnitKeySchema = Schema.fromJsonString(Schema.Array(Schema.String));

type PersistedDocumentPayload = typeof PersistedDocumentPayloadSchema.Type;
type MutablePersistedDocumentPayload = {
  -readonly [Key in keyof PersistedDocumentPayload]: PersistedDocumentPayload[Key];
};
type CoreSearchPersistenceDatabase = Readonly<{
  executor: CoreDatabaseExecutor;
}>;
type CoreSearchProjectionInput = Parameters<CoreSearchProjectionStoreService['apply']>[0];
type CoreSearchPersistenceCause = typeof Schema.Unknown.Type;
type SearchIndexEntry = typeof searchIndexEntries.$inferSelect;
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
const payload = (document: CoreSearchProjectionDocument): PersistedDocumentPayload => {
  const persisted: MutablePersistedDocumentPayload = {
    archived: document.archived,
    facets: document.facets,
    metadata: document.metadata,
    normalizedTemporalFacets: (document.temporalFacets ?? []).map((value) => ({
      key: value.key,
      value: value.value,
      ...normalizedPeriod(value),
    })),
    normalizedText: {
      aliases: (document.aliases ?? []).map((alias) => ({
        searchableText: alias.searchableText.map(normalize),
        temporalSearchableText: (alias.temporalSearchableText ?? []).map((value) => ({
          ...normalizedPeriod(value),
          value: normalize(value.value),
        })),
      })),
      searchableText: document.searchableText.map(normalize),
      temporalSearchableText: (document.temporalSearchableText ?? []).map((value) => ({
        ...normalizedPeriod(value),
        value: normalize(value.value),
      })),
      title: normalize(document.title),
    },
    schemaVersion: '1',
    sourceSearchableText: document.searchableText,
  };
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
    normalizedTemporalFacets: _leftPeriods,
    normalizedText: _left,
    sourceSearchableText: _leftText,
    ...leftPayload
  } = left;
  const {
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
const StageStateSchema = Schema.Struct({
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  documentCount: storedCount,
  expectedActiveRevision: storedVersion,
  expectedDocumentCount: Schema.optionalKey(storedCount),
  expectedInvalidationRevision: storedVersion,
  generationKey: CoreSearchGenerationKeySchema,
  lastPageFingerprint: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  nextPage: storedCount,
  rebuildVersion: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
});
type StageState = typeof StageStateSchema.Type;
const decodeStage = (input: CoreSearchPersistenceCause) =>
  Schema.decodeUnknownEffect(StageStateSchema)(input).pipe(Effect.mapError(unavailable));

const unitPredicate = (unit: ProjectionUnit) => {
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

/** JSON arrays, temporal intervals and NFKC substring semantics have no Drizzle builder operation.
 * These parameterized predicates run over the authorized relation, never over a capped page.
 */
const searchMatchSql = (
  input: CoreSearchQuery,
  authorization: CoreSearchAuthorization | undefined,
  matchingAt: number,
) => {
  if (input.projection === undefined) {
    return input.includeArchived ? undefined : sql`(${searchIndexEntries.facetsJson}->>'archived')::boolean = false`;
  }
  const hidden = new Set(authorization?.hiddenTextFields);
  const needle = normalize(input.query);
  const at = input.effectiveAt === undefined ? matchingAt : DateTime.toEpochMillis(input.effectiveAt);
  // Normalize once with the SAME JavaScript NFKC/und-lowercase implementation as the legacy
  // runtime. PostgreSQL lower()/ICU locale/version is not an interchangeable normalization proof.
  const surfaces = sql`${searchIndexEntries.facetsJson}->'normalizedText'`;
  const visibleTitle = hidden.has('title') ? sql`false` : sql`strpos(${surfaces}->>'title', ${needle}) > 0`;
  const visibleBody = hidden.has('searchableText')
    ? sql`false`
    : sql`exists (select 1 from jsonb_array_elements_text(${surfaces}->'searchableText') as text(value) where strpos(text.value, ${needle}) > 0)`;
  const temporalText = (values: ReturnType<typeof sql>) =>
    hidden.has('temporalSearchableText')
      ? sql`false`
      : sql`exists (
    select 1 from jsonb_array_elements(coalesce(${values}, '[]'::jsonb)) as temporal(value)
    where (temporal.value->>'validFrom')::numeric <= ${at}
      and (temporal.value->>'validTo' is null or ${at} < (temporal.value->>'validTo')::numeric)
      and strpos(temporal.value->>'value', ${needle}) > 0
  )`;
  const aliasStatic = hidden.has('searchableText')
    ? sql`false`
    : sql`exists (select 1 from jsonb_array_elements_text(alias.value->'searchableText') as text(value) where strpos(text.value, ${needle}) > 0)`;
  const aliasTemporal = temporalText(sql`alias.value->'temporalSearchableText'`);
  const documentTemporal = temporalText(sql`${surfaces}->'temporalSearchableText'`);
  const aliases = sql`exists (
    select 1 from jsonb_array_elements(coalesce(${surfaces}->'aliases', '[]'::jsonb)) as alias(value)
    where ${aliasStatic} or ${aliasTemporal}
  )`;
  const facets = (input.facets ?? []).flatMap(({ key, values }) =>
    values.map(
      (value) => sql`(
    exists (select 1 from jsonb_array_elements(${searchIndexEntries.facetsJson}->'facets') as facet(value)
      where facet.value->>'key' = ${key} and (facet.value->'values') @> ${Result.getOrThrow(encodeProjectionUnitKey([value]))}::jsonb)
    or exists (
      select 1 from jsonb_array_elements(coalesce(${searchIndexEntries.facetsJson}->'normalizedTemporalFacets', '[]'::jsonb)) as facet(value)
      where facet.value->>'key' = ${key} and facet.value->>'value' = ${value}
        and (facet.value->>'validFrom')::numeric <= ${at}
        and (facet.value->>'validTo' is null or ${at} < (facet.value->>'validTo')::numeric)
    )
  )`,
    ),
  );
  return and(
    input.includeArchived ? undefined : sql`(${searchIndexEntries.facetsJson}->>'archived')::boolean = false`,
    input.mode === 'browse' || input.projection === undefined
      ? undefined
      : sql`(${surfaces} is null or ${visibleTitle} or ${visibleBody} or ${documentTemporal} or ${aliases})`,
    ...facets,
  );
};

const rowMatchesDocument = (
  row: SearchIndexEntry,
  document: CoreSearchProjectionDocument,
): Result.Result<boolean, CoreSearchProjectionInvalid> =>
  decodePersistedPayload(row.facetsJson).pipe(
    Result.map(
      (persistedPayload) =>
        !row.deleted &&
        row.legalEntityId === (document.selectedLegalEntityId ?? null) &&
        row.title === document.title &&
        row.bodyText === bodyText(document) &&
        (row.writerModuleKey === '' ||
          (persistedPayload.sourceSearchableText !== undefined &&
            persistedPayload.sourceSearchableText.length === document.searchableText.length &&
            persistedPayload.sourceSearchableText.every((text, index) => text === document.searchableText[index]))) &&
        persistedPayloadEquivalence(persistedPayload, payload(document)),
    ),
    Result.mapError((cause) => invalid('Core Search persisted payload is invalid', cause)),
  );

const persistedDeleteMutation = (
  row: SearchIndexEntry,
  projectionVersion: string,
): Extract<
  CoreSearchProjectionMutation,
  {
    readonly kind: 'delete';
  }
> => {
  const mutation = decodeCoreSearchProjectionMutation({
    kind: 'delete',
    projectionVersion,
    ref: {
      moduleId: row.sourceModuleKey,
      resourceId: row.sourceResourceId,
      resourceType: row.sourceResourceType,
      tenantId: row.tenantId,
    },
  });
  if (mutation.kind !== 'delete') {
    throw invalid('Core Search persisted resource reference is invalid');
  }
  return mutation;
};

/**
 * `body_text` is the normalized title followed by the normalized searchable text (`bodyText()`), so
 * the title portion is recovered exactly. A denied title is then absent from the document instead of
 * being re-read as searchable text, and no stored row has to change shape (O25).
 */
const searchableTextOfRow = (row: SearchIndexEntry): readonly string[] => {
  const normalizedTitle = normalize(row.title);
  let remainder = row.bodyText;
  if (row.bodyText.startsWith(`${normalizedTitle}\n`)) {
    remainder = row.bodyText.slice(normalizedTitle.length + 1);
  } else if (row.bodyText === normalizedTitle) {
    remainder = '';
  }
  return remainder.length === 0 ? [] : [remainder];
};

const decodeRow = (row: SearchIndexEntry): CoreSearchProjectionDocument => {
  const decoded = Result.getOrThrow(
    decodePersistedPayload(row.facetsJson).pipe(
      Result.mapError((cause) => invalid('Core Search persisted payload is invalid', cause)),
    ),
  );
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
  if (decoded.subjectRef !== undefined) {
    document.subjectRef = decoded.subjectRef;
  }
  if (decoded.temporalFacets !== undefined) {
    document.temporalFacets = decoded.temporalFacets;
  }
  if (decoded.temporalSearchableText !== undefined) {
    document.temporalSearchableText = decoded.temporalSearchableText;
  }
  const mutation = decodeCoreSearchProjectionMutation({
    document,
    kind: 'upsert',
  });
  if (mutation.kind !== 'upsert') {
    throw invalid('Core Search persisted document is invalid');
  }
  return mutation.document;
};

const decodeMutation = (input: CoreSearchProjectionInput) =>
  Effect.try({
    catch: (error) =>
      Schema.is(CoreSearchProjectionInvalid)(error)
        ? error
        : invalid('Core Search mutation does not match its declared contract', error),
    try: () => decodeCoreSearchProjectionMutation(input),
  });

const decodeReplacement = (input: CoreSearchProjectionInput) =>
  Effect.try({
    catch: (error) =>
      Schema.is(CoreSearchProjectionInvalid)(error)
        ? error
        : invalid('Core Search replacement does not match its declared contract', error),
    try: () => decodeCoreSearchProjectionReplacement(input),
  });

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

const initialGenerationStage = (
  command: Extract<
    CoreSearchGenerationCommand,
    {
      readonly kind: 'begin';
    }
  >,
): StageState => {
  const stage = {
    digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST,
    documentCount: 0,
    expectedActiveRevision: command.expectedActiveRevision,
    expectedInvalidationRevision: command.expectedInvalidationRevision,
    generationKey: command.generationKey,
    nextPage: 0,
    rebuildVersion: command.rebuildVersion,
  };
  return command.expectedDocumentCount === undefined
    ? stage
    : {
        ...stage,
        expectedDocumentCount: command.expectedDocumentCount,
      };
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

const coreSearchReadTransaction = {
  accessMode: 'read only',
  isolationLevel: 'repeatable read',
} satisfies Parameters<CoreTransaction['setTransaction']>[0];

const makeTransactionOperations = (registrations: readonly CoreSearchProjectionRegistration[]) => {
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

  const persistUpsert = Effect.fn('CoreSearchPersistence.persistUpsert')(function* persistUpsertEffect(
    transaction: CoreTransaction,
    document: CoreSearchProjectionDocument,
    updatedAt: Date,
    location: ProjectionLocation = projectionLocation(),
  ) {
    const current = yield* currentRow(transaction, document.ref, location);
    const version = BigInt(document.projectionVersion);
    if (Option.isSome(current)) {
      const existing = current.value;
      if (existing.projectionVersion > version) {
        return false;
      }
      if (existing.projectionVersion === version) {
        if (!(yield* Effect.fromResult(rowMatchesDocument(existing, document)))) {
          return yield* invalid('Core Search mutation reuses a version for different content');
        }
        return false;
      }
      const query = transaction
        .update(searchIndexEntries)
        .set({
          bodyText: bodyText(document),
          deleted: false,
          facetsJson: payload(document),
          legalEntityId: document.selectedLegalEntityId ?? null,
          projectionVersion: version,
          title: document.title,
          updatedAt,
        })
        .where(eq(searchIndexEntries.searchIndexEntryId, existing.searchIndexEntryId));
      yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
      return true;
    }
    const query = transaction.insert(searchIndexEntries).values({
      ...location,
      bodyText: bodyText(document),
      deleted: false,
      facetsJson: payload(document),
      legalEntityId: document.selectedLegalEntityId ?? null,
      projectionVersion: version,
      sourceModuleKey: document.ref.moduleId,
      sourceResourceId: document.ref.resourceId,
      sourceResourceType: document.ref.resourceType,
      tenantId: document.ref.tenantId,
      title: document.title,
    });
    yield* query.execute.bind(query)().pipe(Effect.mapError(unavailable));
    return true;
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
      return false;
    }
    if (Option.isSome(current) && current.value.projectionVersion === version) {
      if (!current.value.deleted) {
        return yield* invalid('Core Search mutation reuses a version for different content');
      }
      return false;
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
      return true;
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
    return true;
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
      (row) => persistDelete(transaction, persistedDeleteMutation(row, replacement.rebuildVersion), updatedAt),
      {
        concurrency: 1,
        discard: true,
      },
    );
    yield* persistRebuildFloor(transaction, replacement, fingerprint, updatedAt);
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
      if (mutation.projection !== undefined) {
        const prior = yield* currentRow(transaction, ref, location);
        if (Option.isSome(prior) && prior.value.projectionVersion > version) {
          return yield* invalid('Core Search registered change is older than its persisted technical version');
        }
      }
      const applied =
        mutation.kind === 'upsert'
          ? yield* persistUpsert(transaction, mutation.document, updatedAt, location)
          : yield* persistDelete(transaction, mutation, updatedAt, location);
      if (applied && Option.isSome(rebuild)) {
        const query = transaction
          .update(searchProjectionRebuilds)
          .set({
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
    ) {
      if (
        command.generationKey === active.activeGenerationKey ||
        BigInt(command.expectedActiveRevision) !== active.activeRevision ||
        BigInt(command.expectedInvalidationRevision) !== active.invalidationRevision ||
        BigInt(command.rebuildVersion) <= active.latestProjectionVersion
      ) {
        return yield* invalid('Core Search generation begin has a stale active fence or version');
      }
      if (active.stagingJson !== null) {
        const stage = yield* decodeStage(active.stagingJson);
        if (stage.generationKey === command.generationKey) {
          if (
            stage.rebuildVersion !== command.rebuildVersion ||
            stage.expectedDocumentCount !== command.expectedDocumentCount ||
            stage.expectedActiveRevision !== command.expectedActiveRevision ||
            stage.expectedInvalidationRevision !== command.expectedInvalidationRevision
          ) {
            return yield* invalid('Core Search generation identity is reused for different coverage');
          }
          return generationProgress(stage, active.activeRevision, 'staging');
        }
        // A fresh generation at current fences supersedes incomplete staging, never active rows.
      }
      const stage = initialGenerationStage(command);
      yield* transaction
        .update(searchProjectionRebuilds)
        .set({
          stagingJson: stage,
        })
        .where(unitPredicate(command))
        .pipe(Effect.mapError(unavailable));
      return generationProgress(stage, active.activeRevision, 'staging');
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
    ) {
      const fingerprint = coreSearchGenerationPageFingerprint(command.documents);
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
      yield* Effect.forEach(
        command.documents,
        Effect.fn('CoreSearchPersistence.stageDocument')(function* stageDocument(
          document: CoreSearchProjectionDocument,
        ) {
          yield* Effect.fromResult(validateCoreSearchProjectionDocument(document, command));
          if (BigInt(document.projectionVersion) > BigInt(stage.rebuildVersion)) {
            return yield* invalid('Core Search staged document exceeds the generation version');
          }
          const prior = yield* currentRow(transaction, document.ref, stagedLocation);
          if (Option.isSome(prior)) {
            return yield* invalid('Core Search generation contains a duplicate source resource');
          }
          yield* persistUpsert(transaction, document, DateTime.toDateUtc(yield* DateTime.now), stagedLocation);
          return yield* Effect.void;
        }),
        {
          concurrency: 1,
          discard: true,
        },
      );
      const next: StageState = {
        ...stage,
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
      // Registration owns the proof decoder and Current owner inventory/change reconciliation.
      // Neither a page count nor a caller boolean is authority to activate a destructive replacement.
      yield* registration.validateCoverage(
        {
          ...command,
          documentCount: stage.documentCount,
          rebuildVersion: stage.rebuildVersion,
        },
        context,
      );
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
          stagingJson: stage,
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
      if (command.kind === 'begin') {
        return yield* beginGenerationTransaction(transaction, command, active);
      }
      const stage = yield* decodeStage(active.stagingJson);
      if (stage.generationKey !== command.generationKey) {
        return yield* invalid('Core Search generation does not match the staged scope');
      }
      if (active.activeGenerationKey === command.generationKey) {
        if (
          command.kind === 'activate' &&
          command.expectedDigest === active.fingerprint &&
          command.expectedDocumentCount === stage.documentCount &&
          command.expectedActiveRevision === stage.expectedActiveRevision &&
          command.expectedInvalidationRevision === stage.expectedInvalidationRevision &&
          active.activeRevision === BigInt(stage.expectedActiveRevision) + 1n &&
          active.invalidationRevision.toString() === stage.expectedInvalidationRevision
        ) {
          const activated: CoreSearchGenerationProgress = {
            ...generationProgress(stage, active.activeRevision, 'staging'),
            status: 'active',
          };
          return activated;
        }
        return yield* invalid('Core Search generation is already active');
      }
      if (
        BigInt(stage.expectedActiveRevision) !== active.activeRevision ||
        BigInt(stage.expectedInvalidationRevision) !== active.invalidationRevision
      ) {
        return yield* invalid('Core Search active projection changed during generation; rebuild must be reconciled');
      }
      return command.kind === 'stage'
        ? yield* stageGenerationTransaction(transaction, command, active, stage)
        : yield* activateGenerationTransaction(transaction, command, active, stage, context);
    },
  );
  const invalidateTransaction = Effect.fn('CoreSearchPersistence.invalidateTransaction')(
    function* invalidateTransactionEffect(
      transaction: CoreTransaction,
      input: typeof CoreSearchInvalidationSchema.Type,
    ) {
      yield* installTenantScope(transaction, input.tenantId);
      yield* lockProjectionUnit(transaction, input.tenantId, input.moduleId, input.resourceType, input.projection);
      yield* ensureProjectionUnit(transaction, input);
      const existing = yield* transaction
        .select()
        .from(searchProjectionInvalidations)
        .where(and(invalidationPredicate(input), eq(searchProjectionInvalidations.changeKey, input.changeKey)))
        .pipe(Effect.mapError(unavailable));
      if (existing[0] !== undefined) {
        return {
          invalidationRevision: existing[0].revision.toString(),
        };
      }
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
  const checkpointTransaction = Effect.fn('CoreSearchPersistence.checkpointTransaction')(
    function* checkpointTransactionEffect(
      transaction: CoreTransaction,
      input: CoreSearchCheckpoint,
      context: OutboxWorkerHandlerContext,
    ) {
      yield* installTenantScope(transaction, input.tenantId);
      yield* lockProjectionUnit(transaction, input.tenantId, input.moduleId, input.resourceType, input.projection);
      const current = yield* currentRebuild(transaction, input);
      if (
        Option.isNone(current) ||
        current.value.activeRevision.toString() !== input.expectedActiveRevision ||
        current.value.invalidationRevision.toString() !== input.expectedInvalidationRevision
      ) {
        return yield* invalid('Core Search checkpoint lost its active or invalidation fence');
      }
      const active = current.value;
      const registration = findCoreSearchProjectionRegistration(registrations, input.projection, input);
      if (registration === undefined) {
        return yield* invalid('Core Search checkpoint writer is not registered');
      }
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
            eq(searchIndexEntries.generationKey, active.activeGenerationKey),
            eq(searchIndexEntries.deleted, false),
          ),
        )
        .pipe(Effect.mapError(unavailable));
      const documentCount = totals[0]?.total;
      if (documentCount === undefined) {
        return yield* unavailable();
      }
      yield* registration.validateCoverage(
        {
          ...input,
          documentCount,
          expectedDigest: active.fingerprint,
          generationKey: active.activeGenerationKey,
          kind: 'checkpoint',
          rebuildVersion: active.rebuildVersion.toString(),
        },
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
        .where(unitPredicate(input))
        .pipe(Effect.mapError(unavailable));
      return {
        ...generationState(active),
        coverageVerified: true,
        coveredInvalidationRevision: active.invalidationRevision.toString(),
      };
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
      yield* installOperationalScope(transaction, scope).pipe(
        Effect.catchTag('OperationContextUnavailable', (failure) => Effect.fail(unavailable(failure))),
      );
      const current = yield* currentRebuild(transaction, input);
      if (Option.isNone(current)) {
        return {
          activeGenerationKey: 'live',
          activeRevision: '0',
          coverageVerified: false,
          coveredInvalidationRevision: '0',
          invalidationRevision: '0',
          latestProjectionVersion: '0',
          rebuildVersion: '0',
        };
      }
      const active = current.value;
      if (active.stagingJson === null) {
        return generationState(active);
      }
      const stage = yield* decodeStage(active.stagingJson);
      const progress: CoreSearchGenerationProgress = {
        activeRevision: active.activeRevision.toString(),
        digest: stage.digest,
        documentCount: stage.documentCount,
        generationKey: stage.generationKey,
        nextPage: stage.nextPage,
        status: stage.generationKey === active.activeGenerationKey ? 'active' : 'staging',
      };
      return {
        ...generationState(active),
        stage: progress,
      };
    },
  );

  const prepareQueryRelation = Effect.fn('CoreSearchPersistence.prepareQueryRelation')(
    function* prepareQueryRelationEffect(
      transaction: CoreTransaction,
      input: CoreSearchQuery,
      scope: OperationalScope,
      authorization: CoreSearchAuthorization | undefined,
      matchingAt: number,
    ) {
      if (
        !coreSearchQueryMatchesScope(input, scope) ||
        (input.projection !== undefined &&
          findCoreSearchProjectionRegistration(registrations, input.projection, input) === undefined)
      ) {
        return yield* unavailable();
      }
      yield* installOperationalScope(transaction, scope).pipe(
        Effect.catchTag('OperationContextUnavailable', (failure) => Effect.fail(unavailable(failure))),
      );
      // Existing Party request roles intentionally have no projection administration privilege.
      const rebuild = input.projection === undefined ? Option.none() : yield* currentRebuild(transaction, input);
      if (
        input.projection !== undefined &&
        (Option.isNone(rebuild) ||
          !rebuild.value.coverageVerified ||
          rebuild.value.invalidationRevision > rebuild.value.coveredInvalidationRevision)
      ) {
        return yield* unavailable();
      }
      const location = projectionLocation(
        input.projection,
        Option.isSome(rebuild) ? rebuild.value.activeGenerationKey : 'live',
      );
      const listAccess = authorization?.listAccess;
      return {
        activeRevision: Option.isSome(rebuild) ? rebuild.value.activeRevision.toString() : '0',
        invalidationRevision: Option.isSome(rebuild) ? rebuild.value.invalidationRevision.toString() : '0',
        predicate: and(
          eq(searchIndexEntries.deleted, false),
          eq(searchIndexEntries.writerModuleKey, location.writerModuleKey),
          eq(searchIndexEntries.projectionKey, location.projectionKey),
          eq(searchIndexEntries.sliceKey, location.sliceKey),
          eq(searchIndexEntries.generationKey, location.generationKey),
          searchMatchSql(input, authorization, matchingAt),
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
      );
      const rows = yield* transaction
        .select()
        .from(searchIndexEntries)
        .where(relation.predicate)
        .pipe(Effect.mapError(unavailable));
      return yield* Effect.try({
        catch: unavailable,
        try: () => rows.map(decodeRow),
      });
    },
  );
  const queryPageTransaction = Effect.fn('CoreSearchPersistence.queryPageTransaction')(
    function* queryPageTransactionEffect(
      transaction: CoreTransaction,
      request: CoreSearchPageRequest,
      scope: OperationalScope,
      authorization: CoreSearchAuthorization | undefined,
      matchingAt: number,
    ) {
      if (request.query.projection === undefined) {
        return yield* invalid('Core Search paged queries require a registered projection');
      }
      yield* transaction.setTransaction(coreSearchReadTransaction).pipe(Effect.mapError(unavailable));
      const relation = yield* prepareQueryRelation(transaction, request.query, scope, authorization, matchingAt);
      if (
        request.after !== undefined &&
        (request.after.activeRevision !== relation.activeRevision ||
          request.after.invalidationRevision !== relation.invalidationRevision)
      ) {
        return yield* invalid('Core Search continuation belongs to a changed projection generation');
      }
      // SQL C collation defines a stable keyset order independent of the process locale.
      const title = sql`${searchIndexEntries.title} collate "C"`;
      const resource = sql`${searchIndexEntries.sourceResourceId} collate "C"`;
      const titleHidden = authorization?.hiddenTextFields?.includes('title') === true;
      const { after } = request;
      let keyset: SQL | undefined;
      if (after !== undefined) {
        keyset = titleHidden
          ? sql`${resource} > ${after.resourceId} collate "C"`
          : sql`(${title}, ${resource}) > (${after.title} collate "C", ${after.resourceId} collate "C")`;
      }
      const unmigrated = yield* transaction
        .select({
          total: count(),
        })
        .from(searchIndexEntries)
        .where(and(relation.predicate, sql`${searchIndexEntries.facetsJson}->'normalizedText' is null`))
        .pipe(Effect.mapError(unavailable));
      if ((unmigrated[0]?.total ?? 0) > 0) {
        return yield* unavailable();
      }
      const { rows, totals } = yield* Effect.all(
        {
          rows: transaction
            .select()
            .from(searchIndexEntries)
            .where(and(relation.predicate, keyset))
            .orderBy(...(titleHidden ? [asc(resource)] : [asc(title), asc(resource)]))
            .limit(request.pageSize + 1)
            .pipe(Effect.mapError(unavailable)),
          totals: transaction
            .select({
              total: count(),
            })
            .from(searchIndexEntries)
            .where(relation.predicate)
            .pipe(Effect.mapError(unavailable)),
        },
        {
          concurrency: 1,
        },
      );
      const documents = yield* Effect.try({
        catch: unavailable,
        try: () => rows.slice(0, request.pageSize).map(decodeRow),
      });
      const total = totals[0]?.total;
      if (total === undefined || !Number.isSafeInteger(total)) {
        return yield* unavailable();
      }
      const last = documents.at(-1);
      return rows.length <= request.pageSize || last === undefined
        ? {
            documents,
            total,
          }
        : {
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
    checkpointTransaction,
    decodeMutation,
    decodeReplacement,
    invalidateTransaction,
    queryCandidatesTransaction,
    queryPageTransaction,
    readGenerationTransaction,
    rebuildGenerationTransaction,
    replaceProjectionTransaction,
  });
};

export const makePostgresCoreSearchProjectionStore = (
  database: CoreSearchPersistenceDatabase,
  registrations: readonly CoreSearchProjectionRegistration[] = [],
): CoreSearchProjectionStoreService => {
  const transactionOperations = makeTransactionOperations(registrations);
  const runTransaction = <Value, Failure>(body: (transaction: CoreTransaction) => Effect.Effect<Value, Failure>) =>
    database.executor.transaction(body).pipe(
      Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
      Effect.catchTag('SqlError', (failure) => Effect.fail(unavailable(failure))),
    );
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
    const documents = yield* runTransaction(transactionBody);
    return yield* Schema.decodeEffect(Schema.Array(CoreSearchProjectionDocumentSchema))(documents).pipe(
      Effect.mapError(unavailable),
    );
  });
  const queryPage: CoreSearchProjectionStoreService['queryPage'] = (input, scope, authorization, matchingAt) =>
    runTransaction((transaction) =>
      transactionOperations.queryPageTransaction(transaction, input, scope, authorization, matchingAt),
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
    return yield* runTransaction(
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
    return yield* runTransaction(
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
    const parsed = yield* Schema.decodeUnknownEffect(CoreSearchApplyChangeEnvelopeSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search change is invalid', cause)));
    const mutation = yield* Schema.decodeUnknownEffect(CoreSearchProjectionMutationIdentitySchema)(
      parsed.mutation,
    ).pipe(Effect.mapError((cause) => invalid('Core Search change identity is invalid', cause)));
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    if (mutation.projection === undefined) {
      return yield* invalid('Core Search applyChange requires a registered projection');
    }
    // This transaction commits independently. A later validation, mutation or commit failure leaves
    // a known invalidation visible to every query instead of returning stale positives.
    return yield* invalidate(
      {
        changeKey: parsed.changeKey,
        moduleId: ref.moduleId,
        projection: mutation.projection,
        resourceType: ref.resourceType,
        tenantId: ref.tenantId,
      },
      context,
    ).pipe(
      Effect.flatMap(
        Effect.fn('CoreSearchPersistence.applyAfterInvalidation')(function* applyAfterInvalidation(fence: {
          readonly invalidationRevision: string;
        }) {
          const decoded = yield* transactionOperations.decodeMutation(parsed.mutation);
          yield* runTransaction(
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
        }),
      ),
    );
  });
  const checkpoint: CoreSearchProjectionStoreService['checkpoint'] = Effect.fn(
    'CoreSearchProjectionStore.checkpointPostgres',
  )(function* checkpointProjection(input: CoreSearchProjectionInput, context: OutboxWorkerHandlerContext) {
    const parsed = yield* Schema.decodeUnknownEffect(CoreSearchCheckpointSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search checkpoint is invalid', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, parsed.projection, parsed, context);
    return yield* runTransaction(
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
    const parsed = yield* Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search projection unit is invalid', cause)));
    return yield* runTransaction((transaction) =>
      transactionOperations.readGenerationTransaction(transaction, parsed, scope),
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
    rebuildGeneration,
    replace,
  });
};

export const CoreSearchProjectionStoreLive = Layer.effect(
  CoreSearchProjectionStore,
  Effect.gen(function* makeCoreSearchProjectionStoreLive() {
    const database = yield* CoreDatabase;
    return makePostgresCoreSearchProjectionStore(database);
  }),
);

/** Query layer exposes its store requirement for composition at the application boundary. */
export const CoreSearchQueryRuntimeLive = Layer.effect(CoreSearchQueryRuntime, createCoreSearchQueryRuntime);
