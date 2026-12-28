import { PURCHASE_PURPOSE_CONTEXT_REVISION } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { VerifyPurchasePurposeContextResponseSchema } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { VerifyPurchasePurposeContextResponse } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { PricingCommercialTotalSafeProjectionSchema } from '@app/pricing-contracts/domain/commercial-total';
import { PricingVoucherChoicesSchema } from '@app/pricing-contracts/pricing-decision';
import { PricingQuotationIssuedSchema, PricingQuotationValiditySchema } from '@app/pricing-contracts/domain/quotation';
import type { PricingQuotationIssued } from '@app/pricing-contracts/domain/quotation';
import {
  PRICING_PURCHASE_TERMS_REF_PATTERN,
  PurchasePurposePricingRequestSchema,
  PurchasePurposePricingResponseSchema,
  PurchasePurposePricingVerificationRequestSchema,
  PurchasePurposePricingVerificationResponseSchema,
  purchasePurposeDecisionContextRef,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type {
  PurchasePurposePricingRequest,
  PurchasePurposePricingResponse,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { PurchasePurposeContextVerifierUnavailable } from '../../src/integrations/purchase-purpose-context-verifier.ts';
import {
  issuePurchasePurposePricing,
  promotionStatementOf,
  verifyPurchasePurposePricing,
} from '../../src/services/purchase-purpose-pricing.service.ts';
import type {
  PurchasePurposeEvaluation,
  PurchasePurposePricingPorts,
  PurchasePurposePromotionView,
} from '../../src/services/purchase-purpose-pricing.service.ts';
import {
  issue788IssuedAt,
  makeIssue788CommercialTotal,
  makeIssue788MaterialEvidence,
  makeIssue788PurchaseBinding,
} from './support/issue-788-confirmation.fixture.ts';
import {
  unitPriceCalculationAttempt,
  unitPriceFixtureEffectiveAt,
  unitPriceFixtureTenantId,
} from './support/unit-price-calculation.fixture.ts';

const candidateDigest = 'a'.repeat(64);
const guestSessionRef = 'ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const guestEvidenceRef = 'ccc:guest-evidence:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const otherGuestSessionRef = 'ccc:guest-session:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const marketUuid = '77777777-7777-4777-8777-777777777777';
const storefrontId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const workloadPrincipalId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const otherUuid = '99999999-9999-4999-8999-999999999999';
const contextRef = `ccc:purchase:${'x'.repeat(60)}`;
const validFrom = '2026-09-28T11:59:00.000Z';
const validTo = '2026-09-28T12:04:00.000Z';
const verifiedAt = '2026-09-28T12:00:00.500Z';
const validatedAt = '2026-09-28T12:00:01.000Z';
const voucherA = '12345678-1234-4234-8234-123456789012';
const voucherB = '22345678-1234-4234-8234-123456789012';

type VerifyOutcome = Effect.Effect<VerifyPurchasePurposeContextResponse, PurchasePurposeContextVerifierUnavailable>;

const customerPrincipalId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const profileResourceId = '12121212-1212-4212-8212-121212121212';

interface RequestOptions {
  /** A different digest of the candidate the context is bound to. */
  readonly digest?: string;
  readonly operationTime?: string;
  /** A signed-in retail customer instead of the Guest. */
  readonly profile?: { readonly resourceId?: string };
  readonly quantity?: string;
  readonly voucherChoices?: unknown;
}

const requestFixture = (options: RequestOptions = {}) =>
  Effect.gen(function* guestRequest() {
    const attempt = yield* unitPriceCalculationAttempt({ groupPath: true });
    const { path } = attempt.exactPrice;
    if (!('usedPrice' in path)) {
      return yield* Effect.die('The fixture requires a resolved exact Price');
    }
    const commercialScope = { ...path.usedPrice.request.exactKey.commercialScope, marketId: marketUuid };
    const digest = options.digest ?? candidateDigest;
    const guest = { guestEvidenceRef, guestSessionRef, kind: 'GUEST' };
    const profileId = options.profile?.resourceId ?? profileResourceId;
    const profile = {
      authorizationSubject: { kind: 'RETAIL' },
      kind: 'PROFILE',
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: profileId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId: unitPriceFixtureTenantId,
      },
    };
    const subject = options.profile === undefined ? guest : profile;
    const line =
      options.quantity === undefined
        ? attempt.line
        : {
            ...attempt.line,
            catalog: {
              ...attempt.line.catalog,
              quantity: { ...attempt.line.catalog.quantity, resulting: options.quantity },
            },
          };
    const decision = {
      commercialScope,
      currencyCode: 'CZK',
      lines: [line],
      monetaryBoundary: 'PRE_TAX',
      operationTime: options.operationTime ?? unitPriceFixtureEffectiveAt,
      purchasingContext: {
        accessDecision: { decisionRef: 'access-decision:898', decisionRevision: '1' },
        actor:
          options.profile === undefined
            ? { guestEvidenceRef, guestSessionRef, kind: 'GUEST' }
            : { kind: 'PRINCIPAL', principalId: customerPrincipalId },
        commercialSettingsDecision: { decisionRef: 'commercial-settings:898', decisionRevision: '1' },
        contextRef: purchasePurposeDecisionContextRef(digest),
        contextRevision: PURCHASE_PURPOSE_CONTEXT_REVISION,
        currencyResolution: {
          currencyCode: 'CZK',
          resolutionRef: 'currency-resolution:898',
          resolutionRevision: '1',
        },
        subject,
      },
      tenantId: unitPriceFixtureTenantId,
    };
    return yield* Schema.decodeUnknownEffect(PurchasePurposePricingRequestSchema, { onExcessProperty: 'error' })({
      candidateDigest: digest,
      contextRef,
      decision:
        options.voucherChoices === undefined ? decision : { ...decision, voucherChoices: options.voucherChoices },
      operation: 'PREPARE',
      purpose: 'PURCHASE',
      scope: {
        channelId: commercialScope.channelId,
        holder:
          options.profile === undefined
            ? { continuity: { guestEvidenceRef, guestSessionRef }, kind: 'GUEST' }
            : {
                kind: 'PRINCIPAL',
                principalId: customerPrincipalId,
                purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: profileId },
              },
        marketId: marketUuid,
        sellingLegalEntityId: commercialScope.sellingLegalEntityId,
        storefrontId,
        tenantId: unitPriceFixtureTenantId,
      },
      subject,
    });
  });

const verifiedFor = (
  input: PurchasePurposePricingRequest,
  overrides: {
    readonly guestSession?: string;
    readonly operation?: string;
    /** The Profile the owner verified: its Principal and Profile resource. */
    readonly profile?: { readonly principalId?: string; readonly subjectResourceId?: string };
  } = {},
) =>
  Schema.decodeUnknownEffect(VerifyPurchasePurposeContextResponseSchema)({
    _tag: 'PURCHASE_CONTEXT_VERIFIED',
    evidence: {
      candidateDigest: input.candidateDigest,
      contextRef,
      contextRevision: PURCHASE_PURPOSE_CONTEXT_REVISION,
      currentness: { evaluatedAt: verifiedAt, validFrom, validTo },
      operation: overrides.operation ?? input.operation,
      purpose: input.purpose,
      scope: input.scope,
      subjectAuthority:
        input.subject.kind === 'GUEST'
          ? { guestSessionRef: overrides.guestSession ?? guestSessionRef, kind: 'GUEST', revision: 1 }
          : {
              kind: 'PROFILE',
              permission: 'retail.purchase',
              principalId: overrides.profile?.principalId ?? customerPrincipalId,
              subjectResourceId: overrides.profile?.subjectResourceId ?? profileResourceId,
            },
    },
  }).pipe(Effect.orDie);

