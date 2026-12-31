import { NodeCrypto } from '@effect/platform-node';
import { Layer, Context, Effect, Exit, Logger, Ref, Stream, Tracer } from 'effect';
import type { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import type { PublicDocuments } from '../../../src/serving/public-documents.service.ts';
import { makeLifecycleWorld, partText, publishSitemap } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import {
  makePublicDocumentsRuntime,
  outageOf,
  serveOnSocket,
  servingLayer,
} from '../../support/public-documents-harness.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * The production public route (#1736) over services this suite chooses, so revisions, outages and switches can be staged.
 * Driven through the web handler for the HTTP matrix and through a real Node HTTP server for what only a socket shows.
 * `composed-api.test.ts` drives the composed production API of the unit.
 */

const S = '"channel_publication"';
const ORIGIN = 'http://public.channel-publication.test';
const BASE = '/channel-publication/public';

const webHandle = Effect.fnUntraced(function* webHandle(service: Layer.Layer<PublicDocuments>) {
  const assembled = makePublicDocumentsRuntime(service);
  return yield* Effect.acquireRelease(
    Effect.sync(() => assembled.createHandler()),
    (handler) => Effect.promise(async () => await handler.dispose()),
  );
});

const webHandler = Effect.fnUntraced(function* webHandler(service: Layer.Layer<PublicDocuments>) {
  const web = yield* webHandle(service);
  return (path: string, init: { readonly headers?: Record<string, string>; readonly method?: string } = {}) =>
    Effect.promise(async () => {
      const response = await web.handler(
        new Request(`${ORIGIN}${path}`, {
          headers: { 'user-agent': 'channel-fetcher', ...init.headers },
          method: init.method ?? 'GET',
        }),
      );
      return { body: await response.text(), headers: response.headers, status: response.status };
    });
});

/** A client that reads at its own pace over a real socket and reports how the transfer ended. */
const transferOf = Effect.fnUntraced(function* transferOf<Failure = never, Requirements = never>(
  client: HttpClient.HttpClient,
  path: string,
  options: {
    readonly afterFirstChunk?: Effect.Effect<unknown, Failure, Requirements>;
    readonly headers?: Record<string, string>;
  } = {},
) {
  const response = yield* client.get(path, { headers: options.headers ?? {} });
  const pieces = yield* Ref.make<readonly Uint8Array[]>([]);
  const awaitingFirst = yield* Ref.make(true);
  const ended = yield* response.stream.pipe(
    Stream.tap((chunk) =>
      Effect.gen(function* observeChunk() {
        yield* Ref.update(pieces, (all) => [...all, chunk]);
        if (yield* Ref.getAndSet(awaitingFirst, false)) {
          yield* options.afterFirstChunk ?? Effect.void;
        }
      }),
    ),
    Stream.runDrain,
    Effect.exit,
  );
  return {
    complete: Exit.isSuccess(ended),
    declaredLength: response.headers['content-length'],
    received: Buffer.concat(yield* Ref.get(pieces)),
    status: response.status,
  };
});

const withdraw = (world: LifecycleWorld, target: SeededTarget) =>
  world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).withdrawal.record({ epoch: 1, targetId: target.targetId }),
  );

