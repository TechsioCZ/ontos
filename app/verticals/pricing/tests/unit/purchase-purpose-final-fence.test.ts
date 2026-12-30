import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import {
  PricingPurchaseContextVerificationEvidenceSchema,
  PricingPurchaseContextVerificationRequestSchema,
} from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type { PricingPurchaseContextVerificationEvidence } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type { PricingMaterialEvidenceFenceSource } from '@app/pricing-contracts/domain/material-evidence';
import { purchasePurposeDecisionContextRef } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { DateTime, Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { makePricingCurrentDecisionCustomerContextOwnerFinalFenceGateway } from '../../src/integrations/current-pricing-decision-owner-final-fence.ts';
import { OwnerGatewayConnectionError } from '../../src/integrations/owner-gateway-connection.ts';
import { PurchasePurposeContextReplay } from '../../src/services/purchase-purpose-pricing.service.ts';
import { verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import { makeIssue787Snapshot } from './support/issue-787-material-change.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * The final fence of a purchase-purpose price replays the context through the very request that issued it, never through
 * the display verification (#898): the real fence gateway with the purpose replay it is handed, no scripted evaluation.
 */
const candidateRef = 'candidate:purchase-purpose-fence';
const compositionRevision = 'revision:purchase-purpose-fence';
const customerPrincipalId = Schema.decodeSync(PrincipalIdSchema)('77777777-7777-4777-8777-777777777777');
const snapshot = makeIssue787Snapshot();
const candidateDigest = 'a'.repeat(64);
const contextRef = purchasePurposeDecisionContextRef(candidateDigest);
const decision = {
  ...snapshot.decision,
  purchasingContext: { ...snapshot.decision.purchasingContext, contextRef },
};

const retainedEvidence = {
  currentness: {
    evaluatedAt: decision.operationTime,
    observedAt: decision.operationTime,
    validFrom: decision.operationTime,
    validTo: null,
  },
  ownerRef: contextRef,
  ownerRevisionRef: decision.purchasingContext.contextRevision,
  subjectAuthority: {
    actorPrincipalId: customerPrincipalId,
    kind: 'PROFILE' as const,
    partyAuthorityRef: 'party-authority:purpose',
    partyAuthorityRevisionRef: 'party-authority-revision:purpose',
    subject: decision.purchasingContext.subject,
    subjectAuthorityRef: 'subject-authority:purpose',
    subjectAuthorityRevisionRef: 'subject-authority-revision:purpose',
  },
  verificationRef: 'ccc:purchase-verification:purpose',
  verifiedScope: {
    channelId: decision.commercialScope.channelId,
    legalEntityId: decision.commercialScope.sellingLegalEntityId,
    marketId: decision.commercialScope.marketId,
    tenantId: decision.tenantId,
  },
};
const purchaseRequest = {
  actor: { kind: 'AUTHENTICATED_CUSTOMER' as const, principalId: customerPrincipalId },
  operationTime: decision.operationTime,
  purchasingContext: {
    channelId: decision.commercialScope.channelId,
    contextRef,
    contextRevision: decision.purchasingContext.contextRevision,
    marketId: decision.commercialScope.marketId,
    sellingLegalEntityId: decision.commercialScope.sellingLegalEntityId,
  },
  subject: decision.purchasingContext.subject,
  tenantId: decision.tenantId,
};
const purchaseSource: PricingMaterialEvidenceFenceSource = {
  verificationMaterial: {
    evidence: retainedEvidence,
    kind: 'CUSTOMER_CONTEXT_PURCHASE_AUTHORITY',
    request: purchaseRequest,
  },
};

const subjectScope = verifiedTestScope({
  correlationId: candidateRef,
  legalEntityId: purchaseRequest.purchasingContext.sellingLegalEntityId,
  principalId: customerPrincipalId,
  tenantId: decision.tenantId,
});

interface EvidenceOverrides {
  readonly ownerRevisionRef?: string;
  readonly subjectAuthority?: typeof retainedEvidence.subjectAuthority;
  readonly verificationRef?: string;
}

const evidenceOf = (overrides: EvidenceOverrides = {}) =>
  Schema.decodeUnknownEffect(PricingPurchaseContextVerificationEvidenceSchema)({ ...retainedEvidence, ...overrides });

const gatewayCalls = { owner: 0 };
const gateway = makePricingCurrentDecisionCustomerContextOwnerFinalFenceGateway({
  acquire: () => {
    gatewayCalls.owner += 1;
    return Effect.fail(new OwnerGatewayConnectionError({ reason: 'The display verification must not be asked' }));
  },
  execute: () => Effect.die('Price Group replay must not run for a purchase-purpose singleton'),
  executePurchaseContext: () => Effect.die('The display verification must not run for a purchase-purpose context'),
});

const replay = gateway.verifyOpaqueProofsAgainstCurrentState({
  candidateRef,
  compositionRevision,
  scope: subjectScope,
  sources: [],
  typedSources: [purchaseSource],
  verificationContext: {
    candidateRef,
    decision,
    effectiveAt: decision.operationTime,
    evaluatedAt: snapshot.capturedAt,
    requestedAt: snapshot.requestedAt,
  },
});

const withReplay = (answer?: PricingPurchaseContextVerificationEvidence) =>
  replay.pipe(
    Effect.provideService(PurchasePurposeContextReplay, {
      replay: () => Effect.succeed(Option.fromUndefinedOr(answer)),
    }),
  );

const atOperationTime = TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(decision.operationTime)) + 250);

describe('Purchase-purpose final fence (#898)', () => {
  it.effect('retains the request as the display verification decodes it', () =>
    Effect.gen(function* decoded() {
      const request = yield* Schema.decodeUnknownEffect(PricingPurchaseContextVerificationRequestSchema)(
        purchaseRequest,
      );
      expect(request.purchasingContext.contextRef).toBe(contextRef);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('passes when the purpose owner states the same context again and asks no display verification', () =>
    Effect.gen(function* same() {
      yield* atOperationTime;
      const replayed = yield* evidenceOf();
      const result = yield* withReplay(replayed);
      expect(result.observations).toEqual([]);
      expect(gatewayCalls.owner).toBe(0);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fails closed when the owner no longer verifies the context or states another revision or subject', () =>
    Effect.gen(function* changed() {
      yield* atOperationTime;
      const other = [
        yield* evidenceOf({ ownerRevisionRef: 'owner-revision:other' }),
        yield* evidenceOf({ verificationRef: 'ccc:purchase-verification:other' }),
        yield* evidenceOf({
          subjectAuthority: { ...retainedEvidence.subjectAuthority, subjectAuthorityRef: 'subject-authority:other' },
        }),
      ];
      for (const evidence of other) {
        const failure = yield* Effect.flip(withReplay(evidence));
        expect(failure).toMatchObject({ ownerModuleId: 'commerce.customer-context', retryable: true });
        expect(failure.reason).toMatch(/owner revision changed/iu);
      }
      const gone = yield* Effect.flip(withReplay());
      expect(gone.reason).toMatch(/no longer verified/iu);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fails closed when no purpose replay is provided, so another request can never replay this context', () =>
    Effect.gen(function* unprovided() {
      yield* atOperationTime;
      const failure = yield* replay.pipe(Effect.flip);
      expect(failure.reason).toMatch(/can only be replayed by its own request/iu);
    }).pipe(withStandInDatabaseClock),
  );
});
