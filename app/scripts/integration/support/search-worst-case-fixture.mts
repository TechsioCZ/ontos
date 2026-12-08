import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchCandidateSchema,
} from '@app/catalog-selection-contracts/catalog-search-facts';
import type { CatalogSearchCandidate } from '@app/catalog-selection-contracts/catalog-search-facts';
import { coreSearchStableDigest } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import {
  SEARCH_WORST_CASE_COMPATIBILITY_ROLE,
  SEARCH_WORST_CASE_GRANTS,
  searchWorstCaseCodeGrant,
} from '../../../packages/core-runtime/tests/support/search-worst-case-fixture.ts';
import type {
  SearchWorstCaseAttribute,
  SearchWorstCaseCode,
  SearchWorstCaseGrant,
  SearchWorstCaseCorpus,
  SearchWorstCaseLocale,
  SearchWorstCaseMember,
  SearchWorstCaseProduct,
  SearchWorstCaseText,
} from '../../../packages/core-runtime/tests/support/search-worst-case-fixture.ts';

/*
 * The shared worst-case fixture in Catalog's owner terms (G-BOUND): the deny-by-default public
 * discovery row Catalog must answer as CANDIDATE, never OVERSIZE, for every fixture Product. Each
 * row is decoded through Catalog's own contract with its strict parse options, so a row that the
 * owner bounds refuse fails here and never reaches a seed or an expectation. The DISPLAY, MATCH and
 * LOOKUP uses come from the fixture's one grant definition (`SEARCH_WORST_CASE_GRANTS`), the same
 * one the Core projection's fact sources come from, so the two cannot drift: Core's MATCH bit of a
 * code is the LOOKUP use here, never a lexical MATCH use. Every digest is
 * content-addressed: a family digest covers exactly the facts of its family and `docDigest` the
 * whole row.
 */

export {
  searchWorstCaseCorpus,
  searchWorstCaseDocument,
  searchWorstCaseProfile,
} from '../../../packages/core-runtime/tests/support/search-worst-case-fixture.ts';

type CandidateInput = typeof CatalogSearchCandidateSchema.Encoded;
type MemberInput = CandidateInput['variants'][number];
type ValueInput = MemberInput['effectiveValues'][number];

const CATALOG = 'commerce.catalog' as const;
const ATTRIBUTE_DEFINITION = 'commerce.catalog.attribute-definition' as const;
const CONTROLLED_VALUE = 'commerce.catalog.controlled-attribute-value' as const;
const PACKAGE_DEFINITION = 'commerce.catalog.package-definition' as const;
const VARIANT = 'VARIANT' as const;
const ACTIVE = 'ACTIVE' as const;
const PRESENT = 'PRESENT' as const;
const DISPLAY = 'DISPLAY' as const;
const FACET = 'FACET' as const;
const LOOKUP = 'LOOKUP' as const;
const MATCH = 'MATCH' as const;
const REVISION = 1;
type Use = typeof DISPLAY | typeof FACET | typeof LOOKUP | typeof MATCH;
/** The owner's DISPLAY and MATCH of `grant` around the uses Catalog adds for the fact kind (FACET, LOOKUP). */
const usesOf = (grant: SearchWorstCaseGrant, added: readonly Use[] = []): Use[] => [
  ...(grant.display ? [DISPLAY] : []),
  ...added,
  ...(grant.match ? [MATCH] : []),
];
const SHOWN_AND_MATCHED = usesOf(SEARCH_WORST_CASE_GRANTS.text);
const FILTERABLE = usesOf(SEARCH_WORST_CASE_GRANTS.text, [FACET]);
const CODE_USES: readonly Use[] = [LOOKUP];
const LENGTH_DIMENSION = 'length' as const;
const CENTIMETRE = 'cm';

/**
 * Catalog-only identities (definitions, controlled values, unit) derived from their fixture key, in
 * namespaces no fixture resource uses.
 */
const catalogUuid = (namespace: string, key: string): string =>
  `${namespace}-0000-4000-8000-${coreSearchStableDigest([namespace, key]).slice(0, 12)}`;
const DEFINITION_NAMESPACE = '80000000';
const CONTROLLED_NAMESPACE = '81000000';
const UNIT_NAMESPACE = '82000000';
const DIGEST_VERSION = 1;
const WIDTH_DEFINITION = 'width';

const ref = <ResourceType extends string>(tenantId: string, resourceType: ResourceType, resourceId: string) => ({
  moduleId: CATALOG,
  resourceId,
  resourceType,
  tenantId,
});

const grantedText = (locale: SearchWorstCaseLocale, text: string) => ({
  locale,
  revision: REVISION,
  text,
  uses: [...SHOWN_AND_MATCHED],
});

