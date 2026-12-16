import { existsSync } from 'node:fs';

import { NodeServices } from '@effect/platform-node';
import { Deferred, Effect, Result, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { documentParts, headProblems, structuredData } from '../support/document-parts.ts';
import { HOSTILE } from '../support/hostile-text.ts';
import { APP, servedCopy } from '../support/served-build.ts';
import { PURCHASE_MEDIA_TYPE, PURCHASE_QUANTITY_HEADER } from '../../src/storefront/purchase-media-type.ts';
import { variantId } from '../support/product-page-world.ts';

/**
 * A Product page of the application's own production server, rendered by the real framework from the real build: the
 * guard, the route, the head and the stream are the build's own. Only the owners behind the guard are scripted (the address
 * store, the host admission, the disclosure gate and the Storefront API's wire, see `served-product-runtime.ts`), because no
 * adapter of them exists yet, so the one real server renders nothing without them. What is asserted is the document as the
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

const nonceless = (text: string): string =>
  text.replaceAll(/nonce-[\w-]+/gu, 'nonce-N').replaceAll(/nonce="[\w-]+"/gu, 'nonce="N"');

const HOST = 'shop.example.test';
const PRODUCT = '/cs/cs-p/aku-vrtacka';
const escaped = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const name = `Vrtačka ${HOSTILE} cs`;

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
        expect(
          headProblems(page.body, {
            canonical: `https://${HOST}${PRODUCT}`,
            hreflangs: [
              { href: `https://${HOST}${PRODUCT}`, hreflang: 'cs' },
              { href: `https://${HOST}/en/en-p/drill`, hreflang: 'en' },
              { href: `https://${HOST}${PRODUCT}`, hreflang: 'x-default' },
            ],
            robots: 'index,follow',
            title: escaped(name),
          }),
        ).toEqual([]);
        expect(page.body.startsWith('<!doctype html><html lang="cs"><head>')).toBe(true);
        // the page itself is in the first bytes too: no script has to run to read it
        expect(body).toContain('<h1>');
        expect(body).toContain('Základní');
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
        const answered = yield* get(port, `${PRODUCT}?variant=${variantId}`, HOST, [
          `Accept: ${PURCHASE_MEDIA_TYPE}`,
          `${PURCHASE_QUANTITY_HEADER}: 3`,
        ]);
        expect(answered.status).toBe(200);
        expect(answered.headers.get('content-type')).toContain(PURCHASE_MEDIA_TYPE);
        expect(answered.body).toContain('"quantity":"3"');
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 180_000 },
);

it.effect(
  'answers a Product the disclosure gate hides with the bytes of a Product that does not exist, from the real server',
  () =>
    Effect.scoped(
      Effect.gen(function* hiddenProduct() {
        const { port } = yield* serving;
        const hidden = yield* get(port, '/cs/cs-p/skryta', HOST);
        const unknown = yield* get(port, '/cs/cs-p/neznama', HOST);
        expect(hidden.status).toBe(404);
        expect(unknown.status).toBe(404);
        expect(nonceless(hidden.body)).toBe(nonceless(unknown.body));
        expect(hidden.body).not.toContain('skryta');
        expect(hidden.body).not.toContain('Vrtačka');
        expect(nonceless(hidden.headers.get('content-security-policy') ?? '')).toBe(
          nonceless(unknown.headers.get('content-security-policy') ?? ''),
        );
        expect(hidden.headers.get('cache-control')).toBe(unknown.headers.get('cache-control'));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 180_000 },
);
