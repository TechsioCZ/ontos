import { NodeServices } from '@effect/platform-node';
import { CatalogCategoryIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { Duration, Effect, FileSystem, Path, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';
import { expect, it, rs } from 'effect-rstest';
import { createHash } from 'node:crypto';
import {
  cdnKey,
  downloadPhotos,
  downloadPhotosInParallel,
  nextLimit,
  planPhotoDownload,
  productPatch,
  proveNoOldPhotos,
  publishCatalogPhotos,
  publishPhoto,
  readLivePhotos,
  startLimit,
} from './akros-media-cdn.mts';
import { photoSourcesOf } from './import-akros-media.mts';
import type { SeedClient } from './seed-client.mts';

const png = new Uint8Array(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
);
const hash = createHash('sha256').update(png).digest('hex');
const photo = { bytes: png, hash, mime: 'image/png' as const };
const config = {
  accessKeyId: Redacted.make('key'),
  bucket: 'ontos-media',
  endpoint: 'https://account.r2.cloudflarestorage.com',
  publicOrigin: 'https://cdn.example.com',
  secretAccessKey: Redacted.make('secret'),
};
const shop = 'https://www.akros.cz/data/product/';
const address = `https://cdn.example.com/images/${hash}.png`;
const respond = (answer: (request: HttpClientRequest.HttpClientRequest) => Response) => {
  const seen: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) => {
    seen.push(request);
    return Effect.succeed(HttpClientResponse.fromWeb(request, answer(request)));
  });
  return { seen, use: Effect.provideService(HttpClient.HttpClient, client) };
};
const isCategorySave = Schema.is(
  Schema.Struct({
    command: Schema.Struct({ id: Schema.String, patch: Schema.Struct({ imageSrc: Schema.String }) }),
  }),
);
const isCategoryRead = Schema.is(Schema.Struct({ view: Schema.Struct({ categoryId: CatalogCategoryIdSchema }) }));
const directory = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped().pipe(Effect.flatMap(fs.realPath))),
);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('a stopped download resumes: saved and missing photos are never requested again', () =>
    Effect.gen(function* resume() {
      const root = yield* directory;
      const sources = { category: new Set<string>(), product: new Set(['a', 'b', 'c'].map((n) => `${shop}${n}.png`)) };
      const first = respond(({ url }) => {
        if (url.endsWith('a.png')) {
          return new Response(png);
        }
        return new Response(null, { status: url.endsWith('b.png') ? 404 : 429 });
      });
      const plan = yield* planPhotoDownload(root, sources);
      const stopped = yield* downloadPhotos(plan.pending, Duration.zero).pipe(first.use, Effect.flip);
      expect(stopped).toHaveProperty('reason', 'Old shop answered 429 after 1 photos; stopped. Rerun to resume.');
      const again = yield* planPhotoDownload(root, sources);
      expect(again).toMatchObject({ bytesOnDisk: png.byteLength, gone: 1, onDisk: 1, total: 3 });
      expect(again.pending.map(({ src }) => src)).toEqual([`${shop}c.png`]);
    }).pipe(Effect.scoped),
  );
  suite.effect('a parallel download retries a refused photo after a pause and stops after three refused rounds', () =>
    Effect.gen(function* parallel() {
      const root = yield* directory;
      const sources = { category: new Set<string>(), product: new Set(['a', 'b', 'c'].map((n) => `${shop}${n}.png`)) };
      const { pending } = yield* planPhotoDownload(root, sources);
      let refusals = 0;
      const shaky = respond(({ url }) => {
        if (url.endsWith('b.png')) {
          return new Response(null, { status: 404 });
        }
        refusals += url.endsWith('c.png') ? 1 : 0;
        return url.endsWith('c.png') && refusals <= 3 ? new Response(null, { status: 503 }) : new Response(png);
      });
      const stopped = yield* downloadPhotosInParallel(pending, 16, Duration.zero).pipe(shaky.use, Effect.flip);
      expect(stopped).toHaveProperty(
        'reason',
        'Old shop refused 3 rounds in a row (last: 503) after 1 photos; stopped. Rerun to resume.',
      );
      const again = yield* planPhotoDownload(root, sources);
      expect(again).toMatchObject({ gone: 1, onDisk: 1 });
      expect(yield* downloadPhotosInParallel(again.pending, 16, Duration.zero).pipe(shaky.use)).toEqual({
        downloaded: 1,
        highestClean: 1,
      });
    }).pipe(Effect.scoped),
  );
  suite.effect('uploads immutable content once and refuses an address the CDN does not serve', () =>
    Effect.gen(function* upload() {
      const fresh = respond(({ method, url }) => {
        if (url.startsWith(config.publicOrigin)) {
          return new Response(png);
        }
        return new Response(null, { status: method === 'HEAD' ? 404 : 200 });
      });
      expect(yield* publishPhoto(config, photo).pipe(fresh.use)).toBe(address);
      const put = fresh.seen.find(({ method }) => method === 'PUT');
      expect(put?.url).toBe(`${config.endpoint}/${config.bucket}/${cdnKey(hash, 'image/png')}`);
      expect(put?.headers).toMatchObject({
        'cache-control': 'public, max-age=31536000, immutable',
        'content-type': 'image/png',
        'if-none-match': '*',
      });
      const stored = respond(({ url }) =>
        url.startsWith(config.publicOrigin) ? new Response('old', { status: 404 }) : new Response(null),
      );
      expect(yield* publishPhoto(config, photo).pipe(stored.use, Effect.flip)).toHaveProperty(
        'reason',
        `CDN does not serve ${address}: HTTP 404`,
      );
      expect(stored.seen.map(({ method }) => method)).toEqual(['HEAD', 'GET']);
    }),
  );
  suite.effect('dry run writes nothing; apply swaps only published photos; a rerun changes nothing', () =>
    Effect.gen(function* relink() {
      const root = yield* directory;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(root, 'product'));
      yield* fs.writeFile(path.join(root, 'product', 'a.png'), png);
      const variant = {
        attributes: '',
        id: 'one',
        imageSrc: `${shop}a.png`,
        name: 'M6',
        priceMinor: 120,
        sku: 'screw-1',
      };
      const before = {
        active: true,
        id: 'screw',
        images: [`${shop}a.png`, `${shop}lost.png`],
        imageSrc: `${shop}a.png`,
        updatedAt: '2026-01-01T00:00:00.000Z',
        variants: [variant],
      };
      const images = [address, `${shop}lost.png`];
      const after = { ...before, images, imageSrc: address, variants: [{ ...variant, imageSrc: address }] };
      const call = rs.fn<SeedClient['call']>();
      for (const answer of [{ products: [before] }, { revision: 2 }, { products: [after] }]) {
        call.mockReturnValueOnce(Effect.succeed(answer));
      }
      const sources = { category: new Set<string>(), product: new Set([`${shop}a.png`, `${shop}lost.png`]) };
      const served = respond(() => new Response(png));
      const run = (product: typeof before, applied: boolean) =>
        publishCatalogPhotos(
          { call },
          root,
          { categories: [], products: [product] },
          sources,
          applied ? config : undefined,
        ).pipe(served.use);
      expect(yield* run(before, false)).toMatchObject({ photos: 1, products: 1, unavailable: [`${shop}lost.png`] });
      expect(call).not.toHaveBeenCalled();
      expect(served.seen).toEqual([]);
      yield* run(before, true);
      expect(call.mock.calls.filter((row) => row[5] === true).map((row) => row[3])).toMatchObject([
        { command: { _tag: 'UpdateProduct', expectedUpdatedAt: before.updatedAt, patch: { images } } },
      ]);
      expect(yield* run(after, true)).toMatchObject({ products: 0 });
      expect(call).toHaveBeenCalledTimes(3);
    }).pipe(Effect.scoped),
  );
  suite.effect('category pictures are read one by one, relinked or removed, and the final check sees the rest', () =>
    Effect.gen(function* categories() {
      const root = yield* directory;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const old = 'https://www.akros.cz/data/category/';
      yield* fs.makeDirectory(path.join(root, 'category'));
      yield* fs.writeFile(path.join(root, 'category', 'a.png'), png);
      yield* fs.writeFileString(path.join(root, 'category', 'b.png.gone'), '');
      const stored = new Map(['a', 'b', 'c'].map((id) => [id, `${old}${id}.png`]));
      // As the server answers staff: the tree lists every category, only the named one carries its picture.
      const call = rs.fn<SeedClient['call']>((_module, _route, _schema, payload) => {
        if (isCategorySave(payload)) {
          stored.set(payload.command.id, payload.command.patch.imageSrc);
          return Effect.succeed({ revision: 2 });
        }
        const categoryId = isCategoryRead(payload) ? payload.view.categoryId : undefined;
        const rows = [...stored].map(([id, imageSrc]) => (id === categoryId ? { id, imageSrc } : { id }));
        return Effect.succeed({ categories: rows, products: [], revision: 1, totalProducts: 0 });
      });
      const live = yield* readLivePhotos({ call });
      const sources = photoSourcesOf(live);
      expect([...sources.category]).toEqual([...stored.values()]);
      const result = yield* publishCatalogPhotos({ call }, root, live, sources, config);
      expect(result).toMatchObject({ categories: 2, removed: [`${old}b.png`], unavailable: [`${old}c.png`] });
      expect([...stored.values()]).toEqual([address, '', `${old}c.png`]);
      expect(yield* Effect.flip(proveNoOldPhotos({ call }))).toHaveProperty(
        'reason',
        `Not finished: 1 photos still load from the old shop:\n${old}c.png`,
      );
      stored.set('c', '');
      expect(yield* proveNoOldPhotos({ call })).toBe(0);
    }).pipe(Effect.scoped, respond(() => new Response(png)).use),
  );
  it('the limit rises by two per 50 clean answers up to the cap and halves on a refusal', () => {
    const clean = { answers: 50, refused: 0 };
    let state = startLimit(16);
    const limits = Array.from({ length: 7 }, () => {
      state = nextLimit(state, clean, 16);
      return state.limit;
    });
    expect(limits).toEqual([6, 8, 10, 12, 14, 16, 16]);
    const halved = nextLimit(state, { answers: 16, refused: 1 }, 16);
    expect(halved).toEqual({ clean: 0, halvings: 1, limit: 8 });
    expect(nextLimit(halved, { answers: 8, refused: 0 }, 16)).toEqual({ clean: 8, halvings: 0, limit: 8 });
    expect(startLimit(2).limit).toBe(2);
  });
  it('a mixed gallery swaps and drops old photos around its uploads', () => {
    const upload = 'media:00000000-0000-4000-8000-000000000001';
    const gallery = { id: 'screw', images: [`${shop}a.png`, upload, `${shop}b.png`], imageSrc: `${shop}a.png` };
    const published = new Map([
      [`${shop}a.png`, address],
      [`${shop}b.png`, ''],
    ]);
    expect(productPatch(gallery, published)).toEqual({ images: [address, upload] });
  });
});
