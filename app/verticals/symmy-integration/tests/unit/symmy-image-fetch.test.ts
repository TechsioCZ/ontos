import type { LookupAddress } from 'node:dns';

import { layerAgentOptions, layerNodeHttpNoAgent } from '@effect/platform-node/NodeHttpClient';
import { Context, Effect, Fiber, Layer } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  fetchSymmyImage,
  isPublicAddress,
  publicAddressLookup,
  SYMMY_IMAGE_MAX_BYTES,
  symmyImageAgentOptions,
  SymmyImageFetch,
  symmyImageFetchLayer,
} from '../../src/services/symmy-image-fetch.service.ts';
import { SymmyImageRefused } from '../../src/services/symmy-image-refused.ts';
import { SymmyImageUnavailable } from '../../src/services/symmy-image-unavailable.ts';

const sources = ['https://www.akros.cz/data/'];
const url = 'https://www.akros.cz/data/a.jpg';
/** Addresses as data: every one is asked about, none is connected to. */
const addressesOf = (list: string) => list.split(' ');
const [publicOne = ''] = addressesOf('93.184.216.34 8.8.8.8');
const refused = (reason: SymmyImageRefused['reason']) => new SymmyImageRefused({ reason });
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const gif = new TextEncoder().encode('GIF89a-data');
const webp = new TextEncoder().encode('RIFF0000WEBPdata');

/** A stub transport: no socket is opened, and every request it was asked for is kept. */
const stub = (respond: () => Response) => {
  const requests: { readonly headers: Readonly<Record<string, string>>; readonly url: string }[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push({ headers: request.headers, url: request.url });
      return HttpClientResponse.fromWeb(request, respond());
    }),
  );
  return { client, requests };
};
const image = (bytes: Uint8Array, type: string, headers: Record<string, string> = {}) =>
  new Response(Uint8Array.from(bytes), { headers: { 'content-type': type, ...headers }, status: 200 });
const failureOf = (respond: () => Response, value = url) =>
  fetchSymmyImage(stub(respond).client, value, sources).pipe(Effect.flip);

