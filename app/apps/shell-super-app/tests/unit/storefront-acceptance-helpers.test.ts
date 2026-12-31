// @rstest-environment node
import { Effect, Exit } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { startNativeHttpServer } from '../support/native-http-server.ts';
import { atBarrier, partitionWinners } from '../support/storefront-acceptance/concurrency.ts';
import { redactHeaders, redactText } from '../support/storefront-acceptance/exchange.ts';
import { deliveredSignals } from '../support/storefront-acceptance/faults.ts';
import { readPage } from '../support/storefront-acceptance/html.ts';
import { headerValue, rawRequest } from '../support/storefront-acceptance/raw-http.ts';
import { walkRedirects } from '../support/storefront-acceptance/redirects.ts';
import { holdsNone } from '../support/storefront-acceptance/runners/observe.ts';
import { inspectInjection, scanCookies, scanForLeaks, xssPayloads } from '../support/storefront-acceptance/scanners.ts';

/** The scheme of a script URL, spelled in parts: it is test data, never a link of this code. */
const SCRIPT_SCHEME = ['java', 'script'].join('');

interface Answer {
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly status: number;
}

const redirectTo = (location: string, status = 308): Answer => ({ headers: { location }, status });
const plainAnswer = (body: string): Answer => ({ body, headers: { 'content-type': 'text/plain' }, status: 200 });

/** The answers of a loopback deployment pair: they depend on the Host header and the path, as a deployment's do. */
const answers = new Map<string, Answer>([
  ['a.localhost/a', redirectTo('/b')],
  ['a.localhost/b', redirectTo('/c')],
  ['a.localhost/c', plainAnswer('final')],
  ['a.localhost/loop-1', redirectTo('/loop-2')],
  ['a.localhost/loop-2', redirectTo('/loop-1')],
  ['a.localhost/open', redirectTo('https://evil.example/', 302)],
  ['a.localhost/cross', redirectTo('http://b.localhost/c')],
  ['b.localhost/c', plainAnswer('b')],
  ['a.localhost/script', redirectTo(`${SCRIPT_SCHEME}:alert(1)`)],
]);

const answerTo = (request: Request): Answer => {
  const host = (request.headers.get('host') ?? '').replace(/:\d+$/u, '').toLowerCase();
  const { pathname } = new URL(request.url);
  return answers.get(`${host}${pathname}`) ?? { status: 404 };
};

const serve = Effect.fn('serve')(function* serve() {
  const server = yield* startNativeHttpServer((request) => {
    const { body, headers, status } = answerTo(request);
    return Promise.resolve(new Response(body ?? null, { headers: new Headers(headers), status }));
  });
  return { port: Number(new URL(server.origin).port) };
});

it.live('the raw client sends the deployment Host header, follows nothing and reports chunk timing', () =>
  Effect.scoped(
    Effect.gen(function* raw() {
      const { port } = yield* serve();
      const response = yield* rawRequest({ host: `a.localhost:${port}`, path: '/a', port });
      expect(response.status).toBe(308);
      expect(headerValue(response, 'Location')).toBe('/b');
      expect(response.firstByteAtMs).toBeGreaterThanOrEqual(0);
      const head = yield* rawRequest({ host: `a.localhost:${port}`, method: 'HEAD', path: '/c', port });
      expect(head).toMatchObject({ body: '', status: 200 });
    }),
  ),
);

it.live(
  'the redirect walker reports a clean chain, a cycle, an open redirect, a cross-host hop and a non-http Location',
  () =>
    Effect.scoped(
      Effect.gen(function* walk() {
        const { port } = yield* serve();
        const admittedHosts = ['a.localhost', 'b.localhost'];
        const start = (path: string) => ({ admittedHosts, port, start: { host: `a.localhost:${port}`, path } });
        const chain = yield* walkRedirects(start('/a'));
        expect(chain.terminal.status).toBe(200);
        expect(chain.hops.map(({ status }) => status)).toEqual([308, 308, 200]);
        expect(chain.issues).toEqual(['chain']);
        const single = yield* walkRedirects(start('/b'));
        expect(single.issues).toEqual([]);
        expect((yield* walkRedirects(start('/loop-1'))).issues).toContain('cycle');
        expect((yield* walkRedirects(start('/open'))).issues).toEqual(['open_redirect']);
        expect((yield* walkRedirects(start('/script'))).issues).toContain('scheme');
        const cross = yield* walkRedirects(start('/cross'));
        expect(cross.issues).toEqual(['cross_host']);
        expect(cross.hops.map(({ host }) => new URL(`http://${host}`).hostname)).toEqual(admittedHosts);
      }),
    ),
);

