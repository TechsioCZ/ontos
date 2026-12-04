import type {
  GuestCoverageBuildId,
  GuestCoverageBuildResponse,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchRowSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  catalogSearchRefKey,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchAttributeDefinitionRefSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import { CoreSearchProjectionDocumentSchema, validateCoreSearchStructuredDocument } from '@app/core-runtime';
import type { CoreSearchProjectionDocument, CoreSearchStructuredBinding } from '@app/core-runtime';
import { coreSearchStableDigest } from '@app/core-runtime/search/structured/contracts';
import { Effect, Predicate, Schema } from 'effect';

import { mapAuthorizedFacetValues } from '../../facets/evidence.ts';
import type { FacetMappingOptionsSchema } from '../../facets/evidence.ts';
import { discoveryProductFields } from './fields.ts';
import { discoveryMemberCodes, discoveryMemberFields, discoveryMemberKey } from './members.ts';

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
    const members = candidate.variants.map((member) => ({
      facets: facetsByMember.get(catalogSearchRefKey(member.variantRef)),
      fields: discoveryMemberFields(member, roles, lexicalAttributeKeys),
      key: discoveryMemberKey(member),
      metrics,
    }));
    const document = yield* Schema.decodeUnknownEffect(
      CoreSearchProjectionDocumentSchema,
      CATALOG_SEARCH_PARSE_OPTIONS,
    )({
      archived: false,
      facets: [],
      metadata: [],
      projectionVersion,
      ref: candidate.productRef,
      searchableText: [],
      sourceRevision: candidate.docDigest,
      structured: {
        codes: candidate.variants.flatMap(discoveryMemberCodes),
        facets: mapped.facets,
        fields: discoveryProductFields(candidate, roles, lexicalAttributeKeys),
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
