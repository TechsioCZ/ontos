import type { ProviderObservationInput } from '@app/communications-contracts/message-handoff';
import {
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '@app/core-runtime/modules/active-application-composition';
import { Effect, Random, Schema } from 'effect';
import type { Redacted } from 'effect';

import { executeIngestProviderObservationWithAuthorization } from '../api/ingest-provider-observation-action-client.ts';
import { safeCauseOf } from '../domain/intake/safe-cause.ts';
import { ownApiCall, OwnApiNotConfigured } from './own-api-gateway.ts';

/**
 * The Messaging Adapter workload's way into Communications (#1622): its managed API key, bound to an integration
 * principal of ONE Tenant for `communications.core.messaging-adapter`, buys a Shell assertion and calls the public ingest
 * Action. The key alone decides the Tenant: the Tenant inside the observation is a claim the Action checks against it,
 * never a way to choose one. There is no other route, no direct write and no fallback credential.
 */

/**
 * `INGEST_NOT_CONFIGURED`: an address variable is missing or unusable. `INGEST_UNAVAILABLE`: nothing is known to be
 * committed (a refused key or workload, an inactive module, an outage, an uncertain commit). The same observation may be
 * handed over again: Communications recognises it as a DUPLICATE.
 */
export class ProviderObservationNotCommitted extends Schema.TaggedError<ProviderObservationNotCommitted>()(
  'ProviderObservationNotCommitted',
  { code: Schema.Literals(['INGEST_NOT_CONFIGURED', 'INGEST_UNAVAILABLE']), reason: Schema.String },
) {}

const notCommitted = (code: ProviderObservationNotCommitted['code'], cause: unknown) =>
  Object.defineProperty(
    new ProviderObservationNotCommitted({ code, reason: 'The provider observation was not handed to Communications' }),
    'cause',
    { enumerable: false, value: safeCauseOf(cause) },
  );

export interface ProviderObservationSubmission {
  /** The ingest credential of the Tenant the VERIFIED provider account belongs to. */
  readonly apiKey: Redacted.Redacted;
  readonly observation: ProviderObservationInput;
  readonly requestCorrelation: string;
}

/**
 * Hands ONE qualified observation to Communications and answers the Action's outcome. Replays are Communications' own:
 * equal content is a DUPLICATE, another content under the same provider event is a CONFLICT. Every handover has its own
 * idempotency key, because Core replays a recorded denial for its key and the evidence would be lost for good.
 */
export const submitProviderObservation = Effect.fn('Communications.submitProviderObservation')(function* submit({
  apiKey,
  observation,
  requestCorrelation,
}: ProviderObservationSubmission) {
  const compositions = yield* ActiveApplicationCompositionService;
  const snapshot = yield* loadActiveApplicationComposition(compositions).pipe(
    Effect.mapError((cause) => notCommitted('INGEST_UNAVAILABLE', cause)),
  );
  const own = yield* ownApiCall({
    apiKey,
    compositionRevision: snapshot.composition.revision,
    requestCorrelation,
  }).pipe(
    Effect.mapError((cause) =>
      notCommitted(Schema.is(OwnApiNotConfigured)(cause) ? 'INGEST_NOT_CONFIGURED' : 'INGEST_UNAVAILABLE', cause),
    ),
  );
  const high = yield* Random.nextInt;
  const low = yield* Random.nextInt;
  return yield* executeIngestProviderObservationWithAuthorization(observation, own.authorization, requestCorrelation, {
    baseUrl: own.baseUrl,
    compositionRevision: own.compositionRevision,
    idempotencyKey: `provider-observation:${String(high)}.${String(low)}`,
  }).pipe(
    Effect.map(({ outcome }) => outcome),
    Effect.mapError((cause) => notCommitted('INGEST_UNAVAILABLE', cause)),
  );
});