const controlledValue = (tenantId: string, value: string, label: string, locale: SearchWorstCaseLocale) => ({
  kind: 'CONTROLLED' as const,
  label: grantedText(locale, label),
  revision: REVISION,
  valueRef: ref(tenantId, CONTROLLED_VALUE, catalogUuid(CONTROLLED_NAMESPACE, value)),
});

const definitionRef = (tenantId: string, key: string) =>
  ref(tenantId, ATTRIBUTE_DEFINITION, catalogUuid(DEFINITION_NAMESPACE, key));

const valueAt =
  (sourceLevel: ValueInput['sourceLevel']) =>
  (tenantId: string, key: string, value: ValueInput['value']): ValueInput => ({
    definitionRef: definitionRef(tenantId, key),
    definitionRevision: REVISION,
    scope: 'B2C_GUEST_DISCOVERY',
    sourceLevel,
    sourceRevision: REVISION,
    uses: [...FILTERABLE],
    value,
  });
const memberValue = valueAt(VARIANT);
const productValue = valueAt('PRODUCT');

const textValue = (text: string, locale: SearchWorstCaseLocale): ValueInput['value'] => ({
  kind: 'TEXT',
  language: { kind: 'EXACT', locale },
  text,
});

/** The Product-level attributes, as the Product carries them and as every Variant inherits them. */
const productValuesOf = (
  tenantId: string,
  attributes: readonly SearchWorstCaseAttribute[],
  locale: SearchWorstCaseLocale,
): readonly ValueInput[] =>
  attributes.map(({ role, text }) => productValue(tenantId, role, textValue(text[locale], locale)));

const codeOf = (
  code: SearchWorstCaseCode,
  variantRef: MemberInput['variantRef'],
  packageRef: ReturnType<typeof ref<typeof PACKAGE_DEFINITION>>,
): MemberInput['codes'][number] => {
  const uses = usesOf(searchWorstCaseCodeGrant(code), CODE_USES);
  if (code.kind === 'gtin') {
    return {
      _tag: 'CONFIRMED_GTIN',
      digits: code.value,
      sourceRevision: REVISION,
      target:
        code.targetKind === 'package'
          ? { contentRevision: REVISION, definitionRef: packageRef, kind: 'PACKAGE_LEVEL' }
          : { kind: VARIANT, variantRef },
      uses,
    };
  }
  const target = { kind: VARIANT, variantRef } as const;
  return code.state === 'current'
    ? {
        _tag: 'CURRENT_SKU',
        comparisonKey: code.value,
        displayCode: code.value,
        sourceRevision: REVISION,
        target,
        uses,
      }
    : { _tag: 'HISTORICAL_SKU', comparisonKey: code.value, sourceRevision: REVISION, target, uses };
};

const memberOf = (
  tenantId: string,
  productRef: CandidateInput['productRef'],
  inherited: readonly ValueInput[],
  member: SearchWorstCaseMember,
  locale: SearchWorstCaseLocale,
): MemberInput => {
  const variantRef = ref(tenantId, 'commerce.catalog.variant', member.key);
  const packageRef = ref(tenantId, PACKAGE_DEFINITION, member.packageId);
  const texts = member.attributes.map(({ role, text }) => memberValue(tenantId, role, textValue(text[locale], locale)));
  const compatibility = member.compatibility.map((value) =>
    memberValue(tenantId, SEARCH_WORST_CASE_COMPATIBILITY_ROLE, controlledValue(tenantId, value, value, locale)),
  );
  const width = memberValue(tenantId, WIDTH_DEFINITION, {
    amount: member.width,
    dimension: LENGTH_DIMENSION,
    kind: 'MEASUREMENT',
    unit: {
      revision: REVISION,
      unitRef: ref(tenantId, 'commerce.catalog.unit', catalogUuid(UNIT_NAMESPACE, CENTIMETRE)),
    },
  });
  return {
    axes: member.axes.map(({ facet, label, value }) => ({
      definitionRef: definitionRef(tenantId, facet),
      definitionRevision: REVISION,
      values: [{ uses: [...FILTERABLE], value: controlledValue(tenantId, value, label[locale], locale) }],
    })),
    codes: member.codes.map((code) => codeOf(code, variantRef, packageRef)),
    effectiveValues: [...inherited, ...texts, ...compatibility, width],
    identityUses: [...SHOWN_AND_MATCHED],
    lifecycle: ACTIVE,
    localized: {
      description: { text: member.description[locale], uses: [...SHOWN_AND_MATCHED] },
      locale,
      name: { text: member.name[locale], uses: [...SHOWN_AND_MATCHED] },
      revision: REVISION,
    },
    packages: [{ contentRevision: REVISION, definitionRef: packageRef, role: 'PACKAGE_LEVEL', uses: [DISPLAY] }],
    productRef,
    revision: REVISION,
    variantRef,
  };
};

