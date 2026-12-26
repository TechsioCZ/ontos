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

import {
  VoucherChoiceRecordUnavailable,
  voucherChoicesHash,
} from '../../src/services/voucher-choice-admission.service.ts';
import { confirmVoucherChoices } from '../../src/services/voucher-choice-confirmation.service.ts';
import {
  resolveVoucherCode,
  VoucherContextVerifierUnavailable,
} from '../../src/services/voucher-code-resolution.service.ts';
import { asStorefrontWorkload } from '../support/storefront-workload-scope.ts';

/*
 * A signed-in customer's Voucher choice is confirmed only for the holder Customer Context verified, and only after that
 * holder's own first hop admitted the candidate (E29, #1957, ADR-0041). Owners are scripted at their published boundary:
 * the verifier answers from a script, and the two records answer from a script; the real tables are proved on PostgreSQL
 * in tests/integration/voucher-choice-confirmation.test.ts.
 */
const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerId = '44444444-4444-4444-8444-444444444444';
const storefrontId = '55555555-5555-4555-8555-555555555555';
const marketId = '66666666-6666-4666-8666-666666666666';
const customerA = '70000000-0000-4000-8000-0000000000a1';
const customerB = '70000000-0000-4000-8000-0000000000b1';
const voucherId = '88888888-8888-4888-8888-888888888888';
const digest = 'a'.repeat(64);
const contextRef = `ccc:purchase:${'x'.repeat(40)}`;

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
  asStorefrontWorkload({ ...principal, correlationId: 'confirm', trustedStorefrontId: storefrontId });
const customerSession = (): OperationalScope => ({
  ...principal,
  authMethod: 'session',
  correlationId: 'confirm',
  trustedStorefrontId: storefrontId,
});

const claimOf = (holder: 'GUEST' | 'PRINCIPAL', holderId: string = customerA): PurchasePurposeContextRequest =>
  Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder:
        holder === 'GUEST'
          ? {
              continuity: {
                guestEvidenceRef: 'ccc:guest-evidence:90000000-0000-4000-8000-000000000001',
                guestSessionRef: 'ccc:guest-session:90000000-0000-4000-8000-000000000002',
              },
              kind: 'GUEST',
            }
          : {
              kind: 'PRINCIPAL',
              principalId: holderId,
              purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
            },
      marketId,
      sellingLegalEntityId: sellerId,
      storefrontId,
      tenantId,
    },
  });

const verified = (claim: PurchasePurposeContextRequest, holderId: string = customerA): PurchasePurposeContextOutcome =>
  Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
    _tag: 'PURCHASE_CONTEXT_VERIFIED',
    evidence: {
      candidateDigest: claim.candidateDigest,
      contextRef,
      contextRevision: 'purchase-purpose.v1',
      currentness: {
        evaluatedAt: '2026-12-20T10:00:00.000Z',
        validFrom: '2026-12-20T09:55:00.000Z',
        validTo: '2999-12-20T10:05:00.000Z',
      },
      operation: claim.operation,
      purpose: claim.purpose,
      scope: claim.scope,
      subjectAuthority:
        claim.scope.holder.kind === 'GUEST'
          ? { guestSessionRef: claim.scope.holder.continuity.guestSessionRef, kind: 'GUEST', revision: 1 }
          : { kind: 'PROFILE', permission: 'portal', principalId: holderId, subjectResourceId: 'profile-1' },
    },
  });

const choices = { cartVoucherId: voucherId, product: [] } as const;

const recordsDown = new VoucherChoiceRecordUnavailable({ reason: 'down' });

const run = (input: {
  readonly admitted?: ReadonlySet<string>;
  readonly answer?: (claim: PurchasePurposeContextRequest) => PurchasePurposeContextOutcome;
  readonly claim?: PurchasePurposeContextRequest;
  readonly scope?: OperationalScope;
  readonly storeFails?: boolean;
  readonly unavailable?: boolean;
}) => {
  const admission: string[] = [];
  const stored: { readonly hash: string; readonly holder: string }[] = [];
  const verifier: string[] = [];
  const claim = input.claim ?? claimOf('PRINCIPAL');
  const effect = confirmVoucherChoices(
    { claim, contextRef, voucherChoices: choices },
    {
      isAdmitted: ({ principalId }) => {
        admission.push(principalId);
        return input.admitted === undefined
          ? Effect.fail(recordsDown)
          : Effect.succeed(input.admitted.has(principalId));
      },
      now: Effect.succeed(DateTime.makeUnsafe('2026-12-20T10:00:00Z')),
      scope: input.scope ?? workload(),
      store: ({ choicesHash, holderPrincipalId }, validTo) => {
        stored.push({ hash: choicesHash, holder: holderPrincipalId });
        return input.storeFails === true ? Effect.fail(recordsDown) : Effect.succeed(validTo);
      },
      verifyContext: (verifying) => {
        verifier.push(verifying.candidateDigest);
        return input.unavailable === true
          ? Effect.fail(new VoucherContextVerifierUnavailable({ reason: 'down' }))
          : Effect.succeed((input.answer ?? verified)(verifying));
      },
    },
  );
  return effect.pipe(Effect.map((answer) => ({ answer, calls: { admission, stored, verifier } })));
};

