import {
  StorefrontClientTokenInvalidClientProblemSchema,
  StorefrontClientTokenRejectedProblemSchema,
  StorefrontClientTokenThrottledProblemSchema,
  StorefrontClientTokenUnavailableProblemSchema,
} from '@app/shared-contracts/storefront-client-token';
import { HttpEffect } from '@modern-js/bff-effect/effect-edge';
import { Effect, Match } from 'effect';
import { HttpServerResponse } from 'effect/http';

import type { StorefrontClientTokenRefusal } from './token.ts';

const PROBLEM_TYPE_PREFIX = 'https://ontos.dev/problems/storefront-client-token-';

const rejected = (error: (typeof StorefrontClientTokenRejectedProblemSchema.Type)['error'], detail: string) =>
  StorefrontClientTokenRejectedProblemSchema.make({
    detail,
    error,
    status: StorefrontClientTokenRejectedProblemSchema.fields.status.literal,
    title: 'Token request refused',
    type: `${PROBLEM_TYPE_PREFIX}${error.replaceAll('_', '-')}`,
  });

export const invalidTokenRequestProblem = rejected('invalid_request', 'The token request is invalid.');

export const unavailableTokenProblem = StorefrontClientTokenUnavailableProblemSchema.make({
  detail: 'A token cannot be issued at the moment.',
  error: 'temporarily_unavailable',
  retryable: true,
  status: StorefrontClientTokenUnavailableProblemSchema.fields.status.literal,
  title: 'Token issuance unavailable',
  type: `${PROBLEM_TYPE_PREFIX}temporarily-unavailable`,
});

const invalidClientProblem = StorefrontClientTokenInvalidClientProblemSchema.make({
  detail: 'Client authentication failed.',
  error: 'invalid_client',
  status: StorefrontClientTokenInvalidClientProblemSchema.fields.status.literal,
  title: 'Client authentication failed',
  type: `${PROBLEM_TYPE_PREFIX}invalid-client`,
});

const throttledProblem = (retryAfterSeconds: number) =>
  StorefrontClientTokenThrottledProblemSchema.make({
    detail: 'Too many token requests. Retry later.',
    error: 'temporarily_unavailable',
    retryAfterSeconds,
    status: StorefrontClientTokenThrottledProblemSchema.fields.status.literal,
    title: 'Token requests throttled',
    type: `${PROBLEM_TYPE_PREFIX}throttled`,
  });

const setHeader = (name: string, value: string) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    response.pipe(HttpServerResponse.setHeader(name, value), Effect.succeed),
  );

export const failThrottled = (retryAfterSeconds: number) =>
  setHeader('retry-after', String(retryAfterSeconds)).pipe(
    Effect.andThen(Effect.fail(throttledProblem(retryAfterSeconds))),
  );

/** RFC 6749 5.2: a failed client authentication names the scheme the endpoint accepts. */
const failInvalidClient = setHeader('www-authenticate', 'Basic realm="ontos-storefront", charset="UTF-8"').pipe(
  Effect.andThen(Effect.fail(invalidClientProblem)),
);

export const failTokenRefusal = (refusal: StorefrontClientTokenRefusal) =>
  Match.value(refusal.error).pipe(
    Match.when('invalid_client', () => failInvalidClient),
    Match.when('invalid_request', () => Effect.fail(invalidTokenRequestProblem)),
    Match.when('invalid_scope', () => Effect.fail(rejected('invalid_scope', 'Scopes are not supported.'))),
    Match.when('unauthorized_client', () =>
      Effect.fail(rejected('unauthorized_client', 'The client may not obtain a storefront access token.')),
    ),
    Match.when('unsupported_grant_type', () =>
      Effect.fail(rejected('unsupported_grant_type', 'Only client_credentials is supported.')),
    ),
    Match.when('temporarily_unavailable', () =>
      refusal.retryAfterSeconds === undefined
        ? Effect.fail(unavailableTokenProblem)
        : failThrottled(refusal.retryAfterSeconds),
    ),
    Match.exhaustive,
  );
