import type {
  GuestCoverageBuildId,
  GuestCoverageBuildResponse,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchProductRefSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CatalogSearchDocDigestSchema,
  CatalogSearchRowSchema,
} from '@app/catalog-selection-contracts/catalog-search-facts';
import type { CatalogSearchPublicClassification } from '@app/catalog-selection-contracts/catalog-search-facts';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  catalogSearchRefKey,
  catalogSearchTypedRef,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchAttributeDefinitionRefSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import {
  DiscoveryClassificationBasisSchema,
  formatDiscoveryClassificationBasis,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { CoreSearchProjectionDocumentSchema, validateCoreSearchStructuredDocument } from '@app/core-runtime';
import type {
  CoreSearchMetadataField,
  CoreSearchProjectionDocument,
  CoreSearchProjectionHit,
  CoreSearchStructuredBinding,
} from '@app/core-runtime';
import {
  compareCoreSearchText,
  coreSearchStableDigest,
  coreSearchStableJson,
} from '@app/core-runtime/search/structured/contracts';
import { Array as Arr, Effect, Predicate, Result, Schema } from 'effect';

import { mapAuthorizedFacetValues } from '../../facets/evidence.ts';
import type { FacetMappingOptionsSchema } from '../../facets/evidence.ts';
import {
  DiscoveryTextSourceSchema,
  discoveryMemberLocus,
  discoveryProductFields,
  hasConsistentCategoryAssignments,
  isDiscoveryMemberLocus,
  isDiscoveryTextSource,
} from './fields.ts';
import {
  DiscoveryCodeSourceSchema,
  discoveryIndexedCode,
  discoveryMemberCodes,
  discoveryMemberFields,
} from './members.ts';

export class DiscoveryDocumentInvalid extends Schema.TaggedError<DiscoveryDocumentInvalid>()(
  'DiscoveryDocumentInvalid',
  {
    cause: Schema.optionalKey(Schema.Unknown),
    reason: Schema.Literals(['INVALID_CATALOG_ROW', 'OVERSIZE', 'SLICE_MISMATCH', 'UNREPRESENTABLE']),
  },
) {}

type CoveragePreparation = {
  readonly receipt: GuestCoverageBuildResponse;
} & (
  | {
      readonly buildId: GuestCoverageBuildId;
      readonly pageOrdinal: number;
      readonly step: 'PAGE';
    }
  | {
      readonly partOrdinal: number;
      readonly patchId: GuestCoverageBuildId;
      readonly step: 'PATCH';
    }
);

export interface DiscoveryDocumentInput {
  readonly binding: CoreSearchStructuredBinding;
  /** The expected call and its Assortment response, usable for preparation only, not activation. */
  readonly coverage: CoveragePreparation | null;
  readonly facetOptions: typeof FacetMappingOptionsSchema.Type;
  readonly languageTag: string;
  readonly lexicalAttributeRefs: readonly (typeof CatalogSearchAttributeDefinitionRefSchema.Type)[];
  readonly projectionVersion: string;
  readonly row: typeof Schema.Unknown.Type;
}

const includedProductRefs = (coverage: CoveragePreparation | null) => {
  if (coverage === null) {
    return [];
  }
  const { receipt } = coverage;
  if (receipt.step !== coverage.step) {
    return [];
  }
  if (receipt.outcome === 'STAGED') {
    if (
      receipt.step === 'PAGE' &&
      coverage.step === 'PAGE' &&
      receipt.buildId === coverage.buildId &&
      receipt.pageOrdinal === coverage.pageOrdinal
    ) {
      return receipt.includedProductRefs;
    }
    if (
      receipt.step === 'PATCH' &&
      coverage.step === 'PATCH' &&
      receipt.patchId === coverage.patchId &&
      receipt.partOrdinal === coverage.partOrdinal
    ) {
      return receipt.includedProductRefs;
    }
  }
  return receipt.step === 'PATCH' && receipt.outcome === 'SEALED' ? receipt.includedProductRefs : [];
};

/** No Catalog price or stock authority: absence of a metric is unknown, never a zero. */
const unknownMetrics = (keys: readonly string[]) => keys.map((key) => ({ key, value: { kind: 'unknown' } }) as const);
const unrepresentable = (cause: typeof Schema.Unknown.Type) =>
  new DiscoveryDocumentInvalid({ cause, reason: 'UNREPRESENTABLE' });

const classificationBasisKey = 'commerce.classification.v2.basis';
const directCategoryPrefix = 'commerce.classification.v2.direct.';
const directCategoryChunkSize = 50;
const directCategoryKey = (ordinal: number) => `${directCategoryPrefix}${ordinal}`;
const isClassificationBasis = Schema.is(DiscoveryClassificationBasisSchema);
const isDirectCategoryChunk = Schema.is(
  Schema.Array(catalogSearchTypedRef('commerce.catalog.product-category').fields.resourceId).check(
    Schema.isMaxLength(directCategoryChunkSize),
  ),
);

const directCategoryMetadata = ({
  direct,
  revision,
}: CatalogSearchPublicClassification): readonly CoreSearchMetadataField[] => {
  const ids = direct.flatMap(({ categoryRef, uses }) => (uses.includes('DISPLAY') ? [categoryRef.resourceId] : []));
  const chunks = ids.length === 0 ? [[]] : Arr.chunksOf(ids, directCategoryChunkSize);
  return [
    { key: classificationBasisKey, kind: 'string', value: formatDiscoveryClassificationBasis(revision) },
    ...chunks.map((value, ordinal) => ({ key: directCategoryKey(ordinal), kind: 'strings' as const, value })),
  ];
};

/** Under the caller's verified lane, undefined means no proof; [] attests no DISPLAY direct assignments. */
export const decodeDiscoveryDirectCategoryIds = (
  document: Pick<CoreSearchProjectionHit, 'ref' | 'metadata'>,
  expectedBasis: string,
): readonly string[] | undefined => {
  if (!Schema.is(CatalogSearchProductRefSchema)(document.ref) || !isClassificationBasis(expectedBasis)) {
    return undefined;
  }
  const stamps = document.metadata.filter(({ key }) => key === classificationBasisKey);
  const [stamp] = stamps;
  if (stamps.length !== 1 || stamp?.kind !== 'string' || stamp.value !== expectedBasis) {
    return undefined;
  }
  const chunks = document.metadata.filter(({ key }) => key.startsWith(directCategoryPrefix));
  if (chunks.length === 0) {
    return undefined;
  }
  const byKey = new Map(chunks.map((chunk) => [chunk.key, chunk]));
  const ids = chunks.flatMap((_, ordinal) => {
    const chunk = byKey.get(directCategoryKey(ordinal));
    return chunk?.kind === 'strings' &&
      isDirectCategoryChunk(chunk.value) &&
      (chunk.value.length > 0 || chunks.length === 1)
      ? [chunk.value]
      : [];
  });
  const flattened = ids.flat();
  if (flattened.length > 0 && expectedBasis.startsWith('assignments:0;')) {
    return undefined;
  }
  return ids.length === chunks.length && new Set(flattened).size === flattened.length ? flattened : undefined;
};

const matchSourcePrefix = 'commerce.match-sources.';
const matchSourceVersionPrefix = `${matchSourcePrefix}v1.`;
const maxMetadataFields = 50;
const maxChunkStrings = 50;
const maxStringLength = 300;
const MatchSourceJson = Schema.fromJsonString(
  Schema.Struct({
    codes: Schema.Array(DiscoveryCodeSourceSchema),
    fields: Schema.Array(DiscoveryTextSourceSchema),
    productRef: CatalogSearchProductRefSchema,
    sourceRevision: CatalogSearchDocDigestSchema,
  }),
);
type DiscoveryMatchSources = typeof MatchSourceJson.Type;
const decodeMatchSourceJson = Schema.decodeUnknownResult(MatchSourceJson, CATALOG_SEARCH_PARSE_OPTIONS);
const sortedSources = <Source>(sources: readonly Source[]): readonly Source[] =>
  sources
    .map((source) => ({ json: coreSearchStableJson(source), source }))
    .toSorted((left, right) => compareCoreSearchText(left.json, right.json))
    .map(({ source }) => source);

const splitSourceJson = (json: string): readonly string[] => {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < json.length) {
    const end = offset + maxStringLength;
    const next = json.codePointAt(end) ?? 0;
    const boundary = next >= 0xdc_00 && next <= 0xdf_ff ? end - 1 : end;
    chunks.push(json.slice(offset, boundary));
    offset = boundary;
  }
  return chunks;
};

