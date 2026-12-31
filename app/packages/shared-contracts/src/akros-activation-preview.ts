import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  Schema,
  makeEffectHttpApiClient,
} from '@modern-js/bff-effect/effect-client';
import { Effect } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { problemDetailsContentType, problemDetailsFields } from './problem-details.ts';

/** The rendered activation e-mail without a link or customer data; only its nominal sending time varies. */
export const AkrosActivationPreviewSchema = Schema.Struct({ html: Schema.String, subject: Schema.String });

export const EmailPreviewAuthenticationProblemSchema = Schema.TaggedStruct('EmailPreviewAuthenticationProblem', {
  ...problemDetailsFields,
  error: Schema.Literal('authentication_required'),
  status: Schema.Literal(401),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(401));
export const EmailPreviewForbiddenProblemSchema = Schema.TaggedStruct('EmailPreviewForbiddenProblem', {
  ...problemDetailsFields,
  error: Schema.Literal('forbidden'),
  status: Schema.Literal(403),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(403));
export const EmailPreviewUnavailableProblemSchema = Schema.TaggedStruct('EmailPreviewUnavailableProblem', {
  ...problemDetailsFields,
  error: Schema.Literal('email_unavailable'),
  retryable: Schema.Literal(true),
  status: Schema.Literal(503),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(503));
export const EmailPreviewProblemSchema = Schema.Union([
  EmailPreviewAuthenticationProblemSchema,
  EmailPreviewForbiddenProblemSchema,
  EmailPreviewUnavailableProblemSchema,
]);
export type EmailPreviewProblem = typeof EmailPreviewProblemSchema.Type;

/**
 * The e-mail owner renders the message and the Shell serves it to a signed-in member of the AKROS company, so a
 * module can show the exact e-mail without depending on the package that sends it.
 */
export const EmailPreviewsApi = HttpApi.make('EmailPreviewsApi').add(
  HttpApiGroup.make('emailPreviews').add(
    HttpApiEndpoint.get('akrosActivationPreview', '/email/previews/akros-activation', {
      error: [
        EmailPreviewAuthenticationProblemSchema,
        EmailPreviewForbiddenProblemSchema,
        EmailPreviewUnavailableProblemSchema,
      ],
      query: {
        // Epoch milliseconds up to the year 2100.
        sentAt: Schema.FiniteFromString.check(
          Schema.isInt(),
          Schema.isBetween({ maximum: 4_102_444_800_000, minimum: 1 }),
        ),
      },
      success: AkrosActivationPreviewSchema,
    }),
  ),
);

const previewClient = makeEffectHttpApiClient(EmailPreviewsApi, {
  transformClient: HttpClient.mapRequest((request) => HttpClientRequest.prependUrl(request, '/shell-super-app-api')),
});

/** Schema-derived Shell client. Interruption cancels the read; it can never send an e-mail. */
export const readAkrosActivationPreview = Effect.fn('EmailPreviews.akrosActivation')(function* readPreview(
  sentAt: number,
) {
  const client = yield* previewClient;
  return yield* client.emailPreviews.akrosActivationPreview({ query: { sentAt } });
});
