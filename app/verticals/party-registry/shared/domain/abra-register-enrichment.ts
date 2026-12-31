import { Option, Schema } from 'effect';
import { OrganizationBusinessSourceIdentifierSchema } from '../apis/organization-record-facts.ts';
import { aresRegisteredAddressMatches } from './ares-application.ts';
import type { AresSubjectEvidence } from './ares-evidence.ts';
import type { StructuredAddress } from './contact-point.ts';
import { isValidCzechIco } from './identifier-contracts.ts';
import type { PartyCandidate, PartyClientSourceIdentitySchema } from './identity-contracts.ts';

export const abraRegisterPolicy = {
  authorityPolicyKey: 'party_registry.abra_empty_organization_facts',
  authorityPolicyVersion: '1',
} as const;
export const isAbraCustomerSource = (source: typeof PartyClientSourceIdentitySchema.Type) =>
  source.issuer === 'symmy-akros' && source.namespace === 'akros-erp' && source.recordType === 'CUSTOMER';
export const hasAbraAssertion = (candidate: Pick<PartyCandidate, 'subjectEvidence' | 'provenance'>) =>
  candidate.subjectEvidence?.some(
    (item) =>
      item.kind === 'CLIENT_SOURCE_ASSERTION' &&
      isAbraCustomerSource(item.source) &&
      item.source.routeRef === candidate.provenance.source,
  ) === true;
export const companyDic = (value: string) =>
  Schema.is(OrganizationBusinessSourceIdentifierSchema)({ identifierType: 'CZ_DIC', value }) &&
  value === value.trim().toUpperCase();
export const registerInput = (
  identifierType: string,
  identifier: string,
): readonly { readonly register: 'ARES' | 'VIES'; readonly identifier: string }[] => {
  if (identifierType === 'ICO' && isValidCzechIco(identifier)) {
    return [{ register: 'ARES' as const, identifier }];
  }
  if (identifierType === 'CZ_DIC' && companyDic(identifier)) {
    return [{ register: 'VIES' as const, identifier }];
  }
  return [];
};

const structuredAddress = (evidence: AresSubjectEvidence): StructuredAddress | undefined => {
  const address = Option.getOrUndefined(evidence.subject.registeredAddress);
  if (address === undefined) {
    return;
  }
  const countryCode = Option.getOrUndefined(address.countryCode);
  const city = Option.getOrUndefined(address.municipality);
  const postalCode = Option.getOrUndefined(address.postalCode);
  const number = [Option.getOrUndefined(address.buildingNumber), Option.getOrUndefined(address.orientationNumber)]
    .filter(Boolean)
    .join('/');
  const addressLine1 = [Option.getOrUndefined(address.street), number].filter(Boolean).join(' ');
  const part = Option.getOrUndefined(address.municipalityPart);
  if (countryCode === undefined || city === undefined || postalCode === undefined || addressLine1.length === 0) {
    return;
  }
  const base = { countryCode, city, postalCode, addressLine1 };
  return part === undefined ? base : { ...base, addressLine2: part };
};

/** Only the current, locked facts of the queued source Party may authorize an insertion. */
export const decideAbraAres = (
  current: {
    readonly partyType: string;
    readonly ico: string;
    readonly dics: readonly string[];
    readonly registered: readonly StructuredAddress[];
  },
  evidence: AresSubjectEvidence,
) => {
  if (
    current.partyType !== 'ORGANIZATION' ||
    !isValidCzechIco(current.ico) ||
    current.ico !== evidence.queryIco ||
    current.ico !== evidence.subject.ico
  ) {
    return;
  }
  const dic = evidence.subject.dic.pipe(Option.filter(companyDic), Option.getOrUndefined);
  const address = structuredAddress(evidence);
  const observed = Option.getOrUndefined(evidence.subject.registeredAddress);
  const difference =
    (dic !== undefined && current.dics.some((value) => value !== dic)) ||
    (address !== undefined &&
      observed !== undefined &&
      current.registered.some((value) => !aresRegisteredAddressMatches(observed, value)));
  const fillDic = current.dics.length === 0 ? dic : undefined;
  const fillAddress = current.registered.length === 0 ? address : undefined;
  const outcome = fillAddress !== undefined || fillDic !== undefined ? 'filled' : 'no_difference';
  return {
    fillAddress,
    fillDic,
    status: difference ? 'difference' : outcome,
  } as const;
};
