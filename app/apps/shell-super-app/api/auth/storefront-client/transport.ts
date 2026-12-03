import { HttpEffect } from '@modern-js/bff-effect/effect-edge';
import { ByteSize, Context, Effect, Layer } from 'effect';
import type { Types } from 'effect';
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApiError } from 'effect/http-api';

import { StorefrontClientTokenBoundary } from './boundary.ts';
import {
  StorefrontClientTokenThrottle,
  loadStorefrontClientTokenLimits,
  storefrontClientTokenSource,
} from './limits.ts';
import type { StorefrontClientTokenLimits } from './limits.ts';
import { failThrottled, invalidTokenRequestProblem, unavailableTokenProblem } from './problems.ts';

const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';

/** Tokens and refusals alike are never stored (RFC 6749 5.1). */
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeader(
      HttpServerResponse.setHeader(response, 'cache-control', 'no-store'),
      'pragma',
      'no-cache',
    ),
  ),
);

export const storefrontClientTokenRequestSource = (
  request: HttpServerRequest.HttpServerRequest,
  limits: StorefrontClientTokenLimits,
): string => storefrontClientTokenSource(request.headers['x-forwarded-for'], limits);

/** Refuses the request by rate, media type and size, reading at most the allowed bytes, before anything decodes it. */
const admitRequestBody = Effect.fn('StorefrontClientToken.admitRequestBody')(function* admitRequestBody(
  limits: StorefrontClientTokenLimits,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  yield* (yield* StorefrontClientTokenThrottle)
    .admitRequest(storefrontClientTokenRequestSource(request, limits), limits)
    .pipe(
      Effect.catchTag('StorefrontClientTokenThrottled', ({ retryAfterSeconds }) => failThrottled(retryAfterSeconds)),
    );
  const contentType = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  const declaredLength = Number(request.headers['content-length'] ?? 0);
  if (contentType !== FORM_CONTENT_TYPE || Number.isNaN(declaredLength) || declaredLength > limits.maxBodyBytes) {
    return yield* Effect.fail(invalidTokenRequestProblem);
  }
  // The read is cached on the request, so decoding sees the same bounded bytes.
  yield* request.arrayBuffer.pipe(Effect.catchTag('HttpServerError', () => Effect.fail(invalidTokenRequestProblem)));
  return yield* Effect.void;
});

/** Shell's defect seam bound to this endpoint: it logs reason classes only. */
export type StorefrontClientTokenDefectRecovery = <Value, Failed, Requirements>(
  effect: Effect.Effect<Value, Failed, Requirements>,
) => Effect.Effect<Value, Failed | typeof unavailableTokenProblem, Requirements>;

/** Configuration that cannot be read leaves no limit to enforce, so the endpoint answers as unavailable. */
export const requireStorefrontClientTokenLimits = loadStorefrontClientTokenLimits.pipe(
  Effect.catchTags({
    ConfigError: () => Effect.fail(unavailableTokenProblem),
    SchemaError: () => Effect.fail(unavailableTokenProblem),
  }),
);

export const storefrontClientTokenBoundaryLayer = (recover: StorefrontClientTokenDefectRecovery) =>
  Layer.effect(
    StorefrontClientTokenBoundary,
    Effect.gen(function* storefrontClientTokenBoundary() {
      const throttle = yield* StorefrontClientTokenThrottle;
      return Effect.fn('StorefrontClientTokenBoundary.apply')(function* applyBoundary(operation) {
        yield* noStore;
        const limits = yield* requireStorefrontClientTokenLimits;
        return yield* admitRequestBody(limits).pipe(
          Effect.provideContext(Context.make(StorefrontClientTokenThrottle, throttle)),
          Effect.andThen(
            operation.pipe(
              Effect.catch((error): Effect.Effect<never, typeof invalidTokenRequestProblem | Types.unhandled> =>
                HttpApiError.HttpApiSchemaError.is(error)
                  ? Effect.fail(invalidTokenRequestProblem)
                  : Effect.fail(error),
              ),
            ),
          ),
          Effect.provideContext(Context.make(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(limits.maxBodyBytes))),
          recover,
        );
      });
    }),
  );
