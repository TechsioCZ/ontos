import { AvailabilityPurchaseContextSchema } from '@app/availability-contracts/current-availability-values';
import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  assortmentSubjectOfScope,
  holderOfScope,
  verifyPurchaseContext,
} from '../../src/services/availability-purchase-context.service.ts';
import { cartMarketId, purchaseContext } from '../support/availability-cart-preparation.ts';

/* Availability decides about a customer only for the holder Customer Context verified (#1954). */

const asked = Schema.decodeUnknownSync(AvailabilityPurchaseContextSchema)(purchaseContext);
const { claim } = asked;

const verifiedWith = (
  overrides: Partial<{ readonly candidateDigest: string; readonly operation: 'PREPARE' | 'READ' }> = {},
) =>
  ({
    _tag: 'PURCHASE_CONTEXT_VERIFIED' as const,
    evidence: {
      candidateDigest: claim.candidateDigest,
      contextRef: asked.contextRef,
      contextRevision: 'purchase-purpose.v1' as const,
      currentness: {
        evaluatedAt: '2026-12-22T00:00:00.000Z',
        validFrom: '2026-12-01T00:00:00.000Z',
        validTo: '2099-01-01T00:00:00.000Z',
      },
      operation: claim.operation,
      purpose: 'PURCHASE' as const,
      scope: claim.scope,
      subjectAuthority: {
        guestSessionRef: 'ccc:guest-session:22222222-2222-4222-8222-222222222222',
        kind: 'GUEST' as const,
        revision: 1,
      },
      ...overrides,
    },
  }) as const;

it.effect('takes the holder only from a context Customer Context verified for exactly this claim', () =>
  Effect.gen(function* verified() {
    const result = yield* verifyPurchaseContext(() => Effect.succeed(Option.some(verifiedWith())), asked);
    expect(Result.isSuccess(result)).toBe(true);
    // the same context verified for another candidate or operation is a mismatch, never a holder
    for (const other of [{ candidateDigest: 'b'.repeat(64) }, { operation: 'READ' as const }]) {
      const refused = yield* verifyPurchaseContext(() => Effect.succeed(Option.some(verifiedWith(other))), asked);
      expect(refused).toEqual(Result.fail('MISMATCH'));
    }
  }),
);

it.effect('keeps a refusal apart from an owner that cannot answer, and never invents a holder for either', () =>
  Effect.gen(function* refusals() {
    expect(yield* verifyPurchaseContext(() => Effect.succeed(Option.none()), asked)).toEqual(
      Result.fail('UNAVAILABLE'),
    );
    const outcomes = [
      [{ _tag: 'PURCHASE_CONTEXT_MISMATCH', reason: 'CANDIDATE_MISMATCH' }, 'MISMATCH'],
      [{ _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'PERMISSION_NOT_HELD' }, 'NOT_AUTHORIZED'],
      [{ _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryable: true }, 'UNAVAILABLE'],
    ] as const;
    for (const [outcome, refusal] of outcomes) {
      expect(yield* verifyPurchaseContext(() => Effect.succeed(Option.some(outcome)), asked)).toEqual(
        Result.fail(refusal),
      );
    }
  }),
);

it('names the purchasing subject of each path from the verified holder', () => {
  const guest = claim.scope;
  expect(assortmentSubjectOfScope(guest)).toEqual({
    guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111',
    kind: 'GUEST',
  });
  const principalId = '20000000-0000-4000-8000-0000000000a1';
  const retail = {
    ...guest,
    holder: {
      kind: 'PRINCIPAL' as const,
      principalId,
      purchasingSubject: { kind: 'RETAIL_PROFILE' as const, profileResourceId: 'p-1' },
    },
  };
  const buyer = {
    ...guest,
    holder: {
      kind: 'PRINCIPAL' as const,
      principalId,
      purchasingSubject: { counterpartyResourceId: 'c-1', kind: 'COUNTERPARTY' as const },
    },
  };
  expect(assortmentSubjectOfScope(retail)).toEqual({ kind: 'RETAIL_PROFILE', profileRef: 'p-1' });
  expect(assortmentSubjectOfScope(buyer)).toEqual({ counterpartyRef: 'c-1', kind: 'COUNTERPARTY' });
  // the holder of the evidence is the Principal and the subject together: one Principal buying for two subjects differs
  expect(holderOfScope(retail).ref).toBe(`${principalId}:p-1`);
  expect(holderOfScope(buyer).ref).toBe(`${principalId}:c-1`);
  expect(holderOfScope(retail).ref).not.toBe(holderOfScope(buyer).ref);
  expect(cartMarketId).toBe(claim.scope.marketId);
});
