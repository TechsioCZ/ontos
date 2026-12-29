import {
  sameAvailabilityQuantity,
  totalAvailabilityDemand,
} from '@app/availability-contracts/current-availability-values';
import { PricingPurchaseContextVerificationRequestSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import { Effect, Layer, Match, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { AvailabilityCartAssortmentAnswer } from '../../shared/domain/availability-cart-assortment-evidence.ts';
import { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import type { AvailabilityEvaluationInput } from '../../shared/domain/availability-decision.ts';
import type {
  AvailabilityAttestationRequest,
  AvailabilityOwnerAttestation,
} from '../../shared/domain/availability-owner-attestation.ts';
import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import { cartPreparationAssortmentOwner } from '../../src/api/current-availability.read.ts';
import { availabilityConsumerOwnerService } from '../../src/services/availability-consumer-owner.service.ts';
import { openAvailabilitySetRounds } from '../../src/services/availability-set-rounds.ts';
import { availabilityCartAssortmentOwnerService } from '../../src/services/availability-cart-assortment-owner.service.ts';
import {
  availabilityConsumerContractService,
  availabilityConsumerCurrentnessLive,
} from '../../src/services/availability-consumer-contract.service.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';
import {
  cartInputOf,
  evidenceRef,
  occurrenceOf,
  ownerOf,
  preparationRequest,
  scope,
} from '../support/availability-cart-preparation.ts';

/** One Cart preparation of `requested` units against `available` units. */
const cartInput = (available: string, requested: string) => cartInputOf(makeCurrentnessInput([available], requested));

const prepare = (input: AvailabilityEvaluationInput, amounts: readonly string[], owner = ownerOf(input)) =>
  Effect.gen(function* resolveDecision() {
    const ports = yield* Layer.build(
      availabilityConsumerCurrentnessLive.pipe(Layer.provideMerge(Layer.succeed(AvailabilityConsumerOwner, owner))),
    );
    return yield* availabilityConsumerContractService(preparationRequest(input, amounts), scope).pipe(
      Effect.provideContext(ports),
    );
  });

it.effect('evaluates the whole summed quantity of independent occurrences and never each of them alone', () =>
  Effect.gen(function* summed() {
    // two occurrences of 3 against 5 available: each fits alone, together they do not
    const together = yield* prepare(cartInput('5', '6'), ['3', '3']);
    expect(together.currentDecision.outcome).toBe('UNAVAILABLE');
    expect(together.currentDecision.quantity.amount).toBe('6');
    expect(together.currentDecision.useBoundary.kind).toBe('CART_PREPARATION');
    expect(together.currentDecision.authority).toBe('CURRENT_EXACT_USE');
    // 4 held plus 3 requested against 5 available
    expect((yield* prepare(cartInput('5', '7'), ['4', '3'])).currentDecision.outcome).toBe('UNAVAILABLE');
    // 4 held plus 1 requested against 5 available fits exactly
    expect((yield* prepare(cartInput('5', '5'), ['4', '1'])).currentDecision.outcome).toBe('AVAILABLE');
    // a quantity edit replaces the old amount: 3 and 1 is 4, not 4 + 3 + 1
    expect((yield* prepare(cartInput('5', '4'), ['3', '1'])).currentDecision.outcome).toBe('AVAILABLE');
  }),
);

it.effect('distinguishes a known shortage from evidence it cannot verify', () =>
  Effect.gen(function* shortageVersusUnknown() {
    const shortage = yield* prepare(cartInput('2', '4'), ['4']);
    expect(shortage.currentDecision.outcome).toBe('UNAVAILABLE');
    expect(shortage.currentDecision.reasons).not.toContain('SOURCE_UNAVAILABLE');

    const input = cartInput('2', '4');
    const down = yield* prepare(input, ['4'], {
      ...ownerOf(input),
      readCurrent: () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'INVENTORY' })),
    });
    // the owner could not answer: not a zero stock and not a positive promise
    expect(down.currentDecision.outcome).toBe('INDETERMINATE');
    expect(down.currentDecision.reasons).toEqual(['SOURCE_UNAVAILABLE']);
    expect(down.currentDecision.authority).toBe('UNPROVEN');
  }),
);

