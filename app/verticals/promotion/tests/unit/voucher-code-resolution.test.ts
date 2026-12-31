import { randomUUID } from 'node:crypto';

import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  PurchasePurposeContextOutcomeSchema,
  PurchasePurposeContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchasePurposeContextOutcome,
  PurchasePurposeContextRequest,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { PromotionRecordSchema } from '../../shared/resources/promotion.ts';
import { VoucherRecordSchema } from '../../shared/resources/voucher.ts';
import {
  resolveVoucherCode,
  VoucherContextVerifierUnavailable,
} from '../../src/services/voucher-code-resolution.service.ts';
import type { VoucherOwnerState } from '../../src/services/voucher-code-resolution.service.ts';
import { asStorefrontWorkload } from '../support/storefront-workload-scope.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerId = '44444444-4444-4444-8444-444444444444';
const storefrontId = '55555555-5555-4555-8555-555555555555';
const marketId = '66666666-6666-4666-8666-666666666666';
const promotionId = '77777777-7777-4777-8777-777777777777';
const voucherId = '88888888-8888-4888-8888-888888888888';
const digest = 'a'.repeat(64);
const contextRef = `ccc:purchase:${'x'.repeat(40)}`;
const at = DateTime.makeUnsafe('2026-12-20T10:00:00Z');
const commercialScope = { channelId: 'B2C', marketId, sellingLegalEntityId: sellerId } as const;

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: 'ontos.staff.better-auth.v1',
  authMethod: 'api_key',
  legalEntityId: sellerId,
  principalId: '22222222-2222-4222-8222-222222222222',
  tenantId,
});
const workload = (): OperationalScope =>
  asStorefrontWorkload({ ...principal, correlationId: 'voucher-code', trustedStorefrontId: storefrontId });
const customerSession = (): OperationalScope => ({
  ...principal,
  authMethod: 'session',
  correlationId: 'voucher-code',
  trustedStorefrontId: storefrontId,
});

const cartPromotion = (overrides: { readonly market?: string; readonly to?: string } = {}) =>
  Schema.decodeUnknownSync(PromotionRecordSchema)({
    createdAt: '2026-12-01T09:00:00Z',
    meaning: {
      activation: 'VOUCHER',
      benefit: { kind: 'PERCENTAGE', percentage: '10' },
      displayName: 'Cart voucher',
      effectivePeriod: { from: '2026-12-01T09:00:00Z', to: overrides.to ?? '2027-12-01T09:00:00Z' },
      eligibility: { commercialScopes: [{ ...commercialScope, marketId: overrides.market ?? marketId }] },
      family: 'CART_VOUCHER',
      target: 'MERCHANDISE_CART',
    },
    promotionId,
    publishedAt: '2026-12-01T09:00:00Z',
    status: 'PUBLISHED',
    technicalVersion: 2,
    updatedAt: '2026-12-01T09:00:00Z',
  });
const voucher = (disabled = false) =>
  Schema.decodeUnknownSync(VoucherRecordSchema)({ disabled, normalizedCode: 'leto10', promotionId, voucherId });
const stateOf = (input: { readonly disabled?: boolean; readonly promotion?: ReturnType<typeof cartPromotion> } = {}) =>
  ({
    at,
    promotions: [input.promotion ?? cartPromotion()],
    vouchers: [voucher(input.disabled)],
  }) satisfies VoucherOwnerState;

const claimOf = (
  overrides: { readonly market?: string; readonly tenant?: string } = {},
): PurchasePurposeContextRequest =>
  Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        continuity: {
          guestEvidenceRef: `ccc:guest-evidence:${randomUUID()}`,
          guestSessionRef: `ccc:guest-session:${randomUUID()}`,
        },
        kind: 'GUEST',
      },
      marketId: overrides.market ?? marketId,
      sellingLegalEntityId: sellerId,
      storefrontId,
      tenantId: overrides.tenant ?? tenantId,
    },
  });

const verified = (
  claim: PurchasePurposeContextRequest,
  validTo = '2026-12-20T10:05:00.000Z',
  candidateDigest: string = claim.candidateDigest,
) =>
  Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
    _tag: 'PURCHASE_CONTEXT_VERIFIED',
    evidence: {
      candidateDigest,
      contextRef,
      contextRevision: 'purchase-purpose.v1',
      currentness: {
        evaluatedAt: '2026-12-20T10:00:00.000Z',
        validFrom: '2026-12-20T09:55:00.000Z',
        validTo,
      },
      operation: claim.operation,
      purpose: claim.purpose,
      scope: claim.scope,
      subjectAuthority: {
        guestSessionRef: claim.scope.holder.kind === 'GUEST' ? claim.scope.holder.continuity.guestSessionRef : '',
        kind: 'GUEST',
        revision: 1,
      },
    },
  });