const refusalFor = (value: typeof VerifyPurchasePurposeContextResponseSchema.Encoded) =>
  Schema.decodeUnknownEffect(VerifyPurchasePurposeContextResponseSchema)(value).pipe(Effect.orDie);

interface TrustedOverride {
  readonly legalEntityId?: string;
  readonly principalId?: string;
  readonly storefrontApiActor?: boolean;
  /** `null` states a trusted scope that names no Storefront. */
  readonly storefrontId?: string | null;
  readonly storefrontWorkload?: boolean;
  readonly tenantId?: string;
}

const projectionFor = (input: PurchasePurposePricingRequest, amount: string) =>
  Schema.decodeUnknownEffect(PricingCommercialTotalSafeProjectionSchema)({
    candidateRef: 'private-candidate:898',
    currencyCode: 'CZK',
    lines: input.decision.lines.map(({ occurrenceId }) => ({
      occurrenceId,
      publishedLineValue: { amount, currencyCode: 'CZK' },
    })),
    monetaryBoundary: 'PRE_TAX',
    pricingNetCommercialTotal: {
      amount: String(Math.round(Number(amount) * input.decision.lines.length * 100) / 100),
      currencyCode: 'CZK',
    },
  });

const promotionNotAsked: PurchasePurposePromotionView = { kind: 'NOT_ASKED' };

const resolvedFor = (input: PurchasePurposePricingRequest, amount: string, promotion?: PurchasePurposePromotionView) =>
  projectionFor(input, amount).pipe(
    Effect.map((projection): PurchasePurposeEvaluation => ({
      contributions: projection.lines.map(({ occurrenceId, publishedLineValue }) => ({
        amount: publishedLineValue,
        contributionFamily: 'BASE_PRICE',
        occurrenceId,
      })),
      kind: 'RESOLVED',
      projection,
      promotion: promotion ?? promotionNotAsked,
      validatedAt,
    })),
  );

const makePorts = (
  input: PurchasePurposePricingRequest,
  options: {
    /** The customers whose own session admitted this candidate and context; every signed-in customer by default. */
    readonly admitted?: (key: {
      readonly candidateDigest: string;
      readonly contextRef: string;
      readonly principalId: string;
    }) => boolean;
    readonly evaluation?: PurchasePurposeEvaluation;
    /** The Quotations Pricing stores for the verified subject at the operation time; none by default. */
    readonly quotations?: readonly PricingQuotationIssued[];
    readonly trustedScope?: TrustedOverride;
    readonly verify: VerifyOutcome;
  },
) => {
  const calls = { evaluate: 0, verify: 0 };
  const admissionCalls = { asked: 0 };
  const ports: PurchasePurposePricingPorts = {
    evaluate: () => {
      calls.evaluate += 1;
      return options.evaluation === undefined
        ? Effect.die('The evaluation must not be reached')
        : Effect.succeed(options.evaluation);
    },
    findValidQuotations: () => Effect.succeed(options.quotations ?? []),
    isAdmitted: (key) => {
      admissionCalls.asked += 1;
      return Effect.succeed(options.admitted?.(key) ?? true);
    },
    trusted: {
      legalEntityId: options.trustedScope?.legalEntityId ?? input.decision.commercialScope.sellingLegalEntityId,
      principalId: options.trustedScope?.principalId ?? workloadPrincipalId,
      storefrontApiActor: options.trustedScope?.storefrontApiActor ?? true,
      storefrontId:
        options.trustedScope?.storefrontId === null ? undefined : (options.trustedScope?.storefrontId ?? storefrontId),
      storefrontWorkload: options.trustedScope?.storefrontWorkload ?? true,
      tenantId: options.trustedScope?.tenantId ?? unitPriceFixtureTenantId,
    },
    verifyContext: () => {
      calls.verify += 1;
      return options.verify;
    },
  };
  return { admissionCalls, calls, ports };
};

/** Issues with TAX's GROSS evidence stated on the request and records what the evaluation was told to carry on. */
const grossEvidenceFor = (digest: string) => ({
  candidateDigest: digest,
  evidenceRef: `tax:gross-basis:${'d'.repeat(64)}`,
  lines: [{ amount: '24.19', netAmount: '20', occurrenceId: 'o1', taxAmount: '4.19' }],
  validUntil: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
});

const issueWithGrossBasis = (
  input: PurchasePurposePricingRequest,
  evaluation: PurchasePurposeEvaluation,
  grossBasis: NonNullable<PurchasePurposePricingRequest['grossBasis']> | null,
) => {
  const made = makePorts(input, { evaluation, verify: verifiedFor(input) });
  let seen: PurchasePurposePricingRequest['grossBasis'] | null = null;
  const ports: PurchasePurposePricingPorts = {
    ...made.ports,
    evaluate: (evaluated) => {
      seen = evaluated.purchasePurpose.grossBasis ?? null;
      return made.ports.evaluate(evaluated);
    },
  };
  const request = grossBasis === null ? input : { ...input, grossBasis };
  return issuePurchasePurposePricing(request, ports).pipe(
    Effect.map((answer) => ({ answer, calls: made.calls, grossBasis: seen })),
  );
};

const pricedOrDie = (answer: PurchasePurposePricingResponse) =>
  answer.status === 'PRICED' ? Effect.succeed(answer) : Effect.die(`Expected a priced answer, got ${answer.status}`);

const verificationOf = (input: PurchasePurposePricingRequest, termsRef: string) =>
  Schema.decodeUnknownEffect(PurchasePurposePricingVerificationRequestSchema)({
    candidateDigest: input.candidateDigest,
    contextRef: input.contextRef,
    decision: input.decision,
    operation: input.operation,
    purpose: input.purpose,
    scope: input.scope,
    subject: input.subject,
    termsRef,
  });

const issuedAtAmount =
  (input: PurchasePurposePricingRequest, verify: ReturnType<typeof verifiedFor>) => (amount: string) =>
    resolvedFor(input, amount).pipe(
      Effect.flatMap((evaluation) =>
        issuePurchasePurposePricing(input, makePorts(input, { evaluation, verify }).ports),
      ),
      Effect.flatMap(pricedOrDie),
    );

const choicesOf = (value: typeof PricingVoucherChoicesSchema.Encoded) =>
  Schema.decodeUnknownEffect(PricingVoucherChoicesSchema)(value);

