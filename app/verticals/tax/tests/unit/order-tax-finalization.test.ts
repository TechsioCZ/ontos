import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import { FrozenOrderCandidateSchema } from '../../shared/actions/order-tax-finalization.ts';
import { OrderCommitmentTimeSchema } from '@app/tax-contracts/domain/tax-kernel/tax-time';
import { finalEvaluationRequest, orderTaxIntentFingerprint } from '../../src/domain/order-tax-finalization.ts';
import { taxMeaningFingerprint } from '../../src/services/tax-governance-fingerprint.ts';
import { occurrenceInput, purchaseBindingInput } from './tax-domain-fixtures.ts';
import {
  PRICING_RESULT_REF,
  REDUCED_CODE,
  STANDARD_CODE,
  catalogEntry,
  evaluationRequestInput,
  pricingLine,
} from './tax-evaluation-fixtures.ts';
import type { TaxEvaluationRequestInput } from './tax-evaluation-fixtures.ts';

const decodeCandidate = Schema.decodeUnknownSync(FrozenOrderCandidateSchema);
const commitmentTime = (iso: string) => OrderCommitmentTimeSchema.make(DateTime.makeUnsafe(iso));
const T = commitmentTime('2026-06-01T10:00:00.000Z');

const candidateInput = (overrides: Partial<TaxEvaluationRequestInput> = {}) => {
  const { taxRelevantTime: _taxRelevantTime, ...candidate } = evaluationRequestInput(overrides);
  return candidate;
};
const intent = (overrides: Partial<TaxEvaluationRequestInput> = {}, at = T) =>
  orderTaxIntentFingerprint(decodeCandidate(candidateInput(overrides)), at, taxMeaningFingerprint);

/** Distinct identifiers that locale collation treats as equal: precomposed and decomposed e-acute. */
const PRECOMPOSED = 'o-\u00E9';
const DECOMPOSED = 'o-e\u0301';
const collatingEqualIntent = (reversed: boolean) => {
  const inOrder = <Entry>(first: Entry, second: Entry): readonly [Entry, Entry] =>
    reversed ? [second, first] : [first, second];
  return intent({
    catalog: inOrder(catalogEntry(PRECOMPOSED, STANDARD_CODE), catalogEntry(DECOMPOSED, REDUCED_CODE)),
    pricing: {
      pricingResultRef: PRICING_RESULT_REF,
      publishedLines: inOrder(pricingLine(PRECOMPOSED, '1000.00'), pricingLine(DECOMPOSED, '500.00')),
    },
    purchase: purchaseBindingInput(reversed ? [DECOMPOSED, PRECOMPOSED] : [PRECOMPOSED, DECOMPOSED]),
  });
};

const contribution = (contributionRef: string, contributionFamily: string, numerator: string) => ({
  amount: { amount: { denominator: '1', numerator }, currency: 'CZK' },
  contributionFamily,
  contributionRef,
});

const withSecondFact = (entry: ReturnType<typeof catalogEntry>, reversed: boolean): ReturnType<typeof catalogEntry> => {
  const [category] = entry.classificationInput.materialCatalogEvidence;
  const origin = { ...category, catalogFactRef: `${entry.occurrenceId}:origin`, factKind: 'ORIGIN', factValue: 'CZ' };
  return {
    ...entry,
    classificationInput: {
      ...entry.classificationInput,
      materialCatalogEvidence: reversed ? [origin, category] : [category, origin],
    },
  };
};

const facts = (reversed: boolean) =>
  intent({
    catalog: [withSecondFact(catalogEntry('o1', STANDARD_CODE), reversed), catalogEntry('o2', REDUCED_CODE)],
  });

const guestOf = (guestSessionRef: string) =>
  guestPurchaseRefOf({
    guestSessionRef,
    sellingLegalEntityRef: 'selling-legal-entity-1',
    tenantId: 'tenant-1',
  }).pipe(
    Effect.orDie,
    Effect.map((guestPurchaseRef) => ({ _tag: 'GUEST' as const, guestPurchaseRef })),
  );

