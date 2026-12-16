import { Match, Option, Result, Schema } from 'effect';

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
import type { CatalogSearchBasis, CatalogSearchProductRef } from './catalog-search-basis.ts';
import {
  CatalogSearchCandidateSchema,
  CatalogSearchDocDigestSchema,
  CatalogSearchNotCandidateSchema,
  CatalogSearchNotFoundSchema,
} from './catalog-search-facts.ts';
import type { CatalogSearchCandidate } from './catalog-search-facts.ts';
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
const partsFromTag = 'PARTS_FROM';
const partsTag = 'PARTS';
const partTag = 'CANDIDATE_PART';
const unavailableTag = 'UNAVAILABLE';

/** Largest canonical encoding of one build response: a physical frame, never a logical bound of a Product. */
export const CATALOG_SEARCH_FRAME_BYTES = 1_048_576;

/**
 * Largest JSON-escaped UTF-8 size of the text of one part. A candidate too large for its frame is cut
 * into parts of its canonical text at this size, by the text alone, so every read on one basis cuts it
 * the same way, and a first part fits the share of one row in a frame of `CATALOG_SEARCH_REF_LIMIT` rows.
 */
export const CATALOG_SEARCH_PART_TEXT_BYTES = 32_768;

const CanonicalJsonSchema: Schema.Codec<Schema.Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.Array(CanonicalJsonSchema),
    Schema.Record(Schema.String, CanonicalJsonSchema),
  ]),
);
const CanonicalJsonRecordSchema = Schema.Record(Schema.String, CanonicalJsonSchema);
const encodeCanonical = Schema.encodeResult(Schema.fromJsonString(CanonicalJsonSchema));
const compareText = (left: string, right: string) => (left < right ? -1 : Number(left > right));

/** Sorted object keys at every depth, so the text depends on the value only. */
const canonicalJson = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (Schema.is(CanonicalJsonRecordSchema)(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => compareText(left, right))
        .map(([key, child]) => [key, canonicalJson(child)]),
    );
  }
  return value;
};

/** Catalog v1 uses the same canonical text for source frames, family vectors and the document digest. */
export const catalogSearchSourceCanonicalText = (value: Schema.Json) => encodeCanonical(canonicalJson(value));
export const catalogSearchSourceDigestInput = (domain: 'document' | `family:${string}`, value: Schema.Json) =>
  catalogSearchSourceCanonicalText(value).pipe(Result.map((text) => `catalog-search-source:v1:${domain}\n${text}`));

/** SHA-256 covers the entire candidate, substituting zeros for the digest itself. */
export const CATALOG_SEARCH_PENDING_DIGEST = '0'.repeat(64);
const encodeCandidate = Schema.encodeResult(Schema.toCodecJson(CatalogSearchCandidateSchema));
export const catalogSearchDocumentDigestInput = (candidate: CatalogSearchCandidate) =>
  encodeCandidate({ ...candidate, docDigest: CATALOG_SEARCH_PENDING_DIGEST }).pipe(
    Result.flatMap((encoded) => catalogSearchSourceDigestInput('document', encoded)),
  );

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
  /** The remaining parts of a candidate whose first part a page or reference answer carried, on its basis. */
  Schema.TaggedStruct(partsFromTag, {
    basis: CatalogSearchBasisSchema,
    fromPart: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    productRef: CatalogSearchProductRefSchema,
  }),
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type CatalogSearchSourceRequest = typeof CatalogSearchSourceRequestSchema.Type;

/**
 * A Product outside the logical envelope of a row: more than `CATALOG_SEARCH_MAX_MEMBERS` indexed
 * members or more than `CATALOG_SEARCH_MAX_CODES` indexed codes. It is not an authoritative negative.
 */
export const CatalogSearchOversizeSchema = Schema.TaggedStruct('OVERSIZE', {
  productRef: CatalogSearchProductRefSchema,
});

/**
 * One ordered part of the canonical text of a CANDIDATE too large for its frame. Every part names the
 * Product, the digest of the candidate it was cut from and the number of parts, so the last one is
 * checked; a page or reference answer carries only the first part of a candidate.
 */
export const CatalogSearchCandidatePartSchema = Schema.TaggedStruct(partTag, {
  docDigest: CatalogSearchDocDigestSchema,
  part: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  parts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
  productRef: CatalogSearchProductRefSchema,
  text: Schema.String.check(Schema.isMinLength(1)),
}).check(Schema.makeFilter(({ part, parts }) => part < parts || 'A part lies inside its sequence'));
export type CatalogSearchCandidatePart = typeof CatalogSearchCandidatePartSchema.Type;

