import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';
/**
 * E29 Q2 (ADR-0041, #898, #1952): Customer Context answers Assortment (the memberships) and Pricing (the Price Group) for
 * the Customer Profile of the HOLDER of a purchase-purpose context it verifies again itself, never for a profile the
 * caller names. A profile the request names that is not the holder's, another holder's context, a right that was revoked,
 * a relayed customer and another actor are all refused, and nothing is read for them.
 */
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';

import { Cause, DateTime, Effect, Exit, Option, Schema } from 'effect';

import { expect, it } from 'effect-rstest';

import {
  purchaseCustomerGroupMembershipSetCalls,
  runPurchaseCustomerGroupMembershipSet,
} from '../../src/api/purchase-customer-group-membership-set.read.ts';
import {
  purchasePriceGroupResolutionCalls,
  runPurchasePriceGroupResolution,
} from '../../src/api/purchase-price-group-resolution.read.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeMarketEligibility } from '../../src/services/purchase-purpose-context.service.ts';
import { marketResolved } from '../support/purchase-purpose-market-fixtures.ts';
import { subjectRestrictionsFixture } from '../support/subject-restrictions-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const NOW = 1_800_000_000_000;
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const holderPrincipalId = '77777777-7777-4777-8777-777777777777';
const clientPrincipalId = '88888888-8888-4888-8888-888888888888';
const profileId = '99999999-9999-4999-8999-999999999999';
const otherProfileId = '99999999-9999-4999-8999-99999999999a';
const counterpartyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const counterpartyProfileId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const digest = 'e'.repeat(64);
const asOf = '2026-12-01T10:00:00.000Z';
const setup = purchasingContextAt(NOW, 6);

const storefrontClient: OperationalScope = {
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: Schema.decodeSync(AuthenticationNamespaceIdSchema)(STAFF_AUTHENTICATION_NAMESPACE_ID),
  authMethod: 'api_key',
  correlationId: 'purchase-holder-owner-reads',
  legalEntityId,
  principalId: clientPrincipalId,
  tenantId,
  trustedStorefrontId: storefrontId,
};
const relayedBy = (appId: string, subject: OperationalScope = storefrontClient): OperationalScope =>
  trustVerifiedGatewayPrincipalContext({ ...subject }, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: clientPrincipalId,
  });
const customerSession: OperationalScope = {
  ...storefrontClient,
  authenticationNamespaceId: Schema.decodeSync(AuthenticationNamespaceIdSchema)('ontos.commerce.portal.better-auth.v1'),
  authMethod: 'session',
  principalId: holderPrincipalId,
};

const claimFor = (
  purchasingSubject: PurchasePurposeContextRequest['scope']['holder'] extends infer H
    ? H extends { readonly purchasingSubject: infer S }
      ? S
      : never
    : never,
): PurchasePurposeContextRequest => ({
  candidateDigest: digest,
  operation: 'PREPARE',
  purpose: 'PURCHASE',
  scope: {
    channelId: 'B2C',
    holder: { kind: 'PRINCIPAL', principalId: holderPrincipalId, purchasingSubject },
    marketId,
    sellingLegalEntityId: legalEntityId,
    storefrontId,
    tenantId,
  },
});
const retailClaim = claimFor({ kind: 'RETAIL_PROFILE', profileResourceId: profileId });
const counterpartyClaim = (() => {
  const claim = claimFor({ counterpartyResourceId: counterpartyId, kind: 'COUNTERPARTY' });
  // A Counterparty is B2B only.
  return { ...claim, scope: { ...claim.scope, channelId: 'B2B' as const } };
})();

const rights = (held: boolean) => ({
  counterparty: () => Effect.succeed(held ? ('ALLOWED' as const) : ('PERMISSION_NOT_HELD' as const)),
  guestSession: () => Effect.succeed(Option.none()),
  retail: () => Effect.succeed(held ? ('ALLOWED' as const) : ('PERMISSION_NOT_HELD' as const)),
});
const authorityFor = (market: PurchasePurposeMarketEligibility, held: boolean) =>
  purchasePurposeContextAuthority(
    { market, rights: rights(held) },
    { legalEntityId, principalId: holderPrincipalId, relayedShopCustomer: false, storefrontId, tenantId },
  );
const eligible: PurchasePurposeMarketEligibility = { verify: () => Effect.succeed('ELIGIBLE') };
const issuedRef = (claim: PurchasePurposeContextRequest) =>
  Effect.gen(function* issueFor() {
    const outcome = yield* authorityFor(eligible, true).issue(claim);
    return 'contextRef' in outcome ? outcome.contextRef : '';
  });

const retailProfile = {
  profileKind: 'RETAIL' as const,
  profileRef: {
    moduleId: 'commerce.customer-context' as const,
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile' as const,
    tenantId,
  },
};
const counterpartyProfile = {
  profileKind: 'COUNTERPARTY' as const,
  profileRef: {
    moduleId: 'commerce.customer-context' as const,
    resourceId: counterpartyProfileId,
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
    tenantId,
  },
};