describe('Symmy image fetch', () => {
  it.effect('answers the bytes, type and digest of each accepted raster type', () =>
    Effect.gen(function* accepts() {
      for (const [bytes, type] of [
        [jpeg, 'image/jpeg'],
        [png, 'image/png'],
        [gif, 'image/gif'],
        [webp, 'image/webp'],
      ] as const) {
        const peer = stub(() => image(bytes, `${type}; charset=binary`));
        const fetched = yield* fetchSymmyImage(peer.client, url, sources);
        expect(fetched.mimeType).toBe(type);
        expect([...fetched.bytes]).toEqual([...bytes]);
        expect(fetched.sha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(Object.keys(peer.requests[0]?.headers ?? {})).toEqual(['accept']);
      }
    }),
  );

  it.effect('asks nothing for a URL outside the configured sources', () =>
    Effect.gen(function* refusesUrls() {
      const peer = stub(() => image(jpeg, 'image/jpeg'));
      for (const value of [
        url.replace('https:', 'http:'),
        'https://evil.example/data/a.jpg',
        'https://www.akros.cz/other/a.jpg',
        'not a url',
      ]) {
        const failure = yield* fetchSymmyImage(peer.client, value, sources).pipe(Effect.flip);
        expect(failure).toEqual(refused('not_allowed'));
      }
      expect(peer.requests).toEqual([]);
    }),
  );

  it.effect('refuses a configured literal address that is not public', () =>
    Effect.gen(function* refusesLiterals() {
      const peer = stub(() => image(jpeg, 'image/jpeg'));
      for (const host of addressesOf('127.0.0.1 169.254.169.254 [::1]')) {
        const failure = yield* fetchSymmyImage(peer.client, `https://${host}/a.jpg`, [`https://${host}/`]).pipe(
          Effect.flip,
        );
        expect(failure).toEqual(refused('not_public'));
      }
      // The parser reads a decimal host as the loopback address it is.
      const decimal = yield* fetchSymmyImage(peer.client, 'https://2130706433/a.jpg', ['https://2130706433/']).pipe(
        Effect.flip,
      );
      expect(decimal).toEqual(refused('not_public'));
      expect(peer.requests).toEqual([]);
    }),
  );

  it.effect('checks the prefix on the parsed URL: scheme, exact host, port and path on a segment boundary', () =>
    Effect.gen(function* refusesBypasses() {
      const peer = stub(() => image(jpeg, 'image/jpeg'));
      for (const value of [
        'https://www.akros.cz./data/a.jpg',
        'https://www.akros.cz.evil.example/data/a.jpg',
        'https://www.akros.cz:8443/data/a.jpg',
        'https://user@www.akros.cz/data/a.jpg',
        'https://www.akros.cz@evil.example/data/a.jpg',
        'https://www.akros.cz/database/a.jpg',
        'https://www.akros.cz/data/../private/a.jpg',
        'https://www.akros.cz/data/%2e%2e/private/a.jpg',
        'https://www.akros.cz/data/..%2fprivate/a.jpg',
        'https://www.akros.cz/data/..%5Cprivate/a.jpg',
        String.raw`https://www.akros.cz/data\..\private/a.jpg`,
      ]) {
        const failure = yield* fetchSymmyImage(peer.client, value, sources).pipe(Effect.flip);
        expect({ failure, value }).toEqual({ failure: refused('not_allowed'), value });
      }
      expect(peer.requests).toEqual([]);
      // The parsed form is what is compared, so these are the same address as the configured one.
      for (const value of ['HTTPS://WWW.AKROS.CZ/data/a.jpg', 'https://www.akros.cz:443/data/a.jpg']) {
        yield* fetchSymmyImage(peer.client, value, sources);
      }
      expect(peer.requests.map((request) => request.url)).toEqual([url, url]);
    }),
  );

  it.effect('refuses every spelling of a non-public address literal', () =>
    Effect.gen(function* refusesSpellings() {
      const peer = stub(() => image(jpeg, 'image/jpeg'));
      for (const host of addressesOf(
        '0x7f.0.0.1 0x7f000001 017700000001 0177.0.0.1 127.1 127.0.0.1. 2852039166 0 [::ffff:127.0.0.1] ' +
          '[::ffff:a9fe:a9fe] [::127.0.0.1] [fe80::1] [fd00::1] [64:ff9b::10.0.0.1]',
      )) {
        const failure = yield* fetchSymmyImage(peer.client, `https://${host}/a.jpg`, [`https://${host}/`]).pipe(
          Effect.flip,
        );
        expect({ failure, host }).toEqual({ failure: refused('not_public'), host });
      }
      expect(peer.requests).toEqual([]);
    }),
  );

  it.effect('treats a redirect and every other status as a failed fetch', () =>
    Effect.gen(function* refusesStatuses() {
      for (const status of [301, 302, 404, 500]) {
        const failure = yield* failureOf(
          () => new Response(null, { headers: { location: 'https://evil.example/x' }, status }),
        );
        expect(failure).toEqual(new SymmyImageUnavailable({ status }));
      }
    }),
  );

  it.effect('refuses another type, bytes that are not the declared type and too many bytes', () =>
    Effect.gen(function* refusesContent() {
      expect(yield* failureOf(() => image(jpeg, 'text/html'))).toEqual(refused('not_an_image'));
      expect(yield* failureOf(() => image(jpeg, 'image/svg+xml'))).toEqual(refused('not_an_image'));
      expect(yield* failureOf(() => image(png, 'image/jpeg'))).toEqual(refused('not_an_image'));
      expect(
        yield* failureOf(() => image(jpeg, 'image/jpeg', { 'content-length': String(SYMMY_IMAGE_MAX_BYTES + 1) })),
      ).toEqual(refused('too_large'));
    }),
  );

  it.effect('stops a body that grows past the cap while it streams', () =>
    Effect.gen(function* capsStream() {
      let pulled = 0;
      const chunk = new Uint8Array(1024 * 1024);
      chunk.set(jpeg);
      const failure = yield* failureOf(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull: (controller) => {
                pulled += 1;
                controller.enqueue(chunk);
              },
            }),
            { headers: { 'content-type': 'image/jpeg' } },
          ),
      );
      expect(failure).toEqual(refused('too_large'));
      expect(pulled).toBeLessThan(15);
    }),
  );

  it.effect('gives the whole exchange fifteen seconds', () =>
    Effect.gen(function* timesOut() {
      const silent = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(new ReadableStream<Uint8Array>({}), { headers: { 'content-type': 'image/jpeg' } }),
          ),
        ),
      );
      const fiber = yield* fetchSymmyImage(silent, url, sources).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust('16 seconds');
      expect(yield* Fiber.join(fiber)).toEqual(new SymmyImageUnavailable({}));
    }),
  );
});

