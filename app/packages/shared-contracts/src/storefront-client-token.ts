import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, Schema } from '@modern-js/bff-effect/effect-client';

import { GATEWAY_ASSERTION_TTL_SECONDS } from './gateway-context.ts';
import { problemDetailsContentType, problemDetailsFields } from './problem-details.ts';

/*
 * The OAuth 2.0 Client Credentials token endpoint of the Commerce Storefront API (RFC 6749 4.4), served by Shell.
 * The client authenticates with `Authorization: Basic` only. Every refusal carries both the RFC 6749 `error`
 * member and Problem Details members.
 */

/** RFC 6749 4.4.2 parameters plus the `legal_entity_id` extension; unknown parameters are ignored. */
export const StorefrontClientTokenRequestSchema = Schema.Struct({
  client_id: Schema.optionalKey(Schema.String),
  /** Declared only to refuse it: the secret travels in the `Authorization` header. */
  client_secret: Schema.String.pipe(Schema.Redacted, Schema.optionalKey),
  grant_type: Schema.optionalKey(Schema.String),
  legal_entity_id: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  /** Only recognized to reject application overrides. The authenticated client binding determines the application. */
  storefront_application_id: Schema.optionalKey(Schema.String),
}).pipe(HttpApiSchema.asFormUrlEncoded());

export const StorefrontClientTokenResponseSchema = Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1)),
  expires_in: Schema.Literal(GATEWAY_ASSERTION_TTL_SECONDS),
  token_type: Schema.Literal('Bearer'),
});

export const StorefrontClientTokenRejectedProblemSchema = Schema.TaggedStruct('StorefrontClientTokenRejectedProblem', {
  ...problemDetailsFields,
  error: Schema.Literals(['invalid_request', 'invalid_scope', 'unauthorized_client', 'unsupported_grant_type']),
  status: Schema.Literal(400),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(400));
export const StorefrontClientTokenInvalidClientProblemSchema = Schema.TaggedStruct(
  'StorefrontClientTokenInvalidClientProblem',
  { ...problemDetailsFields, error: Schema.Literal('invalid_client'), status: Schema.Literal(401) },
).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(401));
export const StorefrontClientTokenThrottledProblemSchema = Schema.TaggedStruct(
  'StorefrontClientTokenThrottledProblem',
  {
    ...problemDetailsFields,
    error: Schema.Literal('temporarily_unavailable'),
    retryAfterSeconds: Schema.Int,
    status: Schema.Literal(429),
  },
).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(429));
export const StorefrontClientTokenUnavailableProblemSchema = Schema.TaggedStruct(
  'StorefrontClientTokenUnavailableProblem',
  {
    ...problemDetailsFields,
    error: Schema.Literal('temporarily_unavailable'),
    retryable: Schema.Literal(true),
    status: Schema.Literal(503),
  },
).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(503));

export const storefrontClientTokenProblems = [
  StorefrontClientTokenRejectedProblemSchema,
  StorefrontClientTokenInvalidClientProblemSchema,
  StorefrontClientTokenThrottledProblemSchema,
  StorefrontClientTokenUnavailableProblemSchema,
] as const;

export const StorefrontClientTokenApiGroup = HttpApiGroup.make('storefrontClientToken').add(
  HttpApiEndpoint.post('issueStorefrontClientToken', '/auth/oauth2/token', {
    error: storefrontClientTokenProblems,
    headers: Schema.Struct({ authorization: Schema.String.pipe(Schema.Redacted, Schema.optionalKey) }),
    payload: StorefrontClientTokenRequestSchema,
    success: StorefrontClientTokenResponseSchema,
  }),
);

export const StorefrontClientTokenApi = HttpApi.make('shellStorefrontClientTokenApi').add(
  StorefrontClientTokenApiGroup,
);