interface Observed {
  memberships: number;
  priceGroups: number;
}

const baseServices = (options: { readonly held: boolean; readonly observed: Observed }) => ({
  authorityWith: () => authorityFor(eligible, false),
  counterpartyProfile: () => Effect.succeed(Option.some(counterpartyProfileId)),
  effectiveMemberships: (query: { readonly profile: typeof retailProfile | typeof counterpartyProfile }) => {
    options.observed.memberships += 1;
    return Effect.succeed(Option.some({ effectiveAt: asOf, items: [] as const, profile: query.profile }));
  },
  subjectRestrictions: subjectRestrictionsFixture({ sellerId: legalEntityId, tenantId }, 'ACTIVE'),
  verifierAuthorityWith: (market: PurchasePurposeMarketEligibility) => authorityFor(market, options.held),
});

const marketAnswers = {
  resolveMarket: (request: { readonly channel?: 'B2B' | 'B2C' }) =>
    Effect.succeed({
      _tag: 'Ok' as const,
      value: marketResolved(
        { sellingLegalEntityId: legalEntityId, tenantId },
        marketId,
        'EXPLICIT',
        request.channel ?? 'B2C',
      ),
    }),
};

const executionOf = (scope: OperationalScope, readKey: string) => ({
  access: {},
  execution: {
    compositionRevision: 'composition-revision-1',
    identity: RequestExecutionSchema.make({ via: 'person' }),
    operationKey: readKey,
    owningModuleKey: 'commerce.customer-context',
  },
  readKey,
  scope,
});

const memberships = (
  claim: PurchasePurposeContextRequest,
  contextRef: string,
  profile: typeof retailProfile | typeof counterpartyProfile,
  options: { readonly held?: boolean; readonly observed: Observed; readonly scope?: OperationalScope },
) => {
  const standIn = makeExecutionStandIn(purchaseCustomerGroupMembershipSetCalls, {
    answers: marketAnswers,
    operationAt: DateTime.makeUnsafe(NOW),
    services: () => baseServices({ held: options.held ?? true, observed: options.observed }),
  });
  return runPurchaseCustomerGroupMembershipSet(
    { asOf, claim, contextRef, profile },
    {
      ...executionOf(
        options.scope ?? relayedBy('assortment'),
        'commerce.customer-context.api.purchase-customer-group-membership-set',
      ),
      call: standIn.call,
      transaction: standIn.transaction,
    },
  );
};

const retailTarget = (resourceId: string) => ({
  kind: 'RETAIL' as const,
  moduleId: 'commerce.customer-context' as const,
  resourceId,
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
});
const counterpartyTarget = (resourceId: string) => ({
  kind: 'COUNTERPARTY' as const,
  moduleId: 'commerce.customer-context' as const,
  resourceId,
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
  tenantId,
});
const counterpartyAuthorization = {
  counterpartyRef: {
    moduleId: 'party.registry' as const,
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty' as const,
    tenantId,
  },
  kind: 'COUNTERPARTY' as const,
};

const priceGroupRequest = (
  claim: PurchasePurposeContextRequest,
  contextRef: string,
  kind: 'COUNTERPARTY' | 'RETAIL',
  resourceId: string,
) =>
  kind === 'RETAIL'
    ? {
        authorizationSubject: { kind: 'RETAIL' as const },
        claim,
        contextRef,
        effectiveAt: asOf,
        profile: retailTarget(resourceId),
      }
    : {
        authorizationSubject: counterpartyAuthorization,
        claim,
        contextRef,
        effectiveAt: asOf,
        profile: counterpartyTarget(resourceId),
      };

const priceGroup = (
  request: Parameters<typeof runPurchasePriceGroupResolution>[0],
  options: { readonly held?: boolean; readonly observed: Observed; readonly scope?: OperationalScope },
) => {
  const standIn = makeExecutionStandIn(purchasePriceGroupResolutionCalls, {
    answers: marketAnswers,
    operationAt: DateTime.makeUnsafe(NOW),
    services: () => ({
      ...baseServices({ held: options.held ?? true, observed: options.observed }),
      now: Effect.succeed(asOf),
      profileValidation: {
        inspect: () =>
          Effect.succeed({ _tag: 'CURRENT', counterpartyRef: null, revision: 1, state: 'ACTIVE' } as const),
      },
      store: {
        assign: () => Effect.die('The Price Group is only read'),
        list: () => Effect.die('The Price Group is only read'),
        migrate: () => Effect.die('The Price Group is only read'),
        remove: () => Effect.die('The Price Group is only read'),
        resolve: () => {
          options.observed.priceGroups += 1;
          return Effect.succeed({ _tag: 'found', assignments: [] } as const);
        },
      },
    }),
  });
  return runPurchasePriceGroupResolution(request, {
    ...executionOf(
      options.scope ?? relayedBy('pricing'),
      'commerce.customer-context.api.purchase-price-group-resolution',
    ),
    call: standIn.call,
    transaction: standIn.transaction,
  });
};

