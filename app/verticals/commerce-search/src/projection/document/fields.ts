import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import type { CatalogSearchCandidate } from '@app/catalog-selection-contracts/catalog-search-facts';
import {
  CatalogSearchGrantedTextSchema,
  CatalogSearchPublicUsesSchema,
  CatalogSearchValueSchema,
  catalogSearchAllDistinct,
  catalogSearchRefKey,
  catalogSearchTypedRef,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchRecordedMember,
  CatalogSearchValue,
} from '@app/catalog-selection-contracts/catalog-search-member';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { Match, Schema } from 'effect';

import { discoveryFieldRole } from '../../configuration/policy/profile.ts';
import { FieldKeySchema } from '../../configuration/policy/schema.ts';
import type { FieldKey } from '../../configuration/policy/schema.ts';

const matchUse = 'MATCH';
const variant = 'VARIANT';
const categoryRef = catalogSearchTypedRef('commerce.catalog.product-category');
const classificationRevision = Schema.Finite.check(
  Schema.isInt(),
  Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 }),
);
const ownerRef = Schema.Union([
  categoryRef,
  catalogSearchTypedRef('commerce.catalog.brand'),
  catalogSearchTypedRef('commerce.catalog.product'),
  catalogSearchTypedRef('commerce.catalog.variant'),
]);
export const DiscoveryMemberLocusSchema = Schema.Struct({
  identityUses: CatalogSearchPublicUsesSchema,
  key: Schema.String,
  ref: catalogSearchTypedRef('commerce.catalog.variant'),
  revision: CatalogRevisionNumberSchema,
});
type MemberLocus = typeof DiscoveryMemberLocusSchema.Type;
export const DiscoveryTextSourceSchema = Schema.Struct({
  assignment: Schema.optionalKey(
    Schema.Struct({
      revision: CatalogRevisionNumberSchema,
      uses: CatalogSearchPublicUsesSchema,
    }),
  ),
  categoryPath: Schema.optionalKey(
    Schema.Struct({
      assignments: classificationRevision,
      hierarchy: classificationRevision,
      via: Schema.Array(Schema.Struct({ ref: categoryRef, uses: CatalogSearchPublicUsesSchema })),
    }),
  ),
  definition: Schema.optionalKey(
    Schema.Struct({
      ref: catalogSearchTypedRef('commerce.catalog.attribute-definition'),
      revision: CatalogRevisionNumberSchema,
    }),
  ),
  field: FieldKeySchema,
  labelUses: Schema.optionalKey(CatalogSearchPublicUsesSchema),
  locale: Schema.optionalKey(CatalogSearchGrantedTextSchema.fields.locale),
  member: Schema.optionalKey(DiscoveryMemberLocusSchema),
  ownerRef,
  revision: CatalogRevisionNumberSchema,
  role: Schema.String,
  sourceUses: Schema.optionalKey(CatalogSearchPublicUsesSchema),
  text: Schema.String,
  value: Schema.optionalKey(CatalogSearchValueSchema),
});
type TextSource = typeof DiscoveryTextSourceSchema.Type;
type PublicUses = NonNullable<TextSource['sourceUses']>;
type CategoryPath = NonNullable<TextSource['categoryPath']>;

const isLocalizedText = Schema.is(CatalogSearchGrantedTextSchema.fields.text);
const includesUses = (granted: PublicUses, claimed: PublicUses) => {
  const grants = new Set(granted);
  return claimed.every((use) => grants.has(use));
};
const isCategoryPath = (owner: TextSource['ownerRef'], uses: PublicUses, via: CategoryPath['via']) =>
  catalogSearchAllDistinct(via.map(({ ref }) => catalogSearchRefKey(ref))) &&
  via.every(
    ({ ref, uses: directUses }) =>
      ref.tenantId === owner.tenantId &&
      catalogSearchRefKey(ref) !== catalogSearchRefKey(owner) &&
      includesUses(directUses, uses),
  );

type CategoryLabel = NonNullable<CatalogSearchCandidate['categories']['direct'][number]['label']>;

