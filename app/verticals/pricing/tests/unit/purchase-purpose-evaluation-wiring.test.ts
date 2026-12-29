import { PurchasePurposeContextEvidenceSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { PurchasePurposePricingRequestSchema } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCurrentPricingDecisionEvaluationFactory } from '../../src/services/current-pricing-decision-evaluation.service.ts';
import type { CurrentPricingDecisionPurchasePurpose } from '../../src/services/current-pricing-decision-evaluation.service.ts';
import type { PricingOwnerMaterialEvidenceFenceGateway } from '../../src/integrations/material-evidence-owner-final-fence.ts';
import { PurchasePurposeContextClaim } from '../../src/services/purchase-purpose-context-claim.service.ts';
import { PricingVoucherChoicesAdmitted } from '../../src/services/pricing-voucher-choices-admitted.ts';
import {
  PurchasePurposeContextReplay,
  displayEvidenceOf,
} from '../../src/services/purchase-purpose-pricing.service.ts';
import {
  unitPriceCalculationAttempt,
  unitPriceFixtureEffectiveAt,
  unitPriceFixtureTenantId,
} from './support/unit-price-calculation.fixture.ts';

/*
 * The evaluation factory is where the purchase-purpose Read hands the replay of its context and the admission of a
 * Guest's Voucher choices to the owner evaluation and its final fence (#898, #1957). Nothing else provides them.
 */
const guestSessionRef = 'ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const guestEvidenceRef = 'ccc:guest-evidence:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const candidateDigest = 'a'.repeat(64);
const marketUuid = '77777777-7777-4777-8777-777777777777';
const storefrontId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const fixture = Effect.gen(function* wiringFixture() {
  const attempt = yield* unitPriceCalculationAttempt({ groupPath: true });
  const { path } = attempt.exactPrice;
  if (!('usedPrice' in path)) {
    return yield* Effect.die('The fixture requires a resolved exact Price');
  }
  const commercialScope = { ...path.usedPrice.request.exactKey.commercialScope, marketId: marketUuid };
  const guest = { guestEvidenceRef, guestSessionRef, kind: 'GUEST' };
  const request = yield* Schema.decodeUnknownEffect(PurchasePurposePricingRequestSchema)({
    candidateDigest,
    contextRef: `ccc:purchase:${'x'.repeat(60)}`,
    decision: {
      commercialScope,
      currencyCode: 'CZK',
      lines: [attempt.line],
      monetaryBoundary: 'PRE_TAX',
      operationTime: unitPriceFixtureEffectiveAt,
      purchasingContext: {
        accessDecision: { decisionRef: 'access-decision:898', decisionRevision: '1' },
        actor: { guestEvidenceRef, guestSessionRef, kind: 'GUEST' },
        commercialSettingsDecision: { decisionRef: 'commercial-settings:898', decisionRevision: '1' },
        contextRef: `pricing-purpose:${candidateDigest}`,
        contextRevision: 'purchase-purpose.v1',
        currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency-resolution:898', resolutionRevision: '1' },
        subject: guest,
      },
      tenantId: unitPriceFixtureTenantId,
    },
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: commercialScope.channelId,
      holder: { continuity: { guestEvidenceRef, guestSessionRef }, kind: 'GUEST' },
      marketId: marketUuid,
      sellingLegalEntityId: commercialScope.sellingLegalEntityId,
      storefrontId,
      tenantId: unitPriceFixtureTenantId,
    },
    subject: guest,
  });
  const verified = yield* Schema.decodeUnknownEffect(PurchasePurposeContextEvidenceSchema)({
    candidateDigest,
    contextRef: request.contextRef,
    contextRevision: 'purchase-purpose.v1',
    currentness: {
      evaluatedAt: '2026-09-28T12:00:00.500Z',
      validFrom: '2026-09-28T11:59:00.000Z',
      validTo: '2026-09-28T12:04:00.000Z',
    },
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: request.scope,
    subjectAuthority: { guestSessionRef, kind: 'GUEST', revision: 1 },
  });
  const evidence = displayEvidenceOf(request, verified, request.decision.operationTime);
  if (evidence === undefined) {
    return yield* Effect.die('The fixture evidence must map');
  }
  const trusted = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    authContextRef: 'session:898',
    authMethod: 'session',
    principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId: unitPriceFixtureTenantId,
  });
  return { evidence, request, scope: { ...trusted, correlationId: 'correlation:898' } };
});

const noScopedGateway = Option.getOrUndefined(Option.none<PricingOwnerMaterialEvidenceFenceGateway>());

const observe = (asked?: Omit<CurrentPricingDecisionPurchasePurpose, 'contextRequest'>) =>
  Effect.gen(function* observation() {
    const { evidence, request, scope } = yield* fixture;
    const purchasePurpose: CurrentPricingDecisionPurchasePurpose | undefined =
      asked === undefined
        ? undefined
        : {
            ...asked,
            contextRequest: {
              contextRef: request.contextRef,
              request: {
                candidateDigest: request.candidateDigest,
                operation: request.operation,
                purpose: request.purpose,
                scope: request.scope,
              },
            },
          };
    const seen = { admitted: false, claim: false, replay: false };
    const factory = makeCurrentPricingDecisionEvaluationFactory(() => Effect.die('The publication is not reached'));
    const service = factory.make(
      {
        loadFresh: () =>
          Effect.gen(function* capture() {
            seen.replay = Option.isSome(yield* Effect.serviceOption(PurchasePurposeContextReplay));
            seen.claim = Option.isSome(yield* Effect.serviceOption(PurchasePurposeContextClaim));
            seen.admitted = Option.isSome(yield* Effect.serviceOption(PricingVoucherChoicesAdmitted));
            return yield* Effect.die('The evaluation stops once it has been observed');
          }),
      },
      noScopedGateway,
      'composition-revision:898',
      scope,
    );
    yield* Effect.exit(
      service.evaluate(
        { decision: request.decision, subject: request.subject },
        purchasePurpose === undefined
          ? {
              purchaseContextEvidence: evidence,
              sellingLegalEntityId: request.decision.commercialScope.sellingLegalEntityId,
              tenantId: request.decision.tenantId,
            }
          : {
              purchaseContextEvidence: evidence,
              purchasePurpose,
              sellingLegalEntityId: request.decision.commercialScope.sellingLegalEntityId,
              tenantId: request.decision.tenantId,
            },
      ),
    );
    return seen;
  });

const replayService = { replay: () => Effect.succeed(Option.none()) };

describe('Purchase-purpose evaluation wiring (#898, #1957)', () => {
  it.effect('provides the replay and the Guest Voucher admission only when the purchase-purpose Read asks', () =>
    Effect.gen(function* wiring() {
      expect(yield* observe()).toStrictEqual({ admitted: false, claim: false, replay: false });
      // The claim of the context is provided with the replay, so every Price Group question is asked of its holder.
      expect(yield* observe({ admitVoucherChoices: false, replay: replayService })).toStrictEqual({
        admitted: false,
        claim: true,
        replay: true,
      });
      expect(yield* observe({ admitVoucherChoices: true, replay: replayService })).toStrictEqual({
        admitted: true,
        claim: true,
        replay: true,
      });
    }),
  );
});
