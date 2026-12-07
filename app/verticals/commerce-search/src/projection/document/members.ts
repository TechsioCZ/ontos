import {
  CatalogSearchCodeSchema,
  CatalogSearchPackageSchema,
  catalogSearchRefKey,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchPackage,
  CatalogSearchRecordedMember,
} from '@app/catalog-selection-contracts/catalog-search-member';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredDocument } from '@app/core-runtime/search/structured/contracts';
import { Predicate, Schema } from 'effect';

import {
  DiscoveryMemberLocusSchema,
  discoveryAttributeFields,
  discoveryMemberLocus,
  discoveryValueField,
} from './fields.ts';

const displayUse = 'DISPLAY';
const lookupUse = 'LOOKUP';
const variant = 'VARIANT';

export const DiscoveryCodeSourceSchema = Schema.Struct({
  code: CatalogSearchCodeSchema,
  member: DiscoveryMemberLocusSchema,
  package: Schema.optionalKey(CatalogSearchPackageSchema),
});
type CodeSource = typeof DiscoveryCodeSourceSchema.Type;

export const discoveryMemberFields = (
  member: CatalogSearchRecordedMember,
  roles: ReadonlySet<string>,
  lexicalAttributeKeys: ReadonlySet<string>,
) => {
  const locus = discoveryMemberLocus(member);
  return [
    ...member.axes.flatMap(({ definitionRef, definitionRevision, values }) =>
      values.flatMap(({ uses, value }) =>
        discoveryValueField(roles, { kind: 'VARIANT_AXIS_VALUE' }, value, {
          definition: { ref: definitionRef, revision: definitionRevision },
          member: locus,
          ownerRef: member.variantRef,
          revision: member.revision,
          sourceUses: uses,
        }),
      ),
    ),
    ...discoveryAttributeFields(roles, lexicalAttributeKeys, member.effectiveValues, member.productRef, locus),
  ];
};

const targetIsRecorded = (source: CodeSource, pack: CatalogSearchPackage | undefined) => {
  const {
    code: { target },
    member,
  } = source;
  if (target.kind === variant) {
    return pack === undefined && catalogSearchRefKey(target.variantRef) === catalogSearchRefKey(member.ref);
  }
  return (
    pack !== undefined &&
    catalogSearchRefKey(pack.definitionRef) === catalogSearchRefKey(target.definitionRef) &&
    pack.definitionRef.tenantId === member.ref.tenantId &&
    pack.contentRevision === target.contentRevision &&
    (target.kind !== 'PACKAGE_OPTION' || ('roleRevision' in pack && pack.roleRevision === target.roleRevision))
  );
};

/** Derive exactly the identity that Core observed; the spelling grant is independent of target disclosure. */
export const discoveryIndexedCode = (source: CodeSource): CoreSearchStructuredDocument['codes'][number] | undefined => {
  const { code, member, package: pack } = source;
  if (!code.uses.includes(lookupUse) || !targetIsRecorded(source, pack)) {
    return undefined;
  }
  const historical = Predicate.isTagged(code, 'HISTORICAL_SKU');
  const display = member.identityUses.includes(displayUse) && (pack === undefined || pack.uses.includes(displayUse));
  if (historical && !display) {
    return undefined;
  }
  return {
    kind: Predicate.isTagged(code, 'CONFIRMED_GTIN') ? 'gtin' : 'sku',
    member: member.key,
    state: historical ? 'historical' : 'current',
    target: coreSearchStableJson({ display, target: code.target }),
    value: 'digits' in code ? code.digits : code.comparisonKey,
  };
};

export const discoveryMemberCodes = (member: CatalogSearchRecordedMember) => {
  const locus = discoveryMemberLocus(member);
  const packages = new Map(member.packages.map((pack) => [catalogSearchRefKey(pack.definitionRef), pack]));
  return member.codes.flatMap((code) => {
    const pack =
      code.target.kind === variant ? undefined : packages.get(catalogSearchRefKey(code.target.definitionRef));
    const base = { code, member: locus };
    const source: CodeSource = pack === undefined ? base : { ...base, package: pack };
    const indexed = discoveryIndexedCode(source);
    return indexed === undefined ? [] : [{ indexed, source }];
  });
};