const isRestrictedLabel = (
  direct: CategoryLabel | undefined,
  ancestor: CategoryLabel | undefined,
  uses: PublicUses,
) => {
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

const storedCategoryLabel = ({ labelUses, locale, revision, text }: TextSource): CategoryLabel | undefined =>
  labelUses === undefined || locale === undefined ? undefined : { locale, revision, text, uses: labelUses };

const ancestryIsAcyclic = (paths: ReadonlyMap<string, readonly string[]>): boolean => {
  let remaining = paths;
  while (remaining.size > 0) {
    const current = remaining;
    const next = new Map([...current].filter(([, vias]) => vias.some((via) => current.has(via))));
    if (next.size === remaining.size) {
      return false;
    }
    remaining = next;
  }
  return true;
};

export const hasConsistentCategoryAssignments = (
  fields: readonly TextSource[],
  expectedBasis: string | undefined,
): boolean => {
  const basis = fields.find(({ categoryPath }) => categoryPath !== undefined)?.categoryPath;
  if (basis === undefined) {
    return true;
  }
  if (expectedBasis !== undefined && formatDiscoveryClassificationBasis(basis) !== expectedBasis) {
    return false;
  }
  const directUses = new Map<string, PublicUses>();
  const directFields = new Map<string, TextSource>();
  const paths = new Map<string, readonly string[]>();
  const consistent = fields.every((field) => {
    const { categoryPath, ownerRef: owner, sourceUses } = field;
    if (categoryPath === undefined || sourceUses === undefined) {
      return true;
    }
    if (categoryPath.assignments !== basis.assignments || categoryPath.hierarchy !== basis.hierarchy) {
      return false;
    }
    const ownerKey = catalogSearchRefKey(owner);
    if (categoryPath.via.length === 0) {
      if (directFields.has(ownerKey)) {
        return false;
      }
      directFields.set(ownerKey, field);
    } else {
      if (paths.has(ownerKey)) {
        return false;
      }
      paths.set(
        ownerKey,
        categoryPath.via.map(({ ref }) => catalogSearchRefKey(ref)),
      );
    }
    const claims = categoryPath.via.length === 0 ? [{ ref: owner, uses: sourceUses }] : categoryPath.via;
    return claims.every(({ ref, uses }) => {
      const key = catalogSearchRefKey(ref);
      const known = directUses.get(key);
      if (known !== undefined) {
        return known.length === uses.length && includesUses(known, uses);
      }
      directUses.set(key, uses);
      return true;
    });
  });
  return (
    consistent &&
    ancestryIsAcyclic(paths) &&
    fields.every((field) => {
      const { categoryPath, ownerRef: owner, sourceUses } = field;
      if (categoryPath === undefined || categoryPath.via.length === 0 || sourceUses === undefined) {
        return true;
      }
      const key = catalogSearchRefKey(owner);
      const known = directUses.get(key);
      const directField = directFields.get(key);
      return (
        (known === undefined || includesUses(known, sourceUses)) &&
        (directField === undefined ||
          isRestrictedLabel(storedCategoryLabel(directField), storedCategoryLabel(field), sourceUses))
      );
    })
  );
};

const isLocalizedSource = (
  { assignment, categoryPath, definition, labelUses, locale, member, ownerRef: owner, text, value }: TextSource,
  productRef: CatalogSearchCandidate['productRef'],
) =>
  locale !== undefined &&
  isLocalizedText(text) &&
  catalogSearchRefKey(owner) === catalogSearchRefKey(productRef) &&
  member === undefined &&
  assignment === undefined &&
  categoryPath === undefined &&
  definition === undefined &&
  labelUses === undefined &&
  value === undefined;

const isBrandSource = ({
  assignment,
  categoryPath,
  definition,
  labelUses,
  locale,
  member,
  ownerRef: owner,
  sourceUses,
  text,
  value,
}: TextSource) =>
  owner.resourceType === 'commerce.catalog.brand' &&
  isLocalizedText(text) &&
  locale !== undefined &&
  sourceUses !== undefined &&
  assignment?.uses.includes(matchUse) === true &&
  member === undefined &&
  categoryPath === undefined &&
  definition === undefined &&
  labelUses === undefined &&
  value === undefined;

const isCategorySource = ({
  assignment,
  categoryPath,
  definition,
  labelUses,
  locale,
  member,
  ownerRef: owner,
  sourceUses,
  text,
  value,
}: TextSource) =>
  owner.resourceType === 'commerce.catalog.product-category' &&
  isLocalizedText(text) &&
  locale !== undefined &&
  sourceUses !== undefined &&
  labelUses?.includes(matchUse) === true &&
  categoryPath !== undefined &&
  categoryPath.assignments > 0 &&
  includesUses(sourceUses, labelUses) &&
  isCategoryPath(owner, sourceUses, categoryPath.via) &&
  member === undefined &&
  assignment === undefined &&
  definition === undefined &&
  value === undefined;

const isValueSource = ({
  assignment,
  categoryPath,
  definition,
  labelUses,
  locale,
  ownerRef: owner,
  sourceUses,
  text,
  value,
}: TextSource) => {
  if (
    definition?.ref.tenantId !== owner.tenantId ||
    sourceUses === undefined ||
    assignment !== undefined ||
    categoryPath !== undefined
  ) {
    return false;
  }
  if (value?.kind === 'TEXT') {
    return (
      labelUses === undefined &&
      text === value.text &&
      locale === (value.language.kind === 'EXACT' ? value.language.locale : undefined)
    );
  }
  return (
    value?.kind === 'CONTROLLED' &&
    value.valueRef.tenantId === owner.tenantId &&
    value.label !== undefined &&
    labelUses?.includes(matchUse) === true &&
    labelUses.join(',') === value.label.uses.join(',') &&
    text === value.label.text &&
    locale === value.label.locale
  );
};

const memberKey = (ref: MemberLocus['ref'], identityUses: MemberLocus['identityUses']) =>
  `${identityUses.includes('DISPLAY') ? 'display' : 'internal'}/${catalogSearchRefKey(ref)}`;
export const isDiscoveryMemberLocus = (member: MemberLocus, tenantId: string): boolean =>
  member.ref.tenantId === tenantId && member.key === memberKey(member.ref, member.identityUses);

export const isDiscoveryTextSource = (
  source: TextSource,
  productRef: CatalogSearchCandidate['productRef'],
): boolean => {
  const { definition, field, member, ownerRef: owner, sourceUses } = source;
  if (
    source.role !== discoveryFieldRole(field) ||
    owner.tenantId !== productRef.tenantId ||
    (member !== undefined && !isDiscoveryMemberLocus(member, productRef.tenantId)) ||
    (sourceUses !== undefined && !sourceUses.includes(matchUse))
  ) {
    return false;
  }
  const ownerKey = catalogSearchRefKey(owner);
  const memberOwns = member !== undefined && ownerKey === catalogSearchRefKey(member.ref);
  return Match.value(field).pipe(
    Match.discriminators('kind')({
      ATTRIBUTE: ({ definitionRef }) =>
        definition !== undefined &&
        catalogSearchRefKey(definitionRef) === catalogSearchRefKey(definition.ref) &&
        (memberOwns || ownerKey === catalogSearchRefKey(productRef)) &&
        isValueSource(source),
      BRAND_NAME: () => isBrandSource(source),
      CATEGORY_TITLE: () => isCategorySource(source),
      PRODUCT_DESCRIPTION: () => isLocalizedSource(source, productRef),
      PRODUCT_TITLE: () => source.text.length <= 240 && isLocalizedSource(source, productRef),
      VARIANT_AXIS_VALUE: () => memberOwns && source.revision === member?.revision && isValueSource(source),
    }),
    Match.orElse(() => false),
  );
};

const discoveryField = (roles: ReadonlySet<string>, field: FieldKey, source: Omit<TextSource, 'field' | 'role'>) => {
  const role = discoveryFieldRole(field);
  return roles.has(role) &&
    (source.sourceUses === undefined || source.sourceUses.includes(matchUse)) &&
    (source.labelUses === undefined || source.labelUses.includes(matchUse)) &&
    (source.assignment === undefined || source.assignment.uses.includes(matchUse))
    ? [{ field: { role, text: source.text }, source: { ...source, field, role } }]
    : [];
};

export const discoveryValueField = (
  roles: ReadonlySet<string>,
  field: FieldKey,
  value: CatalogSearchValue,
  source: Omit<TextSource, 'field' | 'role' | 'locale' | 'text' | 'value'>,
) => {
  if (value.kind === 'TEXT') {
    const textSource = { ...source, text: value.text, value };
    return discoveryField(
      roles,
      field,
      value.language.kind === 'EXACT' ? { ...textSource, locale: value.language.locale } : textSource,
    );
  }
  return value.kind === 'CONTROLLED' && value.label !== undefined
    ? discoveryField(roles, field, {
        ...source,
        labelUses: value.label.uses,
        locale: value.label.locale,
        text: value.label.text,
        value,
      })
    : [];
};

export const discoveryAttributeFields = (
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
  values: CatalogSearchCandidate['productValues'],
  productRef: CatalogSearchCandidate['productRef'],
  member?: MemberLocus,
) =>
  values.flatMap(({ definitionRef, definitionRevision, sourceLevel, sourceRevision, uses, value }) => {
    if (!lexicalAttributeKeys.has(catalogSearchRefKey(definitionRef))) {
      return [];
    }
    const source = {
      definition: { ref: definitionRef, revision: definitionRevision },
      ownerRef: sourceLevel === variant && member !== undefined ? member.ref : productRef,
      revision: sourceRevision,
      sourceUses: uses,
    };
    return discoveryValueField(
      roles,
      { definitionRef, kind: 'ATTRIBUTE' },
      value,
      member === undefined ? source : { ...source, member },
    );
  });

export const discoveryMemberLocus = (member: CatalogSearchRecordedMember): MemberLocus => ({
  identityUses: member.identityUses,
  key: memberKey(member.variantRef, member.identityUses),
  ref: member.variantRef,
  revision: member.revision,
});

const isGrantedText = Schema.is(CatalogSearchGrantedTextSchema);
const productText = (row: CatalogSearchCandidate, text: CatalogSearchCandidate['title']) => {
  const source = { locale: text.locale, ownerRef: row.productRef, revision: text.revision, text: text.text };
  // The owner publication gate establishes index eligibility, not the exact awarded use set.
  return isGrantedText(text) ? { ...source, sourceUses: text.uses } : source;
};

const categoryFields = (row: CatalogSearchCandidate, roles: ReadonlySet<string>) => {
  const { ancestors, direct, revision } = row.categories;
  const directByRef = new Map(direct.map((entry) => [catalogSearchRefKey(entry.categoryRef), entry]));
  const fields = [...direct, ...ancestors].map((category) => {
    const { label, uses } = category;
    const owner = 'ancestorRef' in category ? category.ancestorRef : category.categoryRef;
    const directEntry = directByRef.get(catalogSearchRefKey(owner));
    const via =
      'viaDirectCategories' in category
        ? category.viaDirectCategories.map((ref) => {
            const grant = directByRef.get(catalogSearchRefKey(ref))?.uses;
            return grant === undefined ? undefined : { ref, uses: grant };
          })
        : [];
    if (
      ('ancestorRef' in category &&
        directEntry !== undefined &&
        (!includesUses(directEntry.uses, uses) || !isRestrictedLabel(directEntry.label, label, uses))) ||
      !via.every((edge) => edge !== undefined) ||
      !isCategoryPath(owner, uses, via) ||
      (label !== undefined && !includesUses(uses, label.uses))
    ) {
      return null;
    }
    if (label?.locale !== row.locale) {
      return [];
    }
    return discoveryField(
      roles,
      { kind: 'CATEGORY_TITLE' },
      {
        categoryPath: { ...revision, via },
        labelUses: label.uses,
        locale: label.locale,
        ownerRef: owner,
        revision: label.revision,
        sourceUses: uses,
        text: label.text,
      },
    );
  });
  return fields.every((field) => field !== null) ? fields.flat() : null;
};

export const discoveryProductFields = (
  row: CatalogSearchCandidate,
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
) => {
  const { brand, description } = row;
  const categories = categoryFields(row, roles);
  if (categories === null) {
    return null;
  }
  return [
    ...discoveryField(roles, { kind: 'PRODUCT_TITLE' }, productText(row, row.title)),
    ...(description === undefined
      ? []
      : discoveryField(roles, { kind: 'PRODUCT_DESCRIPTION' }, productText(row, description))),
    ...(brand.kind !== 'ASSIGNED' || brand.label?.locale !== row.locale
      ? []
      : discoveryField(
          roles,
          { kind: 'BRAND_NAME' },
          {
            assignment: { revision: brand.revision, uses: brand.uses },
            locale: brand.label.locale,
            ownerRef: brand.brandRef,
            revision: brand.label.revision,
            sourceUses: brand.label.uses,
            text: brand.label.text,
          },
        )),
    ...categories,
    ...(row.variants.length === 0 && row.vector.members.state === 'ESTABLISHED_EMPTY'
      ? discoveryAttributeFields(roles, lexicalAttributeKeys, row.productValues, row.productRef)
      : []),
  ];
};