const executionFor = (input: AvailabilityEvaluationInput) => ({
  assortment: { attest: () => Effect.die('Assortment is not asked to resolve a request') },
  catalog: {
    attest: () => Effect.die('Catalog is not asked to resolve a request'),
    resolveStockMeaning: () => Effect.die('Catalog is not asked to resolve a request'),
  },
  customerConfigurationId: Option.none<string>(),
  inventoryEvidence: () => Effect.die('Inventory is not asked to resolve a request'),
  purchasingContext: {
    attest: () => Effect.die('Customer Context is not asked to attest here'),
    resolve: () => Effect.succeed(input.subject.purchasingContext),
  },
  scope,
  sideBySide: openAvailabilitySetRounds().sideBySide,
});

it.effect('the owner resolves a preparation only when its quantity is the exact sum of its occurrences', () =>
  Effect.gen(function* resolution() {
    const input = cartInput('5', '6');
    const owner = availabilityConsumerOwnerService(executionFor(input));
    const resolved = yield* owner.resolve(preparationRequest(input, ['3', '3']));
    expect(resolved.useBoundary.kind).toBe('CART_PREPARATION');
    expect(resolved.subject.quantity.amount).toBe('6');

    // a request that skipped the decoder: the quantity is one occurrence, not their sum
    const forged = { ...preparationRequest(input, ['3', '3']), quantity: occurrenceOf(input, 'x', '3').quantity };
    expect(Schema.is(ReadHandlerUnavailable)(yield* owner.resolve(forged).pipe(Effect.flip))).toBe(true);
    // occurrences of another Unit are not pooled
    const otherUnit = {
      ...input.subject.quantity.unitRef,
      resourceId: '55555555-5555-4555-8555-555555555555',
    };
    const mixed = {
      ...preparationRequest(input, ['3', '3']),
      demand: [
        occurrenceOf(input, 'occurrence-1', '3'),
        { occurrenceRef: 'occurrence-2', quantity: { amount: '3', unitRef: otherUnit } },
      ],
    };
    expect(Schema.is(ReadHandlerUnavailable)(yield* owner.resolve(mixed).pipe(Effect.flip))).toBe(true);
    // demand does not belong to another use
    const display = {
      assortmentEvidenceRef: evidenceRef,
      contextResolutionRef: 'trusted-commerce-request',
      demand: [occurrenceOf(input, 'occurrence-1', '6')],
      quantity: input.subject.quantity,
      representedInBundle: false,
      requestedUse: 'INFORMATIONAL' as const,
      selection: input.subject.selection,
    };
    expect(Schema.is(ReadHandlerUnavailable)(yield* owner.resolve(display).pipe(Effect.flip))).toBe(true);
  }),
);

it.effect('compares quantities by exact decimal value, not by text, and refuses what is not a decimal', () =>
  Effect.gen(function* decimals() {
    // 1.50 + 1.50 is 3.00; 2.50 is 2.5
    for (const [amounts, requested] of [
      [['1.50', '1.50'], '3.00'],
      [['2.50'], '2.5'],
      [['0.10', '0.2'], '0.30'],
    ] as const) {
      const input = cartInput('5', requested);
      const request = preparationRequest(input, amounts);
      const resolved = yield* availabilityConsumerOwnerService(executionFor(input)).resolve(request);
      expect(resolved.subject.quantity.amount).toBe(requested);
    }
    const input = cartInput('5', '3.00');
    expect((yield* prepare(input, ['1.50', '1.50'])).currentDecision.outcome).toBe('AVAILABLE');
    // a different value is still refused
    const wrong = {
      ...preparationRequest(input, ['1.50', '1.50']),
      quantity: occurrenceOf(input, 'x', '3.01').quantity,
    };
    expect(
      Schema.is(ReadHandlerUnavailable)(
        yield* availabilityConsumerOwnerService(executionFor(input)).resolve(wrong).pipe(Effect.flip),
      ),
    ).toBe(true);
    // invalid decimals equal nothing, not even themselves
    const unit = input.subject.quantity.unitRef;
    for (const bad of ['', '1.', '.5', '1e2', '-1', '01', 'NaN']) {
      expect(sameAvailabilityQuantity({ amount: bad, unitRef: unit }, { amount: bad, unitRef: unit })).toBe(false);
      expect(
        Option.isNone(totalAvailabilityDemand([{ occurrenceRef: 'a', quantity: { amount: bad, unitRef: unit } }])),
      ).toBe(true);
    }
  }),
);

