import { Context, Duration, Effect, Layer, Logger, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpMiddleware, HttpRouter, HttpServerResponse } from 'effect/http';

import {
  captureRequestEvidence,
  CurrentRequestEvidence,
  newDeviceCookie,
  storedEvidence,
} from '../../src/http/request-evidence.ts';
import type { RequestEvidence } from '../../src/http/request-evidence.ts';
import { requestTelemetryMiddleware } from '../../src/observability/request-telemetry.ts';

const EDGE =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
const DEVICE = '3f0c8f0e-6a3a-4b53-9d0e-2f6f1f1c9a11';

const fixture = () => {
  const seen: (RequestEvidence | null)[] = [];
  const logs: string[] = [];
  const observe = Effect.gen(function* observe() {
    yield* Effect.yieldNow;
    seen.push(yield* CurrentRequestEvidence);
    return HttpServerResponse.empty();
  });
  const { dispose, handler } = HttpRouter.toWebHandler(
    Layer.mergeAll(
      requestTelemetryMiddleware,
      HttpRouter.add('GET', '/reads/:id', observe),
      HttpRouter.add('GET', '/untraced', observe),
      HttpRouter.add('GET', '/mcp', observe),
      Layer.succeed(HttpMiddleware.TracerDisabledWhen, (request) => request.url === '/untraced'),
      Logger.layer([Logger.formatJson.pipe(Logger.map((line) => logs.push(line)))]),
    ),
  );
  const send = (path: string, headers: Record<string, string>) =>
    Effect.promise(() => handler(new Request(`https://example.invalid${path}`, { headers }), Context.empty()));
  return { dispose: Effect.promise(dispose), logs, seen, send };
};

it.effect('records who asked, from where and for what, without secrets and without telling telemetry', () =>
  Effect.gen(function* recordsEvidence() {
    const { dispose, logs, seen, send } = fixture();
    yield* send('/reads/42?q=Jan%20Novak', {
      'accept-language': 'cs,en;q=0.8',
      authorization: 'Bearer secret-token',
      cookie: `session=secret-session; ontos-device=${DEVICE}`,
      referer: 'https://shell.example/cs/zakaznici?q=Novak',
      'sec-ch-ua-platform-version': '"27.4.0"',
      'sec-fetch-site': 'same-origin',
      'user-agent': EDGE,
      'x-forwarded-for': 'forged, 198.51.100.7, 2001:db8::1',
      'x-real-ip': '2001:db8::1',
    });
    const [evidence] = seen;
    expect(evidence).toMatchObject({
      acceptLanguage: 'cs,en;q=0.8',
      browser: 'Edg/159',
      clientHints: { 'sec-ch-ua-platform-version': '"27.4.0"' },
      deviceId: expect.stringMatching(/^[a-f0-9]{64}$/u),
      fetchMetadata: { 'sec-fetch-site': 'same-origin' },
      forwardedFor: ['198.51.100.7', '2001:db8::1'],
      method: 'GET',
      path: '/reads/42',
      platform: 'Macintosh',
      realIp: '2001:db8::1',
      refererPath: '/cs/zakaznici',
      userAgent: EDGE,
    });
    expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(evidence)).not.toMatch(
      /secret|Novak|3f0c8f0e/u,
    );
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toMatch(/2001:db8|198\.51|Macintosh|Edg\//u);
    yield* dispose;
  }),
);

it.effect('keeps concurrent requests apart and covers routes that telemetry skips', () =>
  Effect.gen(function* isolatesRequests() {
    const { dispose, seen, send } = fixture();
    yield* Effect.all(
      ['192.0.2.1', '192.0.2.2', 'not-an-address'].map((ip) => send('/untraced', { 'x-real-ip': ip })),
      { concurrency: 'unbounded' },
    );
    expect(new Set(seen.map((evidence) => evidence?.realIp))).toEqual(new Set(['192.0.2.1', '192.0.2.2', null]));
    expect(new Set(seen.map((evidence) => evidence?.requestId)).size).toBe(3);
    expect(seen.every((evidence) => evidence?.fingerprint === null && evidence.deviceId === null)).toBe(true);
    yield* dispose;
  }),
);

it('gives a browser one durable device ID and replaces a malformed one', () => {
  expect(newDeviceCookie({ 'ontos-device': DEVICE }, true)).toBeUndefined();
  const issued = newDeviceCookie({ 'ontos-device': 'chosen-by-client' }, true);
  expect(issued).toMatchObject({
    name: 'ontos-device',
    options: { httpOnly: true, maxAge: Duration.days(400), path: '/', sameSite: 'lax', secure: true },
    value: expect.stringMatching(/^[a-f0-9-]{36}$/u),
  });
  expect(newDeviceCookie({}, false)?.options?.secure).toBe(false);
});

