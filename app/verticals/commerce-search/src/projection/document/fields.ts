import type { CatalogSearchCandidate } from '@app/catalog-selection-contracts/catalog-search-facts';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchPublicUses,
  CatalogSearchRefIdentity,
  CatalogSearchValue,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type { CoreSearchStructuredDocument } from '@app/core-runtime/search/structured/contracts';

import { discoveryFieldRole } from '../../configuration/policy/profile.ts';
import type { FieldKey } from '../../configuration/policy/schema.ts';
import { discoveryTextFactSource, discoveryTextIndexable } from './evidence.ts';
import type { DiscoveryTextFact } from './evidence.ts';

const variant = 'VARIANT';

/** One logical field value of a level with the fact source Core keeps its occurrence of. */
export type DiscoveryField = CoreSearchStructuredDocument['fields'][number];

/** A Variant the member-level values of one member are recorded on. */
export interface DiscoveryMemberPlace {
  readonly key: string;
  readonly ref: CatalogSearchRefIdentity;
}

type FactWithoutField = Omit<DiscoveryTextFact, 'field'>;

/**
 * The field of one owner value: one logical value, its whole text, never split or cut here (Core
 * segments it with its logical slot). Absent when the profile does not enable the field or an
 * owner grant the text is read through denies MATCH.
 */
const discoveryField = (
  roles: ReadonlySet<string>,
  field: FieldKey,
  text: string,
  fact: FactWithoutField,
): readonly DiscoveryField[] => {
  const role = discoveryFieldRole(field);
  return roles.has(role) && discoveryTextIndexable(fact)
    ? [{ role, source: discoveryTextFactSource({ ...fact, field: field.kind }), text }]
    : [];
};

/**
 * The field of one Catalog value: a text in its own language, or a controlled value's granted label
 * as the fact of that controlled value at its value and label revisions.
 */
export const discoveryValueField = (
  roles: ReadonlySet<string>,
  field: FieldKey,
  value: CatalogSearchValue,
  fact: Omit<FactWithoutField, 'locale'>,
): readonly DiscoveryField[] => {
  if (value.kind === 'TEXT') {
    return discoveryField(
      roles,
      field,
      value.text,
      value.language.kind === 'EXACT' ? { ...fact, locale: value.language.locale } : fact,
    );
  }
  return value.kind === 'CONTROLLED' && value.label !== undefined
    ? discoveryField(roles, field, value.label.text, {
        ...fact,
        controlled: { labelRevision: value.label.revision, valueRef: value.valueRef, valueRevision: value.revision },
        grants: [...fact.grants, value.label.uses],
        locale: value.label.locale,
      })
    : [];
};

/** Descriptive attribute values opted into lexical search, on the Product level or on one member. */
export const discoveryAttributeFields = (
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
  values: CatalogSearchCandidate['productValues'],
  productRef: CatalogSearchRefIdentity,
  member?: DiscoveryMemberPlace,
): readonly DiscoveryField[] =>
  values.flatMap(({ definitionRef, sourceLevel, sourceRevision, uses, value }) => {
    if (!lexicalAttributeKeys.has(catalogSearchRefKey(definitionRef))) {
      return [];
    }
    const fact = {
      definition: definitionRef,
      grants: [uses],
      owner: sourceLevel === variant && member !== undefined ? member.ref : productRef,
      revision: sourceRevision,
    };
    return discoveryValueField(
      roles,
      { definitionRef, kind: 'ATTRIBUTE' },
      value,
      member === undefined ? fact : { ...fact, member: member.key },
    );
  });

const includesUses = (granted: CatalogSearchPublicUses, claimed: CatalogSearchPublicUses): boolean => {
  const grants = new Set(granted);
  return claimed.every((use) => grants.has(use));
};

type Category = CatalogSearchCandidate['categories']['direct'][number];
type Ancestor = CatalogSearchCandidate['categories']['ancestors'][number];
type CategoryLabel = NonNullable<Category['label']>;