const denied = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map(
      (exit) =>
        Exit.isFailure(exit) && Cause.findErrorOption(exit.cause).pipe(Option.exists(Schema.is(ReadPermissionDenied))),
    ),
  );

const fresh = (): Observed => ({ memberships: 0, priceGroups: 0 });

it.effect('reads the memberships of the profile the verified context is held by, Retail and Counterparty alike', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* held() {
        const observed = fresh();
        const retail = yield* memberships(retailClaim, yield* issuedRef(retailClaim), retailProfile, { observed });
        expect(retail.result.profile).toStrictEqual(retailProfile);
        // The Counterparty holder's purchasing profile is the owner's own fact, not the Counterparty the claim names.
        const counterparty = yield* memberships(
          counterpartyClaim,
          yield* issuedRef(counterpartyClaim),
          counterpartyProfile,
          { observed },
        );
        expect(counterparty.result.profile).toStrictEqual(counterpartyProfile);
        expect(observed.memberships).toBe(2);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect(
  'refuses memberships for a profile the verified context is not held by, another holder or a revoked right',
  () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* refusals() {
          const observed = fresh();
          const contextRef = yield* issuedRef(retailClaim);
          const other = { ...retailProfile, profileRef: { ...retailProfile.profileRef, resourceId: otherProfileId } };
          expect(yield* denied(memberships(retailClaim, contextRef, other, { observed }))).toBe(true);
          // The Counterparty profile named for a Retail holder is another profile of another kind.
          expect(yield* denied(memberships(retailClaim, contextRef, counterpartyProfile, { observed }))).toBe(true);
          // The holder lost the right between the issue and this use.
          expect(yield* denied(memberships(retailClaim, contextRef, retailProfile, { held: false, observed }))).toBe(
            true,
          );
          // A Guest has no profile.
          const guest = {
            ...retailClaim,
            scope: {
              ...retailClaim.scope,
              holder: {
                continuity: { guestEvidenceRef: 'ccc:guest-evidence:x', guestSessionRef: 'ccc:guest-session:x' },
                kind: 'GUEST' as const,
              },
            },
          };
          expect(yield* denied(memberships(guest, contextRef, retailProfile, { observed }))).toBe(true);
          expect(observed.memberships).toBe(0);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
);

it.effect('refuses the memberships to a relayed customer and to every actor but Assortment', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* actors() {
        const observed = fresh();
        const contextRef = yield* issuedRef(retailClaim);
        for (const scope of [
          relayedBy('assortment', customerSession),
          ...['commerce-cart', 'pricing', 'availability', 'tax', 'commerce-storefront-api'].map((appId) =>
            relayedBy(appId),
          ),
          storefrontClient,
        ]) {
          expect(yield* denied(memberships(retailClaim, contextRef, retailProfile, { observed, scope }))).toBe(true);
        }
        expect(observed.memberships).toBe(0);
      }).pipe(Effect.provideContext(services)),
    ),
  ),
);

it.effect('resolves the Price Group of the profile the verified context is held by, and of no other', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* resolved() {
        const observed = fresh();
        const contextRef = yield* issuedRef(retailClaim);
        const answer = yield* priceGroup(priceGroupRequest(retailClaim, contextRef, 'RETAIL', profileId), { observed });
        expect(answer.result.profile.resourceId).toBe(profileId);
        // The snapshot and its recheck each read the assignment set once.
        expect(observed.priceGroups).toBe(2);
        // Another profile named, a revoked right and a Guest are refused and nothing is resolved for them.
        expect(
          yield* denied(priceGroup(priceGroupRequest(retailClaim, contextRef, 'RETAIL', otherProfileId), { observed })),
        ).toBe(true);
        expect(
          yield* denied(
            priceGroup(priceGroupRequest(retailClaim, contextRef, 'RETAIL', profileId), { held: false, observed }),
          ),
        ).toBe(true);
        expect(
          yield* denied(
            priceGroup(priceGroupRequest(retailClaim, contextRef, 'COUNTERPARTY', counterpartyProfileId), { observed }),
          ),
        ).toBe(true);
        expect(observed.priceGroups).toBe(2);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('refuses the Price Group to a relayed customer, the Cart, Assortment, TAX and the unrelayed client', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* actors() {
        const observed = fresh();
        const contextRef = yield* issuedRef(retailClaim);
        for (const scope of [
          relayedBy('pricing', customerSession),
          ...['commerce-cart', 'assortment', 'availability', 'tax', 'commerce-storefront-api'].map((appId) =>
            relayedBy(appId),
          ),
          storefrontClient,
        ]) {
          expect(
            yield* denied(
              priceGroup(priceGroupRequest(retailClaim, contextRef, 'RETAIL', profileId), { observed, scope }),
            ),
          ).toBe(true);
        }
        expect(observed.priceGroups).toBe(0);
      }).pipe(Effect.provideContext(services)),
    ),
  ),
);