const sourceMetadata = (sources: DiscoveryMatchSources): readonly CoreSearchMetadataField[] => {
  const json = coreSearchStableJson({
    ...sources,
    codes: sortedSources(sources.codes),
    fields: sortedSources(sources.fields),
  });
  // Avoid splitting surrogate pairs: PostgreSQL independently persists each metadata string.
  const chunks = splitSourceJson(json);
  return Arr.chunksOf(chunks, maxChunkStrings).map((value, ordinal) => ({
    key: `${matchSourceVersionPrefix}${ordinal}`,
    kind: 'strings',
    value,
  }));
};

const isSourceChunk = Schema.is(
  Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxStringLength))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxChunkStrings),
  ),
);

/** Stored-only evidence. The caller must independently verify the publication and the actual Core match. */
export const decodeDiscoveryMatchSources = (
  document: Pick<CoreSearchProjectionHit, 'metadata' | 'ref' | 'sourceRevision'>,
): DiscoveryMatchSources | undefined => {
  const chunks = document.metadata.filter(({ key }) => key.startsWith(matchSourcePrefix));
  if (chunks.length === 0 || document.metadata.length > maxMetadataFields) {
    return undefined;
  }
  const byKey = new Map(chunks.map((chunk) => [chunk.key, chunk]));
  const values = chunks.flatMap((_, ordinal) => {
    const chunk = byKey.get(`${matchSourceVersionPrefix}${ordinal}`);
    return chunk?.kind === 'strings' && isSourceChunk(chunk.value) ? [chunk.value] : [];
  });
  if (values.length !== chunks.length) {
    return undefined;
  }
  const decoded = decodeMatchSourceJson(values.flat().join(''));
  if (Result.isFailure(decoded)) {
    return undefined;
  }
  const sources = decoded.success;
  const stamps = document.metadata.filter(({ key }) => key === classificationBasisKey);
  const [stamp] = stamps;
  if (
    catalogSearchRefKey(sources.productRef) !== catalogSearchRefKey(document.ref) ||
    sources.sourceRevision !== document.sourceRevision ||
    !sources.fields.every((source) => isDiscoveryTextSource(source, sources.productRef)) ||
    stamps.length > 1 ||
    (stamp !== undefined && stamp.kind !== 'string') ||
    !hasConsistentCategoryAssignments(sources.fields, stamp?.value) ||
    !sources.codes.every(
      (source) =>
        isDiscoveryMemberLocus(source.member, sources.productRef.tenantId) &&
        discoveryIndexedCode(source) !== undefined,
    )
  ) {
    return undefined;
  }
  return coreSearchStableJson(sourceMetadata(sources)) ===
    coreSearchStableJson(
      [...byKey.values()].toSorted(
        (a, b) =>
          Number(a.key.slice(matchSourceVersionPrefix.length)) - Number(b.key.slice(matchSourceVersionPrefix.length)),
      ),
    )
    ? sources
    : undefined;
};