describe('Purchase-purpose Pricing (#898)', () => {
  it.effect('prices the exact candidate once for the verified Guest and issues terms bound to it', () =>
    Effect.gen(function* priced() {
      const input = yield* requestFixture();
      const evaluation = yield* resolvedFor(input, '19.99');
      const { calls, ports } = makePorts(input, { evaluation, verify: verifiedFor(input) });
      const answer = yield* pricedOrDie(yield* issuePurchasePurposePricing(input, ports));
      expect(answer.evidenceRef).toMatch(PRICING_PURCHASE_TERMS_REF_PATTERN);
      expect(answer.terms.termsRef).toBe(answer.evidenceRef);
      expect(answer.candidateDigest).toBe(candidateDigest);
      expect(answer.subject).toStrictEqual({ guestSessionRef, kind: 'GUEST' });
      expect(answer.terms.promotion).toStrictEqual({ kind: 'PROMOTION_NOT_ASKED' });
      expect(answer.terms.authority).toStrictEqual({ kind: 'ORDINARY_CURRENT' });
      expect(answer.validUntil).toBe(validTo);
      expect(answer).not.toHaveProperty('termsChange');
      expect(calls).toStrictEqual({ evaluate: 1, verify: 1 });
      expect(Schema.is(PurchasePurposePricingResponseSchema)(answer)).toBe(true);
    }),
  );

  it.effect('states the same terms reference for the same published amounts, and another for other amounts', () =>
    Effect.gen(function* stable() {
      const input = yield* requestFixture();
      const verify = verifiedFor(input);
      const issue = issuedAtAmount(input, verify);
      const first = yield* issue('19.99');
      const again = yield* issue('19.99');
      const changed = yield* issue('20.01');
      expect(again.evidenceRef).toBe(first.evidenceRef);
      expect(changed.evidenceRef).not.toBe(first.evidenceRef);
    }),
  );

  it.effect('never prices when the owner refuses, cannot answer or answers for another candidate', () =>
    Effect.gen(function* refusals() {
      const input = yield* requestFixture();
      const cases: readonly (readonly [VerifyOutcome, object])[] = [
        [
          refusalFor({ _tag: 'PURCHASE_CONTEXT_MISMATCH', reason: 'CANDIDATE_MISMATCH' }),
          { reason: 'CONTEXT_MISMATCH', status: 'REJECTED' },
        ],
        [
          refusalFor({ _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'GUEST_CONTINUITY_NOT_CURRENT' }),
          { reason: 'CONTEXT_NOT_AUTHORIZED', status: 'REJECTED' },
        ],
        [
          refusalFor({ _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryable: true }),
          { reason: 'CONTEXT_OWNER_UNAVAILABLE', retryable: true, status: 'UNAVAILABLE' },
        ],
        [
          Effect.fail(new PurchasePurposeContextVerifierUnavailable({ reason: 'OWNER_UNAVAILABLE' })),
          { reason: 'CONTEXT_OWNER_UNAVAILABLE', retryable: true, status: 'UNAVAILABLE' },
        ],
        [verifiedFor(input, { operation: 'READ' }), { reason: 'CONTEXT_UNVERIFIABLE', status: 'UNAVAILABLE' }],
      ];
      for (const [verify, expected] of cases) {
        const { calls, ports } = makePorts(input, { verify });
        expect(yield* issuePurchasePurposePricing(input, ports)).toMatchObject(expected);
        expect(calls.evaluate).toBe(0);
      }
    }),
  );

  it.effect('refuses a verified context held by another actor than the one receiving the request', () =>
    Effect.gen(function* otherActor() {
      const input = yield* requestFixture();
      const { calls, ports } = makePorts(input, { verify: verifiedFor(input, { guestSession: otherGuestSessionRef }) });
      expect(yield* issuePurchasePurposePricing(input, ports)).toMatchObject({
        reason: 'ACTOR_MISMATCH',
        status: 'REJECTED',
      });
      expect(calls.evaluate).toBe(0);
    }),
  );

  it.effect('refuses a request outside the trusted Tenant, Legal Entity or Storefront before asking any owner', () =>
    Effect.gen(function* outside() {
      const input = yield* requestFixture();
      const overrides: readonly TrustedOverride[] = [
        { tenantId: otherUuid },
        { legalEntityId: otherUuid },
        { storefrontId: otherUuid },
        { storefrontId: null },
      ];
      for (const trustedScope of overrides) {
        const { calls, ports } = makePorts(input, { trustedScope, verify: verifiedFor(input) });
        expect(yield* issuePurchasePurposePricing(input, ports)).toMatchObject({
          reason: 'REQUEST_OUTSIDE_TRUSTED_SCOPE',
          status: 'REJECTED',
        });
        expect(calls).toStrictEqual({ evaluate: 0, verify: 0 });
      }
    }),
  );

  it.effect('refuses an operation time outside the verified validity', () =>
    Effect.gen(function* late() {
      const input = yield* requestFixture({ operationTime: '2026-09-28T12:10:00.000Z' });
      const { calls, ports } = makePorts(input, { verify: verifiedFor(input) });
      expect(yield* issuePurchasePurposePricing(input, ports)).toMatchObject({
        reason: 'CONTEXT_NOT_CURRENT_AT_OPERATION_TIME',
        status: 'REJECTED',
      });
      expect(calls.evaluate).toBe(0);
    }),
  );

  it.effect('states a known non-price class, never a zero', () =>
    Effect.gen(function* notPriced() {
      const input = yield* requestFixture();
      const verify = verifiedFor(input);
      const indeterminate = yield* issuePurchasePurposePricing(
        input,
        makePorts(input, { evaluation: { kind: 'NOT_RESOLVED', outcome: 'PRICING_INDETERMINATE' }, verify }).ports,
      );
      expect(indeterminate).toStrictEqual({
        candidateDigest,
        outcome: 'PRICING_INDETERMINATE',
        retryable: true,
        status: 'NOT_PRICED',
      });
      const rejected = yield* issuePurchasePurposePricing(
        input,
        makePorts(input, {
          evaluation: {
            kind: 'NOT_RESOLVED',
            outcome: 'PRICING_INDETERMINATE',
            promotionRejection: { reasonCode: 'INACTIVE_PROMOTION', retryable: false },
          },
          verify,
        }).ports,
      );
      expect(rejected).toMatchObject({
        retryable: false,
        status: 'NOT_PRICED',
        voucherRejection: { reasonCode: 'INACTIVE_PROMOTION' },
      });
    }),
  );

  it.effect('states a missing monetary basis as its own class, not as an indeterminate price or an outage', () =>
    Effect.gen(function* basisMissing() {
      const input = yield* requestFixture();
      const missing = yield* issuePurchasePurposePricing(
        input,
        makePorts(input, {
          evaluation: {
            kind: 'NOT_RESOLVED',
            outcome: 'PRICING_INDETERMINATE',
            promotionRejection: { reasonCode: 'BASIS_MISSING', retryable: false },
          },
          verify: verifiedFor(input),
        }).ports,
      );
      expect(missing).toStrictEqual({
        candidateDigest,
        outcome: 'PROMOTION_BASIS_MISSING',
        retryable: false,
        status: 'NOT_PRICED',
      });
      expect(missing).not.toHaveProperty('voucherRejection');
    }),
  );

  it.effect('asks for reconfirmation in both directions and not when the terms are the same', () =>
    Effect.gen(function* reconfirmation() {
      const input = yield* requestFixture();
      const verify = verifiedFor(input);
      const issue = (amount: string, previousTerms?: PurchasePurposePricingRequest['previousTerms']) =>
        resolvedFor(input, amount).pipe(
          Effect.flatMap((evaluation) =>
            issuePurchasePurposePricing(
              previousTerms === undefined ? input : { ...input, previousTerms },
              makePorts(input, { evaluation, verify }).ports,
            ),
          ),
          Effect.flatMap(pricedOrDie),
        );
      const changes: unknown[] = [];
      for (const previousAmount of ['19.99', '10.5', '30']) {
        const previous = yield* issue(previousAmount);
        const answer = yield* issue('19.99', { result: previous.terms.result, termsRef: previous.terms.termsRef });
        changes.push(answer.termsChange);
      }
      expect(changes).toMatchObject([
        { kind: 'PRICING_TERMS_UNCHANGED', reconfirmationRequired: false },
        { direction: 'INCREASED', kind: 'PRICING_RECONFIRMATION_REQUIRED', reconfirmationRequired: true },
        { direction: 'DECREASED', kind: 'PRICING_RECONFIRMATION_REQUIRED', reconfirmationRequired: true },
      ]);
    }),
  );

  it.effect('replays the context with its owner when the final fence asks, with the candidate it was issued for', () =>
    Effect.gen(function* replay() {
      const input = yield* requestFixture();
      const resolved = yield* resolvedFor(input, '19.99');
      const { calls, ports } = makePorts(input, { verify: verifiedFor(input) });
      const replayed: unknown[] = [];
      yield* issuePurchasePurposePricing(input, {
        ...ports,
        evaluate: ({ purchasePurpose }) =>
          purchasePurpose.replay.replay('2026-09-28T12:00:02.000Z').pipe(
            Effect.map((evidence) => {
              replayed.push(Option.getOrNull(evidence));
              return resolved;
            }),
          ),
      });
      expect(calls.verify).toBe(2);
      expect(replayed).toMatchObject([
        {
          currentness: { evaluatedAt: '2026-09-28T12:00:02.000Z', observedAt: verifiedAt },
          ownerRef: purchasePurposeDecisionContextRef(candidateDigest),
          subjectAuthority: { guestSessionAuthorityRef: guestSessionRef, kind: 'GUEST' },
        },
      ]);
    }),
  );

  it.effect('states no replay evidence when the owner no longer verifies the context', () =>
    Effect.gen(function* gone() {
      const input = yield* requestFixture();
      const resolved = yield* resolvedFor(input, '19.99');
      const verified = yield* verifiedFor(input);
      const revoked = yield* refusalFor({
        _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED',
        reason: 'GUEST_CONTINUITY_NOT_CURRENT',
      });
      const answers = [verified, revoked];
      const replayed: boolean[] = [];
      let asked = 0;
      yield* issuePurchasePurposePricing(input, {
        ...makePorts(input, { verify: verifiedFor(input) }).ports,
        evaluate: ({ purchasePurpose }) =>
          purchasePurpose.replay.replay('2026-09-28T12:00:02.000Z').pipe(
            Effect.map((evidence) => {
              replayed.push(Option.isNone(evidence));
              return resolved;
            }),
          ),
        verifyContext: () => {
          const answer = answers[asked] ?? revoked;
          asked += 1;
          return Effect.succeed(answer);
        },
      });
      expect(replayed).toStrictEqual([true]);
    }),
  );

  it.effect('carries a Guest Voucher choice to Promotion for the Storefront workload only', () =>
    Effect.gen(function* admission() {
      const input = yield* requestFixture({ voucherChoices: { cartVoucherId: voucherA, product: [] } });
      const resolved = yield* resolvedFor(input, '19.99');
      const observed: boolean[] = [];
      yield* issuePurchasePurposePricing(input, {
        ...makePorts(input, { verify: verifiedFor(input) }).ports,
        evaluate: ({ purchasePurpose }) => {
          observed.push(purchasePurpose.admitVoucherChoices);
          return Effect.succeed(resolved);
        },
      });
      expect(observed).toStrictEqual([true]);
    }),
  );

  it.effect('states a valid Voucher that lost on priority apart from an invalid, a zero and an applied one', () =>
    Effect.gen(function* lostOnPriority() {
      const choices = yield* choicesOf({ cartVoucherId: voucherA, product: [] });
      const lost = {
        appliedVoucherIds: [],
        kind: 'ASKED' as const,
        notApplicable: [
          { layer: 'CART' as const, reason: 'LOST_ON_PRIORITY' as const, voucherRef: { resourceId: voucherA } },
        ],
        outcome: 'APPLIED' as const,
      };
      expect(promotionStatementOf(lost, choices)).toStrictEqual({
        kind: 'APPLICATION_SET',
        voucherOutcomes: [{ outcome: 'LOST_ON_PRIORITY', slot: 'CART', voucherId: voucherA }],
      });
      // A non-benefit that names another Voucher, or none, is not this held choice's: nothing is guessed for it.
      const unattributed = { layer: 'CART' as const, reason: 'LOST_ON_PRIORITY' as const };
      for (const entry of [{ ...unattributed, voucherRef: { resourceId: voucherB } }, unattributed]) {
        const other = { ...lost, notApplicable: [entry] };
        expect(promotionStatementOf(other, choices)).toBeUndefined();
      }
    }),
  );

  it.effect('reads what Promotion stated about each held choice and states nothing it did not', () =>
    Effect.gen(function* statements() {
      const occurrenceId = 'occurrence-1';
      expect(
        promotionStatementOf({ appliedVoucherIds: [], kind: 'ASKED', notApplicable: [], outcome: 'PROVEN_NONE' }),
      ).toStrictEqual({ kind: 'NO_APPLICABLE_OFFER' });
      const choices = yield* choicesOf({ cartVoucherId: voucherA, product: [{ occurrenceId, voucherId: voucherB }] });
      expect(
        promotionStatementOf(
          { appliedVoucherIds: [voucherA], kind: 'ASKED', notApplicable: [], outcome: 'APPLIED' },
          choices,
        ),
      ).toBeUndefined();
      expect(
        promotionStatementOf(
          {
            appliedVoucherIds: [voucherA],
            kind: 'ASKED',
            notApplicable: [{ layer: 'PRODUCT', occurrenceId, reason: 'ZERO_BENEFIT' }],
            outcome: 'APPLIED',
          },
          choices,
        ),
      ).toStrictEqual({
        kind: 'APPLICATION_SET',
        voucherOutcomes: [
          { occurrenceId, outcome: 'ZERO_BENEFIT', slot: 'PRODUCT', voucherId: voucherB },
          { outcome: 'APPLIED', slot: 'CART', voucherId: voucherA },
        ],
      });
      expect(
        promotionStatementOf(
          {
            appliedVoucherIds: [],
            kind: 'ASKED',
            notApplicable: [{ layer: 'PRODUCT', occurrenceId, reason: 'NO_POSITIVE_ELIGIBLE_BASIS' }],
            outcome: 'PROVEN_NONE',
          },
          yield* choicesOf({ product: [{ occurrenceId, voucherId: voucherB }] }),
        ),
      ).toStrictEqual({
        kind: 'APPLICATION_SET',
        voucherOutcomes: [
          { occurrenceId, outcome: 'NO_POSITIVE_ELIGIBLE_BASIS', slot: 'PRODUCT', voucherId: voucherB },
        ],
      });
      expect(promotionStatementOf({ kind: 'NOT_ASKED' })).toStrictEqual({ kind: 'PROMOTION_NOT_ASKED' });
    }),
  );
});

