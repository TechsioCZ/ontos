import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { OutboxWake } from '@app/core-runtime/outbox/worker';
import { DateTime, Effect, Layer } from 'effect';

import { canonicalSliceUuid } from '../slice/identity.ts';
import { discoveryProjectionWorker } from '../run/registration.ts';

import { ProjectionContinuationWake } from './notice.ts';

/**
 * The seller's continuation is the pending delivery of the runner worker whose wake names that seller.
 * Core moves its due time earlier (earliest wins) and never publishes a message or creates a delivery.
 */
export const ProjectionContinuationWakeLive = Layer.effect(
  ProjectionContinuationWake,
  Effect.gen(function* makeProjectionContinuationWake() {
    const wake = yield* OutboxWake;
    return {
      advance: ({ legalEntityId, tenantId, wakeAtMs }) =>
        wake
          .advance({
            consumerModuleKey: discoveryProjectionWorker.producerModuleKey,
            payloadEquals: { sellingLegalEntityId: canonicalSliceUuid(legalEntityId) },
            producerModuleKey: discoveryProjectionWorker.producerModuleKey,
            tenantId,
            topic: discoveryProjectionWorker.topic,
            wakeAt: DateTime.toDateUtc(DateTime.makeUnsafe(wakeAtMs)),
            workerKey: discoveryProjectionWorker.workerKey,
          })
          .pipe(
            Effect.asVoid,
            Effect.mapError(
              (cause) =>
                new CoreSearchProjectionUnavailable({
                  cause,
                  code: 'core_search_projection_unavailable',
                  reason: 'Projection continuation wake could not be recorded',
                }),
            ),
          ),
    };
  }),
);