const categoriesOf = (
  corpus: SearchWorstCaseCorpus,
  product: SearchWorstCaseProduct,
  locale: SearchWorstCaseLocale,
) => {
  const byId = new Map(corpus.categories.map((category) => [category.id, category]));
  const categoryRef = (id: string) => ref(corpus.tenantId, 'commerce.catalog.product-category', id);
  const label = (id: string) => grantedText(locale, byId.get(id)?.label[locale] ?? id);
  const ancestorsOf = (id: string | undefined): readonly string[] => {
    const parent = id === undefined ? undefined : byId.get(id)?.parentId;
    return parent === undefined ? [] : [parent, ...ancestorsOf(parent)];
  };
  const direct = new Set(product.categories.direct);
  const reached = product.categories.direct.map((id) => ({ id, through: new Set(ancestorsOf(id)) }));
  return {
    ancestors: product.categories.closure.flatMap((id) =>
      direct.has(id)
        ? []
        : [
            {
              ancestorRef: categoryRef(id),
              label: label(id),
              uses: [...FILTERABLE],
              viaDirectCategories: reached.flatMap((via) => (via.through.has(id) ? [categoryRef(via.id)] : [])),
            },
          ],
    ),
    direct: product.categories.direct.map((id) => ({
      categoryRef: categoryRef(id),
      label: label(id),
      uses: [...FILTERABLE],
    })),
    revision: { assignments: direct.size > 0 ? REVISION : 0, hierarchy: REVISION },
  };
};

type Facts = Parameters<typeof coreSearchStableDigest>[0];
/** The digest of exactly the facts of one family. */
const factsDigest = (family: string, facts: Facts): string => coreSearchStableDigest([DIGEST_VERSION, family, facts]);
const familyDigest = (family: string, facts: Facts) => ({ digest: factsDigest(family, facts), state: PRESENT });

const brandOf = (tenantId: string, product: SearchWorstCaseProduct, locale: SearchWorstCaseLocale) =>
  product.brand === undefined
    ? ({ kind: 'UNKNOWN' } as const)
    : ({
        brandRef: ref(tenantId, 'commerce.catalog.brand', product.brand.id),
        kind: 'ASSIGNED',
        label: grantedText(locale, product.brand.label[locale]),
        revision: REVISION,
        uses: [...FILTERABLE],
      } as const);

const localizedText = (text: SearchWorstCaseText, locale: SearchWorstCaseLocale) => ({
  locale,
  revision: REVISION,
  text: text[locale],
});

type UndigestedRow = Omit<CandidateInput, 'docDigest' | 'vector'>;

/** One decision that granted uses to one public field of one resource, as Catalog records it. */
interface GrantRecord {
  readonly field: string;
  readonly resourceId: string;
  readonly uses: readonly Use[];
}
const granted = (field: string, resourceId: string, uses: readonly Use[]): readonly GrantRecord[] =>
  uses.length === 0 ? [] : [{ field, resourceId, uses: [...uses] }];
const attributeField = (value: ValueInput): string => `ATTRIBUTE/${value.definitionRef.resourceId}`;

const memberGrants = (member: MemberInput): readonly GrantRecord[] => {
  const variantId = member.variantRef.resourceId;
  return [
    ...granted('VARIANT_IDENTITY', variantId, member.identityUses),
    ...granted('VARIANT_NAME', variantId, member.localized?.name?.uses ?? []),
    ...granted('VARIANT_DESCRIPTION', variantId, member.localized?.description?.uses ?? []),
    ...member.axes.flatMap((axis) =>
      axis.values.flatMap(({ uses }) => granted(`AXIS/${axis.definitionRef.resourceId}`, variantId, uses)),
    ),
    ...member.effectiveValues.flatMap((value) =>
      value.sourceLevel === VARIANT ? granted(attributeField(value), variantId, value.uses) : [],
    ),
    ...member.packages.flatMap((entry) => granted(`PACKAGE/${entry.role}`, entry.definitionRef.resourceId, entry.uses)),
    ...member.codes.flatMap(({ _tag, target, uses }) =>
      granted(_tag, target.kind === VARIANT ? target.variantRef.resourceId : target.definitionRef.resourceId, uses),
    ),
  ];
};

/**
 * Every decision that granted a use to a public fact of the row: the field, the resource and the
 * uses, never the fact's value, so a changed text or code leaves them as they are.
 */
