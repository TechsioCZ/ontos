import { PublicationAvailabilityRequestSchema } from '@app/availability-contracts/publication-availability';
import type { PublicationAvailabilityResponse } from '@app/availability-contracts/publication-availability';
import { Effect, Layer, Match, Option, Schema } from 'effect';

import { AvailabilityPort } from '../../ports/availability.ts';
import type { OfferFactRequest } from '../../ports/offer-fact.ts';
import type { OwnerEvidence } from '../../ports/outcomes.ts';
import { OwnerReadAuthority } from '../authority.ts';
import { catalogSelectionOf, unverifiable } from '../catalog/source.ts';
import { ownerCallsFor } from '../clients.ts';
import type { OwnerCallAcquirer } from '../clients.ts';

/*
 * Whether one offer can be had now (#1722, #1731, #1745). Availability owns the answer and asks the Market, the Catalog,
 * Assortment and Inventory for the publication context of the feed: no Guest, buyer or cart takes part. An offer it says
 * nobody may get is left out; what it cannot tell stays unknown and is never written as in or out of stock.
 */

const CONTRACT_VERSION = '1';

const evidenceOf = ({ observedAt, outcome, reason, validUntil }: PublicationAvailabilityResponse): OwnerEvidence => {
  const stated = {
    contractVersion: CONTRACT_VERSION,
    observedAt,
    owner: 'AVAILABILITY' as const,
    reference: `commerce.availability.api.publication-availability:${outcome}:${reason}`,
  };
  return validUntil === undefined ? stated : { ...stated, validUntil };
};

const outcomeOf = (request: OfferFactRequest, answer: PublicationAvailabilityResponse) => {
  const evidence = evidenceOf(answer);
  const stated = (state: 'AVAILABLE' | 'INDETERMINATE' | 'UNAVAILABLE') => ({
    _tag: 'Usable' as const,
    evidence,
    value: { answeredFor: request, fact: { state } },
  });
  const absent = <Reason extends 'NOT_FOUND' | 'NOT_PUBLIC' | 'NOT_SELLABLE'>(absence: Reason) => ({
    _tag: 'Absent' as const,
    evidence,
    reason: absence,
  });
  return Match.value(answer.outcome).pipe(
    Match.when('AVAILABLE', () => stated('AVAILABLE')),
    Match.when('UNAVAILABLE', () => stated('UNAVAILABLE')),
    Match.when('INDETERMINATE', () =>
      answer.reason === 'OWNER_UNAVAILABLE'
        ? unverifiable('OWNER_UNAVAILABLE', 'Availability could not ask an owner it rests on')
        : stated('INDETERMINATE'),
    ),
    Match.when('NOT_OFFERED', () => {
      if (answer.reason === 'NOT_FOUND') {
        return absent('NOT_FOUND');
      }
      return answer.reason === 'NOT_SELLABLE' ? absent('NOT_SELLABLE') : absent('NOT_PUBLIC');
    }),
    Match.exhaustive,
  );
};

/** The port over Availability's publication answer. */
export const availabilityPortWith = (acquire?: OwnerCallAcquirer) =>
  Layer.succeed(AvailabilityPort, {
    availability: Effect.fn('AvailabilityOwner.availability')(
      function* availability(request: OfferFactRequest) {
        const caller = yield* OwnerReadAuthority;
        if (Option.isNone(caller)) {
          return unverifiable('NOT_ADMITTED', 'Availability was asked without a caller an owner admits');
        }
        const { scope, selection } = request;
        const question = yield* Schema.decodeUnknownEffect(PublicationAvailabilityRequestSchema)({
          channel: scope.channel,
          marketId: scope.commercial.marketId,
          quantity: { amount: selection.quantity.amount, unit: selection.quantity.unit },
          selection: catalogSelectionOf(selection),
          storefrontAppId: scope.application.storefrontAppId,
          storefrontApplicationId: scope.application.storefrontApplicationId,
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'Availability cannot be asked about this offer')),
          ),
        );
        const answer = yield* ownerCallsFor(caller.value, acquire)
          .publicationAvailability(question, scope.commercial.sellingLegalEntityId)
          .pipe(
            Effect.tapError(({ failure }) =>
              Effect.logWarning('Availability could not be asked').pipe(Effect.annotateLogs({ failure })),
            ),
            Effect.mapError(({ reason }) => unverifiable(reason, 'Availability did not answer')),
          );
        return outcomeOf(request, answer);
      },
      Effect.catchTag('Unverifiable', Effect.succeed),
    ),
  });