/* The Assortment evidence of a Cart, for each of the three purchasing paths. */
const base = makeCurrentnessInput(['3'], '2');
const { contextVerification } = base.subject.purchasingContext;
const { request: verified } = contextVerification;
const { tenantId } = base.subject.selection.productRef;

const profileRefOf = (resourceType: string) => ({
  moduleId: 'commerce.customer-context',
  resourceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  resourceType,
  tenantId,
});
const retail = Schema.decodeUnknownSync(PricingPurchaseContextVerificationRequestSchema.fields.subject)({
  authorizationSubject: { kind: 'RETAIL' },
  kind: 'PROFILE',
  profileRef: profileRefOf('commerce.customer-context.retail-customer-profile'),
});
const counterparty = Schema.decodeUnknownSync(PricingPurchaseContextVerificationRequestSchema.fields.subject)({
  authorizationSubject: {
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    kind: 'COUNTERPARTY',
  },
  kind: 'PROFILE',
  profileRef: profileRefOf('commerce.customer-context.counterparty-purchasing-profile'),
});

const questionFor = (purchaser: typeof verified.subject): AvailabilityAttestationRequest => ({
  scope,
  subject: {
    ...base.subject,
    purchasingContext: {
      contextVerification: { ...contextVerification, request: { ...verified, subject: purchaser } },
    },
  },
  useBoundary: { kind: 'CART_PREPARATION', requiredAt: base.useBoundary.requiredAt },
});
/** The holder the verified purchase-purpose context names, as these tests state it for each purchasing path. */
const holderFor = (question: AvailabilityAttestationRequest): AvailabilityCartAssortmentAnswer['subject'] => {
  const { request } = question.subject.purchasingContext.contextVerification;
  const { subject } = request;
  if (subject.kind === 'GUEST') {
    return { guestEvidenceRef: subject.guestEvidenceRef, kind: 'GUEST' };
  }
  return subject.profileRef.resourceType === 'commerce.customer-context.retail-customer-profile'
    ? { kind: 'RETAIL_PROFILE', profileRef: subject.profileRef.resourceId }
    : { counterpartyRef: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'COUNTERPARTY' };
};
const answerFor = (
  question: AvailabilityAttestationRequest,
  overrides: Partial<AvailabilityCartAssortmentAnswer> = {},
): AvailabilityCartAssortmentAnswer => {
  const named = holderFor(question);
  return {
    currentness: 'CURRENT',
    decidedAt: question.useBoundary.requiredAt,
    evidenceRef,
    outcome: 'ELIGIBLE',
    purpose: 'PURCHASE',
    selection: question.subject.selection,
    sourceRevisionRefs: ['commerce.assortment.rule-revision:revision-1'],
    subject: named,
    ...overrides,
  };
};
const attestWith = (question: AvailabilityAttestationRequest, answer: AvailabilityCartAssortmentAnswer) =>
  availabilityCartAssortmentOwnerService(evidenceRef, () => Effect.succeed(answer), holderFor(question)).attest(
    question,
  );

