import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchCode,
  CatalogSearchRecordedMember,
} from '@app/catalog-selection-contracts/catalog-search-member';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredDocument } from '@app/core-runtime/search/structured/contracts';
import { Predicate } from 'effect';

import { discoveryCodeFactSource, discoveryMemberKey } from './evidence.ts';
import { discoveryAttributeFields, discoveryValueField } from './fields.ts';
import type { DiscoveryField, DiscoveryMemberPlace } from './fields.ts';

const displayUse = 'DISPLAY';

type DiscoveryCode = CoreSearchStructuredDocument['codes'][number];

export const discoveryMemberPlace = (member: CatalogSearchRecordedMember): DiscoveryMemberPlace => ({
  key: discoveryMemberKey(member.variantRef, member.identityUses),
  ref: member.variantRef,
});

/** The member-level fields of one Variant: every granted axis value and opted-in descriptive value. */
export const discoveryMemberFields = (
  member: CatalogSearchRecordedMember,
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
): readonly DiscoveryField[] => {
  const place = discoveryMemberPlace(member);
  return [
    ...member.axes.flatMap(({ definitionRef, values }) =>
      values.flatMap(({ uses, value }) =>
        discoveryValueField(roles, { kind: 'VARIANT_AXIS_VALUE' }, value, {
          definition: definitionRef,
          grants: [uses],
          member: place.key,
          owner: member.variantRef,
          revision: member.revision,
        }),
      ),
    ),
    ...discoveryAttributeFields(roles, lexicalAttributeKeys, member.effectiveValues, member.productRef, place),
  ];
};

/**
 * Whether the code's target may be shown: the Variant's identity and, for a package target, the
 * Package Definition's DISPLAY grant. Independent of the code's own DISPLAY grant.
 */
const targetDisplayable = (code: CatalogSearchCode, member: CatalogSearchRecordedMember): boolean => {
  const { target } = code;
  const identity = member.identityUses.includes(displayUse);
  if (target.kind === 'VARIANT') {
    return identity;
  }
  const key = catalogSearchRefKey(target.definitionRef);
  return (
    identity &&
    member.packages.some(
      ({ definitionRef, uses }) => catalogSearchRefKey(definitionRef) === key && uses.includes(displayUse),
    )
  );
};

/**
 * The exact codes of one Variant the owner admits to lookup. Catalog has already bound every code
 * to its recorded target (the Variant or a recorded package of it). A historical SKU is indexed
 * only where its original target may be shown.
 */
export const discoveryMemberCodes = (member: CatalogSearchRecordedMember): readonly DiscoveryCode[] => {
  const key = discoveryMemberKey(member.variantRef, member.identityUses);
  return member.codes.flatMap((code): readonly DiscoveryCode[] => {
    const source = discoveryCodeFactSource(code, key);
    const historical = Predicate.isTagged(code, 'HISTORICAL_SKU');
    const display = targetDisplayable(code, member);
    if (!source.grants.match || (historical && !display)) {
      return [];
    }
    return [
      {
        kind: Predicate.isTagged(code, 'CONFIRMED_GTIN') ? 'gtin' : 'sku',
        member: key,
        source,
        state: historical ? 'historical' : 'current',
        target: coreSearchStableJson({ display, target: code.target }),
        value: 'digits' in code ? code.digits : code.comparisonKey,
      },
    ];
  });
};