describe('Final Order Tax intent (#944 F10-F12, #941 F2-F4)', () => {
  it.effect(
    '#2392 a Guest submission is its own intent, unchanged by a person attached later and never another Guest',
    () =>
      Effect.gen(function* guest() {
        const guestA = yield* guestOf('ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
        const guestB = yield* guestOf('ccc:guest-session:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
        const asGuest = (purchasingSubject: typeof guestA) =>
          intent({ purchase: purchaseBindingInput(['o1', 'o2'], { purchasingSubject }) });
        // A person and profile attached before acceptance (#341) change nothing the submission binds: the same intent.
        expect(asGuest(guestA)).toBe(asGuest(guestA));
        expect(asGuest(guestA)).not.toBe(asGuest(guestB));
        expect(asGuest(guestA)).not.toBe(intent());
      }),
  );

  it('an unchanged legacy candidate keeps the baseline intent fingerprint without inventing eligibility', () => {
    const { eligibility: _eligibility, ...legacyCandidate } = candidateInput();
    // Golden computed by executing the original 70519ca contract, fixture and fingerprint implementation at T.
    expect(orderTaxIntentFingerprint(decodeCandidate(legacyCandidate), T, taxMeaningFingerprint)).toBe(
      'd4f452ae56e6a00ea07a6a597d7d61d595ccee59793818f3a9869b84fb603a3e',
    );
  });

  it('the final evaluation request is the frozen candidate at exactly T', () => {
    const request = finalEvaluationRequest(decodeCandidate(candidateInput()), T);

    expect(DateTime.formatIso(request.taxRelevantTime)).toBe('2026-06-01T10:00:00.000Z');
  });

  it('the same frozen intent gives the same fingerprint whatever the input order', () => {
    const reordered = intent({
      catalog: [catalogEntry('o2', REDUCED_CODE), catalogEntry('o1', STANDARD_CODE)],
      pricing: {
        pricingResultRef: PRICING_RESULT_REF,
        publishedLines: [pricingLine('o2', '500.00'), pricingLine('o1', '1000.00')],
      },
      purchase: purchaseBindingInput(['o2', 'o1']),
    });

    expect(reordered).toBe(intent());
  });

  it('#937 F7 distinct identifiers that collate equally still order exactly', () => {
    expect(collatingEqualIntent(true)).toBe(collatingEqualIntent(false));
  });

  it('#937 F7 the order of material Catalog facts inside one occurrence is not part of the intent', () => {
    expect(facts(true)).toBe(facts(false));
  });

  it('#937 F7 the order of Pricing breakdown contributions is not part of the intent', () => {
    const price = contribution('price-1', 'PRICE', '1100');
    const discount = contribution('discount-1', 'DISCOUNT', '-100');
    const breakdown = (contributions: ReturnType<typeof contribution>[]) =>
      intent({
        pricing: {
          pricingResultRef: PRICING_RESULT_REF,
          publishedLines: [{ ...pricingLine('o1', '1000.00'), breakdown: contributions }, pricingLine('o2', '500.00')],
        },
      });

    expect(breakdown([discount, price])).toBe(breakdown([price, discount]));
    expect(breakdown([price])).not.toBe(breakdown([price, discount]));
  });

  it('#937 F38 traceability-only context is not part of the frozen intent', () => {
    expect(intent({ purchase: purchaseBindingInput(['o1', 'o2'], { traceabilityContext: { channel: 'B2B' } }) })).toBe(
      intent(),
    );
  });

  it('#944 F11 a changed quantity or a different T is a different intent', () => {
    const changedQuantity = intent({
      purchase: purchaseBindingInput(['o1', 'o2'], {
        purchaseDemandOccurrences: [
          { ...occurrenceInput('o1'), quantity: { amount: '2', unitRef: 'piece' } },
          occurrenceInput('o2'),
        ],
      }),
    });

    expect(changedQuantity).not.toBe(intent());
    expect(intent({}, commitmentTime('2026-06-01T10:00:01.000Z'))).not.toBe(intent());
  });

  it('PO decision D3 on #907: flipping one line between GROSS and NET, amount unchanged, is a different intent', () => {
    const grossLine = intent({
      pricing: {
        pricingResultRef: PRICING_RESULT_REF,
        publishedLines: [pricingLine('o1', '1000.00', { amountBasis: 'GROSS' }), pricingLine('o2', '500.00')],
      },
    });

    expect(grossLine).not.toBe(intent());
  });
});