const termsRefFor = (options: RequestOptions, verify?: (input: PurchasePurposePricingRequest) => VerifyOutcome) =>
  Effect.gen(function* issue() {
    const input = yield* requestFixture(options);
    const evaluation = yield* resolvedFor(input, '19.99');
    const { ports } = makePorts(input, {
      evaluation,
      trustedScope: { principalId: workloadPrincipalId },
      verify: verify === undefined ? verifiedFor(input) : verify(input),
    });
    return (yield* pricedOrDie(yield* issuePurchasePurposePricing(input, ports))).evidenceRef;
  });

describe('Purchase-purpose Pricing binds what the owner verified (#898)', () => {
  it.effect('binds the first hop of a Profile to the Storefront workload and to the Profile the owner verified', () =>
    Effect.gen(function* profiles() {
      const input = yield* requestFixture({ profile: {} });
      const evaluation = yield* resolvedFor(input, '19.99');
      const issue = (trustedScope: TrustedOverride, verify: VerifyOutcome) => {
        const made = makePorts(input, { evaluation, trustedScope, verify });
        return issuePurchasePurposePricing(input, made.ports).pipe(
          Effect.map((answer) => ({ answer, calls: made.calls })),
        );
      };
      // The workload's own Principal is not the holder: the verified context names the holder, who is stated as issued to.
      const workload = yield* issue({ principalId: workloadPrincipalId }, verifiedFor(input));
      expect(workload.answer).toMatchObject({
        status: 'PRICED',
        subject: { kind: 'PROFILE', principalId: customerPrincipalId, subjectResourceId: profileResourceId },
      });
      // Another customer's context is a verified Profile other than the one the request names.
      expect(
        (yield* issue(
          { principalId: workloadPrincipalId },
          verifiedFor(input, {
            profile: { principalId: otherUuid, subjectResourceId: '34343434-3434-4434-8434-343434343434' },
          }),
        )).answer,
      ).toMatchObject({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
      // A customer's own session, even the holder's, is refused before the context is read or anything is priced.
      for (const trustedScope of [
        { principalId: customerPrincipalId, storefrontWorkload: false },
        { principalId: customerPrincipalId, storefrontApiActor: false },
      ]) {
        const session = yield* issue(trustedScope, verifiedFor(input));
        expect(session.answer).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
        expect(session.calls).toStrictEqual({ evaluate: 0, verify: 0 });
      }
    }),
  );

  it.effect("carries TAX's GROSS basis to the evaluation only for the candidate it names (PO decision H4)", () =>
    Effect.gen(function* grossBasis() {
      const input = yield* requestFixture();
      const evaluation = yield* resolvedFor(input, '19.99');
      const carried = yield* issueWithGrossBasis(input, evaluation, grossEvidenceFor(input.candidateDigest));
      expect(carried.answer).toMatchObject({ status: 'PRICED' });
      expect(carried.grossBasis).toMatchObject({ candidateDigest: input.candidateDigest });
      // Evidence of another candidate is a mismatch: nothing is priced and no owner is asked.
      const foreign = yield* issueWithGrossBasis(input, evaluation, grossEvidenceFor('f'.repeat(64)));
      expect(foreign.answer).toMatchObject({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
      expect(foreign.calls).toStrictEqual({ evaluate: 0, verify: 0 });
      // A candidate that holds none carries none.
      expect((yield* issueWithGrossBasis(input, evaluation, null)).grossBasis).toBeNull();
    }),
  );

  it.effect('compares the verified subject with the request in verification too, whoever asks', () =>
    Effect.gen(function* verifier() {
      const guest = yield* requestFixture();
      const evaluation = yield* resolvedFor(guest, '19.99');
      const issued = yield* pricedOrDie(
        yield* issuePurchasePurposePricing(guest, makePorts(guest, { evaluation, verify: verifiedFor(guest) }).ports),
      );
      const verification = yield* verificationOf(guest, issued.evidenceRef);
      const { calls, ports } = makePorts(guest, {
        evaluation,
        trustedScope: { principalId: otherUuid },
        verify: verifiedFor(guest, { guestSession: otherGuestSessionRef }),
      });
      expect(yield* verifyPurchasePurposePricing(verification, ports)).toMatchObject({
        reason: 'CONTEXT_MISMATCH',
        status: 'REJECTED',
      });
      expect(calls.evaluate).toBe(0);
    }),
  );

  it.effect(
    'binds the terms reference to the priced content, the verified subject and the priced quantities, not to the change asked',
    () =>
      Effect.gen(function* bound() {
        const base = yield* termsRefFor({});
        expect(yield* termsRefFor({})).toBe(base);
        // The digest also names the change and the operation asked: the same priced content keeps one reference (#2000).
        expect(yield* termsRefFor({ digest: 'b'.repeat(64) })).toBe(base);
        expect(yield* termsRefFor({ quantity: '2' })).not.toBe(base);
        const profile = yield* termsRefFor({ profile: {} });
        expect(profile).not.toBe(base);
        expect(
          yield* termsRefFor({ profile: { resourceId: '56565656-5656-4656-8656-565656565656' } }, (input) =>
            verifiedFor(input, { profile: { subjectResourceId: '56565656-5656-4656-8656-565656565656' } }),
          ),
        ).not.toBe(profile);
      }),
  );

  it.effect(
    'carries a Voucher choice only when the receiver is the Storefront workload, for a Guest or an admitted signed-in holder',
    () =>
      Effect.gen(function* admission() {
        const choices = { cartVoucherId: voucherA, product: [] };
        const observe = (options: RequestOptions, storefrontWorkload: boolean) =>
          Effect.gen(function* run() {
            const input = yield* requestFixture({ ...options, voucherChoices: choices });
            const observed: boolean[] = [];
            const resolved = yield* resolvedFor(input, '19.99');
            const answer = yield* issuePurchasePurposePricing(input, {
              ...makePorts(input, {
                trustedScope: { principalId: customerPrincipalId, storefrontWorkload },
                verify: verifiedFor(input),
              }).ports,
              evaluate: ({ purchasePurpose }) => {
                observed.push(purchasePurpose.admitVoucherChoices);
                return Effect.succeed(resolved);
              },
            });
            return { answer, observed };
          });
        expect((yield* observe({}, true)).observed).toStrictEqual([true]);
        // A customer session cannot speak for a Guest, so no choice is carried and nothing is priced.
        const asCustomer = yield* observe({}, false);
        expect(asCustomer.observed).toStrictEqual([]);
        expect(asCustomer.answer).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
        // A signed-in customer's choice is not carried for a customer session, whoever receives the request.
        const profileSession = yield* observe({ profile: {} }, false);
        expect(profileSession.observed).toStrictEqual([]);
        expect(profileSession.answer).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
        // The Storefront workload carries an admitted signed-in holder's choice (admission is asked before this point).
        expect((yield* observe({ profile: {} }, true)).observed).toStrictEqual([true]);
      }),
  );

  it.effect('states no price when a held Voucher choice is neither applied nor explained by the owner', () =>
    Effect.gen(function* unexplained() {
      const input = yield* requestFixture({ voucherChoices: { cartVoucherId: voucherA, product: [] } });
      const verify = verifiedFor(input);
      const asked = (applied: readonly string[]) =>
        resolvedFor(input, '19.99', {
          appliedVoucherIds: applied,
          kind: 'ASKED',
          notApplicable: [],
          outcome: 'APPLIED',
        });
      const unexplainedAnswer = yield* issuePurchasePurposePricing(
        input,
        makePorts(input, { evaluation: yield* asked([voucherB]), verify }).ports,
      );
      expect(unexplainedAnswer).toStrictEqual({
        candidateDigest,
        reason: 'PROMOTION_UNVERIFIABLE',
        retryable: true,
        status: 'UNAVAILABLE',
      });
      expect(Schema.is(PurchasePurposePricingResponseSchema)(unexplainedAnswer)).toBe(true);
      const issued = yield* pricedOrDie(
        yield* issuePurchasePurposePricing(
          input,
          makePorts(input, { evaluation: yield* asked([voucherA]), verify }).ports,
        ),
      );
      expect(issued.terms.promotion).toStrictEqual({
        kind: 'APPLICATION_SET',
        voucherOutcomes: [{ outcome: 'APPLIED', slot: 'CART', voucherId: voucherA }],
      });
      // The same holds when the terms are verified.
      const verification = yield* verificationOf(input, issued.evidenceRef);
      expect(
        yield* verifyPurchasePurposePricing(
          verification,
          makePorts(input, { evaluation: yield* asked([voucherB]), verify }).ports,
        ),
      ).toMatchObject({ reason: 'PROMOTION_UNVERIFIABLE', status: 'UNAVAILABLE' });
    }),
  );
});

describe('Purchase-purpose Pricing prices a signed-in customer only for the customer own admission (E29 Q2)', () => {
  it.effect(
    'asks for the admission of the verified holder, the candidate and the context, and prices when it exists',
    () =>
      Effect.gen(function* admitted() {
        const input = yield* requestFixture({ profile: {} });
        const evaluation = yield* resolvedFor(input, '19.99');
        const asked: { candidateDigest: string; contextRef: string; principalId: string }[] = [];
        const made = makePorts(input, {
          admitted: (key) => {
            asked.push(key);
            return true;
          },
          evaluation,
          trustedScope: { principalId: workloadPrincipalId },
          verify: verifiedFor(input),
        });
        expect(yield* issuePurchasePurposePricing(input, made.ports)).toMatchObject({ status: 'PRICED' });
        // The Principal is the verified holder's, never the workload's own and never one the request names.
        expect(asked).toStrictEqual([
          { candidateDigest: input.candidateDigest, contextRef, principalId: customerPrincipalId },
        ]);
      }),
  );

  it.effect('refuses a customer without an admission before anything is priced', () =>
    Effect.gen(function* missing() {
      const input = yield* requestFixture({ profile: {} });
      const evaluation = yield* resolvedFor(input, '19.99');
      const made = makePorts(input, {
        admitted: () => false,
        evaluation,
        trustedScope: { principalId: workloadPrincipalId },
        verify: verifiedFor(input),
      });
      expect(yield* issuePurchasePurposePricing(input, made.ports)).toMatchObject({
        reason: 'ACTOR_MISMATCH',
        status: 'REJECTED',
      });
      expect(made.calls.evaluate).toBe(0);
    }),
  );

  it.effect('refuses the context of another customer than the one who was admitted', () =>
    Effect.gen(function* other() {
      const input = yield* requestFixture({ profile: {} });
      const evaluation = yield* resolvedFor(input, '19.99');
      // Customer A was admitted; the context the request carries is customer B's.
      const made = makePorts(input, {
        admitted: ({ principalId }) => principalId === otherUuid,
        evaluation,
        trustedScope: { principalId: workloadPrincipalId },
        verify: verifiedFor(input),
      });
      expect(yield* issuePurchasePurposePricing(input, made.ports)).toMatchObject({
        reason: 'ACTOR_MISMATCH',
        status: 'REJECTED',
      });
      expect(made.calls.evaluate).toBe(0);
    }),
  );

  it.effect('states an unavailable owner, not a mismatch, when the admission cannot be read', () =>
    Effect.gen(function* unreadable() {
      const input = yield* requestFixture({ profile: {} });
      const made = makePorts(input, { trustedScope: { principalId: workloadPrincipalId }, verify: verifiedFor(input) });
      const failing: PurchasePurposePricingPorts = {
        ...made.ports,
        isAdmitted: () =>
          Effect.fail(
            new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'The admission cannot be read' }),
          ),
      };
      expect(yield* issuePurchasePurposePricing(input, failing)).toMatchObject({
        reason: 'CONTEXT_OWNER_UNAVAILABLE',
        status: 'UNAVAILABLE',
      });
      expect(made.calls.evaluate).toBe(0);
    }),
  );

  it.effect(
    'carries the Voucher choice of an admitted signed-in holder to Promotion, the choices exactly as held',
    () =>
      Effect.gen(function* carried() {
        const input = yield* requestFixture({ profile: {}, voucherChoices: { cartVoucherId: voucherA, product: [] } });
        const resolved = yield* resolvedFor(input, '19.99');
        const observed: boolean[] = [];
        const made = makePorts(input, {
          trustedScope: { principalId: workloadPrincipalId },
          verify: verifiedFor(input),
        });
        const answer = yield* issuePurchasePurposePricing(input, {
          ...made.ports,
          evaluate: ({ decision, purchasePurpose }) => {
            observed.push(purchasePurpose.admitVoucherChoices);
            expect(decision.voucherChoices).toStrictEqual({ cartVoucherId: voucherA, product: [] });
            return Effect.succeed(resolved);
          },
        });
        expect(answer.status).toBe('PRICED');
        expect(observed).toStrictEqual([true]);
        expect(made.admissionCalls.asked).toBe(1);
      }),
  );

  it.effect('asks nobody about a held choice of a holder whose own first hop did not admit the candidate', () =>
    Effect.gen(function* notAdmitted() {
      const input = yield* requestFixture({ profile: {}, voucherChoices: { cartVoucherId: voucherA, product: [] } });
      const made = makePorts(input, {
        admitted: () => false,
        trustedScope: { principalId: workloadPrincipalId },
        verify: verifiedFor(input),
      });
      expect(yield* issuePurchasePurposePricing(input, made.ports)).toMatchObject({
        reason: 'ACTOR_MISMATCH',
        status: 'REJECTED',
      });
      expect(made.calls.evaluate).toBe(0);
    }),
  );

  it.effect('carries no choice of a signed-in holder when the receiving actor is not the Storefront workload', () =>
    Effect.gen(function* notWorkload() {
      const input = yield* requestFixture({ profile: {}, voucherChoices: { cartVoucherId: voucherA, product: [] } });
      const made = makePorts(input, {
        trustedScope: { principalId: workloadPrincipalId, storefrontApiActor: true, storefrontWorkload: false },
        verify: verifiedFor(input),
      });
      expect(yield* issuePurchasePurposePricing(input, made.ports)).toMatchObject({
        reason: 'ACTOR_MISMATCH',
        status: 'REJECTED',
      });
      expect(made.calls.evaluate).toBe(0);
    }),
  );

  it.effect('asks the admission in verification too when the candidate holds a choice, and only then', () =>
    Effect.gen(function* verification() {
      const held = yield* requestFixture({ profile: {}, voucherChoices: { cartVoucherId: voucherA, product: [] } });
      const evaluation = yield* resolvedFor(held, '19.99');
      const issued = yield* pricedOrDie(
        yield* issuePurchasePurposePricing(
          held,
          makePorts(held, { evaluation, trustedScope: { principalId: workloadPrincipalId }, verify: verifiedFor(held) })
            .ports,
        ),
      );
      const heldVerification = yield* verificationOf(held, issued.evidenceRef);
      const admittedMade = makePorts(held, {
        evaluation,
        trustedScope: { principalId: otherUuid, storefrontId: null },
        verify: verifiedFor(held),
      });
      expect(yield* verifyPurchasePurposePricing(heldVerification, admittedMade.ports)).toMatchObject({
        status: 'CURRENT',
      });
      expect(admittedMade.admissionCalls.asked).toBe(1);
      const deniedMade = makePorts(held, {
        admitted: () => false,
        evaluation,
        trustedScope: { principalId: otherUuid, storefrontId: null },
        verify: verifiedFor(held),
      });
      expect(yield* verifyPurchasePurposePricing(heldVerification, deniedMade.ports)).toMatchObject({
        reason: 'ACTOR_MISMATCH',
        status: 'REJECTED',
      });
      expect(deniedMade.calls.evaluate).toBe(0);
      // A choice-free signed-in verification stays as it was: no admission is asked.
      const free = yield* requestFixture({ profile: {} });
      const freeEvaluation = yield* resolvedFor(free, '19.99');
      const freeIssued = yield* pricedOrDie(
        yield* issuePurchasePurposePricing(
          free,
          makePorts(free, {
            evaluation: freeEvaluation,
            trustedScope: { principalId: workloadPrincipalId },
            verify: verifiedFor(free),
          }).ports,
        ),
      );
      const freeMade = makePorts(free, {
        admitted: () => false,
        evaluation: freeEvaluation,
        trustedScope: { principalId: otherUuid, storefrontId: null },
        verify: verifiedFor(free),
      });
      expect(
        yield* verifyPurchasePurposePricing(yield* verificationOf(free, freeIssued.evidenceRef), freeMade.ports),
      ).toMatchObject({ status: 'CURRENT' });
      expect(freeMade.admissionCalls.asked).toBe(0);
    }),
  );

  it.effect('does not ask for an admission for a Guest, whose path is unchanged', () =>
    Effect.gen(function* guest() {
      const input = yield* requestFixture();
      const evaluation = yield* resolvedFor(input, '19.99');
      const made = makePorts(input, { admitted: () => false, evaluation, verify: verifiedFor(input) });
      expect(yield* issuePurchasePurposePricing(input, made.ports)).toMatchObject({ status: 'PRICED' });
      expect(made.admissionCalls.asked).toBe(0);
    }),
  );
});

describe('Purchase-purpose Pricing verification (#898)', () => {
  it.effect('states CURRENT for the exact issued terms and names the verified subject for the Cart to compare', () =>
    Effect.gen(function* current() {
      const input = yield* requestFixture();
      const verify = verifiedFor(input);
      const evaluation = yield* resolvedFor(input, '19.99');
      const issued = yield* pricedOrDie(
        yield* issuePurchasePurposePricing(input, makePorts(input, { evaluation, verify }).ports),
      );
      const verification = yield* verificationOf(input, issued.evidenceRef);
      // A verifying workload is not the holder: its own actor and Storefront are not compared, the subject is stated.
      const { ports } = makePorts(input, {
        evaluation,
        trustedScope: { principalId: otherUuid, storefrontId: null },
        verify,
      });
      const answer = yield* verifyPurchasePurposePricing(verification, ports);
      expect(answer).toMatchObject({ status: 'CURRENT', subject: { guestSessionRef, kind: 'GUEST' } });
      expect(Schema.is(PurchasePurposePricingVerificationResponseSchema)(answer)).toBe(true);
    }),
  );

  it.effect(
    'states its own comparison with the previous terms it is asked about, in both directions (#898, #1955)',
    () =>
      Effect.gen(function* comparison() {
        const input = yield* requestFixture();
        const verify = verifiedFor(input);
        const issueAt = (amount: string) =>
          resolvedFor(input, amount).pipe(
            Effect.flatMap((evaluation) =>
              issuePurchasePurposePricing(input, makePorts(input, { evaluation, verify }).ports),
            ),
            Effect.flatMap(pricedOrDie),
          );
        const now = yield* issueAt('19.99');
        const verification = yield* verificationOf(input, now.evidenceRef);
        const verifyAgainst = Effect.fn('comparison.verifyAgainst')(function* verifyWith(previousAmount?: string) {
          const previous = previousAmount === undefined ? undefined : yield* issueAt(previousAmount);
          const asked =
            previous === undefined
              ? verification
              : {
                  ...verification,
                  previousTerms: { result: previous.terms.result, termsRef: previous.terms.termsRef },
                };
          const answer = yield* verifyPurchasePurposePricing(
            asked,
            makePorts(input, { evaluation: yield* resolvedFor(input, '19.99'), verify }).ports,
          );
          expect(Schema.is(PurchasePurposePricingVerificationResponseSchema)(answer)).toBe(true);
          return answer;
        });
        const stated = yield* verifyAgainst();
        expect(stated).toMatchObject({ status: 'CURRENT' });
        expect(stated).not.toHaveProperty('termsChange');
        expect(stated).not.toHaveProperty('materialChange');
        const unchanged = yield* verifyAgainst('19.99');
        expect(unchanged).toMatchObject({
          status: 'CURRENT',
          termsChange: { kind: 'PRICING_TERMS_UNCHANGED', reconfirmationRequired: false },
        });
        // The same terms are not classified: a classification needs two distinct snapshots.
        expect(unchanged).not.toHaveProperty('materialChange');
        const up = yield* verifyAgainst('10.5');
        expect(up).toMatchObject({
          materialChange: { _tag: 'NON_MATERIAL' },
          status: 'CURRENT',
          termsChange: {
            direction: 'INCREASED',
            kind: 'PRICING_RECONFIRMATION_REQUIRED',
            reconfirmationRequired: true,
          },
        });
        const down = yield* verifyAgainst('30');
        expect(down).toMatchObject({
          status: 'CURRENT',
          termsChange: {
            direction: 'DECREASED',
            kind: 'PRICING_RECONFIRMATION_REQUIRED',
            reconfirmationRequired: true,
          },
        });
      }),
  );

  it.effect('states STALE when the terms changed, and the known class when the candidate cannot be priced', () =>
    Effect.gen(function* stale() {
      const input = yield* requestFixture();
      const verify = verifiedFor(input);
      const issued = yield* pricedOrDie(
        yield* issuePurchasePurposePricing(
          input,
          makePorts(input, { evaluation: yield* resolvedFor(input, '19.99'), verify }).ports,
        ),
      );
      const verification = yield* verificationOf(input, issued.evidenceRef);
      const changed = yield* verifyPurchasePurposePricing(
        verification,
        makePorts(input, { evaluation: yield* resolvedFor(input, '25'), verify }).ports,
      );
      expect(changed).toMatchObject({
        currentTermsRef: expect.stringMatching(PRICING_PURCHASE_TERMS_REF_PATTERN),
        status: 'STALE',
      });
      const gone = yield* verifyPurchasePurposePricing(
        verification,
        makePorts(input, { evaluation: { kind: 'NOT_RESOLVED', outcome: 'NO_APPLICABLE_PRICE' }, verify }).ports,
      );
      expect(gone).toMatchObject({ outcome: 'NO_APPLICABLE_PRICE', status: 'NOT_PRICED' });
    }),
  );
});

const issueWith = (
  input: PurchasePurposePricingRequest,
  amount: string,
  quotations: readonly PricingQuotationIssued[],
  previousTerms?: PurchasePurposePricingRequest['previousTerms'],
) =>
  resolvedFor(input, amount).pipe(
    Effect.flatMap((evaluation) =>
      issuePurchasePurposePricing(
        previousTerms === undefined ? input : { ...input, previousTerms },
        makePorts(input, { evaluation, quotations, verify: verifiedFor(input) }).ports,
      ),
    ),
    Effect.flatMap(pricedOrDie),
  );

describe('Purchase-purpose Pricing respects a valid Quotation it stores itself (#898, #2000)', () => {
  const decodeValidity = Schema.decodeSync(PricingQuotationValiditySchema);
  const decodeQuotation = Schema.decodeSync(PricingQuotationIssuedSchema);

  /** A request whose one line is the line a Quotation of the Issue 788 total was issued for, and that Quotation. */
  const quotedCandidate = (
    options: {
      readonly from?: string;
      readonly quantity?: string;
      readonly subject?: 'GUEST' | 'OTHER_GUEST';
      readonly until?: string;
      readonly voucher?: boolean;
    } = {},
  ) =>
    Effect.gen(function* quoted() {
      const total = yield* makeIssue788CommercialTotal('100');
      const base = yield* requestFixture(
        options.voucher === true ? { voucherChoices: { cartVoucherId: voucherA, product: [] } } : {},
      );
      const input: PurchasePurposePricingRequest = {
        ...base,
        decision: {
          ...base.decision,
          lines:
            options.quantity === undefined
              ? total.decision.lines
              : total.decision.lines.map((line) => ({
                  ...line,
                  catalog: {
                    ...line.catalog,
                    quantity: { ...line.catalog.quantity, resulting: options.quantity ?? '' },
                  },
                })),
        },
      };
      const binding = {
        ...makeIssue788PurchaseBinding(total),
        subject: {
          guestEvidenceRef,
          guestSessionRef: options.subject === 'OTHER_GUEST' ? otherGuestSessionRef : guestSessionRef,
          kind: 'GUEST' as const,
          purchaseContext: {
            contextRef: total.decision.purchasingContext.contextRef,
            contextRevision: total.decision.purchasingContext.contextRevision,
          },
        },
      };
      const decoded = decodeQuotation({
        binding,
        issuedAt: issue788IssuedAt,
        kind: 'PRICING_QUOTATION',
        materialEvidence: makeIssue788MaterialEvidence(total, issue788IssuedAt),
        quotationRef: 'pricing:quotation:2000',
        quotedResult: total,
        validity: decodeValidity({
          policyEvidence: {
            maximumValidityDurationMilliseconds: 3_600_000,
            policyRef: 'commerce.pricing.quotation-validity.launch-v1',
            policyVersion: '1',
          },
          validFrom: options.from ?? '2026-09-28T11:50:00.000Z',
          validUntil: options.until ?? '2026-09-28T12:30:00.000Z',
        }),
      });
      // The shared total fixture prices in a Market named by a slug; the candidate's Market is a UUID. The stored Quotation
      // of a real purchase binds the candidate's own scope, so the fixture's binding states it (not re-decoded).
      const quotation: PricingQuotationIssued = {
        ...decoded,
        binding: { ...decoded.binding, commercialScope: base.decision.commercialScope },
      };
      return { input, quotation, quotedAmount: total.publishedLines[0]?.publishedLineValue.amount ?? '' };
    });

  it.effect('keeps the quoted price while the price list moves, and states the retained guarantee itself', () =>
    Effect.gen(function* guaranteed() {
      const { input, quotation, quotedAmount } = yield* quotedCandidate();
      // The customer accepted the ordinary terms at the quoted amount; the price list now says more.
      const accepted = yield* issueWith(input, quotedAmount, []);
      const moved = '150';
      const answer = yield* issueWith(input, moved, [quotation], {
        result: accepted.terms.result,
        termsRef: accepted.terms.termsRef,
      });
      expect(answer.terms.authority).toMatchObject({ kind: 'VALID_QUOTATION', quotationRef: 'pricing:quotation:2000' });
      expect(answer.terms.result.lines[0]?.publishedLineValue.amount).toBe(quotedAmount);
      expect(answer.termsChange).toMatchObject({
        authoritativeQuotationRef: 'pricing:quotation:2000',
        kind: 'GUARANTEED_TERMS_RETAINED',
        reconfirmationRequired: false,
      });
      // Without the Quotation the moved price asks for the customer's confirmation again.
      const without = yield* issueWith(input, moved, [], {
        result: accepted.terms.result,
        termsRef: accepted.terms.termsRef,
      });
      expect(without.terms.authority).toStrictEqual({ kind: 'ORDINARY_CURRENT' });
      expect(without.termsChange).toMatchObject({
        kind: 'PRICING_RECONFIRMATION_REQUIRED',
        reconfirmationRequired: true,
      });
      // The verification of the very terms issued states them CURRENT, the quoted ones included.
      const verification = yield* verificationOf(input, answer.evidenceRef);
      const current = yield* verifyPurchasePurposePricing(
        { ...verification, previousTerms: { result: accepted.terms.result, termsRef: accepted.terms.termsRef } },
        makePorts(input, {
          evaluation: yield* resolvedFor(input, moved),
          quotations: [quotation],
          verify: verifiedFor(input),
        }).ports,
      );
      // Pricing classifies the change itself, so the Cart can compare the accepted terms with the guaranteed ones.
      expect(current).toMatchObject({
        materialChange: { _tag: 'NON_MATERIAL' },
        status: 'CURRENT',
        terms: { authority: { kind: 'VALID_QUOTATION' } },
        termsChange: { kind: 'GUARANTEED_TERMS_RETAINED' },
      });
    }),
  );

  it.effect('guarantees nothing a Quotation does not exactly cover: time, subject, quantity or a held Voucher', () =>
    Effect.gen(function* notCovered() {
      const moved = '150';
      const outcomes = [
        // Expired at the operation time (the half-open interval excludes its end).
        yield* quotedCandidate({ until: '2026-09-28T12:00:00.000Z' }),
        // Not yet valid.
        yield* quotedCandidate({ from: '2026-09-28T12:00:00.500Z' }),
        // Issued to another Guest.
        yield* quotedCandidate({ subject: 'OTHER_GUEST' }),
      ];
      for (const { input, quotation } of outcomes) {
        const answer = yield* issueWith(input, moved, [quotation]);
        expect(answer.terms.authority).toStrictEqual({ kind: 'ORDINARY_CURRENT' });
      }
      // Another resulting quantity than the one quoted.
      const quantity = yield* quotedCandidate();
      const other = yield* quotedCandidate({ quantity: '7' });
      expect((yield* issueWith(other.input, moved, [quantity.quotation])).terms.authority).toStrictEqual({
        kind: 'ORDINARY_CURRENT',
      });
      // A candidate that holds a Voucher choice is judged by its ordinary evaluation.
      const withVoucher = yield* quotedCandidate({ voucher: true });
      const voucherAnswer = yield* issueWith(withVoucher.input, moved, [withVoucher.quotation]);
      expect(voucherAnswer.terms.authority).toStrictEqual({ kind: 'ORDINARY_CURRENT' });
    }),
  );

  it.effect('states its own store unavailable instead of guessing a price', () =>
    Effect.gen(function* storeDown() {
      const { input } = yield* quotedCandidate();
      const { ports } = makePorts(input, { evaluation: yield* resolvedFor(input, '150'), verify: verifiedFor(input) });
      const answer = yield* issuePurchasePurposePricing(input, {
        ...ports,
        findValidQuotations: () =>
          Effect.fail(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'down' })),
      });
      expect(answer).toMatchObject({ reason: 'CONTEXT_OWNER_UNAVAILABLE', retryable: true, status: 'UNAVAILABLE' });
    }),
  );
});