/** What one attestation says: the evidence it stands on, or why the owner does not hold the decision Current. */
const said = (attestation: AvailabilityOwnerAttestation) =>
  Match.value(attestation).pipe(
    Match.tag('CURRENT', ({ materialEvidence }) => materialEvidence),
    Match.tag('NOT_CURRENT', ({ reason }) => reason),
    Match.exhaustive,
  );

it.effect('attests a Current ELIGIBLE PURCHASE decision for a Guest, a Retail Customer and a Counterparty Buyer', () =>
  Effect.gen(function* threePaths() {
    for (const purchaser of [verified.subject, retail, counterparty]) {
      const question = questionFor(purchaser);
      const attestation = yield* attestWith(question, answerFor(question));
      expect(said(attestation)).toMatchObject({
        contractRef: 'commerce.assortment.decision-evidence',
        evidenceRef,
        owner: 'ASSORTMENT',
      });
    }
  }),
);

it.effect('keeps a known ineligibility apart from a decision it cannot rely on', () =>
  Effect.gen(function* ineligibleVersusUnverifiable() {
    const question = questionFor(retail);
    expect(said(yield* attestWith(question, answerFor(question, { outcome: 'INELIGIBLE' })))).toBe(
      'ASSORTMENT_INELIGIBLE',
    );
    const unverifiable = Schema.is(AvailabilityOwnerEvidenceUnverifiable);
    const reliance = (answer: AvailabilityCartAssortmentAnswer, asked = question) =>
      attestWith(asked, answer).pipe(Effect.flip, Effect.map(unverifiable));
    const guestQuestion = questionFor(verified.subject);
    const other = questionFor(counterparty);
    const otherSelection = {
      ...question.subject.selection,
      productRef: { ...question.subject.selection.productRef, resourceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    };
    const refusals = [
      // an undecided PURCHASE is not a refusal
      answerFor(question, { outcome: 'INDETERMINATE' }),
      // the owner no longer holds the decision Current
      answerFor(question, { currentness: 'STALE' }),
      // a decision made for another subject, Selection or evidence
      answerFor(other),
      answerFor(guestQuestion),
      answerFor(question, { selection: otherSelection }),
      answerFor(question, { subject: { counterpartyRef: 'another-counterparty', kind: 'COUNTERPARTY' } }),
      answerFor(question, { evidenceRef: 'another-evidence' }),
    ];
    for (const answer of refusals) {
      expect(yield* reliance(answer)).toBe(true);
    }
  }),
);

it.effect('relies on Assortment for the candidate uses only, never for display or an order commitment', () =>
  Effect.gen(function* otherUses() {
    const question = questionFor(retail);
    const owner = availabilityCartAssortmentOwnerService(
      evidenceRef,
      () => Effect.succeed(answerFor(question)),
      holderFor(question),
    );
    for (const kind of ['INFORMATIONAL', 'ORDER_COMMITMENT'] as const) {
      const failure = yield* owner
        .attest({ ...question, useBoundary: { ...question.useBoundary, kind } })
        .pipe(Effect.flip);
      expect(Schema.is(AvailabilityOwnerEvidenceUnverifiable)(failure)).toBe(true);
    }
    // The checkout submission of the same candidate (#2148) rests on the same Assortment PURCHASE evidence.
    const submission = yield* owner.attest({
      ...question,
      useBoundary: { ...question.useBoundary, kind: 'CHECKOUT_SUBMISSION' },
    });
    expect(said(submission)).toMatchObject({ evidenceRef, owner: 'ASSORTMENT' });
  }),
);

it.effect('treats an Assortment outage as an outage, not as eligibility or ineligibility', () =>
  Effect.gen(function* outage() {
    const question = questionFor(counterparty);
    const down = availabilityCartAssortmentOwnerService(
      evidenceRef,
      () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'ASSORTMENT' })),
      holderFor(question),
    );
    const failure = yield* down.attest(question).pipe(Effect.flip);
    expect(Schema.is(AvailabilityOwnerEvidenceUnavailable)(failure)).toBe(true);
  }),
);

