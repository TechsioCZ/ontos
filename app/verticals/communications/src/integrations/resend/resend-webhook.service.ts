import { ProviderObservationInputSchema } from '@app/communications-contracts/message-handoff';
import type { ProviderObservationInput } from '@app/communications-contracts/message-handoff';
import { readResendCallback, verifyResendCallback } from '@app/messaging-adapter/resend-callback';
import type { ResendCallbackHeaders } from '@app/messaging-adapter/resend-callback';
import type { ResendWebhookRoute } from '@app/messaging-adapter/webhook-routes';
import { Cause, DateTime, Effect, Exit, Match, Option, Schema } from 'effect';

import { deterministicUuid } from '../../domain/intake/identity.ts';
import { ProviderEvidenceIngest, ProviderEvidenceNotTakenOver } from './resend-evidence-ingest.ts';
import { resendWebhookRouteOf } from './resend-webhook-routes.ts';

/**
 * What Communications does with one Resend callback (#1651, #1652, #1653, #1655): route, verify, read, hand over,
 * answer. It is the whole program behind the public provider webhook route (`api/provider-webhook/handlers.ts`).
 *
 * A success is the only answer a route may acknowledge: the ingest Action committed (any of its outcomes, or the same
 * invocation committed before), or the verified event is deliberately no evidence, unqualified evidence, or can never be
 * read (said once, without its body, and not delivered again). Every failure must be answered with a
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
  { routeKey, tenantId }: ResendWebhookRoute,
) {
  const ingest = yield* ProviderEvidenceIngest;
  const idempotencyKey = yield* invocationKeyOf(observation);
  const receipt = yield* ingest.ingest(observation, { idempotencyKey, tenantId }).pipe(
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
  const { routeKey } = route;
  const reading = yield* verifyResendCallback({
    headers,
    rawBody,
    receivedAt,
    secrets: route.signingSecrets,
  }).pipe(
    Effect.map((verified) => readResendCallback(verified, route)),
    Effect.tapError(({ reason }) =>
      Effect.logWarning('PROVIDER_CALLBACK_REFUSED').pipe(Effect.annotateLogs({ reason, routeKey })),
    ),
  );
  return yield* Match.value(reading).pipe(
    Match.discriminatorsExhaustive('kind')({
      IGNORED: (ignoredReading) =>
        Effect.logInfo('PROVIDER_CALLBACK_IGNORED').pipe(
          Effect.annotateLogs({ reason: ignoredReading.reason, routeKey }),
          Effect.as(ignoredReading),
        ),
      OBSERVATION: ({ observation }) => handOver(observation, route),
      // authentic evidence of the attempt that the owner contract cannot say yet (#1653 GOLD AC6, handoff to #1402/#1396)
      UNQUALIFIED: (unqualified) =>
        Effect.logWarning('PROVIDER_EVIDENCE_UNQUALIFIED').pipe(
          Effect.annotateLogs({
            attemptId: unqualified.attemptId,
            eventType: unqualified.eventType,
            reason: unqualified.reason,
            routeKey,
          }),
          Effect.as(unqualified),
        ),
      // an authentic poison event is acknowledged, so it is not redelivered until the provider disables the endpoint; this
      // bounded record carries its known type, the failure tag, the route and the time, never the body (T3-28)
      UNREADABLE: (unreadable) =>
        Effect.logWarning('PROVIDER_CALLBACK_UNREADABLE').pipe(
          Effect.annotateLogs({
            eventType: unreadable.eventType ?? 'UNKNOWN',
            failure: unreadable.failure,
            recordedAt: DateTime.formatIso(receivedAt),
            routeKey,
          }),
          Effect.as(unreadable),
        ),
    }),
  );
});

export const receiveResendCallback = Effect.fn('ResendWebhook.receive')(function* receive(
  request: ResendWebhookRequest,
) {
  const route = yield* resendWebhookRouteOf(request.routeKey);
  if (Option.isNone(route)) {
    return yield* new ResendWebhookRouteUnknown({});
  }
  // the expected failures travel as a value, so what leaves as a failure is only a defect or a shutdown
  const exit = yield* receiveOnRoute(request, route.value).pipe(Effect.result, Effect.exit);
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
