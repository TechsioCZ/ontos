import {
  applyAssetHeaders,
  applySafeHeaders,
  CSRF_TOKEN_LIFETIME,
  CsrfTokens,
  clearCookie,
  CUSTOMER_SESSION_COOKIE,
  sessionOfCookie,
  CustomerSessionPort,
  contentSecurityPolicy,
  CSRF_COOKIE,
  CSRF_HEADER,
  guardStateChange,
  headerPairs,
  readCookies,
  redactHeaders,
  redactSecrets,
  redactText,
  redactUrl,
  safeHeaders,
  setCookie,
  setScriptReadableCookie,
  withoutConditionalHeaders,
} from '@app/storefront-foundation/bff';
import { describe, expect, it, test } from 'effect-rstest';
import { Duration, Effect, Layer, Option, Redacted, Result } from 'effect';
import { Kdf, Mac, SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';

import { decodeProfile, deploymentLayer, secretText } from '../support/deployment.ts';

const profile = decodeProfile();

const written = (result: Result.Result<string, unknown>): string =>
  Result.getOrElse(result, () => {
    throw new Error('The cookie was refused');
  });

describe('cookies', () => {
  test('a cookie is Secure, HttpOnly, SameSite=Lax, on every path and has no Domain', () => {
    const cookie = written(setCookie('ontos-session', Redacted.make('abc.def-123'), 600));
    expect(cookie).toContain('ontos-session=abc.def-123');
    for (const attribute of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600']) {
      expect(cookie).toContain(attribute);
    }
    expect(cookie).not.toMatch(/domain/iu);
  });

  test('a name or value that is not a plain cookie is refused', () => {
    expect(Result.isFailure(setCookie('bad name', Redacted.make('abc')))).toBe(true);
    expect(written(setCookie('ontos-session', Redacted.make('a;b')))).toContain('a%3Bb');
  });

  test('a cleared cookie keeps its attributes and ends at once', () => {
    const cookie = written(clearCookie('ontos-session'));
    expect(cookie).toContain('ontos-session=;');
    for (const attribute of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0']) {
      expect(cookie).toContain(attribute);
    }
  });

  test('cookies are read back redacted', () => {
    const cookies = readCookies('a=1; ontos-session=first');
    expect(Redacted.value(cookies.get('ontos-session') ?? Redacted.make(''))).toBe('first');
    expect(JSON.stringify(cookies.get('a'))).not.toContain('1');
  });
});

const tokensLayer = CsrfTokens.layer.pipe(
  Layer.provide(
    Layer.mergeAll(deploymentLayer(profile), Mac.layerWebCrypto, SecureRandom.layerWebCrypto, Kdf.layerWebCrypto),
  ),
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

const binding = { host: 'shop.example.test' };
const mint = (stated: { host: string; session?: string } = binding) =>
  Effect.flatMap(Effect.service(CsrfTokens), (tokens) => tokens.mint(stated)).pipe(Effect.map(Redacted.value));

const verdictOf = (headers: Record<string, string>, method = 'POST') =>
  guardStateChange(profile, { headers: new Headers({ host: 'shop.example.test', ...headers }), method });

describe('the origin and anti-forgery guard', () => {
  it.effect('reads need neither', () =>
    Effect.gen(function* reads() {
      expect(yield* guardStateChange(profile, { headers: new Headers(), method: 'GET' })).toEqual({ allowed: true });
      expect(yield* guardStateChange(profile, { headers: new Headers(), method: 'HEAD' })).toEqual({ allowed: true });
    }).pipe(Effect.provide(tokensLayer)),
  );

  it.effect('a change from an approved origin repeating a token minted for its host is allowed', () =>
    Effect.gen(function* allowed() {
      const token = yield* mint();
      expect(
        yield* verdictOf({
          cookie: `${CSRF_COOKIE}=${token}`,
          [CSRF_HEADER]: token,
          origin: 'https://shop.example.test',
        }),
      ).toEqual({ allowed: true });
    }).pipe(Effect.provide(tokensLayer)),
  );

  it.effect('a change with no Origin, a foreign Origin or a null Origin is refused', () =>
    Effect.gen(function* origins() {
      const token = yield* mint();
      const headers = { cookie: `${CSRF_COOKIE}=${token}`, [CSRF_HEADER]: token };
      expect(yield* verdictOf(headers)).toEqual({ allowed: false, reason: 'ORIGIN_MISSING' });
      for (const origin of [
        'https://evil.example',
        'null',
        'http://shop.example.test',
        'https://shop.example.test:8443',
      ]) {
        expect(yield* verdictOf({ ...headers, origin })).toEqual({ allowed: false, reason: 'ORIGIN_NOT_APPROVED' });
      }
    }).pipe(Effect.provide(tokensLayer)),
  );

  it.effect('a change whose header is missing or is not the cookie is refused', () =>
    Effect.gen(function* mismatch() {
      const token = yield* mint();
      const origin = 'https://shop.example.test';
      const refused = { allowed: false, reason: 'CSRF_MISMATCH' };
      expect(yield* verdictOf({ cookie: `${CSRF_COOKIE}=${token}`, origin })).toEqual(refused);
      expect(yield* verdictOf({ [CSRF_HEADER]: token, origin })).toEqual(refused);
      expect(yield* verdictOf({ cookie: `${CSRF_COOKIE}=${token}`, [CSRF_HEADER]: `${token}x`, origin })).toEqual(
        refused,
      );
    }).pipe(Effect.provide(tokensLayer)),
  );

  // D7: an equal cookie and header prove nothing when a sibling host can plant the cookie, so the token has to be ours
  it.effect('a cookie and header that agree on a token the deployment never minted are refused', () =>
    Effect.gen(function* forged() {
      const planted = 'v1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
      for (const token of [planted, 'a-chosen-value-of-an-attacker', 'v1.x.y']) {
        expect(
          yield* verdictOf({
            cookie: `${CSRF_COOKIE}=${token}`,
            [CSRF_HEADER]: token,
            origin: 'https://shop.example.test',
          }),
        ).toEqual({ allowed: false, reason: 'CSRF_MISMATCH' });
      }
    }).pipe(Effect.provide(tokensLayer)),
  );

  it.effect('a token minted for another session or another host is refused', () =>
    Effect.gen(function* bound() {
      const origin = 'https://shop.example.test';
      const session = 'session-reference-one';
      const minted = yield* mint({ host: 'shop.example.test', session });
      const sent = (cookie: string, token: string) =>
        verdictOf({ cookie: `${cookie}; ${CSRF_COOKIE}=${token}`, [CSRF_HEADER]: token, origin });
      expect(yield* sent(`${CUSTOMER_SESSION_COOKIE}=${session}`, minted)).toEqual({ allowed: true });
      expect(yield* sent(`${CUSTOMER_SESSION_COOKIE}=session-reference-two`, minted)).toEqual({
        allowed: false,
        reason: 'CSRF_MISMATCH',
      });
      expect(yield* sent('other=1', minted)).toEqual({ allowed: false, reason: 'CSRF_MISMATCH' });
      const other = yield* mint({ host: 'www.shop.example.test' });
      expect(yield* sent('other=1', other)).toEqual({ allowed: false, reason: 'CSRF_MISMATCH' });
    }).pipe(Effect.provide(tokensLayer)),
  );

  const origin = 'https://shop.example.test';
  const sentWith = (token: string) => verdictOf({ cookie: `${CSRF_COOKIE}=${token}`, [CSRF_HEADER]: token, origin });

  it.effect('a token is good for its lifetime and refused after it, and a later issue time cannot be claimed', () =>
    Effect.gen(function* expires() {
      const token = yield* mint();
      expect(yield* sentWith(token)).toEqual({ allowed: true });
      yield* TestClock.adjust(Duration.subtract(CSRF_TOKEN_LIFETIME, Duration.minutes(1)));
      expect(yield* sentWith(token)).toEqual({ allowed: true });
      yield* TestClock.adjust(Duration.minutes(2));
      expect(yield* sentWith(token)).toEqual({ allowed: false, reason: 'CSRF_MISMATCH' });
      const [version, nonce, , tag] = token.split('.');
      const renewed = [version, nonce, String(99_999_999_999), tag].join('.');
      expect(yield* sentWith(renewed)).toEqual({ allowed: false, reason: 'CSRF_MISMATCH' });
    }).pipe(Effect.provide(tokensLayer)),
  );

  it.effect('a token issued in the future is refused', () =>
    Effect.gen(function* future() {
      yield* TestClock.setTime(Duration.toMillis(Duration.hours(5)));
      const token = yield* mint();
      yield* TestClock.setTime(0);
      expect(yield* sentWith(token)).toEqual({ allowed: false, reason: 'CSRF_MISMATCH' });
    }).pipe(Effect.provide(tokensLayer)),
  );

  it.effect('the tag is keyed by a key derived for this purpose, never by the client secret itself', () =>
    Effect.gen(function* separated() {
      const token = yield* mint();
      const [version, nonce, issued] = token.split('.');
      const message = new TextEncoder().encode(
        ['ontos-storefront-csrf', version, nonce, issued, 'shop.example.test', ''].join('\n'),
      );
      const direct = yield* Mac.key(Mac.hmacSha256, new TextEncoder().encode(secretText));
      const mac = yield* Mac.Mac;
      const tag = Buffer.from(yield* mac.sign(direct, message)).toString('base64url');
      const forged = [version, nonce, issued, tag].join('.');
      expect(yield* sentWith(forged)).toEqual({ allowed: false, reason: 'CSRF_MISMATCH' });
      expect(yield* sentWith(token)).toEqual({ allowed: true });
    }).pipe(
      Effect.provide(Layer.mergeAll(tokensLayer, Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)))),
    ),
  );

  it.effect('a cookie sent twice is refused, however the first of them compares', () =>
    Effect.gen(function* twice() {
      const token = yield* mint();
      expect(
        yield* verdictOf({
          cookie: `${CSRF_COOKIE}=${token}; ${CSRF_COOKIE}=planted`,
          [CSRF_HEADER]: token,
          origin: 'https://shop.example.test',
        }),
      ).toEqual({ allowed: false, reason: 'CSRF_MISMATCH' });
    }).pipe(Effect.provide(tokensLayer)),
  );

  it.effect('minted tokens are unpredictable and long', () =>
    Effect.gen(function* unpredictable() {
      const first = yield* mint();
      const second = yield* mint();
      expect(first).not.toBe(second);
      expect(first.length).toBeGreaterThanOrEqual(43);
    }).pipe(Effect.provide(tokensLayer)),
  );

  test('the token reaches the page through a cookie its own script can read, and the session cookie stays HttpOnly', () => {
    const token = Redacted.make('v1.token');
    expect(written(setScriptReadableCookie(CSRF_COOKIE, token))).not.toMatch(/httponly/iu);
    for (const attribute of ['Path=/', 'Secure', 'SameSite=Lax']) {
      expect(written(setScriptReadableCookie(CSRF_COOKIE, token))).toContain(attribute);
    }
    expect(written(setScriptReadableCookie(CSRF_COOKIE, token))).not.toMatch(/domain/iu);
    expect(written(setCookie(CUSTOMER_SESSION_COOKIE, token))).toMatch(/httponly/iu);
  });
});