it.effect('uses sorted header names, not values or insertion order, and isolates MCP sessions', () =>
  Effect.gen(function* nonBrowserEvidence() {
    const { dispose, logs, seen, send } = fixture();
    yield* send('/reads/1', {
      accept: 'application/json',
      'user-agent': 'python-requests/2.0',
      'x-api-key': 'FAKE_SECRET_KEY',
    });
    yield* send('/reads/2', { accept: '*/*', 'user-agent': 'curl/8.1', 'x-api-key': 'FAKE_OTHER_KEY' });
    const [first, second] = seen;
    expect(first).toMatchObject({ clientKind: 'api', sdk: 'python-requests', version: 2 });
    expect(second).toMatchObject({
      clientKind: 'api',
      headerFingerprint: first?.version === 2 ? first.headerFingerprint : null,
      sdk: 'curl',
    });
    yield* Effect.all(
      ['one', 'two'].map((name) =>
        send('/mcp', {
          authorization: 'Bearer FAKE_TOKEN',
          'mcp-method': 'tools/call',
          'mcp-name': name,
          'mcp-protocol-version': '2026-07-28',
          'mcp-session-id': `FAKE_SESSION_${name}`,
        }),
      ),
      { concurrency: 'unbounded' },
    );
    const sessions = seen.flatMap((item) => (item?.version === 2 && item.mcp !== undefined ? [item.mcp] : []));
    expect(new Set(sessions.map((item) => item.sessionDigest)).size).toBe(2);
    expect(new Set(sessions.map((item) => item.name))).toEqual(new Set(['one', 'two']));
    expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ logs, seen })).not.toContain('FAKE_');
    yield* dispose;
  }),
);

const received = (headers: Record<string, string>, peer = '127.0.0.1') =>
  captureRequestEvidence({
    cookies: {},
    headers: { authorization: 'Bearer token', 'content-type': 'application/json', ...headers },
    method: 'POST',
    peerAddress: Option.some(peer),
    url: '/symmy-integration-api/reads/symmy-route-context',
  });
const NODE_FETCH = {
  accept: '*/*',
  'accept-encoding': 'gzip, deflate',
  'accept-language': '*',
  'sec-fetch-mode': 'cors',
  'user-agent': 'node',
};
const machine = { authContextRef: 'better-auth-api-key:key-1', authMethod: 'api_key' };

const NOT_RECORDED = { client: 'not_recorded', version: 3 };

it.effect('says internal only of a system job without any request, and never of a call that lost its client', () =>
  Effect.gen(function* unrecordedCalls() {
    const job = { authContextRef: 'job:outbox:run:1', authMethod: 'system' };
    expect(storedEvidence(null, job)).toEqual({ internal: true, version: 3 });
    expect(storedEvidence(null, machine)).toEqual(NOT_RECORDED);
    for (const headers of [{}, NODE_FETCH]) {
      // An integration call whose address a module did not pass on, and the read the Shell does for it as a system job.
      expect(storedEvidence(yield* received(headers), machine)).toEqual(NOT_RECORDED);
      expect(storedEvidence(yield* received(headers), job)).toEqual(NOT_RECORDED);
    }
  }),
);

it.effect('keeps every request that names a client or comes from another machine', () =>
  Effect.gen(function* outsideCalls() {
    const outside: readonly (readonly [Record<string, string>, string?])[] = [
      [{ 'x-real-ip': '203.0.113.7' }],
      [{ ...NODE_FETCH, 'x-real-ip': '203.0.113.7' }],
      [{ 'x-forwarded-for': '203.0.113.7' }],
      [NODE_FETCH, '192.0.2.8'],
      [{ ...NODE_FETCH, 'user-agent': 'curl/8' }],
      [{ ...NODE_FETCH, 'accept-language': 'cs' }],
      [{ ...NODE_FETCH, 'sec-fetch-site': 'same-origin' }],
      [{ ...NODE_FETCH, 'sec-ch-ua': '"Chromium"' }],
      [{ ...NODE_FETCH, referer: 'https://shell.example/cs' }],
    ];
    for (const [headers, peer] of outside) {
      expect(storedEvidence(yield* received(headers, peer), machine)).toMatchObject({ version: 2 });
    }
  }),
);

it.effect('drops from a row only what was empty or stands in its own columns', () =>
  Effect.gen(function* compactClient() {
    const evidence = yield* received({
      'accept-language': 'cs',
      'sec-fetch-site': 'same-origin',
      'user-agent': EDGE,
      'x-real-ip': '203.0.113.7',
    });
    const stored = storedEvidence(evidence, machine);
    const restored = {
      ...Object.fromEntries(Object.keys(evidence).map((name) => [name, null])),
      clientHints: {},
      forwardedFor: [],
      ...stored,
    };
    expect(restored).toEqual({ ...evidence, clientKind: 'api', clientReason: 'verified_api_key' });
    expect(Object.values(stored ?? {})).not.toContain(null);
    expect(stored).not.toHaveProperty('apiKeyId');
    expect(stored).not.toHaveProperty('authMethod');
  }),
);
