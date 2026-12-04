import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchCandidate } from '@app/catalog-selection-contracts/catalog-search-facts';
import type {
  CatalogSearchPublicUses,
  CatalogSearchValue,
} from '@app/catalog-selection-contracts/catalog-search-member';

import { discoveryFieldRole } from '../../configuration/policy/profile.ts';
import type { FieldKey } from '../../configuration/policy/schema.ts';

const matchUse = 'MATCH';

export const matchValueText = (value: CatalogSearchValue, uses: CatalogSearchPublicUses): string | undefined => {
  if (!uses.includes(matchUse)) {
    return undefined;
  }
  if (value.kind === 'TEXT') {
    return value.text;
  }
  return value.kind === 'CONTROLLED' && value.label?.uses.includes(matchUse) === true ? value.label.text : undefined;
};

export const discoveryField = (roles: ReadonlySet<string>, key: FieldKey, text: string | undefined) => {
  const role = discoveryFieldRole(key);
  return text !== undefined && roles.has(role) ? [{ role, text }] : [];
};

export const discoveryAttributeFields = (
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
  values: CatalogSearchCandidate['productValues'],
) =>
  values.flatMap(({ definitionRef, uses, value }) =>
    lexicalAttributeKeys.has(catalogSearchRefKey(definitionRef))
      ? discoveryField(roles, { definitionRef, kind: 'ATTRIBUTE' }, matchValueText(value, uses))
      : [],
  );

const grantedLabel = (
  locale: string,
  { label, uses }: Pick<CatalogSearchCandidate['categories']['direct'][number], 'label' | 'uses'>,
) => (uses.includes(matchUse) && label?.locale === locale && label.uses.includes(matchUse) ? label.text : undefined);

export const discoveryProductFields = (
  row: CatalogSearchCandidate,
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
) => [
  ...discoveryField(roles, { kind: 'PRODUCT_TITLE' }, row.title.text),
  ...discoveryField(roles, { kind: 'PRODUCT_DESCRIPTION' }, row.description?.text),
  ...discoveryField(
    roles,
    { kind: 'BRAND_NAME' },
    row.brand.kind === 'ASSIGNED' ? grantedLabel(row.locale, row.brand) : undefined,
  ),
  ...[...row.categories.direct, ...row.categories.ancestors].flatMap((category) =>
    discoveryField(roles, { kind: 'CATEGORY_TITLE' }, grantedLabel(row.locale, category)),
  ),
  ...(row.variants.length === 0 && row.vector.members.state === 'ESTABLISHED_EMPTY'
    ? discoveryAttributeFields(roles, lexicalAttributeKeys, row.productValues)
    : []),
];
