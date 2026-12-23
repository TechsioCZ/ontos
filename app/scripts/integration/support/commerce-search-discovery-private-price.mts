import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { Effect, Redacted } from 'effect';
import { seedRetailProfile } from '../../../apps/shell-super-app/tests/support/commerce-storefront-customer.ts';
import { assignDiscoveryPrivatePrice } from '../../../apps/shell-super-app/tests/support/commerce-storefront-private-price.ts';
import { STOREFRONT_SEARCH_PAGE_MAXIMUM } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { signInDiscoveryPerson } from './commerce-search-discovery-companies.mts';
import type { DiscoveryMetricClient } from './commerce-search-discovery-guest.mts';
import { metricReader } from './commerce-search-discovery-retail.mts';
import { checkPrivatePrice, checkWithheld, hasPrice } from './commerce-search-discovery-private-price-check.mts';
import { seedDiscoveryPortalPerson } from './commerce-search-discovery-retail-authority.spec.mts';

type Input = Parameters<typeof assignDiscoveryPrivatePrice>[0] &
  Omit<Parameters<typeof assignDiscoveryPrivatePrice>[1], 'profileId' | 'principalId'> &
  DiscoveryMetricClient & {
    readonly cccBaseUrl: string;
    readonly limitProductIds: readonly string[];
    readonly privateAmount: string;
    readonly retail: Parameters<typeof metricReader>[1]['retail'];
    readonly scope: { readonly principalId: string };
    readonly seedPrivateShopper: ReturnType<typeof seedPrivateShopper>;
  };

export const seedPrivateShopper = Effect.fnUntraced(function* seedPrivateShopper(
  admin: Parameters<typeof seedDiscoveryPortalPerson>[0],
  connections: {
    readonly adminConnectionString: Redacted.Redacted;
    readonly writerConnectionString: Redacted.Redacted;
  },
  company: { readonly legalEntityId: string; readonly tenantId: string },
) {
  const { legalEntityId, tenantId } = company;
  const roleTarget = {
    ...connections,
    legalEntityIds: [legalEntityId],
    spiceDb: yield* loadSpiceDbConfig({ envPath: '/dev/null' }),
    tenantId,
  } as const;
  const person = yield* seedDiscoveryPortalPerson(admin, company);
  const profile = yield* seedRetailProfile({ admin }, company, person.principalId, person);
  yield* grantTestTenantRoleAccess({
    ...roleTarget,
    assignmentScope: 'companies',
    holders: [
      {
        capabilityKeys: [
          'commerce.customer-context.issue-storefront-discovery-proof.read',
          'commerce.customer-context.customer-purchasing-context.read',
          'commerce.pricing.alternatives.read',
          'commerce.customer-context.customer-price-group.resolve',
        ],
        principalId: person.principalId,
      },
    ],
  });
  // Keep the fixture's tenant grant and opt-ins: even with them, the gateway must refuse
  // the second customer hop. Missing fixture permissions must not stand in for that rule.
  yield* grantTestTenantRoleAccess({
    ...roleTarget,
    holders: [
      {
        capabilityKeys: ['pricing.price-group-catalog.price-group.read.compatibility'],
        principalId: person.principalId,
      },
    ],
  });
  return { ...person, ...profile };
});

/** Both shoppers ask the same priced question on the same storefront. */
export const runDiscoveryPrivatePrice = Effect.fn('Discovery.privatePrice')(function* run(input: Input) {
  const { cccBaseUrl, currencyCode, legalEntityId, privateAmount, retail, tenantId, variant } = input;
  const company = { legalEntityId, tenantId };
  const person = yield* input.seedPrivateShopper;
  const { profileId } = person;
  const first = yield* signInDiscoveryPerson(cccBaseUrl, retail);
  const second = yield* signInDiscoveryPerson(cccBaseUrl, person);
  if (
    profileId === retail.profileId ||
    person.principalId === retail.principalId ||
    Redacted.value(first) === Redacted.value(second)
  ) {
    return yield* Effect.fail(new Error('Expected independent Retail sessions'));
  }
  const privateValues = [
    `"${privateAmount}"`,
    profileId,
    person.principalId,
    retail.profileId,
    retail.principalId,
    person.email,
    retail.email,
    person.authBindingId,
    retail.authBindingId,
    person.partyId,
    retail.partyId,
    person.bindingId,
    retail.bindingId,
    ...[first, second].map((session) => {
      const cookie = Redacted.value(session);
      return cookie.slice(cookie.indexOf('=') + 1);
    }),
  ];
  const client = {
    bearer: input.bearer,
    correlations: new Set<string>(),
    d24BaseUrl: input.d24BaseUrl,
    privateHeaders: [privateAmount],
    privateValues,
  };
  const general = metricReader(client, { marketId: input.marketId, retail, session: first });
  const assigned = metricReader(client, { marketId: input.marketId, retail: person, session: second });
  const limit = STOREFRONT_SEARCH_PAGE_MAXIMUM;
  const sorted = { limit, sort: 'PRICE_ASC' } as const;
  const before = yield* general.listing(sorted, 'matching');
  const control = yield* assigned.listing(sorted, 'matching');
  if (control.metricScope !== 'MATCHING_SELECTIONS' || !hasPrice(control, variant, currencyCode)) {
    return yield* Effect.fail(new Error('Expected the second shopper to see the shared price before assignment'));
  }
  const ids = yield* assignDiscoveryPrivatePrice(input, {
    ...company,
    currencyCode,
    marketId: input.marketId,
    principalId: input.scope.principalId,
    profileId,
    variant: { ...variant, amount: privateAmount },
  });
  privateValues.push(...ids);
  // ADR-0036: an assigned Price Group needs a forbidden second customer hop. Never substitute
  // the general price. A price-dependent question must fail, but browsing must still work.
  const verify = Effect.fnUntraced(function* verify(scope: 'MATCHING_SELECTIONS' | 'PRODUCT_LEVEL') {
    const phase = scope === 'MATCHING_SELECTIONS' ? 'matching' : 'product';
    const baseline = phase === 'matching' ? before : yield* general.listing(sorted, phase);
    yield* assigned.refused(sorted, 'CUSTOMER_DATA_UNAVAILABLE');
    yield* assigned.refused({ filters: { price: { max: '20' } }, limit }, 'CUSTOMER_DATA_UNAVAILABLE');
    const browsing = yield* assigned.listing({ limit }, phase);
    // Only the first profile has a subject DENY for Product 1.
    const expected = [0, 2, 5, 1, 3, 4].map((index) => input.limitProductIds[index]);
    if (browsing.metricScope !== scope || !checkWithheld(control, browsing, expected)) {
      return yield* Effect.fail(new Error(`Expected the assigned shopper's complete unpriced listing: ${scope}`));
    }
    const after = yield* general.listing(sorted, phase);
    if (baseline.metricScope !== scope || !checkPrivatePrice(baseline, after, variant, currencyCode, privateAmount)) {
      return yield* Effect.fail(new Error(`Price Group assignment affected the other shopper: ${scope}`));
    }
    return yield* Effect.void;
  });
  yield* verify('MATCHING_SELECTIONS');
  return verify;
});
