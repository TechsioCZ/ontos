import { Schema } from 'effect';

import { ProductCategoryRefSchema } from '../resources/product-category.ts';
import { CatalogRevisionInstantSchema, CatalogRevisionNumberSchema } from './catalog-resource-reference.ts';
import { CatalogSearchProductRefSchema } from './catalog-search-basis.ts';
import {
  CatalogSearchGrantedTextSchema,
  CatalogSearchPublicUsesSchema,
  CatalogSearchPublicValueSchema,
  CatalogSearchRecordedMemberSchema,
  CATALOG_SEARCH_MAX_CODES,
  CATALOG_SEARCH_MAX_MEMBERS,
  CATALOG_SEARCH_PARSE_OPTIONS,
  catalogSearchAllDistinct,
  catalogSearchCanonicalUuid,
  catalogSearchCodeAttributionProblem,
  catalogSearchMemberLocales,
  catalogSearchMemberRefs,
  catalogSearchMemberValues,
  catalogSearchPublicValueLocales,
  catalogSearchPublicValueRefs,
  catalogSearchRefKey,
  catalogSearchSpecialStandsAlone,
  catalogSearchSpecialViewsAgree,
  catalogSearchTypedRef,
  catalogSearchValueIsMeasured,
} from './catalog-search-member.ts';
import type {
  CatalogSearchPublicValue,
  CatalogSearchRefIdentity,
  CatalogSearchLocalizedTextSchema,
} from './catalog-search-member.ts';
import { ProductLifecycleSchema, StoredCatalogLocaleSchema } from './product-current.ts';

export {
  CATALOG_SEARCH_MAX_CODES,
  CATALOG_SEARCH_MAX_MEMBERS,
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchCodeSchema,
  CatalogSearchPublicValueSchema,
  CatalogSearchRecordedMemberSchema,
} from './catalog-search-member.ts';
export type {
  CatalogSearchCode,
  CatalogSearchPublicValue,
  CatalogSearchRecordedMember,
} from './catalog-search-member.ts';

const activeLifecycle = 'ACTIVE';
const assignedBrand = 'ASSIGNED';
const confirmedUnbranded = 'CONFIRMED_UNBRANDED';
const unknownBrand = 'UNKNOWN';
const establishedEmpty = 'ESTABLISHED_EMPTY';
const presentState = 'PRESENT';
const localizedFactsAbsent = 'LOCALIZED_FACTS_ABSENT';
const productNotActive = 'PRODUCT_NOT_ACTIVE';

/** Lower-case SHA-256 of a versioned canonical encoding; never derived from an observation time. */
export const CatalogSearchDocDigestSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
export type CatalogSearchDocDigest = typeof CatalogSearchDocDigestSchema.Type;

/**
 * Digest of one source family. ESTABLISHED_EMPTY is a positive owner statement that the family has
 * no source rows for this Product; an unverified family has no representation and the row is not
 * issued as a candidate.
 */
export const CatalogSearchFamilyDigestSchema = Schema.Struct({
  digest: CatalogSearchDocDigestSchema,
  state: Schema.Literals([establishedEmpty, presentState]),
});
export type CatalogSearchFamilyDigest = typeof CatalogSearchFamilyDigestSchema.Type;

const revisionOrZero = Schema.Finite.check(Schema.isInt(), Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 }));

/** Paired tenant-wide classification fence; zero is the owner's initial revision, not absence. */
const ClassificationRevisionSchema = Schema.Struct({ assignments: revisionOrZero, hierarchy: revisionOrZero });

/** Head revision of the exact-locale facts, or the owner's established absence of that entry. */
const LocalizedHeadSchema = Schema.Union([
  Schema.Struct({ revision: CatalogRevisionNumberSchema, state: Schema.Literal(presentState) }),
  Schema.Struct({ state: Schema.Literal('ESTABLISHED_ABSENT') }),
]);

