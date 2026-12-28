import { existsSync } from 'node:fs';

import { NodeServices } from '@effect/platform-node';
import { RenderPurchaseFactsSchema } from '@app/storefront-foundation/render/view';
import { Deferred, Effect, Result, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { documentParts, headProblems, structuredData } from '../support/document-parts.ts';
import { HOSTILE } from '../support/hostile-text.ts';
import { APP, servedCopy } from '../support/served-build.ts';
import { PURCHASE_MEDIA_TYPE, PURCHASE_QUANTITY_HEADER } from '../../src/storefront/purchase-media-type.ts';
import {
  alternateHost,
  foreignVariantId,
  secondUnitId,
  secondVariantId,
  unconfirmedVariantId,
  variantId,
} from '../support/product-page-world.ts';

/**
 * A Product page of the application's own production server, rendered by the real framework from the real build: the
 * guard, the route, the head and the stream are the build's own. Only the Storefront API's wire is scripted
 * (see `served-product-runtime.ts`). What is asserted is the document as the
 * server sent it, read without running any script, the way a crawler that does not run JavaScript reads it.
 */
class ApplicationNotBuiltError extends Schema.TaggedError<ApplicationNotBuiltError>()('ApplicationNotBuiltError', {
  message: Schema.String,
}) {}

/** A port per process of the test run, apart from the other served test's, in the range of dynamic ports. */
const servedPort = (): number => 20_000 + ((process.pid + 7919) % 30_000);

const serving = Effect.gen(function* start() {
  if (!existsSync(`${APP}dist/server/modern.server.js`)) {
    return yield* new ApplicationNotBuiltError({ message: 'The application is not built: run its build first.' });
  }
  const root = yield* servedCopy;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const port = servedPort();
  const handle = yield* spawner.spawn(
    ChildProcess.make('./node_modules/.bin/modern', ['serve'], {
      cwd: root,
      env: {
        NODE_ENV: 'production',
        ONTOS_STOREFRONT_CLIENT_ID: 'served-test-client',
        ONTOS_STOREFRONT_CLIENT_SECRET: 'served-test-secret',
        STOREFRONT_PORT: String(port),
      },
      extendEnv: true,
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    }),
  );
  const listening = yield* Deferred.make<boolean>();
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.decodeText(Stream.merge(handle.stdout, handle.stderr)), (chunk) =>
      chunk.includes('Local:') || chunk.includes('Error') ? Deferred.succeed(listening, true) : Effect.void,
    ),
  );
  yield* Deferred.await(listening);
  return { port };
});

interface Served {
  readonly body: string;
  readonly headers: ReadonlyMap<string, string>;
  readonly status: number;
}

/** What `curl --include` wrote: the status line, the headers (names in lower case) and the body, as the server sent them. */
const servedOf = (written: string): Served => {
  const [head = '', ...rest] = written.split('\r\n\r\n');
  const [statusLine = '', ...lines] = head.split('\r\n');
  return {
    body: rest.join('\r\n\r\n'),
    headers: new Map(
      lines.map((line) => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]),
    ),
    status: Number(statusLine.split(' ')[1]),
  };
};

/** One request with the `Host` header of the deployment: `fetch` may not send it, so `curl` writes what came back. */
const get = (port: number, path: string, host: string, headers: readonly string[] = []) =>
  Effect.gen(function* fetched() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const written = yield* spawner.string(
      ChildProcess.make('curl', [
        '--silent',
        '--show-error',
        '--include',
        '--max-time',
        '20',
        '--header',
        `Host: ${host}`,
        ...headers.flatMap((header) => ['--header', header]),
        `http://127.0.0.1:${port}${path}`,
      ]),
    );
    return servedOf(written);
  });

const HOST = 'shop.example.test';
const PRODUCT = '/cs/cs-p/aku-vrtacka';
const ALIASES = [
  ['/cs/cs-p/old', HOST, 308],
  ['/cs/cs-p/campaign', HOST, 307],
  [PRODUCT, alternateHost, 308],
] as const;
const PRODUCT_ADDRESSES = [[PRODUCT, HOST], ...ALIASES] as const;
const currentLinks = (html: string) =>
  [...documentParts(html).body.matchAll(/<a\b[^>]*aria-current="true"[^>]*>/gu)].map(
    ([tag]) => /href="(?<href>[^"]*)"/u.exec(tag)?.groups?.['href'],
  );
