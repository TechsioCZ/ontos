import { trustedNow } from '@app/core-runtime';
import { StorefrontDispatchTimeRequestSchema } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import type { StorefrontDispatchTimeResponse } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { Effect, Layer, Match, Option, Schema } from 'effect';
import type { DateTime } from 'effect';

import { DispatchPort } from '../../ports/dispatch.ts';
import type { OfferFactRequest } from '../../ports/offer-fact.ts';
import type { OwnerEvidence } from '../../ports/outcomes.ts';
import { OwnerReadAuthority } from '../authority.ts';
import { unverifiable } from '../catalog/source.ts';
import { ownerCallsFor } from '../clients.ts';
import type { OwnerCallAcquirer } from '../clients.ts';

/*
 * How soon one offer is dispatched (#1722, #1731). The Storefront Registry states what the Tenant stated for the
 * storefront, or for the Variant over it. Nothing stated is an absence: no number stands in for it, and `-1` is never
 * written. Availability says nothing about dispatch and is never asked.
 */

const CONTRACT_VERSION = '1';

const outcomeOf = (request: OfferFactRequest, answer: StorefrontDispatchTimeResponse, observedAt: DateTime.Utc) => {
  const evidence = (stated: string): OwnerEvidence => ({
    contractVersion: CONTRACT_VERSION,
    observedAt,
    owner: 'DISPATCH',
    reference: `commerce.storefront-registry.api.storefront-dispatch-time:${stated}`,
  });
  return Match.value(answer).pipe(
    Match.discriminatorsExhaustive('outcome')({
      NOT_STATED: () => ({ _tag: 'Absent' as const, evidence: evidence('NOT_STATED'), reason: 'NOT_FOUND' as const }),
      STATED: ({ dispatchDays, statedFor }) => ({
        _tag: 'Usable' as const,
        evidence: evidence(`${statedFor}:${dispatchDays}`),
        value: { answeredFor: request, fact: { dispatchDays } },
      }),
      UNAVAILABLE: () => unverifiable('OWNER_UNAVAILABLE', 'The Storefront Registry cannot state the dispatch time'),
    }),
  );
};

/** The port over the Storefront Registry's statement. */
export const dispatchPortWith = (acquire?: OwnerCallAcquirer) =>
  Layer.succeed(DispatchPort, {
    dispatch: Effect.fn('StorefrontDispatchOwner.dispatch')(
      function* dispatch(request: OfferFactRequest) {
        const caller = yield* OwnerReadAuthority;
        if (Option.isNone(caller)) {
          return unverifiable('NOT_ADMITTED', 'The dispatch time was asked without a caller an owner admits');
        }
        const { scope, selection } = request;
        const question = yield* Schema.decodeUnknownEffect(StorefrontDispatchTimeRequestSchema)({
          storefrontAppId: scope.application.storefrontAppId,
          storefrontApplicationId: scope.application.storefrontApplicationId,
          variantId: selection.variantId,
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'The dispatch time cannot be asked about this offer')),
          ),
        );
        const answer = yield* ownerCallsFor(caller.value, acquire)
          .dispatchTime(question)
          .pipe(
            Effect.tapError(({ failure }) =>
              Effect.logWarning('The dispatch time could not be asked').pipe(Effect.annotateLogs({ failure })),
            ),
            Effect.mapError(({ reason }) => unverifiable(reason, 'The Storefront Registry did not answer')),
          );
        return outcomeOf(request, answer, yield* trustedNow.pipe(Effect.orDie));
      },
      Effect.catchTag('Unverifiable', Effect.succeed),
    ),
  });