/** Source revisions and family digests the document was assembled from. */
export const CatalogSearchSourceVectorSchema = Schema.Struct({
  attributes: CatalogSearchFamilyDigestSchema,
  brand: CatalogSearchFamilyDigestSchema,
  classification: ClassificationRevisionSchema,
  codes: CatalogSearchFamilyDigestSchema,
  localized: LocalizedHeadSchema,
  measurementUnits: CatalogSearchFamilyDigestSchema,
  members: CatalogSearchFamilyDigestSchema,
  packages: CatalogSearchFamilyDigestSchema,
  product: CatalogRevisionNumberSchema,
  publicFields: CatalogSearchFamilyDigestSchema,
});
export type CatalogSearchSourceVector = typeof CatalogSearchSourceVectorSchema.Type;

const CatalogSearchCategoryRefSchema = Schema.Struct({
  ...ProductCategoryRefSchema.fields,
  resourceId: ProductCategoryRefSchema.fields.resourceId.check(catalogSearchCanonicalUuid),
  tenantId: ProductCategoryRefSchema.fields.tenantId.check(catalogSearchCanonicalUuid),
});

const CategoryLabelSchema = Schema.optionalKey(CatalogSearchGrantedTextSchema);

/**
 * No Catalog hierarchy makes two categories proper ancestors of each other. Each direct category
 * names the ancestors reached through it; pruning every category with no remaining ancestor leaves
 * exactly the categories on or leading into a cycle.
 */
const ancestryIsAcyclic = (reached: ReadonlyMap<string, readonly string[]>): boolean => {
  const kept = [...reached].filter(([, ancestorKeys]) => ancestorKeys.some((key) => reached.has(key)));
  if (kept.length === reached.size) {
    return kept.length === 0;
  }
  return ancestryIsAcyclic(new Map(kept));
};

/**
 * Public category view: direct assignments and ancestors grouped by the direct categories they are
 * reached through. No primary category. Every path is present only by a grant and carries its uses;
 * an ancestor reached through paths with different effective uses or label grants appears once per
 * (use set, label grant), with the disjoint via paths granting exactly those uses and that label. A
 * label is present only when Catalog approved one and carries the uses of its own grant. Neither the
 * depth nor the number of paths is a logical bound.
 */
export const CatalogSearchPublicClassificationSchema = Schema.Struct({
  ancestors: Schema.Array(
    Schema.Struct({
      ancestorRef: CatalogSearchCategoryRefSchema,
      label: CategoryLabelSchema,
      uses: CatalogSearchPublicUsesSchema,
      viaDirectCategories: Schema.Array(CatalogSearchCategoryRefSchema).check(Schema.isMinLength(1)),
    }),
  ),
  direct: Schema.Array(
    Schema.Struct({
      categoryRef: CatalogSearchCategoryRefSchema,
      label: CategoryLabelSchema,
      uses: CatalogSearchPublicUsesSchema,
    }),
  ),
  revision: ClassificationRevisionSchema,
}).check(
  Schema.makeFilter(({ ancestors, direct, revision }) => {
    const tenantId = direct[0]?.categoryRef.tenantId;
    if (
      !direct.every(({ categoryRef }) => categoryRef.tenantId === tenantId) ||
      !ancestors.every(
        ({ ancestorRef, viaDirectCategories }) =>
          ancestorRef.tenantId === tenantId && viaDirectCategories.every((via) => via.tenantId === tenantId),
      )
    ) {
      return 'Classification refs belong to one Tenant';
    }
    if (direct.length > 0 && revision.assignments === 0) {
      return 'Direct categories require a positive assignment revision';
    }
    const directKeys = direct.map(({ categoryRef }) => catalogSearchRefKey(categoryRef));
    const directSet = new Set(directKeys);
    if (!catalogSearchAllDistinct(directKeys)) {
      return 'A category appears once among the direct assignments';
    }
    // One group per ancestor, effective use set and label grant: a use or a label use is joined only to
    // the via paths that grant it.
    const groupKeys = ancestors.map(
      ({ ancestorRef, label, uses }) =>
        `${catalogSearchRefKey(ancestorRef)}|${[...uses].toSorted().join(' ')}|${
          label === undefined ? '' : [...label.uses].toSorted().join(' ')
        }`,
    );
    const pairKeys = ancestors.flatMap(({ ancestorRef, viaDirectCategories }) =>
      viaDirectCategories.map((via) => `${catalogSearchRefKey(ancestorRef)}|${catalogSearchRefKey(via)}`),
    );
    if (!catalogSearchAllDistinct(groupKeys) || !catalogSearchAllDistinct(pairKeys)) {
      return 'An ancestor appears once per effective use and label grant and once per direct category it is reached through';
    }
    const reachedLocally = ancestors.every(({ ancestorRef, viaDirectCategories }) => {
      const viaKeys = viaDirectCategories.map(catalogSearchRefKey);
      return (
        catalogSearchAllDistinct(viaKeys) &&
        !viaKeys.includes(catalogSearchRefKey(ancestorRef)) &&
        viaKeys.every((via) => directSet.has(via))
      );
    });
    if (!reachedLocally) {
      return 'An ancestor is reached once through each direct category of the same Product and never through itself';
    }
    const reached = new Map(
      directKeys.map((directKey) => [
        directKey,
        ancestors.flatMap(({ ancestorRef, viaDirectCategories }) =>
          viaDirectCategories.some((via) => catalogSearchRefKey(via) === directKey)
            ? [catalogSearchRefKey(ancestorRef)]
            : [],
        ),
      ]),
    );
    return ancestryIsAcyclic(reached) ? undefined : 'Two categories are never proper ancestors of each other';
  }),
);
export type CatalogSearchPublicClassification = typeof CatalogSearchPublicClassificationSchema.Type;

