import { PurchasePurposeContextRequestSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { verifyCurrencyEvidenceRead } from '../../src/api/verify-currency-evidence.read.ts';
import { verifyPaymentTermsEvidenceRead } from '../../src/api/verify-payment-terms-evidence.read.ts';
import { verifyQuantityEvidenceRead } from '../../src/api/verify-quantity-evidence.read.ts';
import type { CandidateEvidenceStore } from '../../src/persistence/purchase-candidate-evidence-persistence.ts';
import {
  isCandidateEvidenceVerifier,
  requireCandidateEvidenceVerifier,
  verifyCandidateEvidence,
} from '../../src/services/purchase-candidate-evidence.service.ts';

/*
 * The three candidate-evidence verifications admit one consumer: the Cart, acting for the storefront client (an API-key
 * subject), as Availability's and Assortment's do (E29 #1950, #1959, #1960, ADR-0041). Nothing is read for any other.
 */
const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerId = '22222222-2222-4222-8222-222222222222';
const storefrontId = '33333333-3333-4333-8333-333333333333';
const principal = (authMethod: 'api_key' | 'session') =>
  Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000001',
    authContextRef: 'api-key:storefront-client',
    authenticationNamespaceId: 'ontos.staff.better-auth.v1',
    authMethod,
    legalEntityId: sellerId,
    principalId: '22222222-2222-4222-8222-222222222223',
    tenantId,
  });
const relayedBy = (appId: string, authMethod: 'api_key' | 'session' = 'api_key'): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    { ...principal(authMethod), correlationId: 'verifier', trustedStorefrontId: storefrontId },
    'c'.repeat(64),
    undefined,
    { appId, buildMarker: 'test-build', principalId: '33333333-3333-4333-8333-333333333334' },
  );

const reads = [verifyQuantityEvidenceRead, verifyCurrencyEvidenceRead, verifyPaymentTermsEvidenceRead] as const;

it('admits only the Cart acting for the storefront client, for each of the three verifications', () => {
  for (const read of reads) {
    expect(read.descriptor).toMatchObject({
      accessActor: {
        callers: ['commerce-cart'],
        subject: 'identity',
        subjectWorkloads: ['commerce.storefront-client'],
      },
      entrypoint: { authorization: { kind: 'protected' } },
      legalEntityScope: 'required',
    });
  }
  expect(isCandidateEvidenceVerifier(relayedBy('commerce-cart'))).toBe(true);
  for (const appId of ['commerce-storefront-api', 'availability', 'assortment', 'pricing']) {
    expect(isCandidateEvidenceVerifier(relayedBy(appId))).toBe(false);
  }
  expect(isCandidateEvidenceVerifier(relayedBy('commerce-cart', 'session'))).toBe(false);
});

it.effect('refuses any other actor before anything is read', () =>
  Effect.gen(function* refusal() {
    const refused = yield* requireCandidateEvidenceVerifier(relayedBy('commerce-storefront-api')).pipe(Effect.flip);
    expect(refused.code).toBe('read_permission_denied');
    yield* requireCandidateEvidenceVerifier(relayedBy('commerce-cart'));
  }),
);

const claimOf = (overrides: { readonly storefrontId?: string; readonly tenantId?: string }) =>
  Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
    candidateDigest: 'a'.repeat(64),
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        continuity: {
          guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111',
          guestSessionRef: 'ccc:guest-session:22222222-2222-4222-8222-222222222222',
        },
        kind: 'GUEST',
      },
      marketId: '44444444-4444-4444-8444-444444444444',
      sellingLegalEntityId: sellerId,
      storefrontId: overrides.storefrontId ?? storefrontId,
      tenantId: overrides.tenantId ?? tenantId,
    },
  });

const dyingStore: CandidateEvidenceStore = {
  read: () => Effect.die('the binding was read for a claim of another Tenant or Storefront'),
  record: () => Effect.die('nothing is recorded by a verification'),
};

it.effect(
  'refuses, before the binding is read, a claim of another Tenant or Storefront than the operation carries',
  () =>
    Effect.gen(function* foreignClaims() {
      for (const claim of [
        claimOf({ storefrontId: '33333333-3333-4333-8333-333333333399' }),
        claimOf({ tenantId: '11111111-1111-4111-8111-111111111199' }),
      ]) {
        const verdict = yield* verifyCandidateEvidence({
          candidateDigest: claim.candidateDigest,
          claim,
          contextRef: `ccc:purchase:${'x'.repeat(40)}`,
          evidenceRef: 'ccc:quantity:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          kind: 'QUANTITY',
          redecide: () => Effect.die('nothing is decided for a foreign claim'),
          scope: relayedBy('commerce-cart'),
          store: dyingStore,
        });
        expect(verdict).toEqual({ reason: 'CONTEXT', status: 'MISMATCH' });
      }
    }),
);
