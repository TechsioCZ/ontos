import { Effect, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';

import {
  OwnConsentAuthority,
  OwnConsentAuthorityOver,
} from '../../src/integrations/commerce-customer-context/own-consent-authority.service.ts';

/*
 * The real own-Consent authority over both generated owner clients, answered by a fake network: Customer Context for
 * the binding, Party Registry for the person.
 */

export interface OwnConsentCustomer {
  readonly legalEntityId: string;
  readonly partyId: string;
  readonly principalId: string;
  readonly retailProfileId: string;
  readonly tenantId: string;
}

export const ownConsentOwnerAnswers = ({
  legalEntityId,
  partyId,
  principalId,
  retailProfileId,
  tenantId,
}: OwnConsentCustomer) => {
  const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
    moduleId,
    resourceId,
    resourceType,
    tenantId,
  });
  const partyRef = ref('party.registry', 'party.registry.party', partyId);
  const customerContext = 'commerce.customer-context';
  return {
    binding: {
      bindingRef: ref(
        customerContext,
        'commerce.customer-context.retail-portal-profile-binding',
        '40000000-0000-4000-8000-000000000001',
      ),
      bindingRevision: 2,
      enrollmentEvidenceRef: 'enrollment:own',
      freshness: {
        observedAt: '2026-10-20T12:00:00.000Z',
        revision: '2',
        sourceModuleId: customerContext,
        status: 'CURRENT',
      },
      partyRef,
      principalRef: ref('core.identity', 'core.identity.principal', principalId),
      profileRef: ref(customerContext, 'commerce.customer-context.retail-customer-profile', retailProfileId),
      sellingLegalEntityRef: ref('core.identity', 'core.identity.legal-entity', legalEntityId),
    },
    person: {
      _tag: 'CURRENT_PERSON',
      ownerRevision: 4,
      partyRef,
      typeAssertions: [
        { assertionId: '50000000-0000-4000-8000-000000000001', validFrom: '1960-01-01T00:00:00Z', validTo: null },
      ],
    },
  };
};

export interface OwnConsentOwnerScenario {
  /** Replaces one owner's answer for its n-th call; `undefined` keeps the normal answer. */
  readonly onBinding?: (attempt: number) => Response | undefined;
  readonly onParty?: (attempt: number) => Response | undefined;
}

export const fakeOwnConsentOwners = Effect.fnUntraced(function* fakeOwnConsentOwners(
  customer: OwnConsentCustomer,
  scenario: OwnConsentOwnerScenario = {},
) {
  const answers = ownConsentOwnerAnswers(customer);
  const calls: ('binding' | 'party')[] = [];
  const attempts = { binding: 0, party: 0 };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(new Request(input, init).url).pathname;
    const owner = path.endsWith('/reads/person-party-evidence') ? 'party' : 'binding';
    attempts[owner] += 1;
    calls.push(owner);
    const replaced = (owner === 'party' ? scenario.onParty : scenario.onBinding)?.(attempts[owner]);
    return replaced ?? Response.json(owner === 'party' ? answers.person : answers.binding);
  };
  const authority = yield* OwnConsentAuthority.pipe(
    Effect.provide(
      OwnConsentAuthorityOver((_scope, audience) =>
        Effect.succeed({
          authorization: Redacted.make(`Bearer ${audience}`),
          baseUrl: 'https://owners.example.test',
          compositionRevision: 'a'.repeat(64),
        }),
      ),
    ),
  );
  const overNetwork = <Success, Failure, Requirements>(effect: Effect.Effect<Success, Failure, Requirements>) =>
    effect.pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch));
  return { answers, authority, calls, overNetwork };
});
