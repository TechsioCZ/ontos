import type {
  GuestCoverageBuildId,
  GuestCoverageBuildResponse,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchProductRefSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchRowSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
import type { CatalogSearchCandidate } from '@app/catalog-selection-contracts/catalog-search-facts';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  catalogSearchRefKey,
  catalogSearchTypedRef,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchAttributeDefinitionRefSchema } from '@app/catalog-selection-contracts/catalog-search-member';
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
 * The DISPLAY direct categories of a Product, stated under the digest of its own public
 * classification (`<state>:<sha-256>`, the classification family of Catalog's source vector). The
 * digest names this Product's classification only, so an edit to a Category it does not reach leaves
 * the document byte-identical. Every id is a canonical UUID of fixed width, so ids are packed whole
 * and unseparated into Core's bounded metadata texts: 8 ids per 300-character text, 50 texts per
 * field, 400 ids per field. The 49 fields beside the digest hold 19,600 ids. Catalog states every
 * direct assignment; a Product with more DISPLAY assignments than that layout holds is
 * unrepresentable and its whole document is withheld, never cut. The layout is canonical: a reader
 * accepts only the exact packing of the ids it recovers.
 *
 * Deployment of this layout (v3, replacing the tenant-wide counters stamped as
 * `commerce.classification.v2.basis`) deliberately raises no format binding (`documentFormat` in
 * `facets/evidence.ts`): that would withhold facets on every serving generation until its rebuild
 * finished. Each lane is rebuilt once by the periodic reconcile pass (`projection/runner/reconcile.ts`)
 * within one reconcile interval: Catalog's document digest changed with the source vector, so every
 * served document's `sourceRevision` differs from Catalog's `docDigest` at an unchanged basis, which is
 * drift that requests a rebuild; the old generation keeps serving until the new one is promoted. Until
 * then a generation can hold documents of both layouts (a fill running at deploy finishes on new code).
 * No serving reader depends on the stamp: listing, search, suggestions, facets and preview never read
 * metadata, and the only reader of the stamp, the classification relation, refuses an old-layout
 * document as unavailable instead of reading it.
 */
const classificationDigestKey = 'commerce.classification.v3.digest';
const directCategoryPrefix = 'commerce.classification.v3.direct.';
/** Characters of a canonical UUID. */
const categoryIdWidth = 36;
/** Longest Core metadata text (`CoreSearchBoundedTextSchema`). */
const metadataTextLength = 300;
/** Texts of one Core `strings` metadata field. */
const metadataFieldTexts = 50;
const idsPerText = Math.floor(metadataTextLength / categoryIdWidth);
const idsPerField = idsPerText * metadataFieldTexts;
const establishedEmpty = 'ESTABLISHED_EMPTY';
const classificationDigestPattern = /^(?:ESTABLISHED_EMPTY|PRESENT):[0-9a-f]{64}$/u;
const directCategoryKey = (ordinal: number) => `${directCategoryPrefix}${ordinal}`;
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

const directCategoryMetadata = ({ categories, vector }: CatalogSearchCandidate): readonly CoreSearchMetadataField[] => {
  const ids = categories.direct.flatMap(({ categoryRef, uses }) =>
    uses.includes('DISPLAY') ? [categoryRef.resourceId] : [],
  );
  const { digest, state } = vector.classification;
  return [
    { key: classificationDigestKey, kind: 'string', value: `${state}:${digest}` },
    ...packDirectCategoryIds(ids).map((value, ordinal) => ({
      key: directCategoryKey(ordinal),
      kind: 'strings' as const,
      value,
    })),
  ];
};

type ClassifiedDocument = Pick<CoreSearchProjectionHit, 'ref' | 'metadata'>;

/**
 * The classification digest a Product document of the caller's verified lane is stamped with
 * (`<state>:<sha-256>`), or undefined when it has no single well-formed one: an old-layout document,
 * a tenant counter, or another spelling. It is the basis the document's category ids are stated under.
 */
export const discoveryClassificationDigest = (document: ClassifiedDocument): string | undefined => {
  if (!Schema.is(CatalogSearchProductRefSchema)(document.ref)) {
    return undefined;
  }
  const stamps = document.metadata.filter(({ key }) => key === classificationDigestKey);
  const [stamp] = stamps;
  return stamps.length === 1 && stamp?.kind === 'string' && classificationDigestPattern.test(stamp.value)
    ? stamp.value
    : undefined;
};

/**
 * The DISPLAY direct categories a document of the caller's verified lane states. Undefined means no
 * proof: no single well-formed classification digest, a malformed packing, or ids under a digest of
 * an established-empty classification. [] attests no DISPLAY direct assignments. The lane seal, not
 * the digest, decides whether the document may be served.
 */
export const decodeDiscoveryDirectCategoryIds = (document: ClassifiedDocument): readonly string[] | undefined => {
  const digest = discoveryClassificationDigest(document);
  if (digest === undefined) {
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
    (ids.length === 0 || !digest.startsWith(`${establishedEmpty}:`)) &&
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
      metadata: directCategoryMetadata(candidate),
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
