import { StorefrontPurchaseEligibilityAnswerSchema } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import type { StorefrontPurchaseEligibilityAnswer } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { PricingPurchaseContextVerificationRequestSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { Effect, Match, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import type {
  AvailabilityAttestationRequest,
  AvailabilityOwnerAttestation,
} from '../../shared/domain/availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import { availabilityAssortmentOwnerService } from '../../src/services/availability-assortment-owner.service.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';

const base = makeCurrentnessInput(['3'], '2');
const { contextVerification } = base.subject.purchasingContext;
const { request: verified } = contextVerification;
const marketId = '11111111-1111-4111-8111-111111111111';

const profileSubject = Schema.decodeUnknownSync(PricingPurchaseContextVerificationRequestSchema.fields.subject)({
  authorizationSubject: { kind: 'RETAIL' },
  kind: 'PROFILE',
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId: base.subject.selection.productRef.tenantId,
  },
});

/** The same exact purchase subject asked for one purchasing subject over one Channel. */
const subjectFor = (
  purchaser: typeof verified.subject,
  channelId: string,
): AvailabilityAttestationRequest['subject'] => ({
  ...base.subject,
  purchasingContext: {
    contextVerification: {
      ...contextVerification,
      request: {
        ...verified,
        purchasingContext: { ...verified.purchasingContext, channelId, marketId },
        subject: purchaser,
      },
    },
  },
});

const question: AvailabilityAttestationRequest = {
  scope: {
    authBindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    authContextRef: 'api-key:test',
    authMethod: 'api_key',
    correlationId: 'availability-assortment-test',
    principalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    tenantId: base.subject.selection.productRef.tenantId,
  },
  subject: subjectFor(verified.subject, 'B2C'),
  useBoundary: base.useBoundary,
};

const answering = (outcome: CallOutcome<StorefrontPurchaseEligibilityAnswer>) => {
  const asked: unknown[] = [];
  const owner = availabilityAssortmentOwnerService((request) => {
    asked.push(request);
    return Effect.succeed(outcome);
  });
  return { asked, owner };
};

const decided = (outcome: 'ELIGIBLE' | 'INELIGIBLE') =>
  Schema.decodeUnknownSync(StorefrontPurchaseEligibilityAnswerSchema)({
    decidedAt: base.useBoundary.requiredAt,
    decisionEvidenceId: '22222222-2222-4222-8222-222222222222',
    outcome,
    sourceRevisionRefs: ['commerce.assortment.rule-revision:revision-1'],
  });

/** What one attestation says: its evidence, or why the owner does not hold it Current. */
const said = (attestation: AvailabilityOwnerAttestation) =>
  Match.value(attestation).pipe(
    Match.tag('CURRENT', ({ materialEvidence }) => materialEvidence),
    Match.tag('NOT_CURRENT', ({ reason }) => reason),
    Match.exhaustive,
  );

const unverifiable = Schema.is(AvailabilityOwnerEvidenceUnverifiable);
const unavailable = Schema.is(AvailabilityOwnerEvidenceUnavailable);

it.effect('asks Assortment for the exact Selection, Unit, Quantity and Market and attests its ELIGIBLE decision', () =>
  Effect.gen(function* eligible() {
    const { asked, owner } = answering({ _tag: 'Ok', value: decided('ELIGIBLE') });
    expect(said(yield* owner.attest(question))).toEqual({
      businessAt: base.useBoundary.requiredAt,
      contractRef: 'commerce.assortment.api.storefront-purchase-eligibility@1',
      evidenceRef: '22222222-2222-4222-8222-222222222222',
      invalidationConditions: [
        'ASSORTMENT_CONFIGURATION_CHANGED',
        'CATALOG_CLASSIFICATION_CHANGED',
        'CATALOG_SELECTION_CHANGED',
      ],
      observedAt: base.useBoundary.requiredAt,
      owner: 'ASSORTMENT',
      sourceRevisionRefs: ['commerce.assortment.rule-revision:revision-1'],
      validFrom: base.useBoundary.requiredAt,
    });
    expect(asked).toEqual([
      {
        items: [
          {
            amount: base.subject.quantity.amount,
            selection: base.subject.selection,
            unitRef: base.subject.quantity.unitRef,
          },
        ],
        marketId,
      },
    ]);
  }),
);

it.effect('never reads an INELIGIBLE or INDETERMINATE answer as permission', () =>
  Effect.gen(function* refusals() {
    const denied = answering({ _tag: 'Ok', value: decided('INELIGIBLE') });
    expect(said(yield* denied.owner.attest(question))).toBe('ASSORTMENT_INELIGIBLE');
    const undecided = answering({ _tag: 'Ok', value: { outcome: 'INDETERMINATE' } });
    expect(unverifiable(yield* undecided.owner.attest(question).pipe(Effect.flip))).toBe(true);
  }),
);

it.effect('asks nothing for a signed-in buyer, another Channel or a binding use', () =>
  Effect.gen(function* unanswerable() {
    const { asked, owner } = answering({ _tag: 'Ok', value: decided('ELIGIBLE') });
    const others: readonly AvailabilityAttestationRequest[] = [
      { ...question, subject: subjectFor(profileSubject, 'B2C') },
      { ...question, subject: subjectFor(verified.subject, 'B2B') },
      { ...question, useBoundary: { ...base.useBoundary, kind: 'CHECKOUT_SUBMISSION' } },
      { ...question, useBoundary: { ...base.useBoundary, kind: 'ORDER_COMMITMENT' } },
    ];
    for (const other of others) {
      expect(unverifiable(yield* owner.attest(other).pipe(Effect.flip))).toBe(true);
    }
    expect(asked).toEqual([]);
  }),
);

it.effect('keeps an unverifiable Assortment apart from an unavailable one', () =>
  Effect.gen(function* failures() {
    const cases: readonly (readonly [
      CallOutcome<StorefrontPurchaseEligibilityAnswer>,
      (failure: AvailabilityOwnerFailure) => boolean,
    ])[] = [
      [{ _tag: 'Ok', value: { outcome: 'UNAVAILABLE' } }, unavailable],
      [{ _tag: 'NotFound', reason: 'controlled' }, unverifiable],
      [{ _tag: 'Unavailable', reason: 'controlled', retryable: true }, unavailable],
      [{ _tag: 'Forbidden', reason: 'controlled' }, unavailable],
    ];
    for (const [outcome, isExpected] of cases) {
      expect(isExpected(yield* answering(outcome).owner.attest(question).pipe(Effect.flip))).toBe(true);
    }
  }),
);
