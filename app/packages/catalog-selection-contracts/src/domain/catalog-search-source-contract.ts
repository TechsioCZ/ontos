import { Match, Schema } from 'effect';

import {
  CATALOG_SEARCH_REF_LIMIT,
  CatalogSearchBasisSchema,
  CatalogSearchLocaleSchema,
  CatalogSearchPageCoverageSchema,
  CatalogSearchProductIdSchema,
  CatalogSearchProductRefSchema,
  CatalogSearchRestartSchema,
  sameCatalogSearchBasis,
} from './catalog-search-basis.ts';
import type { CatalogSearchProductRef } from './catalog-search-basis.ts';
import {
  CatalogSearchCandidateSchema,
  CatalogSearchNotCandidateSchema,
  CatalogSearchNotFoundSchema,
} from './catalog-search-facts.ts';
import { CatalogSearchImpactReceiptSchema, CatalogSearchImpactSeqSchema } from './catalog-search-impact.ts';
import { CATALOG_SEARCH_PARSE_OPTIONS } from './catalog-search-member.ts';

const requestLimit = Schema.Int.check(Schema.isBetween({ maximum: CATALOG_SEARCH_REF_LIMIT, minimum: 1 }));
const rootTag = 'ROOT';
const afterTag = 'AFTER';
const candidateTag = 'CANDIDATE';
const pageTag = 'PAGE';
const refsTag = 'REFS';
const byRefsTag = 'BY_REFS';
const impactSinceTag = 'IMPACT_SINCE';
const unavailableTag = 'UNAVAILABLE';

export const catalogSearchDistinctTenantRefs = (refs: readonly CatalogSearchProductRef[]): boolean =>
  refs.every((ref) => ref.tenantId === refs[0]?.tenantId) &&
  new Set(refs.map((ref) => ref.resourceId)).size === refs.length;

export const catalogSearchBoundedRefs = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).check(Schema.isMinLength(1), Schema.isMaxLength(CATALOG_SEARCH_REF_LIMIT));

export const CatalogSearchProductRefsSchema = catalogSearchBoundedRefs(CatalogSearchProductRefSchema).check(
  Schema.makeFilter(
    (refs) => catalogSearchDistinctTenantRefs(refs) || 'Product refs must be unique and belong to one Tenant',
  ),
);

