import { Config, Effect, Layer } from 'effect';
import { HttpMiddleware } from 'effect/http';

/**
 * What runs ahead of the public provider webhook route (#1651, D22 OD-2, AD-10), before the framework touches the request.
 *
 * The BFF framework reads the whole body of every request whose content type contains `application/json` into memory
 * before routing. So for the webhook path the ingress moves the content type into a header of its own: the framework
 * then passes the body on unread, and the route reads it itself, counting bytes and stopping at its cap. The route
 * accepts only a media type the ingress moved, so a request that did not come through here is never read.
 */

/** Every provider notification route shares this path, whatever prefix the deployment mounts the API under. */
const PROVIDER_NOTIFICATIONS_PATH = '/communications/provider-notifications/';

/** Where the ingress puts the request's content type; a value the caller sent here is always overwritten. */
export const PROVIDER_WEBHOOK_MEDIA_TYPE_HEADER = 'x-ontos-provider-webhook-media-type';

/** The deployment flag that mounts the public webhook route. Unset, or not a boolean, the route is absent. */
export const PROVIDER_WEBHOOK_ENABLED_VARIABLE = 'ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED';

/** The path as a router could match it: percent escapes decoded, letter case and repeated slashes ignored. */
const matchedPathOf = (url: string) =>
  new URL(url, 'https://ingress.invalid').pathname
    .replaceAll(/%[0-9a-f]{2}/giu, (encoded) => String.fromCodePoint(Number.parseInt(encoded.slice(1), 16)))
    .toLowerCase()
    .replaceAll(/\/{2,}/gu, '/');

export const isProviderWebhookUrl = (url: string) => matchedPathOf(url).includes(PROVIDER_NOTIFICATIONS_PATH);

/**
 * The framework's request hook (`interceptRequest`): leaves a webhook body unread for the route, and blanks the hook's
 * own header on every other request; changes nothing else. A blank content type is no JSON to the framework.
 */
export const leaveProviderWebhookBodyToRoute = <Answer>({
  next,
  request,
}: {
  readonly next: () => Answer;
  readonly request: Request;
}) => {
  if (isProviderWebhookUrl(request.url)) {
    request.headers.set(PROVIDER_WEBHOOK_MEDIA_TYPE_HEADER, request.headers.get('content-type') ?? '');
    // `request.body` is never touched here: on Node, reading the property already starts the upload
    request.headers.set('content-type', '');
  } else if (request.headers.has(PROVIDER_WEBHOOK_MEDIA_TYPE_HEADER)) {
    request.headers.set(PROVIDER_WEBHOOK_MEDIA_TYPE_HEADER, '');
  }
  return next();
};

/**
 * The webhook route gets no server span. Effect's HTTP tracer makes a failed (5xx) server span hold the whole request
 * object as its error, `svix-signature` included, and no redacted header name applies to it; the route's own spans
 * carry only closed values.
 */
export const providerWebhookUntracedLive = Layer.succeed(HttpMiddleware.TracerDisabledWhen)((request) =>
  isProviderWebhookUrl(request.url),
);

/** Whether this deployment mounts the route: read once per assembly; off unless the flag is a readable `true`. */
export const providerWebhookEnabled = Config.Boolean(PROVIDER_WEBHOOK_ENABLED_VARIABLE).pipe(
  Config.withDefault(false),
  Effect.catchTag('ConfigError', () =>
    Effect.logError('PROVIDER_WEBHOOK_FLAG_UNREADABLE').pipe(
      Effect.annotateLogs({ variable: PROVIDER_WEBHOOK_ENABLED_VARIABLE }),
      Effect.as(false),
    ),
  ),
);
