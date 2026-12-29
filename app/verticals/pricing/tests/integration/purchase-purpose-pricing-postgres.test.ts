import { PURCHASE_PURPOSE_CONTEXT_REVISION } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { VerifyPurchasePurposeContextResponseSchema } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { CurrentPricingDecisionResponseSchema } from '@app/pricing-contracts';
import type {
  PurchasePurposePreviousTerms,
  PurchasePurposePricingResponse,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PricingCommercialTotalSafeProjectionSchema } from '@app/pricing-contracts/domain/commercial-total';
import {
  PurchasePurposePricingRequestSchema,
  PurchasePurposePricingVerificationRequestSchema,
  purchasePurposeDecisionContextRef,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { Clock, DateTime, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import {
  issuePurchasePurposePricing,
  verifyPurchasePurposePricing,
} from '../../src/services/purchase-purpose-pricing.service.ts';
import type {
  PurchasePurposeEvaluation,
  PurchasePurposePricingPorts,
} from '../../src/services/purchase-purpose-pricing.service.ts';
import {
  publicPricingReadHarnessServices,
  startPublicPricingReadHarness,
} from '../support/public-pricing-read-harness.ts';
import type { PublicPricingReadHarness } from '../support/public-pricing-read-harness.ts';

/*
 * #898 against a real PostgreSQL: the purchase-purpose Pricing Read through its published request and answer. The service
 * of that Read is the production one. What it prices comes from the REGISTERED Current Pricing Read over real Pricing
 * persistence (Price, Fee), so a price that changes in the database changes the issued terms. Customer Context's verdict on
 * the purchase-purpose context is the one declared owner answer, scripted at the boundary of its published contract; the
 * evaluation port is the thin adapter below from the registered Current Pricing answer to the evaluation the service takes.
 *
 * NOT run here: the registered `purchasePurposePricingRead` through the runtime, because the harness does not expose its
 * runtime for a second registration; and contributions, which the Current Pricing answer does not carry (stated as none).
 * Independent arithmetic (never copied from an output): one Variant line priced at the base price plus its one fixed Fee.
 */
const BASE_PRICE = 100;
const FEE = 3;
const FEE_UP = 8;
const FEE_DOWN = 1;
const MARKET = '77777777-7777-4777-8777-777777777777';
const CANDIDATE = 'a'.repeat(64);
const OTHER_CANDIDATE = 'b'.repeat(64);
const CONTEXT_REF = `ccc:purchase:${'x'.repeat(60)}`;
const STOREFRONT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const WORKLOAD_PRINCIPAL = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const GUEST_SESSION = 'ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GUEST_EVIDENCE = 'ccc:guest-evidence:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_GUEST_SESSION = 'ccc:guest-session:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const OTHER_GUEST_EVIDENCE = 'ccc:guest-evidence:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

type Resolved = Extract<typeof CurrentPricingDecisionResponseSchema.Type, { readonly outcome: 'PRICE_RESOLVED' }>;

/** The published safe projection of a resolved Current Pricing answer: the same published amounts and total. */
const projectionOf = (resolved: Resolved) =>
  Schema.decodeUnknownEffect(PricingCommercialTotalSafeProjectionSchema)({
    candidateRef: 'harness-candidate:898',
    currencyCode: resolved.result.currencyCode,
    lines: resolved.result.lines.map(({ occurrenceId, publishedPreTaxAmount }) => ({
      occurrenceId,
      publishedLineValue: publishedPreTaxAmount,
    })),
    monetaryBoundary: resolved.result.monetaryBoundary,
    pricingNetCommercialTotal: resolved.result.total,
  }).pipe(Effect.orDie);

interface Asking {
  readonly digest?: string;
  readonly guestSession?: string;
  readonly previous?: PurchasePurposePreviousTerms;
  readonly trustedWorkload?: boolean;
  /** The Guest session the owner verified the context for, when it is not the one the request names. */
  readonly verifiedGuestSession?: string;
}

const startedHarness = Effect.gen(function* started() {
  const nativeClock = yield* Clock.Clock;
  const context = yield* Layer.build(publicPricingReadHarnessServices);
  return { context, nativeClock };
});

const requestFor = (harness: PublicPricingReadHarness, asking: Asking) =>
  Effect.gen(function* build() {
    const operationTime = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const base = yield* harness.makeRequest({
      lines: [{ handoff: harness.handoffs.p1, occurrenceId: 'P-only' }],
      operationTime,
      subject: 'GUEST',
    });
    const digest = asking.digest ?? CANDIDATE;
    const { decision } = base;
    const guest =
      asking.guestSession === undefined
        ? { guestEvidenceRef: GUEST_EVIDENCE, guestSessionRef: GUEST_SESSION, kind: 'GUEST' as const }
        : { guestEvidenceRef: OTHER_GUEST_EVIDENCE, guestSessionRef: asking.guestSession, kind: 'GUEST' as const };
    const bound = {
      ...decision,
      // The purchase-purpose scope names the Market by its UUID; the harness's own Market stand-in is named back below.
      commercialScope: { ...decision.commercialScope, marketId: MARKET },
      purchasingContext: {
        ...decision.purchasingContext,
        actor: guest,
        contextRef: purchasePurposeDecisionContextRef(digest),
        contextRevision: PURCHASE_PURPOSE_CONTEXT_REVISION,
        subject: guest,
      },
    };
    const request = yield* Schema.decodeUnknownEffect(PurchasePurposePricingRequestSchema, {
      onExcessProperty: 'error',
    })({
      candidateDigest: digest,
      contextRef: CONTEXT_REF,
      decision: bound,
      operation: 'PREPARE',
      purpose: 'PURCHASE',
      scope: {
        channelId: decision.commercialScope.channelId,
        holder: {
          continuity: { guestEvidenceRef: guest.guestEvidenceRef, guestSessionRef: guest.guestSessionRef },
          kind: 'GUEST',
        },
        marketId: MARKET,
        sellingLegalEntityId: decision.commercialScope.sellingLegalEntityId,
        storefrontId: STOREFRONT_ID,
        tenantId: decision.tenantId,
      },
      subject: guest,
      ...(asking.previous === undefined ? undefined : { previousTerms: asking.previous }),
    });
    return { harnessRequest: base, request };
  });

/** The ports of the production service: Customer Context's verdict scripted, the evaluation the registered Read's. */
const portsFor = (
  harness: PublicPricingReadHarness,
  { harnessRequest, request }: Effect.Success<ReturnType<typeof requestFor>>,
  asking: Asking,
  crypto: SecureRandom.SecureRandom['Service'],
) => {
  const counts = { evaluated: 0, verified: 0 };
  const instant = DateTime.makeUnsafe(request.decision.operationTime);
  const ports: PurchasePurposePricingPorts = {
    findValidQuotations: () => Effect.succeed([]),
    isAdmitted: () => Effect.succeed(true),
    // The registered Current Pricing Read prices the same lines for the harness's own declared Guest and Market: the
    // purchase-purpose request names them in the contract's identifiers, which the harness's stand-ins do not know.
    evaluate: () =>
      Effect.gen(function* evaluate() {
        counts.evaluated += 1;
        const answered = yield* harness
          .runRegisteredRead(harnessRequest)
          .pipe(Effect.provideService(SecureRandom.SecureRandom, crypto), Effect.orDie);
        if (answered.outcome !== 'PRICE_RESOLVED') {
          return { kind: 'NOT_RESOLVED', outcome: answered.outcome } satisfies PurchasePurposeEvaluation;
        }
        return {
          contributions: [],
          kind: 'RESOLVED',
          projection: yield* projectionOf(answered),
          promotion: { kind: 'NOT_ASKED' },
          validatedAt: DateTime.formatIso(instant.pipe(DateTime.add({ milliseconds: 1 }))),
        } satisfies PurchasePurposeEvaluation;
      }),
    trusted: {
      legalEntityId: request.decision.commercialScope.sellingLegalEntityId,
      principalId: WORKLOAD_PRINCIPAL,
      storefrontApiActor: asking.trustedWorkload ?? true,
      storefrontId: STOREFRONT_ID,
      storefrontWorkload: asking.trustedWorkload ?? true,
      tenantId: harness.tenantId,
    },
    verifyContext: () => {
      counts.verified += 1;
      return Schema.decodeUnknownEffect(VerifyPurchasePurposeContextResponseSchema)({
        _tag: 'PURCHASE_CONTEXT_VERIFIED',
        evidence: {
          candidateDigest: request.candidateDigest,
          contextRef: request.contextRef,
          contextRevision: PURCHASE_PURPOSE_CONTEXT_REVISION,
          currentness: {
            evaluatedAt: DateTime.formatIso(instant.pipe(DateTime.add({ seconds: 1 }))),
            validFrom: DateTime.formatIso(instant.pipe(DateTime.subtract({ minutes: 1 }))),
            validTo: DateTime.formatIso(instant.pipe(DateTime.add({ minutes: 4 }))),
          },
          operation: request.operation,
          purpose: request.purpose,
          scope: request.scope,
          subjectAuthority: {
            guestSessionRef:
              asking.verifiedGuestSession ??
              (request.subject.kind === 'GUEST' ? request.subject.guestSessionRef : OTHER_GUEST_SESSION),
            kind: 'GUEST',
            revision: 1,
          },
        },
      }).pipe(Effect.orDie);
    },
  };
  return { counts, ports };
};

const pricedOf = (answer: PurchasePurposePricingResponse) => {
  assert(answer.status === 'PRICED', JSON.stringify(answer).slice(0, 600));
  return answer;
};

it.live(
  'prices the exact candidate for the verified holder from real Pricing persistence, binds the terms and compares them in both directions (#898)',
  () =>
    Effect.scoped(
      Effect.gen(function* purchasePurposePricing() {
        const { context, nativeClock } = yield* startedHarness;
        yield* Effect.gen(function* scenario() {
          const crypto = yield* SecureRandom.SecureRandom;
          const harness = yield* startPublicPricingReadHarness({ nativeClock });
          yield* harness.produceCommercialFee({ amount: String(FEE), handoff: harness.handoffs.p1 });
          const issue = (asking: Asking = {}) =>
            Effect.gen(function* issueOne() {
              const built = yield* requestFor(harness, asking);
              const { counts, ports } = portsFor(harness, built, asking, crypto);
              return {
                answer: yield* issuePurchasePurposePricing(built.request, ports),
                counts,
                request: built.request,
              };
            });

          // Priced from PostgreSQL: the base price and the one Fee, for the candidate and the holder the owner verified.
          const first = yield* issue();
          const priced = pricedOf(first.answer);
          expect(priced).toMatchObject({
            candidateDigest: CANDIDATE,
            operation: 'PREPARE',
            purpose: 'PURCHASE',
            subject: {
              guestSessionRef: first.request.subject.kind === 'GUEST' && first.request.subject.guestSessionRef,
              kind: 'GUEST',
            },
            terms: {
              authority: { kind: 'ORDINARY_CURRENT' },
              promotion: { kind: 'PROMOTION_NOT_ASKED' },
              result: { currencyCode: 'CZK', pricingNetCommercialTotal: { amount: '103' } },
            },
          });
          expect(priced.evidenceRef).toBe(priced.terms.termsRef);
          expect(first.counts).toStrictEqual({ evaluated: 1, verified: 1 });

          // The reference binds the priced content, not the digest of the change asked: the same content asked again, or
          // under another candidate digest (a read, an add, a confirmation), has the same reference.
          const again = pricedOf((yield* issue()).answer);
          expect(again.terms.termsRef).toBe(priced.terms.termsRef);
          const other = pricedOf((yield* issue({ digest: OTHER_CANDIDATE })).answer);
          expect(other.terms.termsRef).toBe(priced.terms.termsRef);

          // The reference binds the verified subject: the same candidate for another Guest continuity is other terms.
          const otherHolder = pricedOf(
            (yield* issue({ guestSession: OTHER_GUEST_SESSION, verifiedGuestSession: OTHER_GUEST_SESSION })).answer,
          );
          expect(otherHolder.terms.termsRef).not.toBe(priced.terms.termsRef);

          // A verification of the issued reference is CURRENT for the very candidate and holder, and STALE for the reference
          // another holder was issued: the reference is not a bearer value.
          const verifyAgainst = (termsRef: string, asking: Asking = {}) =>
            Effect.gen(function* verifyOne() {
              const issued = yield* requestFor(harness, asking);
              const { ports } = portsFor(harness, issued, asking, crypto);
              const asked = yield* Schema.decodeUnknownEffect(PurchasePurposePricingVerificationRequestSchema)({
                ...issued.request,
                termsRef,
              });
              return yield* verifyPurchasePurposePricing(asked, ports);
            });
          expect(yield* verifyAgainst(priced.terms.termsRef)).toMatchObject({ status: 'CURRENT' });
          expect(yield* verifyAgainst(otherHolder.terms.termsRef)).toMatchObject({
            currentTermsRef: priced.terms.termsRef,
            status: 'STALE',
          });

          // A holder the owner did not verify is refused before anything is priced: the owner verified the context for
          // another Guest continuity, and nothing was evaluated.
          const wrong = yield* issue({ verifiedGuestSession: OTHER_GUEST_SESSION });
          expect(wrong.answer).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
          expect(wrong.counts.evaluated).toBe(0);
          // and a receiving actor that is not the Storefront workload is refused likewise
          const notWorkload = yield* issue({ trustedWorkload: false });
          expect(notWorkload.answer).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
          expect(notWorkload.counts.evaluated).toBe(0);

          // A candidate the owner verified the context for is the only one priced: evidence of another digest is no answer.
          const stated = yield* requestFor(harness, {});
          const bound = portsFor(harness, stated, {}, crypto);
          const unbound = yield* issuePurchasePurposePricing(
            { ...stated.request, candidateDigest: OTHER_CANDIDATE },
            bound.ports,
          );
          expect(unbound).toMatchObject({ reason: 'CONTEXT_UNVERIFIABLE', status: 'UNAVAILABLE' });
          expect(bound.counts.evaluated).toBe(0);

          // Reconfirmation in both directions, from a price that really changed in the database.
          const previous = { result: priced.terms.result, termsRef: priced.terms.termsRef };
          const unchanged = pricedOf((yield* issue({ previous })).answer);
          expect(unchanged.termsChange).toMatchObject({
            kind: 'PRICING_TERMS_UNCHANGED',
            reconfirmationRequired: false,
          });

          yield* harness.reviseCommercialFee({ amount: String(FEE_UP), handoff: harness.handoffs.p1 });
          const increased = pricedOf((yield* issue({ previous })).answer);
          expect(increased.terms.result.pricingNetCommercialTotal.amount).toBe(String(BASE_PRICE + FEE_UP));
          expect(increased.termsChange).toMatchObject({
            changedOccurrenceIds: ['P-only'],
            direction: 'INCREASED',
            kind: 'PRICING_RECONFIRMATION_REQUIRED',
            previousTermsRef: priced.terms.termsRef,
            reconfirmationRequired: true,
          });

          yield* harness.reviseCommercialFee({ amount: String(FEE_DOWN), handoff: harness.handoffs.p1 });
          const decreased = pricedOf((yield* issue({ previous })).answer);
          expect(decreased.terms.result.pricingNetCommercialTotal.amount).toBe(String(BASE_PRICE + FEE_DOWN));
          expect(decreased.termsChange).toMatchObject({
            direction: 'DECREASED',
            kind: 'PRICING_RECONFIRMATION_REQUIRED',
            reconfirmationRequired: true,
          });
          // The old reference is stale for the candidate as it is priced now.
          expect(yield* verifyAgainst(priced.terms.termsRef)).toMatchObject({
            currentTermsRef: decreased.terms.termsRef,
            status: 'STALE',
          });
        }).pipe(Effect.provideContext(context));
      }),
    ),
  900_000,
);
