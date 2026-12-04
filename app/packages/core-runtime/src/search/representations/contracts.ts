import { Array as Arr, Match, Order, Result, Schema } from 'effect';
import { LegalEntityIdSchema, TenantIdSchema } from '../../access/ids.ts';

import { MediaAssetRefSchema } from '../../resources/media-asset.ts';
import { MediaByteSizeSchema, MediaContentSha256Schema } from '../../media/public-contract.ts';
import { CoreSearchResourceRefSchema } from '../projection.ts';

const reference = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500));
const position = Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }));
const ordinal = Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 1 }));

const resourceKeyCodec = Schema.fromJsonString(
  Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]),
);
export const representationResourceKey = (
  ref: Readonly<Record<'tenantId' | 'moduleId' | 'resourceType' | 'resourceId', string>>,
): string =>
  Result.getOrThrow(
    Schema.encodeResult(resourceKeyCodec)([ref.tenantId, ref.moduleId, ref.resourceType, ref.resourceId]),
  );

export const RepresentationFormatSchema = Schema.Literals([
  'jpeg',
  'png',
  'webp',
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'txt',
  'csv',
  'odt',
  'html',
]);
export type RepresentationFormat = typeof RepresentationFormatSchema.Type;

export const RepresentationKindSchema = Schema.Literals([
  'text_extraction',
  'ocr',
  'visual',
  'text_embedding',
  'image_embedding',
  'model_description',
  'human_metadata',
]);
export type RepresentationKind = typeof RepresentationKindSchema.Type;

/** None of these origins is an owner-confirmed business fact. */
export const RepresentationProvenanceSchema = Schema.Literals([
  'original_content',
  'human_metadata',
  'machine_extraction',
  'model_inference',
]);
export type RepresentationProvenance = typeof RepresentationProvenanceSchema.Type;

export const RepresentationScopeSchema = Schema.Struct({
  consumerId: reference.pipe(Schema.brand('RepresentationConsumerId')),
  fieldScopeRef: reference,
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  purposeRef: reference,
  tenantId: TenantIdSchema,
});
export type RepresentationScope = typeof RepresentationScopeSchema.Type;

const ownerRef = CoreSearchResourceRefSchema.check(
  Schema.makeFilter((ref) =>
    ref.resourceType.startsWith(`${ref.moduleId}.`) ? undefined : 'A resource type must name its owner module',
  ),
);
const ownerBasis = Schema.Struct({ resourceRef: ownerRef, revision: reference });

export const RepresentationSourceBasisSchema = Schema.Struct({
  media: Schema.Struct({
    byteSize: MediaByteSizeSchema,
    contentSha256: MediaContentSha256Schema,
    resourceRef: MediaAssetRefSchema,
    revision: Schema.Literal(1),
  }),
  /** Link, assignment and metadata revisions that affect this particular representation. */
  ownerBasis: Schema.Array(ownerBasis).check(Schema.isMaxLength(100)),
  resourceRef: ownerRef,
  sourceRevision: reference,
}).check(
  Schema.makeFilter((source) =>
    source.media.resourceRef.tenantId === source.resourceRef.tenantId &&
    source.ownerBasis.every(({ resourceRef }) => resourceRef.tenantId === source.resourceRef.tenantId)
      ? undefined
      : 'Source, Media V1 and owner dependencies must belong to the same tenant',
  ),
  Schema.makeFilter((source) =>
    source.resourceRef.moduleId !== 'core.media' ||
    (source.resourceRef.resourceType === 'core.media.asset' &&
      source.resourceRef.resourceId === source.media.resourceRef.resourceId &&
      source.sourceRevision === '1')
      ? undefined
      : 'A Core Media source is the exact asset at logical V1',
  ),
  Schema.makeFilter((source) =>
    new Set(source.ownerBasis.map(({ resourceRef }) => representationResourceKey(resourceRef))).size ===
    source.ownerBasis.length
      ? undefined
      : 'Each owner dependency has one exact revision',
  ),
);
export type RepresentationSourceBasis = typeof RepresentationSourceBasisSchema.Type;

export const RepresentationGenerationSchema = Schema.Struct({
  extractorId: reference.pipe(Schema.brand('RepresentationExtractorId')),
  extractorVersion: reference,
  projectionGeneration: reference,
});
export type RepresentationGeneration = typeof RepresentationGenerationSchema.Type;

const provenanceMatchesKind = (kind: RepresentationKind, provenance: RepresentationProvenance): boolean =>
  Match.value(kind).pipe(
    Match.whenOr('text_extraction', 'ocr', () => provenance === 'machine_extraction'),
    Match.when('human_metadata', () => provenance === 'human_metadata'),
    Match.when('visual', () => provenance === 'original_content'),
    Match.whenOr('text_embedding', 'image_embedding', 'model_description', () => provenance === 'model_inference'),
    Match.exhaustive,
  );

export const RepresentationIdentitySchema = Schema.Struct({
  actualLocale: Schema.optionalKey(reference),
  format: RepresentationFormatSchema,
  generation: RepresentationGenerationSchema,
  kind: RepresentationKindSchema,
  provenance: RepresentationProvenanceSchema,
  scope: RepresentationScopeSchema,
  source: RepresentationSourceBasisSchema,
}).check(
  Schema.makeFilter(({ scope, source }) =>
    scope.tenantId === source.resourceRef.tenantId ? undefined : 'Representation scope must match its source tenant',
  ),
  Schema.makeFilter(({ kind, provenance }) =>
    provenanceMatchesKind(kind, provenance) ? undefined : 'Representation origin must match its producing capability',
  ),
);
export type RepresentationIdentity = typeof RepresentationIdentitySchema.Type;

