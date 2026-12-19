import { PublicDocumentKeySchema } from '@app/channel-publication-contracts/public-document';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { testDatabaseClients } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  makePublicServingSpikeRuntime,
  makeSpikeStore,
  spikeSchemaStatements,
} from '../support/public-serving-spike.fixture.ts';
import type { SpikeStore } from '../support/public-serving-spike.fixture.ts';

const ORIGIN = 'http://public.channel-publication.test';
const parts = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset>', '<url>Žluťoučký</url>', '</urlset>'];
const xml = parts.join('');
const encoder = new TextEncoder();

const randomId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const randomKey = randomId.pipe(Effect.map((id) => Schema.decodeSync(PublicDocumentKeySchema)(id.replaceAll('-', ''))));

/** The scratch schema with one chunked document per Tenant, dropped when the test's scope closes. */
const world = Effect.gen(function* spikeWorld() {
  const { admin, runtime } = yield* testDatabaseClients;
  const schema = `channel_publication_spike_${(yield* randomId).replaceAll('-', '')}`;
  yield* Effect.addFinalizer(() => admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).pipe(Effect.orDie));
  yield* Effect.forEach(spikeSchemaStatements(schema), (statement) => admin.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
  const publish = Effect.fnUntraced(function* publish(issued: boolean) {
    const publicKey = yield* randomKey;
    const tenantId = yield* randomId;
    yield* admin.unsafe(`INSERT INTO "${schema}".document VALUES ($1, $2, $3, $4, $5)`, [
      tenantId,
      publicKey,
      'revision-1',
      issued,
      parts.length,
    ]);
    yield* Effect.forEach(
      parts,
      (part, chunkNumber) =>
        admin.unsafe(`INSERT INTO "${schema}".chunk VALUES ($1, $2, $3, $4)`, [
          tenantId,
          publicKey,
          chunkNumber,
          encoder.encode(part),
        ]),
      { concurrency: 1, discard: true },
    );
    return { publicKey, tenantId };
  });
  return { admin, publish, runtime, schema, store: makeSpikeStore(runtime, schema) };
});

/** The assembly production uses, driven through its web handler with no credential of any kind. */
const serve = Effect.fnUntraced(function* serve(store: SpikeStore) {
  const assembled = makePublicServingSpikeRuntime(store);
  const web = yield* Effect.acquireRelease(
    Effect.sync(() => assembled.createHandler()),
    (handler) => Effect.promise(async () => await handler.dispose()),
  );
  return (publicKey: string, headers: Record<string, string> = {}) =>
    Effect.promise(
      async () =>
        await web.handler(
          new Request(`${ORIGIN}/channel-publication/public/${publicKey}`, {
            headers: { 'user-agent': 'channel-fetcher', ...headers },
          }),
        ),
    );
});

const bodyText = (response: Response) => Effect.promise(async () => await response.text());

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Channel Publication public serving seam', (suite) => {
  suite.effect('serves the stored XML bytes anonymously with owner cache validators and answers 304', () =>
    Effect.scoped(
      Effect.gen(function* proveConditionalXml() {
        const { publish, store } = yield* world;
        const { publicKey } = yield* publish(true);
        const get = yield* serve(store);

        const first = yield* get(publicKey);
        expect(first.status).toBe(200);
        expect(first.headers.get('content-type')).toBe('application/xml; charset=utf-8');
        expect(first.headers.get('cache-control')).toBe('no-cache');
        expect(first.headers.get('etag')).toBe('"revision-1"');
        expect(yield* bodyText(first)).toBe(xml);

        yield* Effect.forEach(
          ['"revision-1"', 'W/"revision-1"', '"other", "revision-1"', '*'],
          (condition) =>
            Effect.gen(function* expectNotModified() {
              const unchanged = yield* get(publicKey, { 'if-none-match': condition });
              expect(unchanged.status, condition).toBe(304);
              expect(unchanged.headers.get('etag')).toBe('"revision-1"');
              expect(unchanged.headers.get('cache-control')).toBe('no-cache');
              expect(yield* bodyText(unchanged)).toBe('');
            }),
          { concurrency: 1, discard: true },
        );

        const changed = yield* get(publicKey, { 'if-none-match': '"revision-0"' });
        expect(changed.status).toBe(200);
        expect(yield* bodyText(changed)).toBe(xml);
      }),
    ),
  );

  suite.effect('answers 404 for an unknown or malformed key and 503 while not issued, never cacheable', () =>
    Effect.scoped(
      Effect.gen(function* proveRefusals() {
        const { publish, store } = yield* world;
        const withheld = yield* publish(false);
        const get = yield* serve(store);

        yield* Effect.forEach(
          [
            { publicKey: yield* randomKey, status: 404 },
            { publicKey: 'short', status: 404 },
            { publicKey: withheld.publicKey, status: 503 },
          ],
          ({ publicKey, status }) =>
            Effect.gen(function* expectRefusal() {
              // A matching validator must not turn a refusal into "still current".
              const response = yield* get(publicKey, { 'if-none-match': '*' });
              expect(response.status, publicKey).toBe(status);
              expect(response.headers.get('cache-control')).toBe('no-store');
              expect(response.headers.get('etag')).toBeNull();
            }),
          { concurrency: 1, discard: true },
        );
      }),
    ),
  );

  suite.effect('streams chunk by chunk and fails the response when the announced revision is replaced', () =>
    Effect.scoped(
      Effect.gen(function* proveChunkedStream() {
        const { admin, publish, schema, store } = yield* world;
        const { publicKey } = yield* publish(true);
        const reads: number[] = [];
        const replaceAfterFirstChunk: SpikeStore = {
          findDocument: store.findDocument,
          readChunk: (key, revision, chunkNumber) =>
            Effect.suspend(() => {
              reads.push(chunkNumber);
              return chunkNumber === 1
                ? admin
                    .unsafe(`UPDATE "${schema}".document SET revision = 'revision-2' WHERE public_key = $1`, [key])
                    .pipe(Effect.orDie)
                : Effect.void;
            }).pipe(Effect.andThen(store.readChunk(key, revision, chunkNumber))),
        };
        const get = yield* serve(replaceAfterFirstChunk);

        const response = yield* get(publicKey);
        expect(response.status).toBe(200);
        const body = yield* Effect.result(Effect.tryPromise(async () => await response.text()));
        expect(Result.isFailure(body)).toBe(true);
        expect(reads).toEqual([0, 1]);
      }),
    ),
  );

  suite.effect(
    'reaches one document through the routines and refuses direct table access and use inside an operational scope',
    () =>
      Effect.scoped(
        Effect.gen(function* proveIsolation() {
          const { publish, runtime, schema, store } = yield* world;
          const first = yield* publish(true);
          const second = yield* publish(true);

          expect(yield* store.findDocument(first.publicKey)).toMatchObject({ value: { tenant_id: first.tenantId } });
          expect(yield* store.findDocument(second.publicKey)).toMatchObject({ value: { tenant_id: second.tenantId } });

          const direct = yield* Effect.result(runtime.unsafe(`SELECT * FROM "${schema}".document`));
          expect(Result.isFailure(direct)).toBe(true);

          const insideScope = yield* Effect.result(
            runtime.withTransaction(
              runtime
                .unsafe(`SELECT set_config('ontos.tenant_id', $1, true)`, [first.tenantId])
                .pipe(
                  Effect.andThen(
                    runtime.unsafe(`SELECT * FROM "${schema}".find_public_document($1)`, [second.publicKey]),
                  ),
                ),
            ),
          );
          expect(Result.isFailure(insideScope)).toBe(true);
        }),
      ),
  );
});