describe('confirming the Voucher choices of a signed-in holder', () => {
  it.effect('confirms exactly the choices of the holder that its own first hop admitted', () =>
    Effect.gen(function* confirmed() {
      const { answer, calls } = yield* run({ admitted: new Set([customerA]) });
      expect(answer.status).toBe('CONFIRMED');
      expect(calls.stored).toStrictEqual([{ hash: voucherChoicesHash(choices), holder: customerA }]);
      expect(calls.admission).toStrictEqual([customerA]);
    }),
  );

  it.effect('refuses, and stores nothing, when the verified holder was never admitted', () =>
    Effect.gen(function* refused() {
      // Customer A admitted the candidate; the context verifies customer B.
      const { answer, calls } = yield* run({
        admitted: new Set([customerA]),
        answer: (claim) => verified(claim, customerB),
        claim: claimOf('PRINCIPAL', customerB),
      });
      expect(answer).toStrictEqual({ candidateDigest: digest, reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
      expect(calls.admission).toStrictEqual([customerB]);
      expect(calls.stored).toStrictEqual([]);
    }),
  );

  it.effect('refuses a Guest holder: the edge never confirms for a Guest', () =>
    Effect.gen(function* guest() {
      const { answer, calls } = yield* run({ admitted: new Set([customerA]), claim: claimOf('GUEST') });
      expect(answer).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
      expect(calls.admission).toStrictEqual([]);
      expect(calls.stored).toStrictEqual([]);
    }),
  );

  it.effect('is the storefront workload first hop only: a customer session asks nobody', () =>
    Effect.gen(function* actor() {
      const { answer, calls } = yield* run({ admitted: new Set([customerA]), scope: customerSession() });
      expect(answer).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
      expect(calls).toStrictEqual({ admission: [], stored: [], verifier: [] });
    }),
  );

  it.effect('answers a retryable unavailability, never a confirmation, when an owner cannot answer', () =>
    Effect.gen(function* unavailable() {
      const down = yield* run({ admitted: new Set([customerA]), unavailable: true });
      expect(down.answer).toMatchObject({
        reason: 'CONTEXT_OWNER_UNAVAILABLE',
        retryable: true,
        status: 'UNAVAILABLE',
      });
      const unreadable = yield* run({});
      expect(unreadable.answer).toMatchObject({ retryable: true, status: 'UNAVAILABLE' });
      expect(unreadable.calls.stored).toStrictEqual([]);
      const unwritable = yield* run({ admitted: new Set([customerA]), storeFails: true });
      expect(unwritable.answer).toMatchObject({ retryable: true, status: 'UNAVAILABLE' });
    }),
  );

  it.effect('maps a context Customer Context does not authorize or recognise to its own refusal', () =>
    Effect.gen(function* mismatch() {
      const notAuthorized = yield* run({
        admitted: new Set([customerA]),
        answer: () =>
          Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
            _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED',
            reason: 'PERMISSION_NOT_HELD',
          }),
      });
      expect(notAuthorized.answer).toMatchObject({ reason: 'CONTEXT_NOT_AUTHORIZED', status: 'REJECTED' });
      const other = yield* run({
        admitted: new Set([customerA]),
        answer: (claim) => verified({ ...claim, candidateDigest: 'b'.repeat(64) }),
      });
      expect(other.answer).toMatchObject({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
      expect(other.calls.stored).toStrictEqual([]);
    }),
  );
});

describe('the choices hash', () => {
  it('is independent of the order of the Product slots and differs for any other choice', () => {
    const first = { occurrenceId: 'line-a', voucherId };
    const second = { occurrenceId: 'line-b', voucherId };
    const hash = voucherChoicesHash({ product: [first, second] });
    expect(voucherChoicesHash({ product: [second, first] })).toBe(hash);
    expect(voucherChoicesHash({ product: [first] })).not.toBe(hash);
    expect(voucherChoicesHash({ product: [first, { ...second, occurrenceId: 'line-c' }] })).not.toBe(hash);
    expect(voucherChoicesHash({ cartVoucherId: voucherId, product: [first, second] })).not.toBe(hash);
    expect(voucherChoicesHash({ product: [first, second], shippingVoucherId: voucherId })).not.toBe(hash);
  });
});

const resolveFor = (isAdmitted: Effect.Effect<boolean, VoucherChoiceRecordUnavailable>) =>
  resolveVoucherCode(
    { claim: claimOf('PRINCIPAL'), contextRef, target: { kind: 'CART' }, voucherCode: 'LETO10' },
    {
      isAdmitted: () => isAdmitted,
      loadOwnerState: Effect.succeed({ at: DateTime.makeUnsafe('2026-12-20T10:00:00Z'), promotions: [], vouchers: [] }),
      scope: workload(),
      verifyContext: (verifying) => Effect.succeed(verified(verifying)),
    },
  );

describe('Voucher Code resolution for a signed-in holder', () => {
  it.effect('does not resolve a code for a holder whose own first hop did not admit the candidate', () =>
    Effect.gen(function* notAdmitted() {
      expect(yield* resolveFor(Effect.succeed(false))).toStrictEqual({
        candidateDigest: digest,
        reason: 'ACTOR_MISMATCH',
        status: 'REJECTED',
      });
      expect(yield* resolveFor(Effect.fail(recordsDown))).toMatchObject({ retryable: true, status: 'UNAVAILABLE' });
    }),
  );

  it.effect('judges the code (an unknown one is the invalid class) once the holder was admitted', () =>
    Effect.gen(function* admitted() {
      expect(yield* resolveFor(Effect.succeed(true))).toStrictEqual({
        candidateDigest: digest,
        status: 'INVALID_CODE',
      });
    }),
  );
});