describe('safe headers', () => {
  test('every response carries the security set and is never cacheable', () => {
    const headers = safeHeaders();
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('x-frame-options')).toBe('DENY');
    expect(headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(headers.get('strict-transport-security')).toContain('max-age=');
    expect(headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  test('a script nonce is allowed only when one is stated', () => {
    expect(contentSecurityPolicy()).not.toContain('nonce');
    expect(contentSecurityPolicy({ scriptNonce: 'abc' })).toContain("script-src 'self' 'nonce-abc'");
    expect(contentSecurityPolicy()).not.toContain("'unsafe-eval'");
  });

  test('images load from the page’s own origin and from the origins stated, and from no other', () => {
    expect(contentSecurityPolicy()).toContain("img-src 'self' data:;");
    expect(contentSecurityPolicy({ imageSources: ['https://media.example.test'] })).toContain(
      "img-src 'self' data: https://media.example.test;",
    );
  });

  test('revealing headers and validators are removed and the safe ones replace the framework’s', () => {
    const headers = applySafeHeaders(
      new Headers({
        'access-control-allow-origin': '*',
        'cache-control': 'public, max-age=60',
        etag: '"v1"',
        'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
        'server-timing': 'total;dur=12',
        'x-powered-by': 'Modern.js',
        'x-processed-by': 'node',
      }),
    );
    for (const name of [
      'access-control-allow-origin',
      'etag',
      'last-modified',
      'server-timing',
      'x-powered-by',
      'x-processed-by',
    ]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(headers.get('cache-control')).toBe('no-store');
  });

  // m11: the page and the purchase facts of a Variant share one address and differ by `Accept`
  test('every response names the request header its representation depends on, beside the framework’s own', () => {
    expect(safeHeaders().get('vary')).toBe('Accept');
    expect(applySafeHeaders(new Headers()).get('vary')).toBe('Accept');
    expect(applySafeHeaders(new Headers({ vary: 'Accept-Encoding' })).get('vary')).toBe('Accept-Encoding, Accept');
    expect(applySafeHeaders(new Headers({ vary: 'accept, Accept-Encoding' })).get('vary')).toBe(
      'accept, Accept-Encoding',
    );
    expect(applySafeHeaders(new Headers({ vary: '*' })).get('vary')).toBe('*');
    expect(applyAssetHeaders(new Headers({ vary: 'Accept-Encoding' })).get('vary')).toBe('Accept-Encoding');
  });

  test('no header asks for a part of a page, and no response offers one', () => {
    expect([...withoutConditionalHeaders(new Headers({ accept: 'text/html', range: 'bytes=0-9' })).keys()]).toEqual([
      'accept',
    ]);
    const answered = applySafeHeaders(new Headers({ 'accept-ranges': 'bytes', 'content-range': 'bytes 0-9/20' }));
    expect(answered.has('accept-ranges')).toBe(false);
    expect(answered.has('content-range')).toBe(false);
  });

  test('a request’s conditional headers are dropped so nothing renders as 304', () => {
    const headers = withoutConditionalHeaders(
      new Headers({ accept: 'text/html', 'if-modified-since': 'x', 'if-none-match': '"v1"' }),
    );
    expect([...headers.keys()]).toEqual(['accept']);
  });
});

describe('redaction', () => {
  test('credential headers are withheld and the rest kept', () => {
    expect(
      redactHeaders(
        new Headers({
          accept: 'text/html',
          authorization: 'Bearer abc',
          cookie: 'ontos-session=s',
          'ontos-customer-session': 'tok',
          'x-csrf-token': 'c',
        }),
      ),
    ).toEqual({
      accept: 'text/html',
      authorization: '[REDACTED]',
      cookie: '[REDACTED]',
      'ontos-customer-session': '[REDACTED]',
      'x-csrf-token': '[REDACTED]',
    });
    expect(redactHeaders(headerPairs({ Authorization: 'Basic xyz', 'X-Other': ['a', 'b'] }))).toEqual({
      authorization: '[REDACTED]',
      'x-other': 'a, b',
    });
  });

  test('a URL loses user information, its fragment and every credential-like query value', () => {
    expect(redactUrl('https://user:pw@shop.example.test/cs?token=abc&utm_source=x&Code=9#frag')).toBe(
      'https://shop.example.test/cs?token=[REDACTED]&utm_source=x&Code=[REDACTED]',
    );
    expect(redactUrl('/cs/p?access_token=zzz&variant=1')).toBe('/cs/p?access_token=[REDACTED]&variant=1');
  });

  test('known secrets are replaced in free text', () => {
    expect(
      redactSecrets('failed with Bearer tok-123 and sec-1', [
        Redacted.make('tok-123'),
        Redacted.make('sec-1'),
        Redacted.make(''),
      ]),
    ).toBe('failed with Bearer [REDACTED] and [REDACTED]');
  });

  it('withholds a credential that starts a value, one shorter than a token and one in a token answer', () => {
    expect(redactText('token=abc123&x=1', [])).toBe('token=[REDACTED]&x=1');
    expect(redactText('{"query":"client_secret=abc123"}', [])).toBe('{"query":"client_secret=[REDACTED]"}');
    expect(redactText('refused Bearer a1b2c', [])).toBe('refused Bearer [REDACTED]');
    // The scheme's name in prose is no credential.
    expect(redactText('a Bearer of no token', [])).toBe('a Bearer of no token');
    expect(redactText('{"access_token":"xyz","expires_in":300}', [])).toBe(
      '{"access_token":"[REDACTED]","expires_in":300}',
    );
    expect(redactText(String.raw`body {\"refresh_token\": \"xyz\"}`, [])).toBe(
      String.raw`body {\"refresh_token\": \"[REDACTED]\"}`,
    );
  });

  it('withholds a secret that was escaped twice, as a log line quoted in a log line writes it', () => {
    const secret = String.raw`a"b\c`;
    const twice = JSON.stringify(JSON.stringify({ secret }));
    expect(redactSecrets(twice, [Redacted.make(secret)])).toBe(
      JSON.stringify(JSON.stringify({ secret: '[REDACTED]' })),
    );
  });

  it('keeps an opaque origin as it was sent', () => {
    expect(redactHeaders(headerPairs({ origin: 'null' }))).toEqual({ origin: 'null' });
  });
});

const sessionOf = (layer: typeof CustomerSessionPort.guestsOnly, headers: Headers) =>
  Effect.flatMap(Effect.service(CustomerSessionPort), (port) => port.read(headers)).pipe(Effect.provide(layer));

describe('the customer session of a request', () => {
  it.effect('is none for a Guest, whatever the request carries', () =>
    Effect.gen(function* guest() {
      const headers = new Headers({ cookie: `${CUSTOMER_SESSION_COOKIE}=visitor`, 'ontos-customer-session': 'forged' });
      expect(Option.isNone(yield* sessionOf(CustomerSessionPort.guestsOnly, headers))).toBe(true);
    }),
  );

  it.effect('is read only from its own cookie, as a secret, and never from a header or another cookie', () =>
    Effect.gen(function* cookie() {
      const own = yield* sessionOf(
        CustomerSessionPort.fromCookie,
        new Headers({ cookie: `other=1; ${CUSTOMER_SESSION_COOKIE}=opaque-reference` }),
      );
      expect(own.pipe(Option.map((secret) => Redacted.value(secret)))).toEqual(Option.some('opaque-reference'));
      expect(JSON.stringify(own)).not.toContain('opaque-reference');
      for (const foreign of [
        new Headers({ 'ontos-customer-session': 'forged' }),
        new Headers({ authorization: 'Bearer forged' }),
        new Headers({ cookie: 'session=forged; ontos-csrf=x' }),
        new Headers(),
      ]) {
        expect(Option.isNone(yield* sessionOf(CustomerSessionPort.fromCookie, foreign))).toBe(true);
      }
    }),
  );
});

// Open item 6, approved: a browser takes a `__Host-` cookie only over a secure origin, with `Path=/` and no `Domain`, so
// no sibling host can plant or overwrite one.
test('names the session and anti-forgery cookies so that only their own host can set them', () => {
  expect(CUSTOMER_SESSION_COOKIE).toBe('__Host-ontos-session');
  expect(CSRF_COOKIE).toBe('__Host-ontos-csrf');
  // A cookie under the earlier name, which a sibling host could set, is no session.
  expect(Option.isNone(sessionOfCookie('ontos-session=planted-session-reference'))).toBe(true);
});

const issue = (value: string) => written(setCookie(CUSTOMER_SESSION_COOKIE, Redacted.make(value))).split(';')[0] ?? '';
it('round trips exactly one portal cookie pair, never another cookie or a header injection', () => {
  const pair = '__Secure-commerce-portal.session_token=abcdefgh.abc%2B%2F%3D';
  const cookie = issue(pair);
  expect(sessionOfCookie(cookie).pipe(Option.map(Redacted.value))).toEqual(Option.some(pair));
  for (const bad of [
    issue(`${pair}; other=abcdefgh`),
    issue(`${pair}%0A`),
    issue('other=abcdefgh'),
    `${cookie}; ${cookie}`,
  ]) {
    expect(sessionOfCookie(bad)).toEqual(Option.none());
  }
});
