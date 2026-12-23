/**
 * The bytes of one product image, fetched from an address taken from request data. Every rule that keeps that from
 * reaching anything but a public image of a configured source lives here:
 *
 * - the URL is `https`, without credentials, and below one of the route's prefixes with exactly the same host;
 * - the address connected to is public: the name is resolved by the connection's own lookup, which refuses every
 *   non-public answer, so there is no second resolution between the check and the connect;
 * - redirects are not followed, no cookie or credential is sent and no trace header leaves;
 * - the declared type is one of four raster types and the bytes carry that type's signature;
 * - at most ten megabytes are read, and the whole exchange has fifteen seconds.
 */
import { lookup as systemLookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';

import { hasPublicMediaSignature, PUBLIC_MEDIA_MIME_TYPES } from '@app/core-runtime/media/public-use-contract';
import { sha256 } from '@noble/hashes/sha2.js';
import { Context, Effect, Layer, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { isAllowedSymmyImageUrl } from '../../shared/domain/symmy-product-media.ts';
import { SymmyImageRefused } from './symmy-image-refused.ts';
import { SymmyImageUnavailable } from './symmy-image-unavailable.ts';

export const SYMMY_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const SYMMY_IMAGE_TIMEOUT = '15 seconds';

export interface SymmyImage {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly sha256: string;
}

/**
 * The IPv4 `network/prefix` ranges that are not public. `node:net` offers a block list, but a unit's source takes no
 * server module of Node, so the two address families are read here.
 */
const nonPublicV4 =
  '0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 ' +
  '192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4';
const dottedDecimal = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u;
const numberOfV4 = (address: string) => address.split('.').reduce((total, part) => total * 256 + Number(part), 0);
const nonPublicRanges = nonPublicV4.split(' ').map((range) => {
  const [network = '', prefix = ''] = range.split('/');
  const size = 2 ** (32 - Number(prefix));
  return { first: numberOfV4(network), size };
});

/**
 * Only global unicast IPv6 (2000::/3, a first group from 2000 to 3fff) is public, which leaves out loopback,
 * link-local, unique-local and mapped addresses.
 */
const globalUnicastV6 = /^[23][\da-f]{3}:[\da-f.:]*$/iu;
/** Parts of global unicast that carry another address or are reserved for documentation and protocols. */
const isReservedV6 = (address: string) => {
  const [first = '', second = ''] = address.toLowerCase().split(':');
  const next = Number.parseInt(second === '' ? '0' : second, 16);
  return first === '2002' || (first === '2001' && (next < 0x2_00 || next === 0x0d_b8));
};

export const isPublicAddress = (address: string): boolean => {
  if (dottedDecimal.test(address)) {
    const value = numberOfV4(address);
    return !nonPublicRanges.some(({ first, size }) => value >= first && value < first + size);
  }
  return globalUnicastV6.test(address) && !isReservedV6(address);
};

type Resolve = (
  hostname: string,
  settle: (failure: NodeJS.ErrnoException | null, addresses: readonly LookupAddress[]) => void,
) => void;
const resolveAll: Resolve = (hostname, settle) => {
  systemLookup(hostname, { all: true, order: 'verbatim' }, settle);
};

/**
 * The lookup of the image connections. One non-public answer refuses the name, and the socket connects to an address
 * checked here, never to a second resolution of it.
 */
export const publicAddressLookup =
  (resolve: Resolve = resolveAll): LookupFunction =>
  (hostname, options, done) => {
    resolve(hostname, (failure, addresses) => {
      const [first] = addresses ?? [];
      if (failure !== null) {
        done(failure, '', 0);
      } else if (first === undefined || !addresses.every(({ address }) => isPublicAddress(address))) {
        done(new SymmyImageRefused({ reason: 'not_public' }), '', 0);
      } else if (options.all === true) {
        done(null, [...addresses]);
      } else {
        done(null, first.address, first.family);
      }
    });
  };

/** How the client reports the refusal of the lookup above: its transport error carries the very error it was given. */
const isLookupRefusal = Schema.is(
  Schema.Struct({ reason: Schema.Struct({ cause: Schema.instanceOf(SymmyImageRefused) }) }),
);

const transportFailure = (cause: unknown) =>
  isLookupRefusal(cause) ? new SymmyImageRefused({ reason: 'not_public' }) : new SymmyImageUnavailable({ cause });

const concatenate = (chunks: readonly Uint8Array[], length: number) => {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

interface Received {
  readonly chunks: Uint8Array[];
  length: number;
}

const download = Effect.fn('SymmyImageFetch.download')(function* download(client: HttpClient.HttpClient, url: URL) {
  const response = yield* client
    .execute(HttpClientRequest.get(url.href, { headers: { accept: PUBLIC_MEDIA_MIME_TYPES.join(', ') } }))
    .pipe(
      Effect.timeoutOrElse({
        duration: SYMMY_IMAGE_TIMEOUT,
        orElse: () => Effect.fail(new SymmyImageUnavailable({})),
      }),
      Effect.catchTag('HttpClientError', (failure) => failure.pipe(transportFailure, Effect.fail)),
    );
  if (response.status !== 200) {
    return yield* new SymmyImageUnavailable({ status: response.status });
  }
  const mimeType = (response.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (!PUBLIC_MEDIA_MIME_TYPES.includes(mimeType)) {
    return yield* new SymmyImageRefused({ reason: 'not_an_image' });
  }
  if (Number(response.headers['content-length'] ?? '0') > SYMMY_IMAGE_MAX_BYTES) {
    return yield* new SymmyImageRefused({ reason: 'too_large' });
  }
  const received = yield* response.stream.pipe(
    Stream.mapError(transportFailure),
    Stream.runFoldEffect(
      (): Received => ({ chunks: [], length: 0 }),
      (state, chunk) => {
        state.chunks.push(chunk);
        state.length += chunk.byteLength;
        return state.length > SYMMY_IMAGE_MAX_BYTES
          ? Effect.fail(new SymmyImageRefused({ reason: 'too_large' }))
          : Effect.succeed(state);
      },
    ),
  );
  const bytes = concatenate(received.chunks, received.length);
  if (!hasPublicMediaSignature(mimeType, bytes)) {
    return yield* new SymmyImageRefused({ reason: 'not_an_image' });
  }
  return { bytes, mimeType, sha256: Hex.encode(sha256(bytes)) } satisfies SymmyImage;
});

/** The guarded fetch over a client that follows no redirect. */
export const fetchSymmyImage = Effect.fn('SymmyImageFetch.fetch')(function* fetchImage(
  client: HttpClient.HttpClient,
  value: string,
  sources: readonly string[],
) {
  const url = URL.parse(value);
  if (url === null || !isAllowedSymmyImageUrl(value, sources)) {
    return yield* new SymmyImageRefused({ reason: 'not_allowed' });
  }
  // A literal address is connected to without a lookup, so it is checked here. The URL parser writes every IPv4
  // literal in dotted decimal and every IPv6 literal in brackets.
  const host = url.hostname.replaceAll(/^\[|\]$/gu, '');
  if ((dottedDecimal.test(host) || host.includes(':')) && !isPublicAddress(host)) {
    return yield* new SymmyImageRefused({ reason: 'not_public' });
  }
  return yield* download(client, url).pipe(
    Effect.scoped,
    Effect.updateService(HttpClient.TracerPropagationEnabled, () => false),
    Effect.timeoutOrElse({
      duration: SYMMY_IMAGE_TIMEOUT,
      orElse: () => Effect.fail(new SymmyImageUnavailable({})),
    }),
  );
});

export class SymmyImageFetch extends Context.Service<
  SymmyImageFetch,
  {
    readonly fetch: (
      url: string,
      sources: readonly string[],
    ) => Effect.Effect<SymmyImage, SymmyImageRefused | SymmyImageUnavailable>;
  }
>()('@app/symmy-integration/services/symmy-image-fetch.service/SymmyImageFetch') {}

export const symmyImageFetchLayer = Layer.effect(
  SymmyImageFetch,
  Effect.gen(function* makeImageFetch() {
    const client = yield* HttpClient.HttpClient;
    return { fetch: (url: string, sources: readonly string[]) => fetchSymmyImage(client, url, sources) };
  }),
);

/**
 * The options of the client the images are fetched with: `node:http`, which follows no redirect, a new connection per
 * image and every host looked up through the guard. The composition root builds the client from them.
 */
export const symmyImageAgentOptions = { keepAlive: false, lookup: publicAddressLookup() };