const spanFields = { end: position, offsetUnit: Schema.Literal('utf16_code_unit'), start: position };
const validSpan = ({ end, start }: { readonly end: number; readonly start: number }) =>
  start <= end ? undefined : 'A source span must not run backwards';
const region = Schema.Struct({
  height: ordinal,
  width: ordinal,
  x: position,
  y: position,
});

export const RepresentationLocatorSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('text_span'), ...spanFields }).check(Schema.makeFilter(validSpan)),
  Schema.Struct({
    column: position,
    kind: Schema.Literal('csv_cell'),
    record: position,
    ...spanFields,
  }).check(Schema.makeFilter(validSpan)),
  Schema.Struct({
    kind: Schema.Literal('image_region'),
    pixelRegion: region,
  }),
  Schema.Struct({
    kind: Schema.Literal('pdf_region'),
    page: ordinal,
    /** Coordinates require the actual renderer's coordinate-system reference. */
    regionRef: Schema.optionalKey(reference),
  }),
  Schema.Struct({
    block: position,
    cell: Schema.optionalKey(position),
    kind: Schema.Literal('docx_block'),
    packagePart: reference,
    row: Schema.optionalKey(position),
  }),
  Schema.Struct({ cell: reference, kind: Schema.Literal('xlsx_cell'), sheet: reference }),
  Schema.Struct({
    drawingElementId: reference.pipe(Schema.brand('RepresentationDrawingElementId')),
    kind: Schema.Literal('pptx_shape'),
    slide: ordinal,
  }),
  Schema.Struct({
    block: position,
    cell: Schema.optionalKey(position),
    kind: Schema.Literal('odt_block'),
    row: Schema.optionalKey(position),
  }),
  Schema.Struct({ elementRef: reference, kind: Schema.Literal('html_text'), ...spanFields }).check(
    Schema.makeFilter(validSpan),
  ),
]);
export type RepresentationLocator = typeof RepresentationLocatorSchema.Type;

/**
 * An extraction observation, deliberately not a domain fact or a numeric owner predicate. `interpretation` is
 * always `unverified`: the extractor establishes no type, unit, role, header or amount from the source text.
 */
export const ExtractedTextFragmentSchema = Schema.Struct({
  interpretation: Schema.Literal('unverified'),
  kind: Schema.Literal('extracted_text'),
  locator: RepresentationLocatorSchema,
  provenance: Schema.Literal('machine_extraction'),
  text: Schema.String,
});
export type ExtractedTextFragment = typeof ExtractedTextFragmentSchema.Type;

export interface ExtractedText {
  readonly fragments: readonly ExtractedTextFragment[];
  readonly kind: 'text_extraction';
  readonly provenance: 'machine_extraction';
}

const scopeKeyCodec = Schema.fromJsonString(
  Schema.Tuple([Schema.String, Schema.Array(Schema.String), Schema.String, Schema.String, Schema.String]),
);
const sourceKeyCodec = Schema.fromJsonString(
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.Literal(1),
    Schema.String,
    Schema.Number,
    Schema.Array(Schema.String),
  ]),
);
const dependencyKeyCodec = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));
const identityKeyCodec = Schema.fromJsonString(
  Schema.Tuple([
    Schema.String,
    Schema.String,
    RepresentationFormatSchema,
    RepresentationKindSchema,
    RepresentationProvenanceSchema,
    Schema.Array(Schema.String),
    Schema.String,
    Schema.String,
    Schema.String,
  ]),
);

export const representationScopeKey = (scope: RepresentationScope): string =>
  Result.getOrThrow(
    Schema.encodeResult(scopeKeyCodec)([
      scope.tenantId,
      scope.legalEntityId === undefined ? [] : [scope.legalEntityId],
      scope.consumerId,
      scope.purposeRef,
      scope.fieldScopeRef,
    ]),
  );

/** Storage object versions never become business revisions, and dependency order has no meaning. */
export const representationSourceKey = (source: RepresentationSourceBasis): string =>
  Result.getOrThrow(
    Schema.encodeResult(sourceKeyCodec)([
      representationResourceKey(source.resourceRef),
      source.sourceRevision,
      representationResourceKey(source.media.resourceRef),
      source.media.revision,
      source.media.contentSha256,
      source.media.byteSize,
      Arr.sort(
        source.ownerBasis.map(({ resourceRef, revision }) =>
          Result.getOrThrow(
            Schema.encodeResult(dependencyKeyCodec)([representationResourceKey(resourceRef), revision]),
          ),
        ),
        Order.String,
      ),
    ]),
  );

export const representationIdentityKey = (identity: RepresentationIdentity): string =>
  Result.getOrThrow(
    Schema.encodeResult(identityKeyCodec)([
      representationScopeKey(identity.scope),
      representationSourceKey(identity.source),
      identity.format,
      identity.kind,
      identity.provenance,
      identity.actualLocale === undefined ? [] : [identity.actualLocale],
      identity.generation.extractorId,
      identity.generation.extractorVersion,
      identity.generation.projectionGeneration,
    ]),
  );

export const sameRepresentationSource = (left: RepresentationSourceBasis, right: RepresentationSourceBasis): boolean =>
  representationSourceKey(left) === representationSourceKey(right);
