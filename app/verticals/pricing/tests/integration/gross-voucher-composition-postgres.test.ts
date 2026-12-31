import {
  defineRead,
  defineOntosModuleManifest,
  defineTenantModuleEntrypoint,
  defineVerticalRuntimeRegistration,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { makeNativeReadTestContext, NativeReadTestOwnerRegistration } from '@app/core-runtime/testing/native-reads';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '@app/core-runtime/testing/module-contract';
import { PricingLineCompositionRequestSchema } from '@app/pricing-contracts/domain/line-composition';
import type { PricingGrossBasisEvidence } from '@app/pricing-contracts/domain/promotion-application-set';
import { purchasePurposeDecisionContextRef } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { NodeCrypto, NodeServices, NodeChildProcessSpawner } from '@effect/platform-node';
import { DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { composePricingDiscountFeeAllocations } from '../../src/services/discount-fee-allocation-composition.service.ts';
import { composePricingDiscounts } from '../../src/services/discount-composition.service.ts';
import { composePricingRawLines } from '../../src/services/line-value-composition.service.ts';
import { PricingGrossBasisEvidenceService } from '../../src/services/pricing-gross-basis-evidence.ts';
import { PricingPromotionVoucherRejected } from '../../src/services/pricing-promotion-voucher-rejected.ts';
import {
  evaluatePricingPromotion,
  PricingPromotionUnavailable,
  PricingPromotionUnverifiable,
} from '../../src/services/promotion-application.service.ts';
import type { PricingPromotionOwnerPort } from '../../src/services/promotion-application.service.ts';
import { makeIssue779Scenario } from '../unit/support/issue-779-line-value.fixture.ts';
import { noApplicableOffer, promotionOwnerFixture } from '../unit/support/promotion-application-set.fixture.ts';
import type { PromotionOwnerFixtureInput } from '../unit/support/promotion-application-set.fixture.ts';
import { mapFixtureChildren, produceNativePrice } from '../support/native-price-producer.ts';
import type { FixtureValue } from '../support/native-price-producer.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * A GROSS Voucher result through Pricing over a real PostgreSQL as the request role (w81, PO decision H4, #1957, #894, #1808).
 * Pricing's own rows are real: the Currency support and the exact Price of two NET 100 lines are written through Pricing's
 * persistence and every later step (Fee, Discount, allocation, Promotion composition, raw line composition) is the
 * production service. The Promotion owner is scripted at the boundary of its published contract with a schema-valid
 * answer, because Pricing and Promotion never import each other's source: the real Promotion rows and TAX's scripted
 * verification are proven in Promotion's own `gross-basis` suite, whose answer shape this one repeats. TAX's evidence is
 * the three numbers per line TAX states: NET 100, Tax 21, GROSS 121.
 */
const CANDIDATE_DIGEST = 'c'.repeat(64);
const EVIDENCE_REF = `tax:gross-basis:${'d'.repeat(64)}`;
const PRODUCT_APPLICATION = '00000000-0000-4000-8000-000000000911';
const CART_WINNER = '00000000-0000-4000-8000-000000000922';
const CART_LOSER = '00000000-0000-4000-8000-000000000923';
const precision = {
  allocationScale: 18 as const,
  amountPrecision: 76 as const,
  contractVersion: 'pricing-allocation-v1' as const,
  remainderRule: 'LARGEST_FRACTION_THEN_STABLE_OCCURRENCE_ID_ASC' as const,
};

const grossEvidence = (occurrenceIds: readonly string[]): PricingGrossBasisEvidence => ({
  candidateDigest: CANDIDATE_DIGEST,
  evidenceRef: EVIDENCE_REF,
  lines: occurrenceIds.map((occurrenceId) => ({ amount: '121', netAmount: '100', occurrenceId, taxAmount: '21' })),
  validUntil: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
});

/** The native candidate: two purchase-purpose lines at NET 100 written as real Pricing rows. */
const produceCandidate = Effect.fn('test.produceGrossCandidate')(function* produceCandidate(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  const noDiscount = { discounts: ['0', '0', '0'], feeAmount: '0', priceAmount: '100' } as const;
  const a = yield* makeIssue779Scenario({ ...noDiscount, occurrenceId: 'line-a' });
  const b = yield* makeIssue779Scenario({ ...noDiscount, occurrenceId: 'line-b' });
  const guest = { guestEvidenceRef: 'native-w81:guest', guestSessionRef: 'native-w81:session', kind: 'GUEST' as const };
  const decision = {
    ...a.compositionRequest.decision,
    lines: [...a.compositionRequest.decision.lines, ...b.compositionRequest.decision.lines],
    purchasingContext: {
      ...a.compositionRequest.decision.purchasingContext,
      actor: guest,
      contextRef: purchasePurposeDecisionContextRef(CANDIDATE_DIGEST),
      subject: guest,
    },
  };
  const discounts = yield* composePricingDiscounts({
    ...a.compositionRequest.discountComposition.request,
    candidates: b.compositionRequest.discountComposition.request.candidates,
    decision,
    lineBases: [
      ...a.compositionRequest.discountComposition.request.lineBases,
      ...b.compositionRequest.discountComposition.request.lineBases,
    ],
  });
  if (discounts.outcome !== 'DISCOUNT_COMPOSITION_READY') {
    return yield* Effect.die('Expected unambiguous precursor Discount');
  }
  const rebind = (value: FixtureValue): Effect.Effect<FixtureValue, Schema.SchemaError> =>
    Effect.gen(function* bindScope() {
      if (Schema.is(Schema.String)(value)) {
        return value
          .replaceAll(decision.tenantId, scope.tenantId)
          .replaceAll(decision.commercialScope.sellingLegalEntityId, scope.legalEntityId ?? 'missing-legal-entity');
      }
      return yield* mapFixtureChildren(value, rebind);
    });
  const scoped = yield* Schema.decodeUnknownEffect(Schema.toType(PricingLineCompositionRequestSchema))(
    yield* rebind({
      candidateRef: 'native-w81:candidate',
      decision,
      discountComposition: discounts,
      feeResults: [...a.compositionRequest.feeResults, ...b.compositionRequest.feeResults].flatMap((fee) =>
        fee.outcome === 'COMMERCIAL_FEES_APPLIED' ? [{ ...fee, input: { ...fee.input, decision } }] : [],
      ),
      promotionComposition: { kind: 'PROMOTION_NOT_SELECTED' as const },
      unitPrices: [a.unitPrice, b.unitPrice],
    }),
  );
  const raw = yield* composePricingRawLines(scoped);
  if (raw.outcome !== 'RAW_COMPOSITION_READY') {
    return yield* Effect.die('Expected complete pre-Promotion raw precursor');
  }
  const native = yield* produceNativePrice(transaction, scope, raw);
  const feeResults = native.lines.map(({ feeCalculation }) => feeCalculation);
  const allocation = yield* composePricingDiscountFeeAllocations({
    discountComposition: scoped.discountComposition,
    feeResults,
    precision,
    recipientClassifications: native.lines.map(({ occurrenceId }) => ({ occurrenceId, recipientKind: 'MERCHANDISE' })),
  });
  if (allocation.outcome !== 'ALLOCATION_COMPOSITION_READY') {
    return yield* Effect.die('Expected real native pre-Promotion producer');
  }
  expect(allocation.composedLines.map(({ rawPostAllocationValue }) => rawPostAllocationValue.amount)).toEqual([
    '100',
    '100',
  ]);
  return {
    allocation,
    candidate: { candidateRef: native.candidateRef, decision: native.decision },
    discountComposition: scoped.discountComposition,
    feeResults,
    native,
  };
});

type Candidate = Effect.Success<ReturnType<typeof produceCandidate>>;

/** The Promotion step as the purchase-purpose Read runs it, then the raw composition: the NET price per line it yields. */
const pricedWith = (candidate: Candidate, owner: PricingPromotionOwnerPort, evidence = true) =>
  Effect.gen(function* priced() {
    const asked = evaluatePricingPromotion({ allocation: candidate.allocation, candidate: candidate.candidate, owner });
    const selection = yield* evidence
      ? asked.pipe(
          Effect.provideService(
            PricingGrossBasisEvidenceService,
            grossEvidence(candidate.candidate.decision.lines.map(({ occurrenceId }) => occurrenceId)),
          ),
        )
      : asked;
    const final = yield* composePricingRawLines({
      candidateRef: candidate.candidate.candidateRef,
      decision: candidate.candidate.decision,
      discountComposition: candidate.discountComposition,
      feeResults: candidate.feeResults,
      promotionComposition: selection,
      unitPrices: candidate.native.lines.map(({ unitPriceCalculation }) => unitPriceCalculation),
    });
    if (final.outcome !== 'RAW_COMPOSITION_READY') {
      return yield* Effect.die('Expected a ready raw composition');
    }
    return {
      lines: final.lines.map(({ rawPostCompositionValue }) => rawPostCompositionValue.amount),
      selection,
      total: final.lines.reduce((sum, { rawPostCompositionValue }) => sum + Number(rawPostCompositionValue.amount), 0),
    };
  });

const voucherOnLineA = (grossBenefit: string): PromotionOwnerFixtureInput => ({
  applications: [
    {
      allocations: [{ amount: grossBenefit, occurrenceId: 'line-a' }],
      applicationId: PRODUCT_APPLICATION,
      appliedBenefit: grossBenefit,
      layer: 'PRODUCT',
      promotionId: '00000000-0000-4000-8000-000000000921',
    },
  ],
  basisMode: 'GROSS_TAX_INCLUSIVE',
});

const owners = {
  invalid: {
    ask: () =>
      Effect.fail(
        new PricingPromotionVoucherRejected({
          reason: 'The Voucher is unknown',
          reasonCode: 'UNKNOWN_CODE',
          retryable: false,
        }),
      ),
  } satisfies PricingPromotionOwnerPort,
  lostOnPriority: promotionOwnerFixture({
    applications: [
      {
        allocations: [
          { amount: '24.2', occurrenceId: 'line-a' },
          { amount: '24.2', occurrenceId: 'line-b' },
        ],
        applicationId: PRODUCT_APPLICATION,
        appliedBenefit: '48.4',
        layer: 'CART',
        promotionId: CART_WINNER,
      },
    ],
    basisMode: 'GROSS_TAX_INCLUSIVE',
    lostOnPriority: [CART_LOSER],
  }),
  noOffer: { ask: (_question, decision) => noApplicableOffer(decision.tenantId) } satisfies PricingPromotionOwnerPort,
  taxOutage: {
    ask: () => Effect.fail(new PricingPromotionUnavailable({ reason: 'TAX cannot verify the basis', retryable: true })),
  } satisfies PricingPromotionOwnerPort,
};

const readEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'commerce.pricing.test.gross-voucher-composition',
  moduleKey: 'commerce.pricing',
  role: 'api',
});
const registrationRead = defineRead(
  {
    accessDeclaration: {
      key: 'commerce.pricing.fixture.gross-voucher.read',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'fixtures', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessKind: 'detail',
    entrypoint: readEntrypoint,
    evidencePolicy: {
      captureMode: 'metadata_only',
      policyKey: 'commerce.pricing.test.gross-voucher-composition.evidence.v1',
    },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'required',
    owningModuleKey: 'commerce.pricing',
    policies: [],
    readKey: 'commerce.pricing.test.gross-voucher-composition',
    resultSchema: Schema.Struct({}),
    schemaVersion: '1',
  },
  () => Effect.succeed({ evidence: { resultCount: 0 }, result: {} }),
  () => Effect.succeed({}),
);

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

// This owner registers only the exact local native test Read; it claims no production Pricing API.
const registrationBase = makeModuleContractFixture({
  appId: 'pricing-gross-voucher-native-test',
  moduleId: registrationRead.descriptor.owningModuleKey,
}).manifest;
const registrationOwner = defineVerticalRuntimeRegistration({
  actions: [],
  manifest: defineOntosModuleManifest({
    ...registrationBase,
    publicSurface: { ...registrationBase.publicSurface, actions: [], api: {}, components: {} },
  }),
  outboxWorkers: [],
  reads: [registrationRead],
});

it.live(
  'a GROSS Voucher result is priced as its NET effect over real Pricing rows, and every other owner answer stays typed',
  () =>
    Effect.scoped(
      Effect.gen(function* nativeTestBoundary() {
        const services = yield* Layer.build(nativeServices);
        return yield* Effect.gen(function* grossVoucherComposition() {
          const composition = yield* makeApplicationCompositionSnapshotFixture(
            ['pricing'],
            ultramodernApiMarker.buildMarker,
          );
          const isolated = yield* makeIsolatedNativeDatabaseFixture({
            compositionSnapshot: composition,
            mode: 'schema-only',
            purpose: 'stabilization-1249-promotion-eligible-subset',
          });
          const fixture = yield* makeNativeReadTestContext({
            access: 'allowed',
            connections: {
              admin: { connectionString: Redacted.make(isolated.connections.admin.connectionString) },
              runtime: { connectionString: Redacted.make(isolated.connections.runtime.connectionString) },
            },
            contextPermissions: ['pricing.promotion.subset.native_test.read'],
            moduleId: 'commerce.pricing',
            ownerFixtureRetention: 'retain-complete-context',
          }).pipe(Effect.provideService(NativeReadTestOwnerRegistration, registrationOwner));
          const fixtureContext = yield* Layer.build(fixture.layer);
          yield* fixture
            .prepareOwner(
              Effect.fn('test.grossVoucherComposition')(function* prepare(transaction, scope) {
                const candidate = yield* produceCandidate(transaction, scope);
                const none = yield* pricedWith(candidate, owners.noOffer, false);
                expect(none.selection).toEqual({ kind: 'PROMOTION_NOT_SELECTED' });
                expect(none.lines).toEqual(['100', '100']);

                // APPLIED: a 10 % Voucher of GROSS 121 is 12.1; NET 100 carries the same share, 10, so the line is 90.
                const tenPercent = yield* pricedWith(candidate, promotionOwnerFixture(voucherOnLineA('12.1')));
                expect(tenPercent.lines).toEqual(['90', '100']);
                expect(tenPercent.total).toBe(190);
                expect(tenPercent.selection).toMatchObject({
                  composition: {
                    promotion: {
                      grossConversion: {
                        evidenceRef: EVIDENCE_REF,
                        lines: [{ grossAfter: '108.9', netBenefit: '10', occurrenceId: 'line-a' }, { netBenefit: '0' }],
                      },
                      outcome: 'PROMOTION_APPLIED',
                    },
                  },
                  kind: 'PROMOTION_SELECTED',
                });

                // Reconfirmation both ways: a larger benefit lowers the price, no Voucher raises it again.
                const twentyPercent = yield* pricedWith(candidate, promotionOwnerFixture(voucherOnLineA('24.2')));
                expect(twentyPercent.lines).toEqual(['80', '100']);
                expect(twentyPercent.total).toBeLessThan(tenPercent.total);
                expect(none.total).toBeGreaterThan(tenPercent.total);

                // LOST_ON_PRIORITY: the winner alone reduces the price; the loser contributes no amount and no error.
                const lost = yield* pricedWith(candidate, owners.lostOnPriority);
                expect(lost.lines).toEqual(['80', '80']);
                expect(lost.selection).toMatchObject({
                  composition: { promotion: { applicationSet: { notApplicable: [{ reason: 'LOST_ON_PRIORITY' }] } } },
                });

                // A GROSS answer to a NET basis, and a conversion TAX's numbers cannot carry, fail closed.
                const withoutEvidence = yield* pricedWith(
                  candidate,
                  promotionOwnerFixture(voucherOnLineA('12.1')),
                  false,
                ).pipe(Effect.flip);
                expect(withoutEvidence).toBeInstanceOf(PricingPromotionUnverifiable);

                // INVALID and a TAX outage reach the caller typed and never as a price.
                expect(yield* pricedWith(candidate, owners.invalid).pipe(Effect.flip)).toBeInstanceOf(
                  PricingPromotionVoucherRejected,
                );
                expect(yield* pricedWith(candidate, owners.taxOutage).pipe(Effect.flip)).toBeInstanceOf(
                  PricingPromotionUnavailable,
                );
              }),
            )
            .pipe(Effect.provideContext(fixtureContext));
        }).pipe(Effect.provideContext(services));
      }),
    ).pipe(withStandInDatabaseClock),
  180_000,
);
