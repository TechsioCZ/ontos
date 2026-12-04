import { Predicate } from 'effect';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchRecordedMember } from '@app/catalog-selection-contracts/catalog-search-member';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredDocument } from '@app/core-runtime/search/structured/contracts';

import { discoveryAttributeFields, discoveryField, matchValueText } from './fields.ts';

const displayUse = 'DISPLAY';

export const discoveryMemberFields = (
  member: CatalogSearchRecordedMember,
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
) => [
  ...member.axes.flatMap(({ values }) =>
    values.flatMap(({ uses, value }) =>
      discoveryField(roles, { kind: 'VARIANT_AXIS_VALUE' }, matchValueText(value, uses)),
    ),
  ),
  ...discoveryAttributeFields(roles, lexicalAttributeKeys, member.effectiveValues),
];

/** Core returns this opaque key even for witnesses without a code match. It is not a public ref. */
export const discoveryMemberKey = (member: CatalogSearchRecordedMember): string =>
  `${member.identityUses.includes(displayUse) ? 'display' : 'internal'}/${catalogSearchRefKey(member.variantRef)}`;

export const discoveryMemberCodes = (member: CatalogSearchRecordedMember): CoreSearchStructuredDocument['codes'] => {
  const key = discoveryMemberKey(member);
  const identityDisplay = member.identityUses.includes(displayUse);
  const displayPackages = new Set(
    member.packages.flatMap(({ definitionRef, uses }) =>
      uses.includes(displayUse) ? [catalogSearchRefKey(definitionRef)] : [],
    ),
  );
  return member.codes.flatMap((code): CoreSearchStructuredDocument['codes'] => {
    if (!code.uses.includes('LOOKUP')) {
      return [];
    }
    const historical = Predicate.isTagged(code, 'HISTORICAL_SKU');
    const { target } = code;
    // Catalog's decoded member already binds the target to the recorded role and its revisions.
    const display =
      identityDisplay && (target.kind === 'VARIANT' || displayPackages.has(catalogSearchRefKey(target.definitionRef)));
    if (historical && !display) {
      return [];
    }
    const gtin = Predicate.isTagged(code, 'CONFIRMED_GTIN');
    return [
      {
        kind: gtin ? 'gtin' : 'sku',
        member: key,
        state: historical ? 'historical' : 'current',
        target: coreSearchStableJson({ display, target }),
        value: gtin ? code.digits : code.comparisonKey,
      },
    ];
  });
};