const grantsOf = (row: UndigestedRow): readonly GrantRecord[] => {
  const productId = row.productRef.resourceId;
  const categories = [
    ...row.categories.direct.map(({ categoryRef, label, uses }) => ({ id: categoryRef.resourceId, label, uses })),
    ...row.categories.ancestors.map(({ ancestorRef, label, uses }) => ({ id: ancestorRef.resourceId, label, uses })),
  ];
  return [
    ...granted('PRODUCT_TITLE', productId, SHOWN_AND_MATCHED),
    ...granted('PRODUCT_DESCRIPTION', productId, SHOWN_AND_MATCHED),
    ...(row.brand.kind === 'ASSIGNED'
      ? [
          ...granted('BRAND_IDENTITY', row.brand.brandRef.resourceId, row.brand.uses),
          ...granted('BRAND_LABEL', row.brand.brandRef.resourceId, row.brand.label?.uses ?? []),
        ]
      : []),
    ...categories.flatMap(({ id, label, uses }) => [
      ...granted('CATEGORY', id, uses),
      ...granted('CATEGORY_LABEL', id, label?.uses ?? []),
    ]),
    ...row.productValues.flatMap((value) => granted(attributeField(value), productId, value.uses)),
    ...row.variants.flatMap(memberGrants),
  ];
};

/**
 * The source vector and document digest of a row, computed from its facts: each family digest
 * covers exactly the facts of its family (as Catalog's own producer groups them; `publicFields`
 * the grant decisions of `grantsOf`) and `docDigest` the whole row without itself. States and
 * revisions are the fixture's.
 */
export const searchWorstCaseCatalogDigested = (row: UndigestedRow): CandidateInput => {
  const values = [...row.productValues, ...row.variants.flatMap(({ effectiveValues }) => effectiveValues)];
  const measured = values.filter(({ value }) => value.kind === 'MEASUREMENT');
  const brandFacts = row.brand.kind === 'UNKNOWN' ? [] : [row.brand];
  const vector: CandidateInput['vector'] = {
    attributes: familyDigest('attributes', values),
    brand:
      brandFacts.length === 0
        ? { digest: factsDigest('brand', brandFacts), state: 'ESTABLISHED_EMPTY' }
        : familyDigest('brand', brandFacts),
    classification: row.categories.revision,
    codes: familyDigest(
      'codes',
      row.variants.flatMap(({ codes }) => codes),
    ),
    localized: { revision: REVISION, state: PRESENT },
    measurementUnits: familyDigest('measurement-units', measured),
    members: familyDigest('members', row.variants),
    packages: familyDigest(
      'packages',
      row.variants.flatMap(({ packages }) => packages),
    ),
    product: REVISION,
    publicFields: familyDigest('public-fields', grantsOf(row)),
  };
  return { ...row, docDigest: factsDigest('document', { ...row, vector }), vector };
};

/** Catalog's discovery row for one fixture Product in one locale, unchecked. */
export const searchWorstCaseCatalogRow = (
  corpus: SearchWorstCaseCorpus,
  product: SearchWorstCaseProduct,
  locale: SearchWorstCaseLocale,
): CandidateInput => {
  const productRef = ref(corpus.tenantId, 'commerce.catalog.product', product.resourceId);
  const categories = categoriesOf(corpus, product, locale);
  const brand = brandOf(corpus.tenantId, product, locale);
  const productValues = productValuesOf(corpus.tenantId, product.attributes, locale);
  const variants = product.members.map((member) =>
    memberOf(corpus.tenantId, productRef, productValues, member, locale),
  );
  return searchWorstCaseCatalogDigested({
    _tag: 'CANDIDATE',
    brand,
    categories,
    description: localizedText(product.description, locale),
    lifecycle: ACTIVE,
    locale,
    productRef,
    productValues,
    title: localizedText(product.title, locale),
    validUntil: { kind: 'UNBOUNDED' },
    variants,
  });
};

const decodeCandidate = Schema.decodeUnknownEffect(CatalogSearchCandidateSchema, CATALOG_SEARCH_PARSE_OPTIONS);

/**
 * The CANDIDATE Catalog must answer for one fixture Product, decoded through the owner contract.
 * A refusal is a fixture defect (a legal Product must stay a candidate) and fails the caller.
 */
export const searchWorstCaseCatalogCandidate = (
  corpus: SearchWorstCaseCorpus,
  product: SearchWorstCaseProduct,
  locale: SearchWorstCaseLocale,
): Effect.Effect<CatalogSearchCandidate, Schema.SchemaError> =>
  decodeCandidate(searchWorstCaseCatalogRow(corpus, product, locale));

/** Every fixture Product of the corpus as Catalog candidates in one locale, in corpus order. */
export const searchWorstCaseCatalogCandidates = (corpus: SearchWorstCaseCorpus, locale: SearchWorstCaseLocale) =>
  Effect.all(corpus.products.map((product) => searchWorstCaseCatalogCandidate(corpus, product, locale)));
