import { RESEND_CALLBACK_MAXIMUM_BYTES } from '@app/messaging-adapter/resend-callback';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Context, Option, Stream } from 'effect';
import { HttpEffect, HttpServerResponse } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';

import { communicationsApi } from '../../shared/api.ts';
import {
  ProviderWebhookNotFoundProblemSchema,
  ProviderWebhookRejectedProblemSchema,
  ProviderWebhookUnavailableProblemSchema,
} from '../../shared/provider-webhook-api.ts';
import { containDefect } from '../../src/domain/handoff/defect-containment.ts';
import { receiveResendCallback } from '../../src/integrations/resend/resend-webhook.service.ts';
import { PROVIDER_WEBHOOK_MEDIA_TYPE_HEADER, providerWebhookEnabled } from './ingress.ts';
import { refusalLogThrottleLive } from './refusal-log-throttle.ts';

/**
 * The HTTP seam of `receiveResendCallback`. The route is public and everything in a request is hostile: a success is
 * answered only when the program acknowledges, every other answer is non-2xx so the provider delivers the event again,
 * and no reply or log line carries anything of the request. What bounds a request here is its method, its content type
 * and the bytes read, before the framework buffers anything (`ingress.ts`); the refusal lines an anonymous caller causes
 * are throttled; how often anyone may call is for the ingress in front of the deployment, so the route is mounted only
 * when the deployment turns it on.
 */

const rejected = ProviderWebhookRejectedProblemSchema.make({
  detail: 'The notification was not accepted.',
  status: ProviderWebhookRejectedProblemSchema.fields.status.literal,
  title: 'Notification rejected',
  type: 'https://ontos.dev/problems/provider-notification-rejected',
});
const notFound = ProviderWebhookNotFoundProblemSchema.make({
  detail: 'The requested notification route does not exist.',
  status: ProviderWebhookNotFoundProblemSchema.fields.status.literal,
  title: 'Notification route not found',
  type: 'https://ontos.dev/problems/provider-notification-route-not-found',
});
const unavailable = ProviderWebhookUnavailableProblemSchema.make({
  detail: 'The notification was not taken over. Deliver it again.',
  retryable: true,
  status: ProviderWebhookUnavailableProblemSchema.fields.status.literal,
  title: 'Notification not taken over',
  type: 'https://ontos.dev/problems/provider-notification-not-taken-over',
});

/** The one content type Resend sends, as the framework hook moved it; a request that skipped the hook has none. */
const isJson = (contentType: string | undefined) =>
  contentType?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';

const joined = (chunks: readonly Uint8Array[], size: number): Uint8Array => {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

/** The body exactly as received, or none above the cap: reading stops at the chunk that passes it. */
const boundedBody = Effect.fnUntraced(function* boundedBody(request: HttpServerRequest.HttpServerRequest) {
  if (Number(request.headers['content-length']) > RESEND_CALLBACK_MAXIMUM_BYTES) {
    return Option.none<Uint8Array>();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  yield* Stream.runForEachWhile(request.stream, (chunk) =>
    Effect.sync(() => {
      size += chunk.length;
      chunks.push(chunk);
      return size <= RESEND_CALLBACK_MAXIMUM_BYTES;
    }),
  );
  return size > RESEND_CALLBACK_MAXIMUM_BYTES ? Option.none<Uint8Array>() : Option.some(joined(chunks, size));
});

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  response.pipe(HttpServerResponse.setHeader('cache-control', 'no-store'), Effect.succeed),
);

const receive = Effect.fn('ProviderWebhook.resend')(function* receive(
  routeKey: string,
  request: HttpServerRequest.HttpServerRequest,
) {
  yield* noStore;
  if (!isJson(request.headers[PROVIDER_WEBHOOK_MEDIA_TYPE_HEADER])) {
    return HttpServerResponse.empty({ status: 415 });
  }
  // a body that cannot be read is a defect like any other, answered below
  const rawBody = yield* boundedBody(request).pipe(Effect.orDie);
  if (Option.isNone(rawBody)) {
    return HttpServerResponse.empty({ status: 413 });
  }
  yield* receiveResendCallback({
    headers: {
      id: request.headers['svix-id'],
      signature: request.headers['svix-signature'],
      timestamp: request.headers['svix-timestamp'],
    },
    rawBody: rawBody.value,
    routeKey,
  }).pipe(
    Effect.catchTags({
      ProviderEvidenceNotTakenOver: () => Effect.fail(unavailable),
      ResendCallbackRejected: () => Effect.fail(rejected),
      ResendWebhookRouteUnknown: () => Effect.fail(notFound),
    }),
  );
  return HttpServerResponse.empty({ status: 200 });
});

/** The route of a deployment that has not turned it on: as absent as an unknown route, and nothing of it is read. */
const absent = noStore.pipe(Effect.andThen(Effect.fail(notFound)));

/** Whether this assembly mounts the route: read once, when the assembly is built (`providerWebhookEnabled`). */
class ProviderWebhookRoute extends Context.Service<ProviderWebhookRoute, { readonly enabled: boolean }>()(
  '@app/communications/api/provider-webhook/handlers/ProviderWebhookRoute',
) {}

const providerWebhookRouteLive = Layer.effect(
  ProviderWebhookRoute,
  providerWebhookEnabled.pipe(Effect.map((enabled) => ({ enabled }))),
);

const answer = (routeKey: string, request: HttpServerRequest.HttpServerRequest) =>
  ProviderWebhookRoute.pipe(
    Effect.flatMap(({ enabled }) => (enabled ? receive(routeKey, request) : absent)),
    // a defect can hold the body or a credential: only its code and safe kinds are said, and the provider comes back
    containDefect('PROVIDER_WEBHOOK_DEFECT', () => unavailable),
  );

export const providerWebhookApiLive = HttpApiBuilder.group(
  communicationsApi,
  'providerWebhooks',
  (handlers) => handlers.handleRaw('resend', ({ params, request }) => answer(params.routeKey, request)),
  // the refusal lines an anonymous caller can cause are throttled across the requests of one assembly
).pipe(Layer.provide(refusalLogThrottleLive), Layer.provide(providerWebhookRouteLive));