const escaped = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const name = `Vrtačka ${HOSTILE} cs`;
/** The head of the Product page: one canonical URL, whichever Variant is open. */
const PRODUCT_HEAD = {
  canonical: `https://${HOST}${PRODUCT}`,
  hreflangs: [
    { href: `https://${HOST}${PRODUCT}`, hreflang: 'cs' },
    { href: `https://${HOST}/en/en-p/drill`, hreflang: 'en' },
    { href: `https://${HOST}${PRODUCT}`, hreflang: 'x-default' },
  ],
  robots: 'index,follow',
  title: escaped(name),
};

it.effect(
  'sends the head of a Product page, and its content, in the first bytes of the real server, without running any script',
  () =>
    Effect.scoped(
      Effect.gen(function* productPage() {
        const { port } = yield* serving;
        const page = yield* get(port, PRODUCT, HOST);
        expect(page.status).toBe(200);
        expect(page.headers.get('content-type')).toContain('text/html');
        const { body, head } = documentParts(page.body);
        // review M2 (i): every tag a crawler reads is in the head, once, and none is in the body
        expect(headProblems(page.body, PRODUCT_HEAD)).toEqual([]);
        expect(page.body.startsWith('<!doctype html><html lang="cs"><head>')).toBe(true);
        // the page itself is in the first bytes too: no script has to run to read it
        expect(body).toContain('<h1>');
        expect(body).toContain('Základní');
        expect(body).toContain(`href="?variant=${variantId}"`);
        expect(body).toContain(`href="?variant=${secondVariantId}"`);
        expect(currentLinks(page.body)).toEqual([]);
        expect(body).toContain(escaped(`Text ${HOSTILE} `));
        // review M2 (ii): no text of an owner ends a script, in the head, the stream or the document's data
        expect(page.body).not.toContain(HOSTILE);
        expect(page.body).not.toContain('<script>window.pwned');
        expect(page.body.split('<script')).toHaveLength(page.body.split('</script>').length);
        const structured = structuredData(head).map((text) =>
          Result.getOrThrow(Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json))(text)),
        );
        expect(JSON.stringify(structured)).toContain(JSON.stringify(name).slice(1, -1));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 180_000 },
);

