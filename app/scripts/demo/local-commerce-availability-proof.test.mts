import { Effect, Exit, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { availabilityMaterialOwners } from '../../verticals/availability/shared/domain/availability-currentness.ts';
import { availabilityDeliveryBoundary } from '../../verticals/availability/shared/domain/availability-delivery-boundary.ts';
import { akrosDemoLegalEntityId, demoId, demoTenantId } from './fixture-ids.mts';
import { AvailabilityProofInputSchema, readLocalCommerceAvailability } from './local-commerce-availability-proof.mts';
import type { SeedClient } from './seed-client.mts';
import { DemoSeedError } from './seed-client.mts';

const input = Schema.decodeUnknownSync(AvailabilityProofInputSchema)({
  contextRef: 'buyer-context',
  contextResolutionRef: 'owner-resolution',
  contextRevision: 'buyer-context-revision',
  productId: '70000000-0000-4000-8000-000000000098',
});
const at = '2026-12-09T08:00:00.000Z';
const makeOwner = (
  contextRef: string,
  currentness: 'OWNER_VERIFIED_CURRENT' | 'INDETERMINATE',
): Pick<SeedClient, 'call'> => ({
  call: (audience, path, _request, payload, response, write) => {
    expect(audience).toBe('availability');
    expect(path).toBe('/reads/current-availability');
    expect(write).toBeUndefined();
    const request = Schema.decodeUnknownSync(
      Schema.Struct({
        contextResolutionRef: Schema.String,
        quantity: Schema.Unknown,
        requestedUse: Schema.Literal('INFORMATIONAL'),
        selection: Schema.Unknown,
      }),
    )(payload);
    expect(request.contextResolutionRef).toBe(input.contextResolutionRef);
    return Schema.decodeUnknownEffect(response)({
      bundleDisposition: 'NOT_REPRESENTED',
      currentDecision: {
        authority: 'INFORMATIONAL_ONLY',
        currentness,
        deliveryBoundary: availabilityDeliveryBoundary,
        evaluatedAt: at,
        materialEvidence: availabilityMaterialOwners.map((owner) => ({
          businessAt: at,
          contractRef: 'contract',
          evidenceRef: owner,
          invalidationConditions: ['change'],
          observedAt: at,
          owner,
          sourceRevisionRefs: ['revision'],
          validFrom: at,
        })),
        outcome: 'AVAILABLE',
        purchasingContext: {
          contextRef,
          contextRevision: input.contextRevision,
          scope: {
            channelId: 'B2C',
            legalEntityId: akrosDemoLegalEntityId,
            marketId: demoId('local-commerce-catalog-v1', 'market-cz'),
            tenantId: demoTenantId,
          },
          verificationRef: 'verification',
        },
        quantity: request.quantity,
        reasons: [],
        reservationProof: 'NOT_PROVIDED',
        selection: request.selection,
        useBoundary: { kind: request.requestedUse, requiredAt: at },
      },
    });
  },
});

it.layer(FetchHttpClient.layer)((suite) => {
  suite.effect('accepts a governed positive decision for the exact opening-stock fixture and buyer context', () =>
    Effect.gen(function* positive() {
      const proof = yield* readLocalCommerceAvailability(makeOwner(input.contextRef, 'OWNER_VERIFIED_CURRENT'), input);
      expect(proof).toEqual({ evaluatedAt: at, outcome: 'AVAILABLE', sku: 'LOCAL-JASAN-400' });
    }),
  );

  suite.effect('rejects a wrong buyer context, an indeterminate decision, or an unpublished route', () =>
    Effect.gen(function* rejected() {
      const wrong = yield* Effect.exit(
        readLocalCommerceAvailability(makeOwner('different-buyer', 'OWNER_VERIFIED_CURRENT'), input),
      );
      expect(Exit.isFailure(wrong)).toBe(true);
      const uncertain = yield* Effect.exit(
        readLocalCommerceAvailability(makeOwner(input.contextRef, 'INDETERMINATE'), input),
      );
      expect(Exit.isFailure(uncertain)).toBe(true);
      const missing = yield* Effect.flip(
        readLocalCommerceAvailability(
          {
            call: () =>
              Effect.fail(
                new DemoSeedError({ reason: '/availability-api/reads/current-availability: HTTP 404 not found' }),
              ),
          },
          input,
        ),
      );
      expect(Schema.is(DemoSeedError)(missing) && missing.reason.includes('#874')).toBe(true);
    }),
  );
});
