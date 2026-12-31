import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';
/**
 * E29 D2 (change 3): a Quantity, Currency or Payment Terms resolution of a SIGNED-IN holder is entered as the Storefront
 * workload, and the purchase-purpose context is the proof of the holder: the owner facts are read for the Principal the
 * sealed context states, never for the request's own Principal. A customer's own session is refused before any read.
 */

import { Effect, Exit, Option } from 'effect';

import { expect, it } from 'effect-rstest';

import { purchaseCandidatePort } from '../../src/services/purchase-candidate-binding.ts';
import type { WorkloadHolderVerification } from '../../src/services/purchase-candidate-binding.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import {
  isStorefrontClientCaller,
  requireStorefrontClientForSignedIn,
} from '../../src/services/storefront-candidate-required.ts';
import { asStorefrontClientCaller } from '../support/storefront-client-scope.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const NOW = 1_800_000_000_000;
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const clientPrincipalId = '88888888-8888-4888-8888-888888888888';
const holderA = '77777777-7777-4777-8777-777777777777';
const holderB = '66666666-6666-4666-8666-666666666666';
const profileA = '99999999-9999-4999-8999-999999999999';
const profileB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const digest = 'e'.repeat(64);
const setup = purchasingContextAt(NOW, 3);
const trusted = { legalEntityId, storefrontId, tenantId };
const scopeOf = (principalId: string) => ({
  authMethod: 'session' as const,
  correlationId: 'workload-holder',
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontId,
});

const held = (current: boolean) => ({
  counterparty: () => Effect.succeed('PERMISSION_NOT_HELD' as const),
  guestSession: () => Effect.succeed(Option.none()),
  retail: () => Effect.succeed(current ? ('ALLOWED' as const) : ('PERMISSION_NOT_HELD' as const)),
});
const authorityFor = (principalId: string, current = true) =>
  purchasePurposeContextAuthority(
    { market: { verify: () => Effect.succeed('ELIGIBLE') }, rights: held(current) },
    { legalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );
const claimFor = (profileResourceId: string, principalId: string) => ({
  candidateDigest: digest,
  operation: 'PREPARE' as const,
  purpose: 'PURCHASE' as const,
  scope: {
    channelId: 'B2C' as const,
    holder: {
      kind: 'PRINCIPAL' as const,
      principalId,
      purchasingSubject: { kind: 'RETAIL_PROFILE' as const, profileResourceId },
    },
    marketId,
    sellingLegalEntityId: legalEntityId,
    storefrontId,
    tenantId,
  },
});
const issuedFor = (principalId: string, profileResourceId: string) =>
  Effect.gen(function* issued() {
    const outcome = yield* authorityFor(principalId).issue(claimFor(profileResourceId, principalId));
    return 'contextRef' in outcome ? outcome.contextRef : '';
  });

const verifyAs = (
  contextRef: string,
  profileResourceId: string,
  options: { readonly current?: boolean; readonly seenPrincipals?: string[] } = {},
) => {
  const workload: WorkloadHolderVerification = {
    authorityFor: (principalId) => {
      options.seenPrincipals?.push(principalId);
      return authorityFor(principalId, options.current ?? true);
    },
    trusted,
  };
  return purchaseCandidatePort(authorityFor(clientPrincipalId), clientPrincipalId, undefined, workload)
    .verify({
      binding: { candidateDigest: digest, contextRef },
      channelId: 'B2C',
      marketId,
      sellingLegalEntityId: legalEntityId,
      storefrontId,
      subject: { kind: 'RETAIL', profileResourceId },
      tenantId,
    })
    .pipe(
      Effect.map(() => 'VERIFIED'),
      Effect.catchTags({
        PurchaseCandidateRefused: ({ reason }) => Effect.succeed(reason),
        PurchaseCandidateUnavailable: ({ reason }) => Effect.succeed(`UNAVAILABLE:${reason}`),
      }),
    );
};

it.effect('verifies a signed-in holder for the Principal the sealed context states, not the request Principal', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* verified() {
        const seen: string[] = [];
        expect(yield* verifyAs(yield* issuedFor(holderA, profileA), profileA, { seenPrincipals: seen })).toBe(
          'VERIFIED',
        );
        expect(seen).toStrictEqual([holderA]);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect("fails another customer's reference, a foreign or missing one, and a holder that lost the right", () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* refused() {
        const bRef = yield* issuedFor(holderB, profileB);
        // B's reference presented for A's profile: the sealed holder is B, the claim names A's profile.
        expect(yield* verifyAs(bRef, profileA)).toBe('CONTEXT_MISMATCH');
        expect(yield* verifyAs('ccc:purchase:not.a.sealed.reference.at.all', profileA)).toBe('CONTEXT_MISMATCH');
        expect(yield* verifyAs(yield* issuedFor(holderA, profileA), profileA, { current: false })).toBe(
          'CONTEXT_NOT_AUTHORIZED',
        );
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect(
  'refuses a customer session on a signed-in candidate before any read, and admits only the storefront client',
  () =>
    Effect.gen(function* guarded() {
      const customer = scopeOf(holderA);
      const client = asStorefrontClientCaller(scopeOf(clientPrincipalId));
      expect(isStorefrontClientCaller(client)).toBe(true);
      expect(isStorefrontClientCaller(customer)).toBe(false);
      expect(isStorefrontClientCaller(asStorefrontClientCaller(scopeOf(clientPrincipalId), 'commerce-cart'))).toBe(
        false,
      );
      expect(Exit.isFailure(yield* Effect.exit(requireStorefrontClientForSignedIn(customer, true)))).toBe(true);
      expect(Exit.isSuccess(yield* Effect.exit(requireStorefrontClientForSignedIn(client, true)))).toBe(true);
      expect(Exit.isSuccess(yield* Effect.exit(requireStorefrontClientForSignedIn(customer, false)))).toBe(true);
    }),
);
