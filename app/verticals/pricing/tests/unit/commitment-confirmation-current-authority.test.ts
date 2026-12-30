import { TrustedClock } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import type { CurrentPricingDecisionRequest } from '@app/pricing-contracts/current-pricing-decision';
import type {
  PricingCommitmentConfirmationBinding,
  PricingCommitmentConfirmationIssuanceOutcome,
} from '@app/pricing-contracts/domain/commitment-confirmation';
import type { PricingEvaluationAttempt } from '@app/pricing-contracts/domain/material-change';
import type { PricingQuotationIssuanceRequest } from '@app/pricing-contracts/domain/quotation';
import { ConfigProvider, DateTime, Effect, Layer, Match, Option, Predicate, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { ManageQuotationRejected, ManageQuotationUnavailable } from '../../src/actions/manage-quotation.action.ts';
import { pricingCommitmentOwnerProof } from '../../src/integrations/commitment-confirmation-owner-proof.ts';
import {
  acceptedCurrentAttempt,
  issueProductionCurrent,
  PricingCurrentIssuance,
} from '../../src/integrations/commitment-confirmation-current-authority.ts';
import type {
  PricingCommitmentBoundCurrentPurchase,
  PricingCommitmentCurrentResolver,
} from '../../src/integrations/commitment-confirmation-current-authority.ts';
import { PricingFinalizationAuthorityUnavailable } from '../../src/integrations/order-finalization-owner-gateways.ts';
import { completePricingCurrentBackedSource } from '../../src/services/current-backed-confirmation-source.service.ts';
import { PricingCurrentBackedConfirmationUnavailable } from '../../src/services/current-backed-confirmation-issuance.service.ts';

import {
  issue788IssuedAt,
  makeIssue788Attempt,
  makeIssue788Binding,
  makeIssue788CommercialTotal,
  makeIssue788MaterialEvidence,
} from './support/issue-788-confirmation.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const ownerProofConfiguration = ConfigProvider.fromUnknown({
  ONTOS_PRICING_CONFIRMATION_KEY_LINEAGE_REF: 'pricing-current-unit-lineage',
  ONTOS_PRICING_CONFIRMATION_KEY_REF: 'pricing-current-unit-key',
  ONTOS_PRICING_CONFIRMATION_KEY_VERSION: '1',
  ONTOS_PRICING_CONFIRMATION_SIGNING_SECRET: 'pricing-current-unit-signing-secret-0123456789abcdef',
});
const trusted = {
  legalEntityId: '44444444-4444-4444-8444-444444444444',
  principalId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
};
const issuanceInstant = DateTime.makeUnsafe(issue788IssuedAt).pipe(DateTime.add({ seconds: 1 }));

/**
 * What the whole evaluation records before calculation: its own identity and timing, but only the material it read
 * first. The completed source must bind everything else from the same attempt's final-fenced material evidence.
 */
const provisional = (attempt: PricingEvaluationAttempt): PricingEvaluationAttempt => {
  const first = attempt.snapshot.materialBindings.find(({ kind }) => kind === 'CURRENCY_SUPPORT');
  if (first === undefined) {
    throw new Error('The #788 attempt fixture must bind Currency support');
  }
  return { ...attempt, snapshot: { ...attempt.snapshot, materialBindings: [first] } };
};

const scenario = Effect.fn('test.currentAuthorityScenario')(function* currentAuthorityScenario(priceAmount?: string) {
  const commercialTotal = yield* makeIssue788CommercialTotal(priceAmount);
  const materialEvidence = makeIssue788MaterialEvidence(commercialTotal);
  const base = makeIssue788Binding(commercialTotal);
  const { subject } = commercialTotal.decision.purchasingContext;
  if (subject.kind !== 'PROFILE') {
    throw new Error('The commercial total fixture prices a retail profile');
  }
  const binding: PricingCommitmentConfirmationBinding = {
    ...base,
    decisionBundleVersion: 'order-acceptance-bundle.v2',
    purchase: {
      ...base.purchase,
      subject: {
        kind: 'AUTHENTICATED',
        purchaseContext: base.purchase.subject.purchaseContext,
        subjectEvidenceRef: 'subject-evidence:retail',
        subjectRef: subject.profileRef,
      },
    },
  };
  const acceptedAttempt = provisional(makeIssue788Attempt(commercialTotal, materialEvidence));
  const issuance: PricingQuotationIssuanceRequest = {
    binding: binding.purchase,
    currentResult: { commercialTotal, kind: 'CURRENT_PRICING_RESULT' },
    kind: 'ISSUE_PRICING_QUOTATION',
    materialEvidence,
  };
  const frozen = {
    decision: commercialTotal.decision,
    subject: commercialTotal.decision.purchasingContext.subject,
  } satisfies CurrentPricingDecisionRequest;
  return { acceptedAttempt, binding, commercialTotal, frozen, issuance, materialEvidence };
});
type Scenario = Effect.Success<ReturnType<typeof scenario>>;

