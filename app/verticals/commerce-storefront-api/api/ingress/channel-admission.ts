import { StorefrontChannelSchema, StorefrontIdempotencyKeySchema } from '@app/commerce-storefront-api-contracts';
import {
  StorefrontEntityTagSchema,
  StorefrontGuestSessionRefSchema,
  storefrontAcceptsGuestSession,
  storefrontHeaderNames,
} from '@app/commerce-storefront-api-contracts/request-headers';
import { ByteSize, Context, Effect, Layer, Schema } from 'effect';
import { HttpIncomingMessage } from 'effect/http';
import type { Headers } from 'effect/http';

import { channelRoutes, isChangeForm, isGuestOrCustomerForm } from './channel-routes.ts';
import type { ChannelRouteKey } from './channel-routes.ts';

/** A request refused before any owner is called; `code` is its public code. */
export class ChannelAdmissionRejected extends Schema.TaggedError<ChannelAdmissionRejected>()(
  'ChannelAdmissionRejected',
  {
    code: Schema.Literals([
      'ACTION_IDEMPOTENCY_KEY_REQUIRED',
      'REQUEST_INVALID',
      'REQUEST_TOO_LARGE',
      'STOREFRONT_CHANNEL_FORBIDDEN',
    ]),
  },
) {}

const reject = (code: ChannelAdmissionRejected['code']) => Effect.fail(new ChannelAdmissionRejected({ code }));

/**
 * The revision a change states in `If-Match`. Its absence is the route's to judge (a versioned change answers `428`);
 * anything but one strong tag of a revision is an invalid request, never a change of an unseen state.
 */
const admitIfMatch = (supplied: string | undefined) =>
  supplied === undefined
    ? Effect.undefined
    : Schema.decodeUnknownEffect(StorefrontEntityTagSchema)(supplied.trim()).pipe(
        Effect.catchTag('SchemaError', () => reject('REQUEST_INVALID')),
      );

/**
 * The Guest session a route that asks for a Guest's purchasing context may be given; other routes never read the header.
 * A value that is no session reference is an invalid request, never an anonymous one.
 */
const admitGuestSession = (supplied: string | undefined) =>
  supplied === undefined
    ? Effect.undefined
    : Schema.decodeUnknownEffect(StorefrontGuestSessionRefSchema)(supplied).pipe(
        Effect.catchTag('SchemaError', () => reject('REQUEST_INVALID')),
      );

/** The Channel is mandatory and must be one the route declares; a change also needs its key. */
export const admitChannelRequestHeaders = Effect.fn('ChannelAdmission.headers')(function* admitHeaders(
  routeKey: ChannelRouteKey,
  headers: Headers.Headers,
) {
  const channel = yield* Schema.decodeUnknownEffect(StorefrontChannelSchema)(headers['ontos-channel']).pipe(
    Effect.catchTag('SchemaError', () => reject('REQUEST_INVALID')),
  );
  const route = channelRoutes[routeKey];
  const channels: readonly string[] = route.channels;
  if (!channels.includes(channel)) {
    return yield* reject('STOREFRONT_CHANNEL_FORBIDDEN');
  }
  // A Guest-or-customer route reads the Guest session of a visitor beside the key of a change.
  const guestSession =
    isGuestOrCustomerForm(route.form) ||
    (route.form === 'publicRead' && storefrontAcceptsGuestSession(route.ownerCalls, channels))
      ? yield* admitGuestSession(headers[storefrontHeaderNames.guestSession])
      : undefined;
  const guest = guestSession === undefined ? {} : { guestSessionRef: guestSession };
  if (!isChangeForm(route.form)) {
    return { channel, ...guest };
  }
  const supplied = headers['idempotency-key'];
  if (supplied === undefined) {
    return yield* reject('ACTION_IDEMPOTENCY_KEY_REQUIRED');
  }
  const idempotencyKey = yield* Schema.decodeUnknownEffect(StorefrontIdempotencyKeySchema)(supplied).pipe(
    Effect.catchTag('SchemaError', () => reject('REQUEST_INVALID')),
  );
  const expectedRevision = yield* admitIfMatch(headers['if-match']);
  return expectedRevision === undefined
    ? { channel, idempotencyKey, ...guest }
    : { channel, expectedRevision, idempotencyKey, ...guest };
});

/** Refuses a declared oversize or unreadable length from the headers alone, before any read. */
export const admitChannelBodyLength = (
  maxBodyBytes: number,
  headers: Headers.Headers,
): Effect.Effect<void, ChannelAdmissionRejected> => {
  const declared = headers['content-length'];
  if (declared === undefined) {
    return Effect.void;
  }
  if (!/^\d+$/u.test(declared)) {
    return reject('REQUEST_INVALID');
  }
  return Number(declared) > maxBodyBytes ? reject('REQUEST_TOO_LARGE') : Effect.void;
};

/**
 * The platform's own bounded reader for a route group: it counts an undeclared or understated body
 * and stops at the limit before buffering the rest. It covers the buffered accessors (`arrayBuffer`,
 * `text`, `json`), which HttpApi payload decoding uses, not a raw `stream`.
 */
export const channelBodyLimit = (maxBodyBytes: number) =>
  Context.make(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBodyBytes));
export const channelBodyLimitLayer = (maxBodyBytes: number) => Layer.succeedContext(channelBodyLimit(maxBodyBytes));