/** Two indexes that list nothing and differ in their white space, which a frame element may hold. */
const LIVE_INDEX = '<sitemapindex> </sitemapindex>';
const ANONYMOUS_INDEX = '<sitemapindex>  </sitemapindex>';
const bigText = (target: SeededTarget, marker: string) => partText(target, marker, 20_000_000);

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication public route',
  (suite) => {
    suite.effect('answers the HTTP matrix: 200, 304, 404, 405 and 503 with their cache headers and fixed bodies', () =>
      Effect.scoped(
        Effect.gen(function* verifyMatrix() {
          const world = yield* makeLifecycleWorld;
          const live = yield* world.seedTarget('SITEMAP');
          const empty = yield* world.seedTarget('SITEMAP');
          const gone = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, live, { index: LIVE_INDEX });
          yield* publishSitemap(world, gone);
          yield* withdraw(world, gone);
          const get = yield* webHandler(servingLayer(world.runtime));
          const ok = yield* get(`${BASE}/${live.publicKey}`);
          expect(ok.status).toBe(200);
          expect(ok.body).toBe(LIVE_INDEX);
          expect(ok.headers.get('content-type')).toBe('application/xml; charset=utf-8');
          expect(ok.headers.get('cache-control')).toBe('no-cache');
          expect(ok.headers.get('etag')).toMatch(/^"[0-9a-f-]{36}\.[0-9a-f]{64}"$/u);
          expect(ok.headers.get('content-length')).toBe(String(new TextEncoder().encode(ok.body).byteLength));
          expect(ok.headers.get('set-cookie')).toBeNull();
          const tag = ok.headers.get('etag') ?? '';
          const unchanged = yield* get(`${BASE}/${live.publicKey}`, { headers: { 'if-none-match': tag } });
          expect([unchanged.status, unchanged.body, unchanged.headers.get('etag')]).toEqual([304, '', tag]);
          const missing = yield* get(`${BASE}/${'c'.repeat(48)}`);
          const withdrawn = yield* get(`${BASE}/${gone.publicKey}`);
          expect([missing.status, withdrawn.status]).toEqual([404, 404]);
          expect(missing.headers.get('cache-control')).toBe('no-store');
          // A withdrawn address is indistinguishable from one that never existed, byte for byte.
          expect(withdrawn.body).toBe(missing.body);
          const notIssued = yield* get(`${BASE}/${empty.publicKey}`);
          expect(notIssued.status).toBe(503);
          expect(notIssued.headers.get('cache-control')).toBe('no-store');
          expect(JSON.parse(notIssued.body)).toMatchObject({ retryable: true, status: 503 });
          for (const address of [`${BASE}/${live.publicKey}`, `${BASE}/${live.publicKey}/parts/part-1.xml`]) {
            for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
              const refused = yield* get(address, { method });
              expect(
                [refused.status, refused.headers.get('allow'), refused.headers.get('cache-control')],
                method,
              ).toEqual([405, 'GET', 'no-store']);
            }
          }
          // A method no route declares is the router's own refusal, and it is not stored either.
          const undeclared = yield* get(`${BASE}/${live.publicKey}`, { method: 'PROPFIND' });
          expect([undeclared.status, undeclared.headers.get('cache-control')]).toEqual([404, 'no-store']);
        }),
      ),
    );

    suite.effect(
      'ignores Authorization and Cookie, sets no cookie, and never revalidates an invalidated document',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyAnonymity() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            yield* publishSitemap(world, target, { index: ANONYMOUS_INDEX });
            const get = yield* webHandler(servingLayer(world.runtime));
            const plain = yield* get(`${BASE}/${target.publicKey}`);
            const credentialed = yield* get(`${BASE}/${target.publicKey}`, {
              headers: {
                authorization: 'Bearer secret-token',
                cookie: 'session=abc; tenant=other',
                'x-tenant-id': 'x',
              },
            });
            expect([credentialed.status, credentialed.body]).toEqual([200, ANONYMOUS_INDEX]);
            expect(credentialed.headers.get('etag')).toBe(plain.headers.get('etag'));
            expect(credentialed.headers.get('set-cookie')).toBeNull();
            expect(credentialed.headers.get('www-authenticate')).toBeNull();
            const unknown = yield* get(`${BASE}/${'d'.repeat(48)}`, {
              headers: { authorization: 'Bearer secret-token' },
            });
            expect(unknown.status).toBe(404);
            expect(unknown.body).not.toContain('secret-token');
            yield* world.run(
              `INSERT INTO ${S}.invalidation (tenant_id, target_id, sequence, reason, observed_at, business_intent_key) VALUES ($1, $2, 1, 'MANUAL', now(), 'invalidation-route')`,
              [target.tenantId, target.targetId],
            );
            const revalidated = yield* get(`${BASE}/${target.publicKey}`, {
              headers: { 'if-none-match': plain.headers.get('etag') ?? '' },
            });
            expect([revalidated.status, revalidated.headers.get('cache-control')]).toEqual([503, 'no-store']);
          }),
        ),
    );

    suite.effect('refuses overlong, short, mis-charset and percent-encoded keys and part names as one not found', () =>
      Effect.scoped(
        Effect.gen(function* verifyAddressForms() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: partText(target, 'p') }] });
          const get = yield* webHandler(servingLayer(world.runtime));
          const reference = yield* get(`${BASE}/${'e'.repeat(48)}`);
          const paths = [
            `${BASE}/${'a'.repeat(100)}`,
            `${BASE}/${'a'.repeat(31)}`,
            `${BASE}/${target.publicKey.slice(0, 47)}%2e`,
            `${BASE}/${target.publicKey.slice(0, 40)}%2f${target.publicKey.slice(0, 7)}`,
            `${BASE}/${target.publicKey.slice(0, 47)}%00`,
            `${BASE}/${target.publicKey.slice(0, 47)}%20`,
            `${BASE}/${target.publicKey.slice(0, 47)}%C3%A9`,
            `${BASE}/${target.publicKey}/parts/..%2fsitemap.xml`,
            `${BASE}/${target.publicKey}/parts/${'p'.repeat(100)}`,
            `${BASE}/${target.publicKey}/parts/part-2.xml`,
            `${BASE}/${'f'.repeat(48)}/parts/part-1.xml`,
          ];
          for (const path of paths) {
            const answer = yield* get(path);
            expect([answer.status, answer.body, answer.headers.get('cache-control')], path).toEqual([
              404,
              reference.body,
              'no-store',
            ]);
          }
          // `/parts/%2e%2e` is normalized to the document's own address by the URL layer before routing, so it is that document.
          // No key is longer than 100 characters. Past that the router itself finds no route, before the service is asked:
          // its 404 has no body, and it is stated as not to be stored like every other refusal.
          for (const length of [101, 129, 300, 2000]) {
            const routed = yield* get(`${BASE}/${'a'.repeat(length)}`);
            const routedPart = yield* get(`${BASE}/${target.publicKey}/parts/${'p'.repeat(length)}`);
            expect(routedPart.status, `part ${length}`).toBe(404);
            expect(routed.status, String(length)).toBe(404);
            expect(routed.body, String(length)).not.toContain('<');
            expect(
              [routed.headers.get('cache-control'), routedPart.headers.get('cache-control')],
              String(length),
            ).toEqual(['no-store', 'no-store']);
          }
          // Percent-encoding of a legal character is the same address, not a second one.
          const encoded = yield* get(
            `${BASE}/${target.publicKey.slice(0, 47)}%${target.publicKey.codePointAt(47)?.toString(16)}`,
          );
          expect(encoded.status).toBe(200);
          const part = yield* get(`${BASE}/${target.publicKey}/parts/part-1.xml`);
          expect([part.status, part.body]).toEqual([200, partText(target, 'p')]);
        }),
      ),
    );

    suite.effect('leaks nothing of the database, the tenant or the target in any answer', () =>
      Effect.scoped(
        Effect.gen(function* verifyNoLeak() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const empty = yield* world.seedTarget('SITEMAP');
          const { revisionId } = yield* publishSitemap(world, target);
          const secrets = [
            target.tenantId,
            target.targetId,
            empty.targetId,
            empty.tenantId,
            revisionId,
            'channel_publication',
            'select ',
            'ontos_runtime',
            'restore',
          ];
          const down = { value: false };
          const outage = yield* webHandler(servingLayer(outageOf(world.runtime, down)));
          const get = yield* webHandler(servingLayer(world.runtime));
          down.value = true;
          const answers = [
            yield* outage(`${BASE}/${target.publicKey}`),
            yield* get(`${BASE}/${empty.publicKey}`),
            yield* get(`${BASE}/${'9'.repeat(48)}`),
            yield* get(`${BASE}/${target.publicKey}`, { method: 'POST' }),
          ];
          for (const answer of answers) {
            for (const secret of secrets) {
              expect(`${answer.body} ${[...answer.headers.entries()].join(' ')}`.toLowerCase()).not.toContain(
                secret.toLowerCase(),
              );
            }
          }
          // A database outage is a temporary refusal with the same fixed text as a document not issued, never a 404.
          expect(answers[0]?.status).toBe(503);
          expect(answers[0]?.body).toBe(answers[1]?.body);
          expect(answers[0]?.headers.get('cache-control')).toBe('no-store');
          down.value = false;
          expect((yield* outage(`${BASE}/${target.publicKey}`)).status).toBe(200);
        }),
      ),
    );

    suite.effect(
      'puts the full document on a real socket and ends a withdrawn transfer as an aborted one',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyWire() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const text = bigText(target, 'wire');
            yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text }] });
            const web = yield* webHandle(servingLayer(world.runtime));
            const client = yield* serveOnSocket(web.handler);
            const part = `${BASE}/${target.publicKey}/parts/part-1.xml`;
            const intact = yield* transferOf(client, part, { headers: { authorization: 'Bearer x', cookie: 'a=b' } });
            expect([intact.status, intact.complete]).toEqual([200, true]);
            expect(intact.declaredLength).toBe(String(Buffer.byteLength(text)));
            expect(Buffer.compare(intact.received, Buffer.from(text))).toBe(0);
            // The reader stops after the first chunk; the target is withdrawn; the reader goes on.
            const cut = yield* transferOf(client, part, {
              afterFirstChunk: withdraw(world, target),
            });
            expect(cut.status).toBe(200);
            // What was cut off is never presented as a shorter file: the transfer ended as a failure.
            expect(cut.complete).toBe(false);
            expect(cut.received.byteLength).toBeLessThan(Buffer.byteLength(text));
            const gone = yield* transferOf(client, part);
            expect(gone.status).toBe(404);
          }),
        ),
      60_000,
    );

    suite.effect(
      'finishes a transfer already started on the socket when a valid successor replaces the revision',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyWireReplacement() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const oldText = bigText(target, 'old');
            yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: oldText }] });
            const web = yield* webHandle(servingLayer(world.runtime));
            const client = yield* serveOnSocket(web.handler);
            const replaced = yield* transferOf(client, `${BASE}/${target.publicKey}/parts/part-1.xml`, {
              afterFirstChunk: publishSitemap(world, target, {
                parts: [{ name: 'part-2.xml', text: bigText(target, 'new') }],
              }),
            });
            expect([replaced.status, replaced.complete]).toEqual([200, true]);
            expect(Buffer.compare(replaced.received, Buffer.from(oldText))).toBe(0);
            const fresh = yield* transferOf(client, `${BASE}/${target.publicKey}/parts/part-2.xml`);
            expect([fresh.status, fresh.complete]).toEqual([200, true]);
            expect((yield* transferOf(client, `${BASE}/${target.publicKey}/parts/part-1.xml`)).status).toBe(404);
          }),
        ),
      60_000,
    );

    suite.effect('writes a public key neither to the request log nor to a trace (#1736)', () =>
      Effect.scoped(
        Effect.gen(function* verifySilence() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: partText(target, 'quiet') }] });
          const web = yield* webHandle(servingLayer(world.runtime));
          const logged: string[] = [];
          const traced: Tracer.NativeSpan[] = [];
          // The web handler takes services of any kind, so the two observers are stated as such.
          const observers = Context.merge(
            Context.makeUnsafe<unknown>(new Map()),
            Context.make(
              Logger.CurrentLoggers,
              new Set([
                Logger.make((options) => {
                  logged.push(Logger.formatJson.log(options));
                }),
              ]),
            ),
          ).pipe(
            Context.add(
              Tracer.Tracer,
              Tracer.make({
                span: (options) => {
                  const span = new Tracer.NativeSpan(options);
                  traced.push(span);
                  return span;
                },
              }),
            ),
          );
          const answered = (path: string, method = 'GET') =>
            Effect.promise(async () => {
              const response = await web.handler(new Request(`${ORIGIN}${path}`, { method }), observers);
              await response.text();
              return response.status;
            });
          const address = `/channel-publication/public/${target.publicKey}`;
          expect(
            yield* Effect.forEach(
              [address, `${address}/parts/part-1.xml`, `${address}/parts/part-1.xml/more`, `${address}/elsewhere`],
              (path) => answered(path),
            ),
          ).toEqual([200, 200, 404, 404]);
          expect(yield* answered(address, 'POST')).toBe(405);
          const spans = traced.map((span) => [span.name, ...span.attributes].join(' '));
          expect([...logged, ...spans].join('\n')).not.toContain(target.publicKey);
          // The observers do see this handler: a request outside the public prefix is logged and traced with its path.
          expect(yield* answered('/outside-the-prefix')).toBe(404);
          expect(logged.join('\n')).toContain('/outside-the-prefix');
          expect(traced.length).toBeGreaterThan(0);
        }),
      ),
    );
  },
);