export const CatalogSearchSourceRequestSchema = Schema.Union([
  Schema.TaggedStruct(rootTag, { limit: requestLimit, locale: CatalogSearchLocaleSchema }),
  Schema.TaggedStruct(afterTag, {
    afterProductId: CatalogSearchProductIdSchema,
    basis: CatalogSearchBasisSchema,
    limit: requestLimit,
  }),
  Schema.TaggedStruct(byRefsTag, { locale: CatalogSearchLocaleSchema, productRefs: CatalogSearchProductRefsSchema }),
  Schema.TaggedStruct(impactSinceTag, {
    afterImpactSeq: CatalogSearchImpactSeqSchema,
    basis: CatalogSearchBasisSchema,
    limit: requestLimit,
  }),
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type CatalogSearchSourceRequest = typeof CatalogSearchSourceRequestSchema.Type;

export const CatalogSearchOversizeSchema = Schema.TaggedStruct('OVERSIZE', {
  productRef: CatalogSearchProductRefSchema,
});

const pageRows = [CatalogSearchCandidateSchema, CatalogSearchNotCandidateSchema, CatalogSearchOversizeSchema] as const;
export const CatalogSearchSourceRowSchema = Schema.Union([...pageRows, CatalogSearchNotFoundSchema]);
export type CatalogSearchSourceRow = typeof CatalogSearchSourceRowSchema.Type;

const hasSharedClassificationRevision = (rows: readonly CatalogSearchSourceRow[]): boolean => {
  const revisions = rows.flatMap((row) =>
    Match.value(row).pipe(
      Match.tag(candidateTag, ({ vector }) => [vector.classification]),
      Match.orElse(() => []),
    ),
  );
  const [first] = revisions;
  return revisions.every(
    ({ assignments, hierarchy }) => assignments === first?.assignments && hierarchy === first.hierarchy,
  );
};

export const CatalogSearchSourcePageSchema = Schema.TaggedStruct(pageTag, {
  ...CatalogSearchPageCoverageSchema.fields,
  rows: Schema.Array(Schema.Union(pageRows)).check(Schema.isMaxLength(CATALOG_SEARCH_REF_LIMIT)),
}).check(
  Schema.makeFilter(({ basis, interval, position, rows }) => {
    const start = 'afterProductId' in interval ? interval.afterProductId : undefined;
    return (
      (hasSharedClassificationRevision(rows) &&
        rows.every((row, index) => {
          const previous = rows[index - 1]?.productRef.resourceId ?? start;
          return (
            row.productRef.tenantId === basis.tenantId &&
            (!('locale' in row) || row.locale === basis.locale) &&
            (previous === undefined || previous < row.productRef.resourceId)
          );
        }) &&
        rows.at(-1)?.productRef.resourceId === interval.throughProductId &&
        Match.value(position).pipe(
          Match.tag(
            'MORE',
            ({ cursor }) =>
              rows.length > 0 &&
              sameCatalogSearchBasis(cursor.basis, basis) &&
              cursor.afterProductId === interval.throughProductId,
          ),
          Match.tag('SUFFIX_EXHAUSTED', () => true),
          Match.exhaustive,
        )) ||
      'Page rows and continuation must cover the ordered interval on a shared page basis'
    );
  }),
);

export const CatalogSearchSourceRefsSchema = Schema.TaggedStruct(refsTag, {
  basis: CatalogSearchBasisSchema,
  rows: catalogSearchBoundedRefs(CatalogSearchSourceRowSchema),
}).check(
  Schema.makeFilter(
    ({ basis, rows }) =>
      (hasSharedClassificationRevision(rows) &&
        catalogSearchDistinctTenantRefs(rows.map(({ productRef }) => productRef)) &&
        rows.every(
          (row) => row.productRef.tenantId === basis.tenantId && (!('locale' in row) || row.locale === basis.locale),
        )) ||
      'Reference answers must be unique and agree with the basis Tenant, locale and classification revisions',
  ),
);

export const CatalogSearchUnavailableSchema = Schema.TaggedStruct(unavailableTag, {});
export const CatalogSearchSourceResponseSchema = Schema.Union([
  CatalogSearchSourcePageSchema,
  CatalogSearchSourceRefsSchema,
  CatalogSearchImpactReceiptSchema,
  CatalogSearchRestartSchema,
  CatalogSearchUnavailableSchema,
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type CatalogSearchSourceResponse = typeof CatalogSearchSourceResponseSchema.Type;

export const catalogSearchRefsMatchInOrder = (
  refs: readonly CatalogSearchProductRef[],
  answers: readonly { readonly productRef: CatalogSearchProductRef }[],
): boolean =>
  refs.length === answers.length &&
  refs.every((ref, index) => {
    const answer = answers[index]?.productRef;
    return ref.resourceId === answer?.resourceId && ref.tenantId === answer.tenantId;
  });

/** Match decoded responses to the originating request, not to the caller's verified scope. */
export const catalogSearchSourceResponseMatchesRequest = (
  request: CatalogSearchSourceRequest,
  response: CatalogSearchSourceResponse,
): boolean =>
  Match.value(response).pipe(
    Match.tag(unavailableTag, () => true),
    Match.tag('RESTART', ({ currentBasis }) =>
      Match.value(request).pipe(
        Match.tag(rootTag, ({ locale }) => currentBasis.locale === locale),
        Match.tag(
          byRefsTag,
          ({ locale, productRefs }) =>
            currentBasis.locale === locale && currentBasis.tenantId === productRefs[0]?.tenantId,
        ),
        Match.tag(
          afterTag,
          impactSinceTag,
          ({ basis }) => currentBasis.locale === basis.locale && currentBasis.tenantId === basis.tenantId,
        ),
        Match.exhaustive,
      ),
    ),
    Match.tag(pageTag, ({ basis, interval, rows }) =>
      Match.value(request).pipe(
        Match.tag(
          rootTag,
          ({ limit, locale }) => !('afterProductId' in interval) && basis.locale === locale && rows.length <= limit,
        ),
        Match.tag(
          afterTag,
          (input) =>
            'afterProductId' in interval &&
            interval.afterProductId === input.afterProductId &&
            sameCatalogSearchBasis(basis, input.basis) &&
            rows.length <= input.limit,
        ),
        Match.orElse(() => false),
      ),
    ),
    Match.tag(refsTag, ({ basis, rows }) =>
      Match.value(request).pipe(
        Match.tag(
          byRefsTag,
          ({ locale, productRefs }) => basis.locale === locale && catalogSearchRefsMatchInOrder(productRefs, rows),
        ),
        Match.orElse(() => false),
      ),
    ),
    Match.tag('IMPACTS', ({ afterImpactSeq, basis, impacts }) =>
      Match.value(request).pipe(
        Match.tag(
          impactSinceTag,
          (input) =>
            afterImpactSeq === input.afterImpactSeq &&
            basis.tenantId === input.basis.tenantId &&
            basis.locale === input.basis.locale &&
            basis.incarnation === input.basis.incarnation &&
            BigInt(basis.sourceEpoch) >= BigInt(input.basis.sourceEpoch) &&
            BigInt(basis.inventoryEpoch) >= BigInt(input.basis.inventoryEpoch) &&
            impacts.length <= input.limit &&
            impacts.every((impact) => BigInt(impact.sourceEpoch) > BigInt(input.basis.sourceEpoch)),
        ),
        Match.orElse(() => false),
      ),
    ),
    Match.exhaustive,
  );
