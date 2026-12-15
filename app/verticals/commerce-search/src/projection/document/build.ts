import type {
  GuestCoverageBuildId,
  GuestCoverageBuildResponse,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchProductRefSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchRowSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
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
import { coreSearchStableDigest, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Array as Arr, Effect, Predicate, Schema } from 'effect';

import { facetMappingBinding, mapAuthorizedFacetValues } from '../../facets/evidence.ts';
import type { FacetMappingOptionsSchema } from '../../facets/evidence.ts';
import { discoveryProductFields } from './fields.ts';
import { discoveryMemberCodes, discoveryMemberFields, discoveryMemberPlace } from './members.ts';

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

/*
 * The DISPLAY direct categories of a Product, stated under its classification basis. Every id is
 * a canonical UUID of fixed width, so ids are packed whole and unseparated into Core's bounded
 * metadata texts: 8 ids per 300-character text, 50 texts per field, 400 ids per field. The 49
 * fields beside the basis hold 19,600 ids. Catalog states every direct assignment; a Product with
 * more DISPLAY assignments than that layout holds is unrepresentable and its whole document is
 * withheld, never cut. The layout is canonical: a reader accepts only the exact packing of the ids
 * it recovers.
 */
const classificationBasisKey = 'commerce.classification.v2.basis';
const directCategoryPrefix = 'commerce.classification.v2.direct.';
/** Characters of a canonical UUID. */
const categoryIdWidth = 36;
/** Longest Core metadata text (`CoreSearchBoundedTextSchema`). */
const metadataTextLength = 300;
/** Texts of one Core `strings` metadata field. */
const metadataFieldTexts = 50;
const idsPerText = Math.floor(metadataTextLength / categoryIdWidth);
const idsPerField = idsPerText * metadataFieldTexts;
const directCategoryKey = (ordinal: number) => `${directCategoryPrefix}${ordinal}`;
const isClassificationBasis = Schema.is(DiscoveryClassificationBasisSchema);
const isCategoryId = Schema.is(catalogSearchTypedRef('commerce.catalog.product-category').fields.resourceId);

/** The field values of `ids`; a proven empty set is one field without texts. */
const packDirectCategoryIds = (ids: readonly string[]): readonly (readonly string[])[] =>
  ids.length === 0
    ? [[]]
    : Arr.chunksOf(ids, idsPerField).map((field) => Arr.chunksOf(field, idsPerText).map((text) => text.join('')));

/** The ids of one packed text, or undefined when it is not whole canonical category ids. */
const unpackDirectCategoryIds = (text: string): readonly string[] | undefined => {
  const ids = Array.from({ length: Math.ceil(text.length / categoryIdWidth) }, (_, index) =>
    text.slice(index * categoryIdWidth, (index + 1) * categoryIdWidth),
  );
  return ids.every(isCategoryId) ? ids : undefined;
};

const directCategoryMetadata = ({
  direct,
  revision,
}: CatalogSearchPublicClassification): readonly CoreSearchMetadataField[] => {
  const ids = direct.flatMap(({ categoryRef, uses }) => (uses.includes('DISPLAY') ? [categoryRef.resourceId] : []));
  return [
    { key: classificationBasisKey, kind: 'string', value: formatDiscoveryClassificationBasis(revision) },
    ...packDirectCategoryIds(ids).map((value, ordinal) => ({
      key: directCategoryKey(ordinal),
      kind: 'strings' as const,
      value,
    })),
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
  const byKey = new Map(chunks.map((chunk) => [chunk.key, chunk]));
  const fields = chunks.flatMap((_, ordinal) => {
    const chunk = byKey.get(directCategoryKey(ordinal));
    return chunk?.kind === 'strings' ? [chunk.value] : [];
  });
  const texts = fields.flat().map(unpackDirectCategoryIds);
  const ids = texts.flatMap((text) => text ?? []);
  return chunks.length > 0 &&
    fields.length === chunks.length &&
    texts.every(Predicate.isNotUndefined) &&
    new Set(ids).size === ids.length &&
    (ids.length === 0 || !expectedBasis.startsWith('assignments:0;')) &&
    coreSearchStableJson(packDirectCategoryIds(ids)) === coreSearchStableJson(fields)
    ? ids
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
      return yield* unrepresentable('Contradictory Category grants');
    }
    const members = candidate.variants.map((member) => ({
      facets: facetsByMember.get(catalogSearchRefKey(member.variantRef)),
      fields: discoveryMemberFields(member, roles, lexicalAttributeKeys),
      key: discoveryMemberPlace(member).key,
      metrics,
    }));
    const document = yield* Schema.decodeUnknownEffect(
      CoreSearchProjectionDocumentSchema,
      CATALOG_SEARCH_PARSE_OPTIONS,
    )({
      archived: false,
      facets: [],
      metadata: directCategoryMetadata(candidate.categories),
      projectionVersion,
      ref: candidate.productRef,
      searchableText: [],
      sourceRevision: candidate.docDigest,
      structured: {
        codes: candidate.variants.flatMap(discoveryMemberCodes),
        facetDictionary: {
          binding: facetMappingBinding(facetOptions),
          entries: mapped.values.map(({ facet, term, value }) => ({
            facet,
            payload: coreSearchStableJson(value),
            term,
          })),
        },
        facets: mapped.facets,
        fields: productFields,
        members,
        metrics: members.length === 0 ? metrics : [],
      },
      title: candidate.title.text,
    }).pipe(Effect.mapError(unrepresentable));
    yield* Effect.fromResult(validateCoreSearchStructuredDocument(document, binding)).pipe(
      Effect.mapError(unrepresentable),
    );
    return document;
  },
);

export const discoveryDocumentDigest = (document: CoreSearchProjectionDocument): string =>
  coreSearchStableDigest(document);
