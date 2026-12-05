import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { HttpApiSchema, OpenApi } from 'effect/http-api';

/**
 * The public provider webhook of the Messaging Adapter (#1651, #1652, #1655), the one approved inbound boundary of this
 * module (D22 OD-2): no OntOS credential, no gateway, no generated client. Authenticity is the provider's signature over
 * the exact request bytes, so the body is declared nowhere here: the handler reads it itself, under its own cap, and
 * nothing decodes or re-encodes it. Every reply is closed and echoes nothing of the request.
 */

export const ProviderWebhookRejectedProblemSchema = makeProblemDetailsSchema('ProviderWebhookRejectedProblem', 400);
export const ProviderWebhookNotFoundProblemSchema = makeProblemDetailsSchema('ProviderWebhookNotFoundProblem', 404);
export const ProviderWebhookUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'ProviderWebhookUnavailableProblem',
  503,
);

/** Headers are read by the handler, never decoded here. */
const resendEndpoint = HttpApiEndpoint.post('resend', '/communications/provider-notifications/resend/:routeKey', {
  error: [
    ProviderWebhookRejectedProblemSchema,
    ProviderWebhookNotFoundProblemSchema,
    ProviderWebhookUnavailableProblemSchema,
  ],
  // opaque: the configured routes decide, so any other value is simply an unknown route
  params: { routeKey: Schema.String },
  success: HttpApiSchema.Empty(200),
});

export const ProviderWebhookApi = HttpApi.make('CommunicationsProviderWebhookApi').add(
  HttpApiGroup.make('providerWebhooks')
    // a provider's callback is no part of this module's callable surface
    .annotate(OpenApi.Exclude, true)
    // the signature is no attribute of the endpoint's server span
    .annotate(HttpApi.RedactedNames, { headers: ['svix-signature'] })
    .add(resendEndpoint),
);