/** An ancestor label repeated through a direct assignment of the same category may only narrow it. */
const isRestrictedLabel = (
  direct: CategoryLabel | undefined,
  ancestor: CategoryLabel | undefined,
  uses: CatalogSearchPublicUses,
): boolean => {
  const permitted = new Set(uses);
  const expectedUses = direct?.uses.filter((use) => permitted.has(use)) ?? [];
  if (ancestor === undefined) {
    return expectedUses.length === 0;
  }
  return (
    direct !== undefined &&
    direct.locale === ancestor.locale &&
    direct.revision === ancestor.revision &&
    direct.text === ancestor.text &&
    expectedUses.length === ancestor.uses.length &&
    includesUses(expectedUses, ancestor.uses)
  );
};

/**
 * The grants a category label is read through: the path, every direct edge it is reached by and the
 * label; undefined when the classification contradicts itself (an edge or label wider than the path
 * it serves, or an ancestor view of a direct category that widens it).
 */
const categoryGrants = (
  category: Ancestor | Category,
  directByRef: ReadonlyMap<string, Category>,
): readonly CatalogSearchPublicUses[] | undefined => {
  const { label, uses } = category;
  if ('categoryRef' in category) {
    return label === undefined || includesUses(uses, label.uses) ? [uses] : undefined;
  }
  const directEntry = directByRef.get(catalogSearchRefKey(category.ancestorRef));
  const edges = category.viaDirectCategories.map((ref) => directByRef.get(catalogSearchRefKey(ref))?.uses);
  const consistent =
    (directEntry === undefined ||
      (includesUses(directEntry.uses, uses) && isRestrictedLabel(directEntry.label, label, uses))) &&
    edges.every((edge) => edge !== undefined && includesUses(edge, uses)) &&
    (label === undefined || includesUses(uses, label.uses));
  return consistent ? [uses, ...edges.flatMap((edge) => (edge === undefined ? [] : [edge]))] : undefined;
};

/** One field per granted category label in the row locale; null when the classification contradicts itself. */
const categoryFields = (row: CatalogSearchCandidate, roles: ReadonlySet<string>): readonly DiscoveryField[] | null => {
  const { ancestors, direct } = row.categories;
  const directByRef = new Map(direct.map((entry) => [catalogSearchRefKey(entry.categoryRef), entry]));
  const fields = [...direct, ...ancestors].map((category) => {
    const grants = categoryGrants(category, directByRef);
    if (grants === undefined) {
      return null;
    }
    const { label } = category;
    return label?.locale === row.locale
      ? discoveryField(roles, { kind: 'CATEGORY_TITLE' }, label.text, {
          grants: [...grants, label.uses],
          locale: label.locale,
          owner: 'categoryRef' in category ? category.categoryRef : category.ancestorRef,
          revision: label.revision,
        })
      : [];
  });
  return fields.every((field) => field !== null) ? fields.flat() : null;
};

/**
 * The Product-level fields of a row: title, description, brand label, every category label of the
 * direct assignments and their whole ancestor closure, and the Product's own descriptive values
 * when it has no members. Null when the classification contradicts itself.
 */
export const discoveryProductFields = (
  row: CatalogSearchCandidate,
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
): readonly DiscoveryField[] | null => {
  const { brand, description, productRef, title } = row;
  const categories = categoryFields(row, roles);
  if (categories === null) {
    return null;
  }
  // The title and description carry the uses Catalog's publication gate decided for them; only those grant a match.
  const granted = (text: NonNullable<CatalogSearchCandidate['description']>) => ({
    grants: [text.uses],
    locale: text.locale,
    owner: productRef,
    revision: text.revision,
  });
  return [
    ...discoveryField(roles, { kind: 'PRODUCT_TITLE' }, title.text, granted(title)),
    ...(description === undefined
      ? []
      : discoveryField(roles, { kind: 'PRODUCT_DESCRIPTION' }, description.text, granted(description))),
    ...(brand.kind !== 'ASSIGNED' || brand.label?.locale !== row.locale
      ? []
      : discoveryField(roles, { kind: 'BRAND_NAME' }, brand.label.text, {
          grants: [brand.uses, brand.label.uses],
          locale: brand.label.locale,
          owner: brand.brandRef,
          revision: brand.label.revision,
        })),
    ...categories,
    ...(row.variants.length === 0 && row.vector.members.state === 'ESTABLISHED_EMPTY'
      ? discoveryAttributeFields(roles, lexicalAttributeKeys, row.productValues, productRef)
      : []),
  ];
};