/**
 * Assigned, confirmed unbranded, unknown and withheld are four different owner statements. An
 * assigned brand and a confirmed-unbranded claim are stored assignment revisions that reach the row
 * only by a grant and carry its uses; a label carries the uses of its own grant. UNKNOWN is the
 * absence of an assignment and WITHHELD an assignment the owner does not publish.
 */
const BrandClaimSchema = Schema.Union([
  Schema.Struct({
    brandRef: catalogSearchTypedRef('commerce.catalog.brand'),
    kind: Schema.Literal(assignedBrand),
    label: Schema.optionalKey(CatalogSearchGrantedTextSchema),
    revision: CatalogRevisionNumberSchema,
    uses: CatalogSearchPublicUsesSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal(confirmedUnbranded),
    revision: CatalogRevisionNumberSchema,
    uses: CatalogSearchPublicUsesSchema,
  }),
  Schema.Struct({ kind: Schema.Literals([unknownBrand, 'WITHHELD']) }),
]);

/** Nearest future instant at which an indexed fact stops being current, when the owner knows one. */
const ValidityBoundarySchema = Schema.Union([
  Schema.Struct({ at: CatalogRevisionInstantSchema, kind: Schema.Literal('BOUNDED') }),
  Schema.Struct({ kind: Schema.Literal('UNBOUNDED') }),
]);

interface CandidateFacts {
  readonly brand: typeof BrandClaimSchema.Type;
  readonly categories: CatalogSearchPublicClassification;
  readonly description?: typeof CatalogSearchLocalizedTextSchema.Type;
  readonly locale: string;
  readonly productRef: CatalogSearchRefIdentity;
  readonly productValues: readonly CatalogSearchPublicValue[];
  readonly title: typeof CatalogSearchLocalizedTextSchema.Type;
  readonly variants: readonly (typeof CatalogSearchRecordedMemberSchema.Type)[];
  readonly vector: CatalogSearchSourceVector;
}

const candidateRefs = (row: CandidateFacts): readonly CatalogSearchRefIdentity[] => [
  ...('brandRef' in row.brand ? [row.brand.brandRef] : []),
  ...row.categories.direct.map(({ categoryRef }) => categoryRef),
  ...row.categories.ancestors.flatMap(({ ancestorRef, viaDirectCategories }) => [ancestorRef, ...viaDirectCategories]),
  ...row.productValues.flatMap(catalogSearchPublicValueRefs),
  ...row.variants.flatMap(catalogSearchMemberRefs),
];

const candidateLocales = (row: CandidateFacts): readonly string[] => [
  row.title.locale,
  ...(row.description === undefined ? [] : [row.description.locale]),
  ...('label' in row.brand && row.brand.label !== undefined ? [row.brand.label.locale] : []),
  ...[...row.categories.direct, ...row.categories.ancestors].flatMap(({ label }) =>
    label === undefined ? [] : [label.locale],
  ),
  ...row.productValues.flatMap(catalogSearchPublicValueLocales),
  ...row.variants.flatMap(catalogSearchMemberLocales),
];