export const buildDiscoveryDocument = Effect.fn('CommerceSearch.buildDiscoveryDocument')(
  function* buildDiscoveryDocument({
    binding,
    coverage,
    facetOptions,
    languageTag,
    lexicalAttributeRefs,
    projectionVersion,
    row,
  }: DiscoveryDocumentInput) {
    if (Predicate.isTagged(row, 'OVERSIZE')) {
      return yield* new DiscoveryDocumentInvalid({ reason: 'OVERSIZE' });
    }
    const candidate = yield* Schema.decodeUnknownEffect(
      CatalogSearchRowSchema,
      CATALOG_SEARCH_PARSE_OPTIONS,
    )(row).pipe(Effect.mapError((cause) => new DiscoveryDocumentInvalid({ cause, reason: 'INVALID_CATALOG_ROW' })));
    if (
      !Predicate.isTagged(candidate, 'CANDIDATE') ||
      !includedProductRefs(coverage).some(
        (ref) => catalogSearchRefKey(ref) === catalogSearchRefKey(candidate.productRef),
      )
    ) {
      return null;
    }
    if (
      candidate.productRef.tenantId !== binding.lexicalScope.tenantId ||
      candidate.locale !== languageTag ||
      candidate.locale.split('-')[0] !== binding.lexicalScope.actualLanguage
    ) {
      return yield* new DiscoveryDocumentInvalid({ reason: 'SLICE_MISMATCH' });
    }
    const { profile } = binding;
    const lexicalAttributeKeys = new Set(lexicalAttributeRefs.map(catalogSearchRefKey));
    const roles = new Set<string>(profile.roles.map(({ key }) => key));
    const mapped = yield* mapAuthorizedFacetValues(candidate, facetOptions).pipe(Effect.mapError(unrepresentable));
    const metrics = unknownMetrics(profile.metrics);
    const facetsByMember = new Map(mapped.members.map((member) => [member.key, member.facets]));
    const productFields = discoveryProductFields(candidate, roles, lexicalAttributeKeys);
    if (productFields === null) {
      return yield* unrepresentable('Contradictory Category match sources');
    }
    const memberFields = candidate.variants.map((member) => ({
      fields: discoveryMemberFields(member, roles, lexicalAttributeKeys),
      member,
    }));
    const members = memberFields.map(({ fields, member }) => ({
      facets: facetsByMember.get(catalogSearchRefKey(member.variantRef)),
      fields: fields.map(({ field }) => field),
      key: discoveryMemberLocus(member).key,
      metrics,
    }));
    const codes = candidate.variants.flatMap(discoveryMemberCodes);
    const metadata = [
      ...directCategoryMetadata(candidate.categories),
      ...sourceMetadata({
        codes: codes.map(({ source }) => source),
        fields: [...productFields, ...memberFields.flatMap(({ fields }) => fields)].map(({ source }) => source),
        productRef: candidate.productRef,
        sourceRevision: candidate.docDigest,
      }),
    ];
    const document = yield* Schema.decodeUnknownEffect(
      CoreSearchProjectionDocumentSchema,
      CATALOG_SEARCH_PARSE_OPTIONS,
    )({
      archived: false,
      facets: [],
      metadata,
      projectionVersion,
      ref: candidate.productRef,
      searchableText: [],
      sourceRevision: candidate.docDigest,
      structured: {
        codes: codes.map(({ indexed }) => indexed),
        facets: mapped.facets,
        fields: productFields.map(({ field }) => field),
        members,
        metrics: members.length === 0 ? metrics : [],
      },
      title: candidate.title.text,
    }).pipe(Effect.mapError(unrepresentable));
    if (decodeDiscoveryMatchSources(document) === undefined) {
      return yield* unrepresentable('Invalid stored match sources');
    }
    yield* Effect.fromResult(validateCoreSearchStructuredDocument(document, binding)).pipe(
      Effect.mapError(unrepresentable),
    );
    return document;
  },
);

export const discoveryDocumentDigest = (document: CoreSearchProjectionDocument): string =>
  coreSearchStableDigest(document);
