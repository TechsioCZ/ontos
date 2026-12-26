import { PricingProposedTermsComparisonRequestSchema } from '@app/pricing-contracts/domain/price-reconfirmation';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { classifyReconfirmation, decideCartReadiness } from '../../src/services/cart-evaluation.ts';

/*
 * E29 #1955, #898: the terms the customer accepted are compared with the terms Pricing now proposes by Pricing's own
 * comparison. A change in either direction, and a mixed one with an unchanged total, needs explicit confirmation; a
 * comparison Pricing could not make blocks although it reports no confirmation required; a guaranteed Quotation is
 * kept by Pricing and never re-decided by the Cart.
 */

const lines = (amounts: readonly string[]) => ({
  candidateRef: 'candidate',
  currencyCode: 'CZK' as const,
  lines: amounts.map((amount, index) => ({
    occurrenceId: `purchase-occurrence:${index}`,
    publishedLineValue: { amount, currencyCode: 'CZK' as const },
  })),
  monetaryBoundary: 'PRE_TAX' as const,
  pricingNetCommercialTotal: {
    amount: amounts.reduce((sum, amount) => sum + Number(amount), 0).toString(),
    currencyCode: 'CZK' as const,
  },
});
const ordinary = (amounts: readonly string[], snapshot: string) => ({
  authority: { kind: 'ORDINARY_CURRENT' as const },
  materialSnapshotId: snapshot,
  result: lines(amounts),
  termsRef: `terms:${snapshot}`,
});
const quotation = (amounts: readonly string[], snapshot: string) => ({
  authority: {
    kind: 'VALID_QUOTATION' as const,
    quotationRef: 'quotation:1',
    quotationValidationRef: 'validation:1',
    validUntil: '2026-12-31T00:00:00.000Z',
  },
  materialSnapshotId: snapshot,
  result: lines(amounts),
  termsRef: `terms:${snapshot}`,
});
type WithoutSnapshots<Change> = Change extends unknown
  ? Omit<Change, 'currentSnapshotId' | 'previousSnapshotId'>
  : never;
const request = (
  previous: ReturnType<typeof ordinary> | ReturnType<typeof quotation>,
  current: ReturnType<typeof ordinary>,
  materialChange: WithoutSnapshots<(typeof PricingProposedTermsComparisonRequestSchema.Encoded)['materialChange']>,
) =>
  Schema.decodeUnknownSync(PricingProposedTermsComparisonRequestSchema)({
    assessedAt: '2026-12-21T12:00:00.000Z',
    current,
    materialChange: {
      currentSnapshotId: 'snapshot:current',
      previousSnapshotId: 'snapshot:previous',
      ...materialChange,
    },
    previous,
  });
const changed = { _tag: 'MATERIAL_CHANGED', reasons: ['PRICE_SCHEDULE_BOUNDARY_CROSSED'] } as const;
const classify = (input: ReturnType<typeof request>) =>
  classifyReconfirmation(input.previous, input.current, input.materialChange, input.assessedAt);

it.effect('needs confirmation when the proposed price goes up and when it goes down (#1955)', () =>
  Effect.sync(() => {
    const up = classify(
      request(ordinary(['100'], 'snapshot:previous'), ordinary(['110'], 'snapshot:current'), changed),
    );
    const down = classify(
      request(ordinary(['100'], 'snapshot:previous'), ordinary(['90'], 'snapshot:current'), changed),
    );
    expect(up).toMatchObject({ direction: 'INCREASED', kind: 'REQUIRED' });
    expect(down).toMatchObject({ direction: 'DECREASED', kind: 'REQUIRED' });
  }),
);

it.effect('does not take a mixed change with the same total for consent (#1955)', () =>
  Effect.sync(() => {
    const mixed = classify(
      request(ordinary(['100', '50'], 'snapshot:previous'), ordinary(['110', '40'], 'snapshot:current'), changed),
    );
    expect(mixed).toMatchObject({ direction: 'MIXED', kind: 'REQUIRED' });
  }),
);