const membersBelongToProduct = (row: CandidateFacts): boolean =>
  row.variants.every(({ productRef }) => catalogSearchRefKey(productRef) === catalogSearchRefKey(row.productRef)) &&
  catalogSearchAllDistinct(row.variants.map(({ variantRef }) => catalogSearchRefKey(variantRef)));

/** Catalog defines a Package Definition on one exact Variant; siblings never share it. */
const packagesBelongToOneMember = (row: CandidateFacts): boolean =>
  catalogSearchAllDistinct(
    row.variants.flatMap(({ packages }) => packages.map(({ definitionRef }) => catalogSearchRefKey(definitionRef))),
  );

const vectorMatchesFacts = (row: CandidateFacts): boolean => {
  const { categories, description, title, vector } = row;
  return (
    vector.localized.state === presentState &&
    vector.localized.revision === title.revision &&
    (description === undefined || description.revision === title.revision) &&
    vector.classification.assignments === categories.revision.assignments &&
    vector.classification.hierarchy === categories.revision.hierarchy
  );
};

/**
 * Facts present only by an authored grant: values, a brand or confirmed-unbranded claim, every
 * category path and every recorded member with its identity, package roles, axes, codes and texts.
 * The Product title and description are static public presentation and alone need none.
 */
const carriesAuthoredFacts = (row: CandidateFacts): boolean =>
  row.productValues.length > 0 ||
  row.brand.kind === assignedBrand ||
  row.brand.kind === confirmedUnbranded ||
  row.categories.direct.length > 0 ||
  row.categories.ancestors.length > 0 ||
  row.variants.length > 0;

const emptyFamiliesCarryNoFacts = (row: CandidateFacts): boolean => {
  const { productValues, variants, vector } = row;
  const values = [...productValues.map(({ value }) => value), ...variants.flatMap(catalogSearchMemberValues)];
  const populated: readonly (readonly [CatalogSearchFamilyDigest, boolean])[] = [
    [vector.members, variants.length > 0],
    [vector.packages, variants.some(({ packages }) => packages.length > 0)],
    [vector.codes, variants.some(({ codes }) => codes.length > 0)],
    [vector.attributes, values.length > 0],
    [vector.measurementUnits, values.some(catalogSearchValueIsMeasured)],
    [vector.brand, row.brand.kind !== unknownBrand],
    [vector.publicFields, carriesAuthoredFacts(row)],
  ];
  return populated.every(([family, hasFacts]) => family.state !== establishedEmpty || !hasFacts);
};

const sourceValueFact = (subject: CatalogSearchRefIdentity, fact: CatalogSearchPublicValue) =>
  [
    `${catalogSearchRefKey(subject)}/${catalogSearchRefKey(fact.definitionRef)}/${fact.sourceRevision}`,
    fact.value,
  ] as const;

const sourceValueViewsAgree = (row: CandidateFacts): boolean =>
  catalogSearchSpecialViewsAgree([
    ...row.productValues.map((fact) => sourceValueFact(row.productRef, fact)),
    ...row.variants.flatMap(({ effectiveValues, variantRef }) =>
      effectiveValues.map((fact) =>
        sourceValueFact(fact.sourceLevel === 'PRODUCT' ? row.productRef : variantRef, fact),
      ),
    ),
  ]);

const candidateProblem = (row: CandidateFacts): string | undefined => {
  if (row.variants.reduce((count, { codes }) => count + codes.length, 0) > CATALOG_SEARCH_MAX_CODES) {
    return `A discovery row carries at most ${CATALOG_SEARCH_MAX_CODES} indexed codes over all its members`;
  }
  if (!candidateRefs(row).every(({ tenantId }) => tenantId === row.productRef.tenantId)) {
    return 'Every ref of a discovery row belongs to the Tenant of its Product';
  }
  if (!membersBelongToProduct(row)) {
    return 'A recorded member belongs to the Product of its row and appears once';
  }
  if (!packagesBelongToOneMember(row)) {
    return 'A Package Definition is recorded under one member of its row';
  }
  if (!candidateLocales(row).every((locale) => locale === row.locale)) {
    return 'Every linguistic fact is stored under exactly the locale of its row';
  }
  if (!row.productValues.every(({ sourceLevel }) => sourceLevel === 'PRODUCT')) {
    return 'A Product value is sourced from the Product level';
  }
  if (!catalogSearchSpecialStandsAlone(row.productValues)) {
    return 'A special state is the sole Product value of its definition';
  }
  if (!sourceValueViewsAgree(row)) {
    return 'Visible values from the same source must agree on any special state';
  }
  if (!vectorMatchesFacts(row)) {
    return 'The source vector names the revisions of the localized facts and classification it carries';
  }
  if (!emptyFamiliesCarryNoFacts(row)) {
    return 'An established-empty family carries no facts';
  }
  return catalogSearchCodeAttributionProblem(row.variants.flatMap(({ codes }) => codes));
};