const run = (input: {
  readonly answer?: (claim: PurchasePurposeContextRequest) => PurchasePurposeContextOutcome;
  readonly claim?: PurchasePurposeContextRequest;
  readonly code?: string;
  readonly scope?: OperationalScope;
  readonly state?: VoucherOwnerState;
  readonly target?: Parameters<typeof resolveVoucherCode>[0]['target'];
  readonly unavailable?: boolean;
}) => {
  const calls = { owner: 0, verifier: 0 };
  const claim = input.claim ?? claimOf();
  const result = resolveVoucherCode(
    { claim, contextRef, target: input.target ?? { kind: 'CART' }, voucherCode: input.code ?? 'LETO10' },
    {
      isAdmitted: () => Effect.succeed(true),
      loadOwnerState: Effect.sync(() => {
        calls.owner += 1;
        return input.state ?? stateOf();
      }),
      scope: input.scope ?? workload(),
      verifyContext: (verifying) => {
        calls.verifier += 1;
        return input.unavailable === true
          ? Effect.fail(new VoucherContextVerifierUnavailable({ reason: 'down' }))
          : Effect.succeed((input.answer ?? verified)(verifying));
      },
    },
  );
  return result.pipe(Effect.map((answer) => ({ answer, calls })));
};

describe('Voucher Code resolution for one exact target', () => {
  it.effect(
    'identifies the owner Voucher for a cart target, on every spelling of the code, and the same again on refresh',
    () =>
      Effect.gen(function* resolves() {
        const expected = {
          moduleId: 'commerce.promotion',
          resourceId: voucherId,
          resourceType: 'commerce.promotion.voucher',
          tenantId,
        };
        for (const code of ['LETO10', ' leto10 ', 'Leto10']) {
          const { answer } = yield* run({ code });
          expect(answer).toMatchObject({ status: 'RESOLVED', target: { kind: 'CART' }, voucherRef: expected });
        }
        const first = yield* run({});
        const second = yield* run({});
        // Nothing is consumed or reserved: the very same owner state answers the very same identity again.
        expect(second.answer).toEqual(first.answer);
      }),
  );

  it.effect('answers one class for a malformed, unknown, disabled or expired code', () =>
    Effect.gen(function* invalid() {
      const answers = yield* Effect.all(
        [
          run({ code: '   ' }),
          run({ code: 'nobody' }),
          run({ state: stateOf({ disabled: true }) }),
          run({ state: stateOf({ promotion: cartPromotion({ to: '2026-12-10T09:00:00Z' }) }) }),
        ],
        { concurrency: 1 },
      );
      for (const { answer } of answers) {
        expect(answer).toStrictEqual({ candidateDigest: digest, status: 'INVALID_CODE' });
      }
    }),
  );

  it.effect('keeps a missing bound Promotion retryable rather than declaring the code invalid', () =>
    Effect.gen(function* orphanedBinding() {
      const { answer } = yield* run({ state: { ...stateOf(), promotions: [] } });
      expect(answer).toStrictEqual({
        candidateDigest: digest,
        reason: 'PROMOTION_UNVERIFIABLE',
        retryable: true,
        status: 'UNAVAILABLE',
      });
    }),
  );

  it.effect('says a usable Voucher is not applicable to another target, scope or family', () =>
    Effect.gen(function* notApplicable() {
      const shipping = yield* run({ target: { kind: 'SHIPPING' } });
      expect(shipping.answer).toStrictEqual({ candidateDigest: digest, status: 'NOT_APPLICABLE_TO_TARGET' });
      const otherMarket = yield* run({
        state: stateOf({ promotion: cartPromotion({ market: '99999999-9999-4999-8999-999999999999' }) }),
      });
      expect(otherMarket.answer.status).toBe('NOT_APPLICABLE_TO_TARGET');
    }),
  );

  it.effect('refuses a caller that is not the storefront workload before any owner is asked', () =>
    Effect.gen(function* actor() {
      const { answer, calls } = yield* run({ scope: customerSession() });
      expect(answer).toStrictEqual({ candidateDigest: digest, reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
      expect(calls).toStrictEqual({ owner: 0, verifier: 0 });
      const foreign = yield* run({ claim: claimOf({ tenant: '99999999-9999-4999-8999-999999999999' }) });
      expect(foreign.answer).toMatchObject({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
      expect(foreign.calls).toStrictEqual({ owner: 0, verifier: 0 });
    }),
  );

  it.effect(
    'takes the authority from the verified context only: another candidate, an expired context and a refusal end it',
    () =>
      Effect.gen(function* contexts() {
        const otherCandidate = yield* run({ answer: (claim) => verified(claim, undefined, 'b'.repeat(64)) });
        expect(otherCandidate.answer).toMatchObject({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
        const expired = yield* run({ answer: (claim) => verified(claim, '2026-12-20T09:59:00.000Z') });
        expect(expired.answer).toMatchObject({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
        const notAuthorized = yield* run({
          answer: () =>
            Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
              _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED',
              reason: 'CONTEXT_EXPIRED',
            }),
        });
        expect(notAuthorized.answer).toMatchObject({ reason: 'CONTEXT_NOT_AUTHORIZED', status: 'REJECTED' });
        for (const attempt of [otherCandidate, expired, notAuthorized]) {
          expect(attempt.answer).not.toHaveProperty('voucherRef');
        }
      }),
  );

  it.effect('states an owner that cannot answer as retryable unavailability, never as an invalid code', () =>
    Effect.gen(function* outage() {
      const down = yield* run({ unavailable: true });
      expect(down.answer).toMatchObject({
        reason: 'CONTEXT_OWNER_UNAVAILABLE',
        retryable: true,
        status: 'UNAVAILABLE',
      });
      const unreachable = yield* run({
        answer: () =>
          Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
            _tag: 'PURCHASE_CONTEXT_UNAVAILABLE',
            reason: 'OWNER_UNAVAILABLE',
            retryable: true,
          }),
      });
      expect(unreachable.answer.status).toBe('UNAVAILABLE');
    }),
  );
});