interface Calls {
  readonly bindings: PricingCommitmentConfirmationBinding[];
  readonly resolutions: Parameters<PricingCommitmentCurrentResolver>[0][];
}

const issue = Effect.fn('test.issueCurrent')(function* issueCurrent(
  given: Scenario,
  overrides: {
    /** How far the application clock runs ahead of the database clock. */
    readonly applicationAheadMillis?: number;
    readonly authority?: 'absent' | 'unavailable';
    readonly bound?: readonly (PricingCommitmentBoundCurrentPurchase | 'unavailable')[];
    readonly proof?: 'unavailable';
    readonly resolve?: PricingCommitmentCurrentResolver;
  } = {},
) {
  yield* TestClock.setTime(DateTime.toEpochMillis(issuanceInstant) + (overrides.applicationAheadMillis ?? 0));
  const calls: Calls = { bindings: [], resolutions: [] };
  const proof = yield* pricingCommitmentOwnerProof;
  const answers: readonly (PricingCommitmentBoundCurrentPurchase | 'unavailable')[] = overrides.bound ?? [
    {
      candidate: { candidateHash: 'a'.repeat(64), pricing: given.frozen },
      provenance: 'commerce.order.prepared-pricing-binding.v2',
    },
  ];
  const resolve: PricingCommitmentCurrentResolver =
    overrides.resolve ?? (() => Effect.succeed({ acceptedAttempt: given.acceptedAttempt, issuance: given.issuance }));
  let resolver: Option.Option<Effect.Effect<PricingCommitmentCurrentResolver>> = Option.some(
    Effect.succeed((input) => {
      calls.resolutions.push(input);
      return resolve(input);
    }),
  );
  if (overrides.authority === 'absent') {
    resolver = Option.none();
  }
  const ports = PricingCurrentIssuance.of({
    issueProof: (unsigned) =>
      overrides.proof === 'unavailable'
        ? Effect.fail(
            new PricingCurrentBackedConfirmationUnavailable({ reason: 'ISSUER_UNAVAILABLE', retryable: true }),
          )
        : proof
            .issueProof(unsigned)
            .pipe(
              Effect.mapError(
                () =>
                  new PricingCurrentBackedConfirmationUnavailable({ reason: 'ISSUER_UNAVAILABLE', retryable: true }),
              ),
            ),
    resolver,
    trusted,
    verifyBinding: (binding) => {
      calls.bindings.push(binding);
      const answer = answers[Math.min(calls.bindings.length, answers.length) - 1];
      return answer === undefined || answer === 'unavailable'
        ? Effect.fail(new PricingFinalizationAuthorityUnavailable({ reason: 'unit owner refusal' }))
        : Effect.succeed(answer);
    },
  });
  const outcome: PricingCommitmentConfirmationIssuanceOutcome = yield* issueProductionCurrent({
    binding: given.binding,
  }).pipe(Effect.provideService(PricingCurrentIssuance, ports));
  return { calls, outcome, proof };
});

const withProof = Layer.mergeAll(NodeCrypto.layer, ConfigProvider.layer(ownerProofConfiguration));