/** What the guarded lookup answers for a name that resolves to `addresses`. */
const looked = (addresses: readonly LookupAddress[], all: boolean) => {
  const answers: unknown[] = [];
  publicAddressLookup((_hostname, settle) => {
    settle(null, addresses);
  })('www.akros.cz', { all }, (failure, address, family) => {
    answers.push({ address, failure, family });
  });
  return answers[0];
};

describe('Symmy image address guard', () => {
  it('accepts public addresses only', () => {
    for (const address of addressesOf('93.184.216.34 8.8.8.8 2606:4700::6810:84e5')) {
      expect(isPublicAddress(address)).toBe(true);
    }
    for (const address of addressesOf(
      '0.0.0.0 10.1.2.3 100.64.0.1 127.0.0.1 169.254.169.254 172.16.0.1 192.168.1.1 224.0.0.1 255.255.255.255 ' +
        ':: ::1 fe80::1 fc00::1 fd12:3456::1 ::ffff:127.0.0.1 ::ffff:93.184.216.34 64:ff9b::7f00:1 2002:7f00:1:: ' +
        '2001::1 2001:db8::1 akros.cz',
    )) {
      expect(isPublicAddress(address)).toBe(false);
    }
  });

  it('connects only to addresses it checked, and refuses a name with any non-public answer', () => {
    const publicAddress = { address: publicOne, family: 4 };
    expect(looked([publicAddress], false)).toEqual({ address: publicOne, failure: null, family: 4 });
    expect(looked([publicAddress], true)).toMatchObject({ address: [publicAddress], failure: null });
    const [privateOne = '', loopback = ''] = addressesOf('10.0.0.1 ::1');
    for (const addresses of [
      [],
      [{ address: privateOne, family: 4 }],
      [publicAddress, { address: loopback, family: 6 }],
      [publicAddress, { address: `::ffff:${privateOne}`, family: 6 }],
      [{ address: loopback, family: 6 }, publicAddress],
    ]) {
      expect(looked(addresses, true)).toMatchObject({ failure: refused('not_public') });
    }
  });

  it.effect('looks every name up through the guard before the real client connects', () =>
    Effect.gen(function* guardsTheClient() {
      // `localhost` resolves without a network and only to loopback, so the connection is refused, never opened.
      const images = Context.get(
        yield* Layer.build(
          symmyImageFetchLayer.pipe(
            Layer.provide(layerNodeHttpNoAgent),
            Layer.provide(layerAgentOptions(symmyImageAgentOptions)),
          ),
        ),
        SymmyImageFetch,
      );
      const failure = yield* images.fetch('https://localhost/a.jpg', ['https://localhost/']).pipe(Effect.flip);
      expect(failure).toEqual(refused('not_public'));
    }),
  );
});