const page = `<!doctype html><html lang="cs"><head><title>Police A</title>
<meta name="description" content="Popis"><link rel="canonical" href="https://shop-cs.localhost/cs/produkty/police-a">
<link rel="alternate" hreflang="sk" href="https://shop-sk.localhost/sk/produkty/police-a">
<meta property="og:title" content="Police A"><meta name="robots" content="index,follow">
<script type="application/ld+json">{"@type":"Product","name":"Police A"}</script>
<script>window.boot=1</script></head>
<body><main><h1>Police A</h1><h2>Parametry</h2><p>Text</p><a href="/cs/produkty/police-b">B</a></main></body></html>`;

it.effect('the page reader finds head metadata, JSON-LD, links and scripts without running anything', () =>
  Effect.sync(() => {
    const facts = readPage(page);
    expect(facts).toMatchObject({
      canonical: ['https://shop-cs.localhost/cs/produkty/police-a'],
      description: ['Popis'],
      executableScripts: 1,
      h1: ['Police A'],
      jsonLd: [{ '@type': 'Product', name: 'Police A' }],
      links: ['/cs/produkty/police-b'],
      metaRobots: ['index,follow'],
      openGraph: { 'og:title': 'Police A' },
      title: ['Police A'],
    });
    expect(facts.alternates).toEqual([{ href: 'https://shop-sk.localhost/sk/produkty/police-a', hreflang: 'sk' }]);
  }),
);

it.effect('the leak scanner finds a planted canary and a token shape, and nothing in clean surfaces', () =>
  Effect.sync(() => {
    const clean = [{ name: 'html', text: '<h1>Police A</h1> 1 290 Kč' }];
    const canaries = [{ label: 'client secret', value: 'sf-secret-4711' }];
    expect(scanForLeaks(clean, canaries)).toEqual([]);
    const planted = [
      { name: 'bundle', text: 'const s="sf-secret-4711"' },
      { name: 'cookie', text: 'session=eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiIxIn0.c2ln' },
      { name: 'log', text: 'Authorization: Bearer abcdefghijklmnop' },
    ];
    expect(scanForLeaks(planted, canaries).map(({ label, surface }) => `${surface}:${label}`)).toEqual([
      'bundle:client secret',
      'cookie:a JWT-shaped token',
      'log:an Authorization credential',
    ]);
    expect(scanForLeaks([planted[1] ?? clean[0] ?? { name: '', text: '' }], [], { tokenPatterns: false })).toEqual([]);
  }),
);

it.effect('a consumer exchange may state the ids of its own caller, and still nothing else of the run', () =>
  Effect.sync(() => {
    const canaries = [
      { label: 'own Tenant', value: 'tenant-of-the-consumer' },
      { label: 'other Tenant', value: 'tenant-of-another' },
      { label: 'client secret', value: 'sf-secret-4711' },
    ];
    const answer = {
      name: 'answer',
      statedToCaller: ['tenant-of-the-consumer'],
      text: 'tenant-of-the-consumer tenant-of-another sf-secret-4711',
    };
    expect(scanForLeaks([answer], canaries).map(({ label }) => label)).toEqual(['other Tenant', 'client secret']);
  }),
);

it.effect('the cookie scanner demands HttpOnly and SameSite, and Secure on https', () =>
  Effect.sync(() => {
    expect(scanCookies(['sid=1; Path=/; HttpOnly; SameSite=Lax'], { https: false })).toEqual([]);
    expect(scanCookies(['sid=1; Path=/'], { https: true }).map(({ problem }) => problem)).toEqual([
      'is readable by script (no HttpOnly)',
      'has no SameSite=Lax or Strict',
      'is not Secure on an https origin',
    ]);
  }),
);

it.effect('the injection scanner flags a payload that reached the page live and clears the same payload escaped', () =>
  Effect.sync(() => {
    const payload = xssPayloads.find(({ id }) => id === 'img-onerror');
    assert(payload !== undefined, 'the img-onerror payload is registered');
    const live = `<html><body><p>${payload.text}</p></body></html>`;
    const escaped =
      '<html><body><p>&lt;img src=x onerror=&quot;window.__xss=(window.__xss||0)+1&quot;&gt;</p></body></html>';
    const baseline = { executableScripts: 0 };
    const liveFacts = readPage(live);
    expect(liveFacts.eventHandlerAttributes).toHaveLength(1);
    expect(
      inspectInjection(live, { ...liveFacts, eventHandlerAttributes: [] }, payload, baseline).length,
    ).toBeGreaterThan(0);
    expect(inspectInjection(escaped, readPage(escaped), payload, baseline)).toEqual([]);
    const breakout = xssPayloads.find(({ id }) => id === 'json-ld-breakout');
    const brokenLd =
      '<html><head><script type="application/ld+json">{"name":"</script><script>x</script>"}</script></head></html>';
    assert(breakout !== undefined, 'the json-ld-breakout payload is registered');
    expect(inspectInjection(brokenLd, readPage(brokenLd), breakout, baseline).length).toBeGreaterThan(0);
  }),
);