it.layer(withProof)('Production Current-backed Pricing Confirmation (#902)', (suite) => {
  suite.effect('issues a signed Confirmation for the exact bound purchase from a fresh fenced evaluation', () =>
    Effect.gen(function* issuesCurrent() {
      const given = yield* scenario();
      const { calls, outcome, proof } = yield* issue(given);
      if (!Predicate.isTagged(outcome, 'ISSUED')) {
        throw new Error(`Expected ISSUED, got ${outcome._tag}`);
      }
      const { confirmation } = outcome;
      expect(confirmation.binding).toEqual(given.binding);
      expect(confirmation.terms).toEqual(given.commercialTotal);
      expect(confirmation.issuedAt).toBe(DateTime.formatIso(issuanceInstant));
      expect(
        DateTime.toEpochMillis(DateTime.makeUnsafe(confirmation.expiresAt)) -
          DateTime.toEpochMillis(DateTime.makeUnsafe(confirmation.issuedAt)),
      ).toBe(30_000);
      expect(confirmation.source.kind).toBe('CURRENT_BACKED');
      if (confirmation.source.kind !== 'CURRENT_BACKED') {
        return;
      }
      // The owner's own attempt identity, never a new one; every material result is bound exactly once.
      const { attempt } = confirmation.source.currentness;
      expect(attempt.attemptId).toBe(given.acceptedAttempt.attemptId);
      expect(attempt.snapshot.snapshotId).toBe(given.acceptedAttempt.snapshot.snapshotId);
      expect(confirmation.source.materialEvidence).toEqual(given.materialEvidence);
      const bindings = attempt.snapshot.materialBindings;
      const expected = makeIssue788Attempt(given.commercialTotal, given.materialEvidence).snapshot.materialBindings;
      expect(bindings).toHaveLength(expected.length);
      expect(new Set(bindings.map(({ bindingRef }) => bindingRef)).size).toBe(bindings.length);
      for (const { kind, sourceEvidence } of expected) {
        expect(bindings).toContainEqual(expect.objectContaining({ kind, sourceEvidence }));
      }
      expect(yield* proof.verifyProof(confirmation)).toBe(true);
      // Fresh evaluation at trusted issuance time for the exact bound candidate.
      expect(calls.resolutions).toHaveLength(1);
      expect(calls.resolutions[0]?.candidateRef).toBe(given.binding.purchase.candidateRef);
      expect(calls.resolutions[0]?.currentDecision.decision.operationTime).toBe(DateTime.formatIso(issuanceInstant));
      expect(calls.resolutions[0]?.trusted).toMatchObject(trusted);
      expect(calls.bindings).toContainEqual(given.binding);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('stays unverifiable when the production Current authority is not installed', () =>
    Effect.gen(function* notInstalled() {
      const { calls, outcome } = yield* issue(yield* scenario(), { authority: 'absent' });
      expect(
        Match.value(outcome).pipe(
          Match.tag('SOURCE_UNVERIFIABLE', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'CURRENT_CONFIRMATION_PRODUCTION_AUTHORITY_NOT_INSTALLED',
        retryable: true,
      });
      expect(calls.bindings).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('fails closed without evaluating when the permanent Order binding cannot be verified', () =>
    Effect.gen(function* bindingUnavailable() {
      const { calls, outcome } = yield* issue(yield* scenario(), { bound: ['unavailable'] });
      expect(
        Match.value(outcome).pipe(
          Match.tag('SOURCE_UNVERIFIABLE', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'PERMANENT_ORDER_BINDING_UNVERIFIABLE',
        retryable: true,
      });
      expect(calls.resolutions).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a legacy binding with no direct pricing source', () =>
    Effect.gen(function* legacyBinding() {
      const given = yield* scenario();
      const { calls, outcome } = yield* issue(given, {
        bound: [
          {
            candidate: { candidateHash: 'a'.repeat(64), pricing: given.frozen },
            provenance: 'commerce.order.prepared-pricing-binding.v1',
          },
        ],
      });
      expect(Predicate.isTagged(outcome, 'SOURCE_UNVERIFIABLE')).toBe(true);
      expect(calls.resolutions).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('prices and issues at the database instant however far the application clock runs ahead', () =>
    Effect.gen(function* applicationClockAhead() {
      const given = yield* scenario();
      const databaseInstant = DateTime.formatIso(issuanceInstant);
      for (const applicationAheadMillis of [20, 5000]) {
        const { calls, outcome } = yield* issue(given, { applicationAheadMillis }).pipe(
          Effect.provideService(TrustedClock, Effect.succeed(issuanceInstant)),
        );
        expect(calls.resolutions[0]?.currentDecision.decision.operationTime).toBe(databaseInstant);
        expect(outcome).toMatchObject({ confirmation: { issuedAt: databaseInstant } });
      }
    }),
  );

  suite.effect('refreshes only operation time for the prepared guest and respects owner refusal', () =>
    Effect.gen(function* guestCurrent() {
      const given = yield* scenario();
      const { purchase } = makeIssue788Binding(given.commercialTotal);
      const { guestEvidenceRef, guestSessionRef } = purchase.subject;
      const subject = { guestEvidenceRef, guestSessionRef, kind: 'GUEST' };
      const { decision } = given.frozen;
      const pricing = yield* Schema.decodeUnknownEffect(CurrentPricingDecisionRequestSchema)({
        decision: {
          ...decision,
          purchasingContext: { ...decision.purchasingContext, actor: subject, subject },
        },
        subject,
      });
      const { calls, outcome } = yield* issue(
        { ...given, binding: { ...given.binding, purchase } },
        {
          bound: [
            {
              candidate: { candidateHash: 'a'.repeat(64), pricing },
              provenance: 'commerce.order.prepared-pricing-binding.v2',
            },
          ],
          resolve: () =>
            Effect.fail(
              new ManageQuotationUnavailable({
                code: 'manage_quotation_current_authority_unavailable',
                reason: 'Customer Context subject authority is unavailable',
              }),
            ),
        },
      );
      expect(calls.resolutions).toHaveLength(1);
      expect(calls.resolutions[0]?.currentDecision).toEqual({
        decision: { ...pricing.decision, operationTime: DateTime.formatIso(issuanceInstant) },
        subject,
      });
      expect(Predicate.isTagged(outcome, 'SOURCE_UNVERIFIABLE')).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses to price a guest binding with the gateway principal’s retail profile', () =>
    Effect.gen(function* guestProfileSubstitution() {
      const given = yield* scenario();
      const { purchase } = makeIssue788Binding(given.commercialTotal);
      const { calls, outcome } = yield* issue({ ...given, binding: { ...given.binding, purchase } });
      expect(
        Match.value(outcome).pipe(
          Match.tag('BINDING_MISMATCH', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({ reason: 'PURCHASE_CHANGED', retryable: false });
      expect(calls.resolutions).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('never reprices a Quotation-backed prepared purchase as Current', () =>
    Effect.gen(function* quotedPurchase() {
      const given = yield* scenario();
      const { calls, outcome } = yield* issue(given, {
        bound: [
          {
            candidate: { candidateHash: 'a'.repeat(64), pricing: given.frozen },
            provenance: 'commerce.order.prepared-pricing-binding.v2',
            quotationRef: 'pricing:quotation:prepared',
          },
        ],
      });
      expect(
        Match.value(outcome).pipe(
          Match.tag('SOURCE_INVALID', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'The prepared Order purchase is Quotation-backed; quoted terms are never repriced as Current',
        retryable: false,
      });
      expect(calls.resolutions).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('maps unavailable, unresolved and ineligible owner evaluation to typed non-success', () =>
    Effect.gen(function* ownerRefusals() {
      const given = yield* scenario();
      const unavailable = yield* issue(given, {
        resolve: () =>
          Effect.fail(
            new ManageQuotationUnavailable({
              code: 'manage_quotation_current_authority_unavailable',
              reason: 'Customer Context subject authority is unavailable',
            }),
          ),
      });
      expect(
        Match.value(unavailable.outcome).pipe(
          Match.tag('SOURCE_UNVERIFIABLE', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'Customer Context subject authority is unavailable',
        retryable: true,
      });
      const unresolved = yield* issue(given, {
        resolve: () =>
          Effect.fail(
            new ManageQuotationRejected({
              code: 'manage_quotation_not_price_resolved',
              reason: 'Fresh Current Pricing did not resolve a quotable candidate: NO_APPLICABLE_PRICE',
            }),
          ),
      });
      expect(
        Match.value(unresolved.outcome).pipe(
          Match.tag('SOURCE_INVALID', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'Fresh Current Pricing did not resolve a quotable candidate: NO_APPLICABLE_PRICE',
        retryable: false,
      });
      const ineligible = yield* issue(given, {
        resolve: () =>
          Effect.fail(
            new ManageQuotationRejected({
              code: 'manage_quotation_scope_mismatch',
              reason: 'Customer Context rejected the exact quotation subject authority',
            }),
          ),
      });
      expect(
        Match.value(ineligible.outcome).pipe(
          Match.tag('SOURCE_INVALID', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'Customer Context rejected the exact quotation subject authority',
        retryable: false,
      });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a fresh result for another purchase or price than the bound one', () =>
    Effect.gen(function* changedPurchase() {
      const given = yield* scenario();
      const [line, ...rest] = given.issuance.binding.lines;
      if (line === undefined) {
        throw new Error('The #788 fixture has one line');
      }
      const otherQuantity = yield* issue(given, {
        resolve: () =>
          Effect.succeed({
            acceptedAttempt: given.acceptedAttempt,
            issuance: {
              ...given.issuance,
              binding: {
                ...given.issuance.binding,
                lines: [{ ...line, quantity: { ...line.quantity, amount: `${line.quantity.amount}0` } }, ...rest],
              },
            },
          }),
      });
      expect(
        Match.value(otherQuantity.outcome).pipe(
          Match.tag('BINDING_MISMATCH', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({ reason: 'PURCHASE_CHANGED', retryable: false });
      // A different price is another evaluation's result: its evidence cannot complete this attempt's snapshot.
      const repriced = yield* scenario('950');
      const otherPrice = yield* issue(given, {
        resolve: () =>
          Effect.succeed({
            acceptedAttempt: given.acceptedAttempt,
            issuance: { ...given.issuance, currentResult: repriced.issuance.currentResult },
          }),
      });
      expect(
        Match.value(otherPrice.outcome).pipe(
          Match.tag('SOURCE_UNVERIFIABLE', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'The accepted Current attempt does not retain one complete coherent material snapshot',
        retryable: true,
      });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses evidence from another attempt revision instead of repairing the snapshot', () =>
    Effect.gen(function* foreignEvidence() {
      const given = yield* scenario();
      const later = DateTime.formatIso(DateTime.makeUnsafe(issue788IssuedAt).pipe(DateTime.add({ milliseconds: 1 })));
      const { outcome } = yield* issue(given, {
        resolve: () =>
          Effect.succeed({
            acceptedAttempt: given.acceptedAttempt,
            issuance: {
              ...given.issuance,
              materialEvidence: makeIssue788MaterialEvidence(given.commercialTotal, later),
            },
          }),
      });
      expect(
        Match.value(outcome).pipe(
          Match.tag('SOURCE_UNVERIFIABLE', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'The accepted Current attempt does not retain one complete coherent material snapshot',
        retryable: true,
      });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('rechecks the Order binding at mint time and fails closed on change or unavailability', () =>
    Effect.gen(function* finalBinding() {
      const given = yield* scenario();
      const first: PricingCommitmentBoundCurrentPurchase = {
        candidate: { candidateHash: 'a'.repeat(64), pricing: given.frozen },
        provenance: 'commerce.order.prepared-pricing-binding.v2',
      };
      const changed = yield* issue(given, {
        bound: [
          first,
          {
            candidate: { candidateHash: 'a'.repeat(64), pricing: given.frozen },
            provenance: 'commerce.order.prepared-pricing-binding.v2',
            quotationRef: 'pricing:quotation:later',
          },
        ],
      });
      expect(
        Match.value(changed.outcome).pipe(
          Match.tag('BINDING_MISMATCH', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({ reason: 'PURCHASE_CHANGED', retryable: false });
      const replaced = yield* issue(given, {
        bound: [first, { ...first, candidate: { ...first.candidate, candidateHash: 'b'.repeat(64) } }],
      });
      expect(Predicate.isTagged(replaced.outcome, 'BINDING_MISMATCH')).toBe(true);
      const lost = yield* issue(given, { bound: [first, 'unavailable'] });
      expect(
        Match.value(lost.outcome).pipe(
          Match.tag('SOURCE_UNVERIFIABLE', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'PERMANENT_ORDER_BINDING_UNVERIFIABLE',
        retryable: true,
      });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('issues nothing when the owner proof issuer is unavailable', () =>
    Effect.gen(function* proofUnavailable() {
      const { outcome } = yield* issue(yield* scenario(), { proof: 'unavailable' });
      expect(
        Match.value(outcome).pipe(
          Match.tag('SOURCE_UNVERIFIABLE', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({ reason: 'ISSUER_UNAVAILABLE', retryable: true });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('issues nothing once a known material boundary has passed before issuance', () =>
    Effect.gen(function* boundaryPassed() {
      const given = yield* scenario();
      const evidence = given.materialEvidence;
      const [line] = evidence.sourceEvidence.lines;
      const usedPrice = line?.pricePath.usedPrice;
      if (line === undefined || usedPrice === undefined || !Predicate.isTagged(usedPrice, 'VERIFIED_PRESENT')) {
        throw new Error('The #788 fixture prices one verified line');
      }
      // The issuance instant is one second after validation; this price stopped applying in between.
      const boundary = DateTime.formatIso(
        DateTime.makeUnsafe(issue788IssuedAt).pipe(DateTime.add({ milliseconds: 500 })),
      );
      const bounded = {
        ...usedPrice,
        completeness: {
          ...usedPrice.completeness,
          completenessEvidence: { ...usedPrice.completeness.completenessEvidence, nextApplicabilityBoundary: boundary },
          temporal: { ...usedPrice.completeness.temporal, nextMaterialBoundary: boundary },
        },
      };
      const materialEvidence = {
        ...evidence,
        sourceEvidence: {
          ...evidence.sourceEvidence,
          lines: [{ ...line, pricePath: { ...line.pricePath, usedPrice: bounded } }],
        },
      };
      const { outcome } = yield* issue(given, {
        resolve: () =>
          Effect.succeed({
            acceptedAttempt: given.acceptedAttempt,
            issuance: { ...given.issuance, materialEvidence },
          }),
      });
      expect(
        Match.value(outcome).pipe(
          Match.tag('SOURCE_UNVERIFIABLE', ({ reason, retryable }) => ({ reason, retryable })),
          Match.orElse(({ _tag }) => _tag),
        ),
      ).toEqual({
        reason: 'Current material evidence crossed a known boundary before issuance',
        retryable: true,
      });
    }).pipe(withStandInDatabaseClock),
  );
});

describe('Current-backed source completion', () => {
  it.effect('refuses an attempt that declares another calculation contract than its result', () =>
    Effect.gen(function* otherCalculation() {
      const given = yield* scenario();
      const acceptedAttempt = {
        ...given.acceptedAttempt,
        snapshot: {
          ...given.acceptedAttempt.snapshot,
          calculationVersions: {
            ...given.acceptedAttempt.snapshot.calculationVersions,
            arithmeticProfileVersions: ['pricing-arithmetic:v1'],
          },
        },
      };
      expect(
        Option.isNone(
          completePricingCurrentBackedSource({
            acceptedAttempt,
            commercialTotal: given.commercialTotal,
            materialEvidence: given.materialEvidence,
          }),
        ),
      ).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('selects only the single observed attempt that carries the published result', () =>
    Effect.gen(function* selectsAttempt() {
      const given = yield* scenario();
      const ready: Parameters<typeof acceptedCurrentAttempt>[1][number] = {
        attempt: {
          attempt: given.acceptedAttempt,
          kind: 'READY_FOR_FINAL_PUBLICATION',
          publicationRequest: {
            commercialTotal: given.commercialTotal,
            kind: 'PRICE_RESOLVED',
            materialEvidence: given.materialEvidence,
          },
        },
      };
      const stale: Parameters<typeof acceptedCurrentAttempt>[1][number] = {
        ...ready,
        attempt: { attempt: given.acceptedAttempt, kind: 'INDETERMINATE_OR_UNVERIFIABLE', reason: 'unit' },
      };
      expect(acceptedCurrentAttempt(given.issuance, [stale, ready])).toEqual(Option.some(given.acceptedAttempt));
      expect(Option.isNone(acceptedCurrentAttempt(given.issuance, [ready, ready]))).toBe(true);
      expect(Option.isNone(acceptedCurrentAttempt(given.issuance, [stale]))).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
});
