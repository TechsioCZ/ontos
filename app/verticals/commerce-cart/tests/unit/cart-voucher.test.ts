import { VerifyPurchaseEvidenceResponseSchema } from '@app/assortment-contracts/verify-purchase-evidence';
import { VerifyCartAvailabilityEvidenceResponseSchema } from '@app/availability-contracts/verify-cart-availability-evidence';
import {
  candidateDigestOf,
  VerifyChangeCandidateRequestSchema,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartChoiceChange } from '@app/commerce-cart-contracts/domain/cart-choices';
import {
  CartAmountsSchema,
  encodeCartChangeCandidateMaterial,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { VerifyCurrencyEvidenceResponseSchema } from '@app/commerce-customer-context-contracts/verify-currency-evidence';
import { VerifyQuantityEvidenceResponseSchema } from '@app/commerce-customer-context-contracts/verify-quantity-evidence';
import {
  PurchasePurposePricingVerificationCurrentSchema,
  purchasePurposeDecisionContextRef,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type {
  PurchasePurposePromotionStatement,
  PurchasePurposeVoucherOutcome,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type { PricingVoucherChoices } from '@app/pricing-contracts/pricing-decision';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { openCartCandidateReceipt, receiptOwnerPorts } from '../../src/services/cart-candidate-receipt.ts';
import { verifyPurchaseCandidate } from '../../src/services/cart-candidate-verification.service.ts';
import type { CandidateOwnerCalls } from '../../src/services/cart-candidate-verification.service.ts';
import { choicesOfCandidate, retainedOccurrence } from '../../src/services/cart-candidate.ts';
import { cartAmountsOf, decideAdmission, evaluateCandidate } from '../../src/services/cart-evaluation.ts';
import { draftOf, occ1 } from '../support/cart-draft-fixture.ts';
import {
  contextRef,
  guestEvidenceRef,
  guestScope,
  guestSessionRef,
  pricedTermsOf,
  tenantId,
} from '../support/cart-owner-fixtures.ts';
import { makeHandoff, TERMS_REF } from '../support/cart-owner-wire.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const discount = { amount: '12.1', amountBasis: 'GROSS', currencyCode: 'CZK' } as const;
const applied = { discount, kind: 'APPLIED' } as const;
const amounts = { currencyCode: 'CZK', lines: [], termsRef: 'terms', total: '90' };

it('keeps an exact, positive voucher benefit in the priced currency and never infers one', () => {
  const decode = Schema.decodeUnknownSync(CartAmountsSchema);
  expect(decode({ ...amounts, voucher: applied })).toEqual({ ...amounts, voucher: applied });
  expect(decode(amounts)).toEqual(amounts);
  const isAmounts = Schema.is(CartAmountsSchema);
  for (const amount of ['0', '0.00', '-1', '01', '1e2', 'NaN', ' 1', '1.', '']) {
    expect(isAmounts({ ...amounts, voucher: { ...applied, discount: { ...discount, amount } } })).toBe(false);
  }
  for (const voucher of [
    { kind: 'APPLIED' },
    { discount, kind: 'NOT_APPLIED' },
    { ...applied, discount: { ...discount, amountBasis: 'NET' } },
    { ...applied, discount: { ...discount, currencyCode: 'EUR' } },
    { ...applied, kind: 'UNKNOWN' },
  ]) {
    expect(isAmounts({ ...amounts, voucher })).toBe(false);
  }
});

const key = Redacted.make(new Uint8Array(32).fill(3));
const voucherId = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const otherId = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const held = { cartVoucherId: voucherId, product: [] };
const guest = { guestEvidenceRef, guestSessionRef, kind: 'GUEST' } as const;
const draft = {
  ...draftOf([{ amount: '2', selectionId: occ1 }], { guest: true }),
  guestHolder: { guestEvidenceRef, guestSessionRef },
};
const base = { cartRef: draft.cartRef, kind: 'OPEN_CART', revision: draft.revisionRef.revision } as const;
const [entry] = draft.entries;
if (entry === undefined) {
  throw new Error('Expected a held Guest occurrence');
}
const { quantity, selection } = entry;
const { amount, unitRef } = quantity;
const now = '2026-12-22T10:00:00.000Z';
const validUntil = '2999-12-31T00:00:00.000Z';
const cart = { discount, outcome: 'APPLIED', slot: 'CART', voucherId } as const;
const application = (...voucherOutcomes: PurchasePurposeVoucherOutcome[]): PurchasePurposePromotionStatement => ({
  kind: 'APPLICATION_SET',
  voucherOutcomes,
});
const ok = <Value>(value: Value) => Effect.succeed({ _tag: 'Ok', value } as const);
const unavailable = () => Effect.succeed({ _tag: 'Unavailable', reason: 'not requested', retryable: true } as const);

interface Scenario {
  readonly choice?: CartChoiceChange;
  readonly currency?: string;
  readonly currencyRef?: string;
  readonly held?: PricingVoucherChoices | null;
  readonly priced?: PricingVoucherChoices | null;
  readonly pricing?: 'STALE' | 'UNAVAILABLE';
  readonly promotion?: PurchasePurposePromotionStatement;
  readonly response?: Partial<typeof PurchasePurposePricingVerificationCurrentSchema.Type>;
  readonly termsRef?: string;
}

// Exercise the real Cart verifier and opaque receipt, replacing only the other owners' published calls.
const verify = (scenario: Scenario = {}) =>
  Effect.gen(function* guestVoucher() {
    const operation = scenario.choice === undefined ? 'READ' : 'PREPARE';
    const change =
      scenario.choice === undefined
        ? ({ kind: 'READ' } as const)
        : ({ choice: scenario.choice, kind: 'CHOICE' } as const);
    const material = { base, change, operation, scope: guestScope, version: 'cart-change-candidate.v1' } as const;
    const candidateDigest = yield* candidateDigestOf(material);
    const current = {
      candidateDigest,
      issuedTo: { guestEvidenceRef, kind: 'GUEST' },
      operation,
      status: 'CURRENT',
      validUntil,
    };
    const vouchers = scenario.held === undefined ? held : scenario.held;
    const priced = scenario.priced === undefined ? vouchers : scenario.priced;
    const state = { held: vouchers === null ? draft : { ...draft, choices: { vouchers } } };
    const decision = {
      commercialScope: {
        channelId: guestScope.channelId,
        marketId: guestScope.marketId,
        sellingLegalEntityId: guestScope.sellingLegalEntityId,
      },
      currencyCode: 'CZK',
      lines: [
        {
          catalog: makeHandoff({ tenantId, unitRef }, selection, amount),
          occurrenceId: occ1,
          pricingBasis: { quantity: amount, unitRef },
        },
      ],
      monetaryBoundary: 'PRE_TAX',
      operationTime: now,
      purchasingContext: {
        accessDecision: { decisionRef: 'access:1', decisionRevision: '1' },
        actor: guest,
        commercialSettingsDecision: { decisionRef: 'settings:1', decisionRevision: '1' },
        contextRef: purchasePurposeDecisionContextRef(candidateDigest),
        contextRevision: 'purchase-purpose.v1',
        currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency:1', resolutionRevision: '1' },
        subject: guest,
      },
      tenantId,
    };
    const request = yield* Schema.decodeUnknownEffect(VerifyChangeCandidateRequestSchema)({
      base,
      change,
      contextRef,
      operation,
      ownerEvidence: {
        assortment: [{ evidenceRef: `assortment:purchase:${occ1}` }],
        availability: [{ evidenceRef: `availability:cart:${occ1}` }],
        currency: { evidenceRef: `ccc:currency:${occ1}` },
        pricing: {
          candidateDigest,
          contextRef,
          decision: priced === null ? decision : { ...decision, voucherChoices: priced },
          operation,
          purpose: 'PURCHASE',
          scope: guestScope,
          subject: guest,
          termsRef: TERMS_REF,
        },
        quantity: { evidenceRef: `ccc:quantity:${occ1}` },
      },
      scope: guestScope,
    });
    const calls: CandidateOwnerCalls = {
      assortment: ({ evidenceRef }) =>
        ok(
          Schema.decodeUnknownSync(VerifyPurchaseEvidenceResponseSchema)({
            ...current,
            decidedAt: now,
            evidenceRef,
            outcome: 'ELIGIBLE',
            purpose: 'PURCHASE',
            selection: { ...selection, configuration: { kind: 'NONE' }, variantKind: 'ATOMIC' },
            sourceRevisionRefs: ['rule:1'],
            subject: current.issuedTo,
          }),
        ),
      availability: ({ evidenceRef }) =>
        ok(
          Schema.decodeUnknownSync(VerifyCartAvailabilityEvidenceResponseSchema)({
            ...current,
            evidenceRef,
            outcome: 'AVAILABLE',
            quantity,
            selection,
          }),
        ),
      catalog: ({ items }) =>
        ok({
          items: items.map((item) => makeHandoff({ tenantId, unitRef }, item.selection, item.amount, item.purpose)),
        }),
      context: () =>
        ok({
          _tag: 'PURCHASE_CONTEXT_VERIFIED',
          evidence: {
            candidateDigest,
            contextRef,
            contextRevision: 'purchase-purpose.v1',
            currentness: { evaluatedAt: now, validFrom: now, validTo: validUntil },
            operation,
            purpose: 'PURCHASE',
            scope: guestScope,
            subjectAuthority: { guestSessionRef, kind: 'GUEST', revision: 1 },
          },
        } as const),
      currency: ({ evidenceRef }) =>
        ok(
          Schema.decodeUnknownSync(VerifyCurrencyEvidenceResponseSchema)({
            ...current,
            evidenceRef: scenario.currencyRef ?? evidenceRef,
            kind: 'CURRENCY',
            outcome: { _tag: 'PERMITTED', currencyCode: scenario.currency ?? 'CZK' },
          }),
        ),
      paymentTerms: unavailable,
      pricing: () => {
        if (scenario.pricing === 'STALE') {
          return ok({ candidateDigest, currentTermsRef: TERMS_REF, status: 'STALE' } as const);
        }
        if (scenario.pricing === 'UNAVAILABLE') {
          return unavailable();
        }
        const verified = Schema.decodeUnknownOption(PurchasePurposePricingVerificationCurrentSchema)({
          candidateDigest,
          evaluatedAt: now,
          operation,
          purpose: 'PURCHASE',
          status: 'CURRENT',
          subject: { guestSessionRef, kind: 'GUEST' },
          terms: {
            ...pricedTermsOf([occ1], '90'),
            contributions: [],
            promotion: scenario.promotion ?? application(cart),
            termsRef: scenario.termsRef ?? TERMS_REF,
          },
          validUntil,
          ...scenario.response,
        });
        return Option.isSome(verified) ? ok(verified.value) : unavailable();
      },
      quantity: ({ evidenceRef }) =>
        ok(
          Schema.decodeUnknownSync(VerifyQuantityEvidenceResponseSchema)({
            ...current,
            evidenceRef,
            kind: 'QUANTITY',
            outcome: { _tag: 'PERMITTED', lines: [{ normalizedQuantity: amount, occurrences: [occ1] }] },
          }),
        ),
      tax: unavailable,
    };
    const answer = yield* verifyPurchaseCandidate({ calls, key, request, state });
    if (answer.status !== 'VERIFIED') {
      return answer;
    }
    const opened = yield* openCartCandidateReceipt(key, guestScope, {
      contextRef,
      digest: candidateDigest,
      operation,
      receipt: answer.candidateReceipt,
    });
    if (Option.isNone(opened)) {
      return yield* Effect.die('Expected the receipt to open for the exact Guest candidate');
    }
    const occurrences = draft.entries.map(retainedOccurrence);
    const evaluation = yield* evaluateCandidate(receiptOwnerPorts(opened.value), {
      candidateMaterial: yield* encodeCartChangeCandidateMaterial(material),
      choices: choicesOfCandidate(state.held.choices, change, occurrences),
      contextRef,
      occurrences,
      prepare: 'ALL',
      scope: guestScope,
    });
    return {
      amounts: cartAmountsOf(evaluation),
      evaluation,
      pricing: opened.value.pricing,
      status: answer.status,
    } as const;
  });

const product = { occurrenceId: occ1, outcome: 'APPLIED', slot: 'PRODUCT', voucherId: otherId } as const;
const shipping = { outcome: 'SHIPPING_NOT_EVALUATED', slot: 'SHIPPING', voucherId: otherId } as const;
const otherSlots = { product: [{ occurrenceId: occ1, voucherId: otherId }], shippingVoucherId: otherId };
const choice = { kind: 'SET_CART_VOUCHER', voucherId } as const;
const expected = { ...amounts, lines: [{ amount: '90', occurrenceId: occ1 }], termsRef: TERMS_REF };

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect(
    'carries only the exact CART benefit through fresh Guest verification, the receipt and the read wire',
    () =>
      Effect.gen(function* currentVoucher() {
        for (const benefit of [
          discount,
          { ...discount, amount: '7.123456789123456789', amountBasis: 'NET_TAX_EXCLUSIVE' as const },
        ]) {
          const result = yield* verify({
            held: { ...otherSlots, cartVoucherId: voucherId },
            promotion: application(product, { ...cart, discount: benefit }, shipping),
          });
          expect(result.status).toBe('VERIFIED');
          if (result.status !== 'VERIFIED') {
            return;
          }
          const voucher = { discount: benefit, kind: 'APPLIED' };
          expect(result.amounts).toStrictEqual({ ...expected, voucher });
          expect(yield* Schema.encodeUnknownEffect(CartAmountsSchema)(result.amounts)).toStrictEqual({
            ...expected,
            voucher,
          });
          expect(result.pricing).toMatchObject({ status: 'PRICED', voucher });
          expect(result.evaluation.terms).not.toHaveProperty('promotion');
          expect(result.evaluation.terms).not.toHaveProperty('contributions');
          expect(JSON.stringify(result.pricing)).not.toContain(voucherId);
        }
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect('sets or replaces only the proposed CART choice and clears it without losing other slots', () =>
    Effect.gen(function* chooseVoucher() {
      for (const before of [null, { cartVoucherId: otherId, product: [] }]) {
        expect(yield* verify({ choice, held: before, priced: held })).toMatchObject({
          amounts: { ...expected, voucher: applied },
          status: 'VERIFIED',
        });
      }
      const clear = { kind: 'CLEAR_CART_VOUCHER' } as const;
      for (const scenario of [
        { choice: clear, priced: null, promotion: { kind: 'PROMOTION_NOT_ASKED' } as const },
        {
          choice: clear,
          held: { ...otherSlots, cartVoucherId: voucherId },
          priced: otherSlots,
          promotion: application(product, shipping),
        },
        { held: otherSlots, promotion: application(product, shipping) },
        { held: null, promotion: { kind: 'NO_APPLICABLE_OFFER' } as const },
      ]) {
        const result = yield* verify(scenario);
        expect(result.status === 'VERIFIED' && result.amounts).toStrictEqual(expected);
      }
      expect(yield* verify({ choice: clear, priced: held })).toMatchObject({
        owner: 'PRICING',
        status: 'UNVERIFIABLE',
      });
      expect(yield* verify({ choice: clear, priced: null })).toMatchObject({
        owner: 'PRICING',
        status: 'UNVERIFIABLE',
      });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('keeps a proved non-benefit distinct from an absent choice and permits the change', () =>
    Effect.gen(function* nonBenefit() {
      for (const outcome of ['LOST_ON_PRIORITY', 'ZERO_BENEFIT', 'NO_POSITIVE_ELIGIBLE_BASIS'] as const) {
        const promotion = application({ outcome, slot: 'CART', voucherId });
        const result = yield* verify({ choice, held: null, priced: held, promotion });
        expect(result.status === 'VERIFIED' && result.amounts).toStrictEqual({
          ...expected,
          voucher: { kind: 'NOT_APPLIED' },
        });
        expect(
          result.status === 'VERIFIED' && decideAdmission(result.evaluation, draft.entries.map(retainedOccurrence)),
        ).toEqual({ kind: 'ADMITTED' });
        expect(yield* verify({ promotion })).toMatchObject({ amounts: { voucher: { kind: 'NOT_APPLIED' } } });
      }
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses missing, ambiguous or misbound proof on changes and never shows the old benefit on reads', () =>
    Effect.gen(function* unprovenBenefit() {
      const unproved: Scenario[] = [
        { termsRef: `pricing:terms:${'a'.repeat(64)}` },
        { priced: { cartVoucherId: otherId, product: [] } },
        { priced: null },
        { pricing: 'STALE' },
        { pricing: 'UNAVAILABLE' },
        { response: { validUntil: '1960-01-01T00:00:00.000Z' } },
        { promotion: { kind: 'PROMOTION_NOT_ASKED' } },
        { promotion: { kind: 'NO_APPLICABLE_OFFER' } },
        { promotion: application() },
        { promotion: application({ ...cart, voucherId: otherId }) },
        { promotion: application(product, shipping) },
        { promotion: application(cart, cart) },
        { promotion: application(cart, { ...cart, voucherId: otherId }) },
        { promotion: application({ ...cart, occurrenceId: occ1 }) },
        { promotion: application({ outcome: 'APPLIED', slot: 'CART', voucherId }) },
        { promotion: application({ ...cart, outcome: 'ZERO_BENEFIT' }) },
        { promotion: application({ ...cart, discount: { ...discount, amount: '0' } }) },
        { promotion: application({ ...cart, discount: { ...discount, currencyCode: 'EUR' } }) },
      ];
      for (const scenario of unproved) {
        expect(yield* verify({ choice, held: null, priced: held, ...scenario })).toMatchObject({
          owner: 'PRICING',
          status: 'UNVERIFIABLE',
        });
        const read = yield* verify(scenario);
        expect(read).toMatchObject({ pricing: { status: 'UNAVAILABLE' }, status: 'VERIFIED' });
        expect(read.status === 'VERIFIED' && read.amounts).toBeUndefined();
      }
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('rejects a foreign candidate, operation or Guest and requires the resolved purchase currency', () =>
    Effect.gen(function* wrongIssuer() {
      for (const response of [
        { candidateDigest: 'f'.repeat(64) },
        { operation: 'READ' as const },
        {
          subject: {
            guestSessionRef: 'ccc:guest-session:33333333-3333-4333-8333-333333333333',
            kind: 'GUEST' as const,
          },
        },
      ]) {
        expect(yield* verify({ choice, held: null, priced: held, response })).toMatchObject({
          owner: 'PRICING',
          status: 'REJECTED',
        });
      }
      for (const wrong of [{ currency: 'EUR' }, { currencyRef: `ccc:currency:${otherId}` }]) {
        const read = yield* verify(wrong);
        expect(read.status === 'VERIFIED' && read.amounts).toBeUndefined();
        expect(yield* verify({ choice, held: null, priced: held, ...wrong })).toMatchObject({
          owner: 'PURCHASE_CURRENCY',
          status: 'REJECTED',
        });
      }
    }).pipe(withStandInDatabaseClock),
  );
});
