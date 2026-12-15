import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import { Cause, Effect, Predicate } from 'effect';
import { HttpServerError } from 'effect/http';

import { channelDiagnosticContext } from './channel-telemetry.ts';
import { ChannelRequestIdentity, annotateWithRequestIdentity } from './request-identity-seam.ts';
import type { ChannelRouteKey } from './channel-routes.ts';

export const isBodyTooLarge = <Failure>(failure: Failure): boolean =>
  HttpServerError.isHttpServerError(failure) &&
  Predicate.isTagged(failure.reason, 'RequestParseError') &&
  failure.reason.reason === 'BodyTooLarge';

const answerDefect = Effect.fn('HttpErrorSeam.answerDefect')(function* answerChannelDefect(
  routeKey: ChannelRouteKey | 'unmatched',
  cause: Cause.Cause<unknown>,
) {
  const { correlationId } = yield* ChannelRequestIdentity;
  const tooLarge = cause.reasons.some((reason) => Cause.isDieReason(reason) && isBodyTooLarge(reason.defect));
  if (!tooLarge) {
    const reasons = cause.reasons.map((reason) => reason._tag);
    yield* annotateWithRequestIdentity(
      Effect.logError('Unexpected Commerce storefront defect').pipe(Effect.annotateLogs({ reasons, routeKey })),
    );
  }
  const code = tooLarge ? 'REQUEST_TOO_LARGE' : 'INTERNAL_ERROR';
  return yield* Effect.fail(yield* makeStorefrontProblem({ code }, correlationId));
});

/**
 * The outer HTTP seam of the edge. A body over the platform limit, which payload decoding raises as
 * a defect, is the declared 413. Every other defect is the sanitized internal problem: defect values
 * can contain credentials or payloads, so only the classes of the cause reasons are logged. Typed
 * failures and interruption pass through.
 */
export const sanitizeChannelDefect =
  (routeKey: ChannelRouteKey | 'unmatched') =>
  <Value, Failure, Requirements>(handler: Effect.Effect<Value, Failure, Requirements>) =>
    handler.pipe(
      Effect.catchCauseIf(Cause.hasDies, (cause) => answerDefect(routeKey, cause)),
      Effect.provideContext(channelDiagnosticContext(routeKey)),
    );
