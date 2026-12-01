import { ProviderObservationInputSchema } from '@app/communications-contracts/message-handoff';
import type { ProviderObservationInput } from '@app/communications-contracts/message-handoff';
import { readResendCallback, verifyResendCallback } from '@app/messaging-adapter/resend-callback';
import type { ResendCallbackHeaders } from '@app/messaging-adapter/resend-callback';
import type { ResendWebhookRoute } from '@app/messaging-adapter/webhook-routes';
import { Cause, DateTime, Effect, Exit, Option, Schema } from 'effect';

import { deterministicUuid } from '../../domain/intake/identity.ts';
import { ProviderEvidenceIngest, ProviderEvidenceNotTakenOver } from './resend-evidence-ingest.ts';
import { resendWebhookRouteOf } from './resend-webhook-routes.ts';

/**
 * What Communications does with one Resend callback (#1651, #1652, #1653, #1655): route, verify, read, hand over,
 * answer. It is the whole program behind an inbound route; NO route calls it yet (the public boundary is not approved,
 * D22 OD-2).
 *
 * A success is the only answer a route may acknowledge: the ingest Action committed (any of its outcomes, or the same
 * invocation committed before), or the verified event is deliberately no evidence. Every failure must be answered with a
 * non-2xx status, so the provider keeps the event and delivers it again; nothing is kept here and nothing is ever sent.
 */

const unknownRouteContract = Schema.TaggedStruct('ResendWebhookRouteUnknown', {});

/** No usable route has this key; the request is not read at all. */
export const ResendWebhookRouteUnknown = Schema.TaggedError<typeof unknownRouteContract.Type>()(
  'ResendWebhookRouteUnknown',
  {},
);

export interface ResendWebhookRequest {
  readonly headers: ResendCallbackHeaders;
  /** The body exactly as received; the route reads at most `RESEND_CALLBACK_MAXIMUM_BYTES` of it. */
  readonly rawBody: Uint8Array;
  /** The route key of the request path: the only thing of the request that selects configuration. */
  readonly routeKey: string;
}

const encodeObservation = Schema.encodeEffect(Schema.fromJsonString(ProviderObservationInputSchema));

/**
 * The Core invocation identity of one handover: the whole qualified content. The same evidence delivered again is the
 * same invocation; the same event identity with other content is another one, so it reaches the owner and is recorded
 * there as a CONFLICT instead of being swallowed by Core's replay.
 */
export const invocationKeyOf = (observation: ProviderObservationInput) =>
  encodeObservation(observation).pipe(
    Effect.orDie,
    Effect.flatMap((content) => deterministicUuid('communications.provider-callback', content)),
  );

const handOver = Effect.fnUntraced(function* handOver(
  observation: ProviderObservationInput,
  { ingestApiKey, routeKey }: ResendWebhookRoute,
) {
  const ingest = yield* ProviderEvidenceIngest;
  const idempotencyKey = yield* invocationKeyOf(observation);
  const receipt = yield* ingest.ingest(observation, { apiKey: ingestApiKey, idempotencyKey }).pipe(
    Effect.tapError(({ failure, refusedForPrincipal, step }) =>
      Effect.logError(
        refusedForPrincipal === true ? 'PROVIDER_EVIDENCE_REFUSED_FOR_PRINCIPAL' : 'PROVIDER_EVIDENCE_NOT_TAKEN_OVER',
      ).pipe(
        Effect.annotateLogs({
          attemptId: observation.attemptId,
          failure: failure ?? step,
          observationKey: observation.observationKey,
          routeKey,
          step,
        }),
      ),
    ),
  );
  // a committed refusal is acknowledged, so it is said here: nothing else would show that the evidence was not applied
  if (receipt.kind === 'INGESTED' && receipt.outcome !== 'RECORDED' && receipt.outcome !== 'DUPLICATE') {
    yield* Effect.logWarning('PROVIDER_EVIDENCE_NOT_RECORDED').pipe(
      Effect.annotateLogs({ attemptId: observation.attemptId, outcome: receipt.outcome, routeKey }),
    );
  }
  return receipt;
});

const receiveOnRoute = Effect.fnUntraced(function* receiveOnRoute(
  { headers, rawBody }: ResendWebhookRequest,
  route: ResendWebhookRoute,
) {
  const receivedAt = yield* DateTime.now;
  const reading = yield* verifyResendCallback({
    headers,
    rawBody,
    receivedAt,
    secrets: route.signingSecrets,
  }).pipe(
    Effect.flatMap((verified) => readResendCallback(verified, route)),
    Effect.tapError(({ reason }) =>
      Effect.logWarning('PROVIDER_CALLBACK_REFUSED').pipe(Effect.annotateLogs({ reason, routeKey: route.routeKey })),
    ),
  );
  if (reading.kind === 'IGNORED') {
    yield* Effect.logInfo('PROVIDER_CALLBACK_IGNORED').pipe(
      Effect.annotateLogs({ reason: reading.reason, routeKey: route.routeKey }),
    );
    return reading;
  }
  return yield* handOver(reading.observation, route);
});

export const receiveResendCallback = Effect.fn('ResendWebhook.receive')(function* receive(
  request: ResendWebhookRequest,
) {
  const route = yield* resendWebhookRouteOf(request.routeKey);
  if (Option.isNone(route)) {
    return yield* new ResendWebhookRouteUnknown({});
  }
  // the expected failures travel as a value, so what leaves as a failure is only a defect or a shutdown
  const exit = yield* Effect.exit(Effect.result(receiveOnRoute(request, route.value)));
  if (Exit.isSuccess(exit)) {
    return yield* Effect.fromResult(exit.value);
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return yield* Effect.interrupt;
  }
  // a defect can hold the body or a credential: it ends here, before any span does, and only its code is said
  yield* Effect.logError('PROVIDER_CALLBACK_DEFECT').pipe(Effect.annotateLogs({ routeKey: route.value.routeKey }));
  return yield* new ProviderEvidenceNotTakenOver({ step: 'DEFECT' });
});