it.effect(
  'answers a purchase ask for the quantity its header names, through the real server',
  () =>
    Effect.scoped(
      Effect.gen(function* purchaseAsk() {
        const { port } = yield* serving;
        const answered = yield* get(port, `${PRODUCT}?variant=${secondVariantId}`, HOST, [
          `Accept: ${PURCHASE_MEDIA_TYPE}`,
          `${PURCHASE_QUANTITY_HEADER}: 3`,
        ]);
        expect(answered.status).toBe(200);
        expect(answered.headers.get('content-type')).toContain(PURCHASE_MEDIA_TYPE);
        const schema = Schema.fromJsonString(Schema.Struct({ purchase: RenderPurchaseFactsSchema }));
        const { purchase } = yield* Schema.decodeUnknownEffect(schema)(answered.body);
        expect(purchase).toMatchObject({ quantity: '3', unitId: secondUnitId, variantId: secondVariantId });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 180_000 },
);

/** Every way a link can name no Variant of the Product: nothing, two, no identifier, another spelling, another Product's. */
const INVALID_SELECTIONS = [
  'variant=',
  'variant',
  'variant=nope',
  'variant=%ZZ',
  `variant=${variantId}&variant=${variantId}`,
  `variant=${variantId}&variant=nope`,
  `variant=${variantId}&%76ariant=${secondVariantId}`,
  `variant=${secondVariantId.toUpperCase()}`,
  `variant=${foreignVariantId}`,
] as const;

it.effect(
  'opens the exact Variant a link names under the one canonical of its Product, and no other Product page for a link that names none',
  () =>
    Effect.scoped(
      Effect.gen(function* exactVariant() {
        const { port } = yield* serving;
        const exactQuery = `?variant=${secondVariantId}`;
        const expectSelected = (page: Served, path: string) => {
          expect(page.status, path).toBe(200);
          expect(headProblems(page.body, PRODUCT_HEAD), path).toEqual([]);
          expect(currentLinks(page.body), path).toEqual([exactQuery]);
        };
        expectSelected(yield* get(port, PRODUCT + exactQuery, HOST), PRODUCT);
        for (const [path, host, status] of ALIASES) {
          const moved = yield* get(port, path + exactQuery, host);
          expect(moved.status, path).toBe(status);
          expect(moved.headers.get('location'), path).toBe(PRODUCT_HEAD.canonical + exactQuery);
          const destination = new URL(moved.headers.get('location') ?? '');
          expectSelected(yield* get(port, destination.pathname + destination.search, destination.host), path);
        }
        const foreign = yield* get(port, `/cs/cs-p/jiny-0?variant=${foreignVariantId}`, HOST);
        expect(foreign.status).toBe(200);
        expect(currentLinks(foreign.body)).toEqual([`?variant=${foreignVariantId}`]);
        const absent = yield* get(port, '/cs/cs-p/neznama', HOST);
        expect(absent.status).toBe(404);
        expect(absent.headers.has('location')).toBe(false);
        const told: Record<string, string> = {};
        const tell = ({ body, headers, status }: Served) =>
          status === 404 && body === absent.body && !headers.has('location')
            ? 'absent'
            : `${status} ${headers.get('location') ?? ''}`.trim();
        for (const query of INVALID_SELECTIONS) {
          for (const [path, host] of PRODUCT_ADDRESSES) {
            told[`${host}${path}?${query}`] = tell(yield* get(port, `${path}?${query}`, host));
          }
          told[`purchase of ?${query}`] = tell(
            yield* get(port, `${PRODUCT}?${query}`, HOST, [`Accept: ${PURCHASE_MEDIA_TYPE}`]),
          );
        }
        expect(Object.entries(told).filter(([, answered]) => answered !== 'absent')).toEqual([]);
        // The API found the Product and did not confirm the Variant: that proves nothing, so it is an outage.
        expect((yield* get(port, '/cs/cs-p/old', HOST)).status).toBe(308);
        for (const [path, host] of PRODUCT_ADDRESSES) {
          const unconfirmed = yield* get(port, `${path}?variant=${unconfirmedVariantId}`, host);
          expect(unconfirmed.status, path).toBe(503);
          expect(unconfirmed.headers.has('location'), path).toBe(false);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 180_000 },
);

it.effect(
  'answers a hidden Product as an unknown one whatever Variant the link carries',
  () =>
    Effect.scoped(
      Effect.gen(function* hiddenSelection() {
        const { port } = yield* serving;
        const unknown = yield* get(port, '/cs/cs-p/neznama', HOST);
        expect(unknown.status).toBe(404);
        expect(unknown.headers.has('location')).toBe(false);
        expect(unknown.body).not.toContain('skryta');
        expect(unknown.body).not.toContain('Vrtačka');
        for (const query of ['', `variant=${variantId}`, ...INVALID_SELECTIONS]) {
          for (const path of ['/cs/cs-p/skryta', '/cs/cs-p/hidden-alias', '/cs/cs-p/neznama']) {
            const url = query === '' ? path : `${path}?${query}`;
            const answered = yield* get(port, url, HOST);
            expect(answered.status, url).toBe(404);
            expect(answered.body, url).toBe(unknown.body);
            expect(answered.headers.has('location'), url).toBe(false);
            expect([...answered.headers.keys()].toSorted(), url).toEqual([...unknown.headers.keys()].toSorted());
            for (const [key, value] of unknown.headers) {
              if (key !== 'date') {
                expect(answered.headers.get(key), `${url} ${key}`).toBe(value);
              }
            }
          }
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 180_000 },
);