const pageRows = [
  CatalogSearchCandidateSchema,
  CatalogSearchNotCandidateSchema,
  CatalogSearchOversizeSchema,
  CatalogSearchCandidatePartSchema,
] as const;
export const CatalogSearchSourceRowSchema = Schema.Union([...pageRows, CatalogSearchNotFoundSchema]);
export type CatalogSearchSourceRow = typeof CatalogSearchSourceRowSchema.Type;

const isCandidatePart = Schema.is(CatalogSearchCandidatePartSchema);
const startsItsParts = (rows: readonly CatalogSearchSourceRow[]): boolean =>
  rows.every((row) => !isCandidatePart(row) || row.part === 0);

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
        startsItsParts(rows) &&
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
        startsItsParts(rows) &&
        catalogSearchDistinctTenantRefs(rows.map(({ productRef }) => productRef)) &&
        rows.every(
          (row) => row.productRef.tenantId === basis.tenantId && (!('locale' in row) || row.locale === basis.locale),
        )) ||
      'Reference answers must be unique and agree with the basis Tenant, locale and classification revisions',
  ),
);

const samePart = (left: CatalogSearchCandidatePart, right: CatalogSearchCandidatePart): boolean =>
  left.productRef.resourceId === right.productRef.resourceId &&
  left.productRef.tenantId === right.productRef.tenantId &&
  left.docDigest === right.docDigest &&
  left.parts === right.parts;

/** A run of consecutive later parts of one candidate, cut on one basis. */
export const CatalogSearchSourcePartsSchema = Schema.TaggedStruct(partsTag, {
  basis: CatalogSearchBasisSchema,
  parts: Schema.Array(CatalogSearchCandidatePartSchema).check(Schema.isMinLength(1)),
}).check(
  Schema.makeFilter(
    ({ basis, parts }) =>
      parts.every(
        (entry, index) =>
          entry.part >= 1 &&
          entry.productRef.tenantId === basis.tenantId &&
          (index === 0 ||
            (parts[0] !== undefined && samePart(parts[0], entry) && entry.part === parts[0].part + index)),
      ) || 'Parts are consecutive later parts of one candidate on the answer basis',
  ),
);

export const CatalogSearchUnavailableSchema = Schema.TaggedStruct(unavailableTag, {});
export const CatalogSearchSourceResponseSchema = Schema.Union([
  CatalogSearchSourcePageSchema,
  CatalogSearchSourceRefsSchema,
  CatalogSearchSourcePartsSchema,
  CatalogSearchImpactReceiptSchema,
  CatalogSearchRestartSchema,
  CatalogSearchUnavailableSchema,
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type CatalogSearchSourceResponse = typeof CatalogSearchSourceResponseSchema.Type;
type CatalogSearchSourceParts = typeof CatalogSearchSourcePartsSchema.Type;

const decodeCandidateText = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(CatalogSearchCandidateSchema)),
  CATALOG_SEARCH_PARSE_OPTIONS,
);

/**
 * The complete candidate a first part and the answers to its PARTS_FROM requests carry, or none. Every
 * answer must be on the basis of the page or reference answer the first part came from, every part must
 * name the same Product, digest and part count in order, the last must close the sequence and the
 * joined text must decode to that very candidate. Parts of different snapshots never join.
 */
export const catalogSearchCandidateFromParts = (
  basis: CatalogSearchBasis,
  head: CatalogSearchCandidatePart,
  answers: readonly CatalogSearchSourceParts[],
): Option.Option<CatalogSearchCandidate> => {
  const parts = [head, ...answers.flatMap((answer) => answer.parts)];
  if (
    !answers.every((answer) => sameCatalogSearchBasis(answer.basis, basis)) ||
    head.productRef.tenantId !== basis.tenantId ||
    parts.length !== head.parts ||
    !parts.every((entry, index) => entry.part === index && samePart(head, entry))
  ) {
    return Option.none();
  }
  return decodeCandidateText(parts.map(({ text }) => text).join('')).pipe(
    Option.filter(
      (candidate) =>
        candidate.docDigest === head.docDigest &&
        candidate.productRef.resourceId === head.productRef.resourceId &&
        candidate.productRef.tenantId === head.productRef.tenantId &&
        candidate.locale === basis.locale,
    ),
  );
};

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
          partsFromTag,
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
    Match.tag(partsTag, ({ basis, parts }) =>
      Match.value(request).pipe(
        Match.tag(
          partsFromTag,
          (input) =>
            sameCatalogSearchBasis(basis, input.basis) &&
            parts[0]?.part === input.fromPart &&
            parts[0].productRef.resourceId === input.productRef.resourceId &&
            parts[0].productRef.tenantId === input.productRef.tenantId,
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