it.effect('needs nothing for unchanged terms and keeps a guaranteed Quotation without asking (#1955)', () =>
  Effect.sync(() => {
    const unchanged = classify(
      request(ordinary(['100'], 'snapshot:previous'), ordinary(['100'], 'snapshot:current'), {
        _tag: 'NON_MATERIAL',
        reason: 'EXACT_MATERIAL_STATE',
      }),
    );
    expect(unchanged).toEqual({ kind: 'NOT_REQUIRED' });
    const guaranteed = classify(
      request(quotation(['100'], 'snapshot:previous'), ordinary(['120'], 'snapshot:current'), changed),
    );
    expect(guaranteed).toEqual({ kind: 'NOT_REQUIRED' });
  }),
);

it.effect('blocks on a comparison Pricing could not make, and on a missing current price (#1955)', () =>
  Effect.sync(() => {
    const unverifiable = classify(
      request(ordinary(['100'], 'snapshot:previous'), ordinary(['100'], 'snapshot:current'), {
        _tag: 'UNVERIFIABLE',
        reasons: ['owner evidence unavailable'],
      }),
    );
    expect(unverifiable).toEqual({ kind: 'UNVERIFIABLE' });
    const input = request(ordinary(['100'], 'snapshot:previous'), ordinary(['100'], 'snapshot:current'), changed);
    expect(classifyReconfirmation(input.previous, undefined, input.materialChange, input.assessedAt)).toEqual({
      kind: 'UNVERIFIABLE',
    });
    // A held Cart without accepted terms has no baseline: nothing is established, so nothing may continue.
    expect(classifyReconfirmation(undefined, input.current, input.materialChange, input.assessedAt)).toEqual({
      kind: 'UNVERIFIABLE',
    });
    // A Quotation no longer valid at the assessment guarantees nothing: another amount asks for confirmation again, an
    // unchanged one does not (#2000).
    const expired = request(quotation(['100'], 'snapshot:previous'), ordinary(['150'], 'snapshot:current'), changed);
    expect(
      classifyReconfirmation(expired.previous, expired.current, expired.materialChange, '2027-01-01T00:00:00.000Z'),
    ).toMatchObject({ direction: 'INCREASED', kind: 'REQUIRED' });
    const valid = request(quotation(['100'], 'snapshot:previous'), ordinary(['150'], 'snapshot:current'), changed);
    expect(
      classifyReconfirmation(valid.previous, valid.current, valid.materialChange, '2026-12-21T12:00:00.000Z'),
    ).toEqual({ kind: 'NOT_REQUIRED' });
    // A classification about other snapshots is not a comparison of these two.
    expect(
      classifyReconfirmation(
        input.previous,
        input.current,
        { ...input.materialChange, currentSnapshotId: 'other' },
        input.assessedAt,
      ),
    ).toEqual({ kind: 'UNVERIFIABLE' });
  }),
);

it.effect('keeps a Cart with an unconfirmed price change out of Checkout whatever else holds (#1955, #1956)', () =>
  Effect.sync(() => {
    const confirmation = classify(
      request(ordinary(['100'], 'snapshot:previous'), ordinary(['90'], 'snapshot:current'), changed),
    );
    const readiness = decideCartReadiness({
      authority: { outcome: 'CURRENT', owner: 'PURCHASING_CONTEXT' },
      occurrenceIds: [],
      reconfirmation: confirmation,
      revision: 3,
      status: 'OPEN',
      verdicts: [],
    });
    expect(readiness.blockers).toContainEqual({
      code: 'PRICE_RECONFIRMATION',
      outcome: 'REJECTED',
      owner: 'PRICING',
      reason: 'PRICE_RECONFIRMATION_REQUIRED',
    });
    expect(readiness.state).toBe('NOT_READY');
  }),
);

it.effect(
  'needs no classification to say the price did not change, and still needs Pricing for any other price (#1955, #898)',
  () =>
    Effect.sync(() => {
      const accepted = ordinary(['100'], 'snapshot:previous');
      const sameTerms = { ...ordinary(['100'], 'snapshot:current'), termsRef: accepted.termsRef };
      const input = request(accepted, ordinary(['90'], 'snapshot:current'), changed);
      // The verification of terms states no classification; the very same terms reference is the very same price.
      expect(classifyReconfirmation(accepted, sameTerms, undefined, input.assessedAt)).toEqual({
        kind: 'NOT_REQUIRED',
      });
      // Another reference is another price, and only Pricing's classification can say what changed.
      expect(
        classifyReconfirmation(accepted, ordinary(['90'], 'snapshot:current'), undefined, input.assessedAt),
      ).toEqual({
        kind: 'UNVERIFIABLE',
      });
    }),
);