it.effect(
  'relies on Assortment evidence for a live Cart preparation only with its reference, its verification and a verified holder',
  () =>
    Effect.gen(function* liveWiring() {
      const question = questionFor(retail);
      // a reference without the reader that verifies it, a reader without a reference and a context whose holder
      // Customer Context could not verify are never evidence
      const reader = () => Effect.succeed(answerFor(question));
      const holder = holderFor(question);
      for (const owner of [
        cartPreparationAssortmentOwner(evidenceRef, undefined, holder),
        cartPreparationAssortmentOwner(undefined, reader, holder),
        cartPreparationAssortmentOwner(evidenceRef, reader),
      ]) {
        const failure = yield* owner.attest(question).pipe(Effect.flip);
        expect(Schema.is(AvailabilityOwnerEvidenceUnverifiable)(failure)).toBe(true);
      }
      // with both, the owner verifies the reference it was given and nothing else
      const verifiedOwner = cartPreparationAssortmentOwner(evidenceRef, reader, holder);
      expect(said(yield* verifiedOwner.attest(question))).toMatchObject({ owner: 'ASSORTMENT' });
    }),
);

/**
 * The five rows of #1954: what the owner can cover now, what the Cart holds and what it asks for, as the summed demand
 * of one exact Selection, for each of the three purchasing paths. Stock does not depend on who buys; what does is the
 * PURCHASE evidence, which each path must hold Current before any row may be AVAILABLE. No row reserves stock or removes
 * a held quantity.
 */
const purchasers = () =>
  [
    ['Guest', verified.subject],
    ['Retail Customer', retail],
    ['Counterparty Buyer', counterparty],
  ] as const;

it.effect('decides the five acceptance rows of the summed demand for Guest, Retail and Counterparty', () =>
  Effect.gen(function* acceptanceTable() {
    for (const [, purchaser] of purchasers()) {
      // the purchaser's own PURCHASE evidence is Current for this exact Selection, or no row can be AVAILABLE at all
      const question = questionFor(purchaser);
      expect(said(yield* attestWith(question, answerFor(question)))).toMatchObject({ owner: 'ASSORTMENT' });
      // 5 coverable, 4 held, +1: the whole 5 fits
      const fits = yield* prepare(cartInput('5', '5'), ['4', '1']);
      expect(fits.currentDecision.outcome).toBe('AVAILABLE');
      expect(fits.currentDecision.quantity.amount).toBe('5');
      // 5 coverable, 4 held, +3: refused as 7, never as 3
      const over = yield* prepare(cartInput('5', '7'), ['4', '3']);
      expect(over.currentDecision.outcome).toBe('UNAVAILABLE');
      expect(over.currentDecision.quantity.amount).toBe('7');
      // 5 coverable, nothing held, +6: refused, and no partial quantity is offered
      const first = yield* prepare(cartInput('5', '6'), ['6']);
      expect(first.currentDecision.outcome).toBe('UNAVAILABLE');
      expect(first.currentDecision.quantity.amount).toBe('6');
      // stock cannot be verified, nothing held, +1: INDETERMINATE, never a fabricated out-of-stock
      const input = cartInput('5', '1');
      const unverifiable = yield* prepare(input, ['1'], {
        ...ownerOf(input),
        readCurrent: () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'INVENTORY' })),
      });
      expect(unverifiable.currentDecision.outcome).toBe('INDETERMINATE');
      expect(unverifiable.currentDecision.reasons).toEqual(['SOURCE_UNAVAILABLE']);
      // 2 coverable, 4 held, nothing added: the held 4 is kept and now known UNAVAILABLE
      const held = yield* prepare(cartInput('2', '4'), ['4']);
      expect(held.currentDecision.outcome).toBe('UNAVAILABLE');
      expect(held.currentDecision.quantity.amount).toBe('4');
      expect(held.currentDecision.reservationProof).toBe('NOT_PROVIDED');
    }
  }),
);