/**
 * A Product that may be indexed for Guest discovery: ACTIVE, with an approved factual title in
 * exactly the row locale. Everything else on the row is present only by an owner grant. The title and
 * description carry the uses Catalog's publication gate actually decided for them, so the digest
 * changes with them and a consumer explains a match only from a text whose uses allow it.
 */
export const CatalogSearchCandidateSchema = Schema.TaggedStruct('CANDIDATE', {
  brand: BrandClaimSchema,
  categories: CatalogSearchPublicClassificationSchema,
  description: Schema.optionalKey(CatalogSearchGrantedTextSchema),
  docDigest: CatalogSearchDocDigestSchema,
  lifecycle: Schema.Literal(activeLifecycle),
  locale: StoredCatalogLocaleSchema,
  productRef: CatalogSearchProductRefSchema,
  productValues: Schema.Array(CatalogSearchPublicValueSchema),
  title: CatalogSearchGrantedTextSchema.check(
    Schema.makeFilter(({ text }) => (text.length <= 240 ? undefined : 'A Product title has at most 240 characters')),
  ),
  validUntil: ValidityBoundarySchema,
  variants: Schema.Array(CatalogSearchRecordedMemberSchema).check(Schema.isMaxLength(CATALOG_SEARCH_MAX_MEMBERS)),
  vector: CatalogSearchSourceVectorSchema,
}).check(Schema.makeFilter(candidateProblem));
export type CatalogSearchCandidate = typeof CatalogSearchCandidateSchema.Type;

/**
 * An enumerated identity that is not indexed. It is part of coverage, carries no public fact and
 * its internal reason never leaves the projection worker.
 */
export const CatalogSearchNotCandidateSchema = Schema.TaggedStruct('NOT_CANDIDATE', {
  lifecycle: ProductLifecycleSchema,
  productRef: CatalogSearchProductRefSchema,
  reason: Schema.Literals([localizedFactsAbsent, 'PRESENTATION_WITHHELD', productNotActive, 'TITLE_ABSENT']),
  vector: Schema.Struct({ localized: LocalizedHeadSchema, product: CatalogRevisionNumberSchema }),
}).check(
  Schema.makeFilter(({ lifecycle, reason, vector }) => {
    if ((lifecycle === activeLifecycle) === (reason === productNotActive)) {
      return 'Only a Product that is not ACTIVE is omitted for its lifecycle';
    }
    return (reason === localizedFactsAbsent) ===
      (lifecycle === activeLifecycle && vector.localized.state !== presentState)
      ? undefined
      : 'Absent localized facts are reported exactly when the owner established their absence';
  }),
);
export type CatalogSearchNotCandidate = typeof CatalogSearchNotCandidateSchema.Type;

/** Answer to a by-refs request for an identity Catalog does not hold in this Tenant. */
export const CatalogSearchNotFoundSchema = Schema.TaggedStruct('NOT_FOUND', {
  productRef: CatalogSearchProductRefSchema,
});
export type CatalogSearchNotFound = typeof CatalogSearchNotFoundSchema.Type;

/**
 * Version 1 of the deny-by-default public discovery row. Effect strips unknown properties unless
 * the decoder is given CATALOG_SEARCH_PARSE_OPTIONS; every decode of this contract passes it. The
 * annotation records the same options for generated boundaries and does not change a plain decoder.
 */
export const CatalogSearchRowSchema = Schema.Union([
  CatalogSearchCandidateSchema,
  CatalogSearchNotCandidateSchema,
  CatalogSearchNotFoundSchema,
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type CatalogSearchRow = typeof CatalogSearchRowSchema.Type;
