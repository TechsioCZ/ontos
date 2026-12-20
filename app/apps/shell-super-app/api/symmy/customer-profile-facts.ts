import type { CustomerProfileSourceFacts } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { CustomerProfileSourceFactsRequestSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { executeCustomerProfileSourceFactsWithAuthorization } from '@app/commerce-customer-context-contracts/customer-profile-source-facts/client';
import { Effect, Redacted, Schema } from 'effect';

import type { symmyUnavailableProblem } from './contract.ts';
import { acquireSymmyReadAssertion, mapSymmyOwnerReadProblem } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

export const customerProfileFactsRead = 'commerce.customer-context.api.customer-profile-source-facts';
const commerceAudience = 'commerce-customer-context';

type ProfileFactsRequest = typeof CustomerProfileSourceFactsRequestSchema.Encoded;
/** The customer source a route enrolls, as the Commerce source reads name it. */
export type SymmyProfileAuthority = Pick<
  ProfileFactsRequest,
  'issuer' | 'mappingRevision' | 'namespace' | 'recordType' | 'route'
>;

/** What Commerce holds beside each profile the customer source created, keyed by the profile's id. */
export const readCustomerProfileFacts = Effect.fn('SymmyCustomerFacts.profileFacts')(function* profileFacts(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly authority: SymmyProfileAuthority;
    readonly legalEntityId: string;
    readonly profileRefs: ProfileFactsRequest['profileRefs'];
  },
  newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
) {
  if (input.profileRefs.length === 0) {
    return new Map<string, CustomerProfileSourceFacts>();
  }
  const request = yield* Schema.decodeUnknownEffect(CustomerProfileSourceFactsRequestSchema)({
    ...input.authority,
    profileRefs: input.profileRefs,
  }).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  const assertion = yield* acquireSymmyReadAssertion(input.admission, commerceAudience, input.legalEntityId);
  const { items } = yield* executeCustomerProfileSourceFactsWithAuthorization(
    request,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  return new Map(items.map((item) => [item.profileRef.resourceId, item] as const));
});