it.effect('redaction removes the run secrets, bearer credentials, JWTs and form secrets', () =>
  Effect.sync(() => {
    const text =
      'Authorization: Bearer abcdefghijklmnop key=sf-secret-4711 client_secret=zzzzzz jwt eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiIxIn0.c2ln';
    const redacted = redactText(text, ['sf-secret-4711']);
    for (const leaked of ['abcdefghijklmnop', 'sf-secret-4711', 'zzzzzz', 'eyJhbGci']) {
      expect(redacted).not.toContain(leaked);
    }
  }),
);

it.effect('redaction removes the private network address of the machine and keeps loopback', () =>
  Effect.sync(() => {
    expect(
      redactText('Network:  http://192.168.1.20:4000/ 10.1.2.3 172.20.0.9 Local: http://127.0.0.1:4000/', []),
    ).toBe(
      'Network:  http://[private-address]:4000/ [private-address] [private-address] Local: http://127.0.0.1:4000/',
    );
    // The shared address space an overlay network numbers its machines in, and a link-local address.
    expect(redactText('https://100.64.0.1:1/ 100.127.255.254 169.254.10.2', [])).toBe(
      'https://[private-address]:1/ [private-address] [private-address]',
    );
    // Neighbouring public addresses stay as they are.
    expect(redactText('100.63.0.1 100.128.0.1 169.253.1.1', [])).toBe('100.63.0.1 100.128.0.1 169.253.1.1');
  }),
);

it.effect('the recorder withholds the Guest session header and every Guest reference by name and by shape', () =>
  Effect.sync(() => {
    const session = 'ccc:guest-session:0b9f1c2e-5d4a-4e8b-9a37-1f2e3d4c5b6a';
    const evidence = 'ccc:guest-evidence:0b9f1c2e-5d4a-4e8b-9a37-1f2e3d4c5b6a';
    expect(
      redactHeaders(
        [
          ['ontos-guest-session', session],
          ['x-other', `kept ${evidence}`],
          ['if-match', '"7"'],
        ],
        [],
      ),
    ).toEqual([
      ['ontos-guest-session', '[redacted]'],
      ['x-other', 'kept [guest-reference]'],
      ['if-match', '"7"'],
    ]);
    expect(redactText(`{"guestEvidenceRef":"${evidence}","guestSessionRef":"${session}"}`, [])).toBe(
      '{"guestEvidenceRef":"[guest-reference]","guestSessionRef":"[guest-reference]"}',
    );
  }),
);

it.effect('signal faults drop, duplicate and reorder a numbered sequence exactly as stated', () =>
  Effect.sync(() => {
    const signals = ['s0', 's1', 's2', 's3'];
    expect(deliveredSignals(signals, {})).toEqual(signals);
    expect(deliveredSignals(signals, { drop: [1] })).toEqual(['s0', 's2', 's3']);
    expect(deliveredSignals(signals, { duplicate: [2] })).toEqual(['s0', 's1', 's2', 's2', 's3']);
    expect(deliveredSignals(signals, { swap: [[0, 3]] })).toEqual(['s3', 's1', 's2', 's0']);
    expect(deliveredSignals(signals, { drop: [0], duplicate: [0], swap: [[1, 2]] })).toEqual(['s2', 's1', 's3']);
  }),
);

it.live('the barrier releases every contender together and the winners can be counted', () =>
  Effect.gen(function* race() {
    let claimed = false;
    const released = yield* atBarrier(8, (index) =>
      Effect.sync(() => {
        const won = !claimed;
        claimed = true;
        return { index, won };
      }),
    );
    const results = released.exits.flatMap((exit) => (Exit.isSuccess(exit) ? [exit.value] : []));
    expect(results).toHaveLength(8);
    expect(partitionWinners(results, ({ won }) => won).winners).toHaveLength(1);
    expect(released.spreadMillis).toBeLessThan(200);
  }),
);

it('a currency in the nonce of the response itself is not on the page, and one anywhere else is', () => {
  const headers = [['Content-Security-Policy', "script-src 'self' 'nonce-aCZKb+/w=='; object-src 'none'"]] as const;
  const passes = (body: string, stated: readonly (readonly [string, string])[] = headers): boolean =>
    holdsNone('the page', { body, headers: stated }, ['CZK']).held;
  const own = 'nonce="aCZKb+/w=="';
  expect(passes(`<script async ${own}>start()</script><style ${own}></style><link rel="preload" ${own}>`)).toBe(true);
  const caught = [
    `<script ${own}>start()</script><p>10 CZK</p>`,
    `<script ${own}>const currency = "CZK"</script>`,
    '<p data-nonce="CZK"></p>',
    '<script data-nonce="aCZKb+/w=="></script>',
    '<p>nonce="CZK"</p>',
    `<p>${own}</p>`,
    '<script nonce="CZK"></script>',
  ];
  expect(caught.filter((body) => passes(body))).toEqual([]);
  expect(passes(`<script ${own}></script>`, [])).toBe(false);
});
