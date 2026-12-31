import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer, Path } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { it, expect, rs } from 'effect-rstest';
import { copyMediaDigest } from './akros-playground-copy.mts';
import { importProductMedia, linkCategory } from './import-akros-media.mts';
import type { SeedClient } from './seed-client.mts';

const id = 'screw';
const base = 'https://www.akros.cz/data/product/';
const url = `${base}10799700.jpg`;
const ref = 'media:0192f3a0-0000-7000-8000-000000000001';
const product = { active: true, id, published: true, updatedAt: '2026-01-01T00:00:00.000Z' };
const version = '2026-01-02T00:00:00.000Z';
const uploaded = { ...product, images: [ref], imageSrc: ref };
const selection = { id: '26', previous: 'https://www.akros.cz/data/category/26.jpg', productId: id };
const category = (imageSrc: string) => ({ categories: [{ id: selection.id, imageSrc }], revision: 9 });
const clientWith = (...answers: readonly unknown[]) => {
  const call = rs.fn<SeedClient['call']>();
  for (const answer of answers) {
    call.mockReturnValueOnce(Effect.succeed(answer));
  }
  return { call };
};
const fixture = Effect.gen(function* fixture() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const contentBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  for (const name of ['10799700.jpg', 'other.png']) {
    yield* fs.writeFile(path.join(directory, name), Buffer.from(contentBase64, 'base64'));
  }
  return { directory, stored: { contentBase64, contentSha256: copyMediaDigest(contentBase64) } };
});

it.layer(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))((suite) => {
  suite.effect('dry-run reads the export without staging or publishing; missing files stop the change', () =>
    Effect.gen(function* preview() {
      const { directory } = yield* fixture;
      const client = clientWith(
        { products: [{ ...product, imageSrc: url }] },
        { products: [{ ...product, images: [`${base}missing.jpg`] }] },
      );
      expect(yield* importProductMedia(client, directory, id, false)).toBe(1);
      expect(yield* Effect.flip(importProductMedia(client, directory, id, true))).toBeDefined();
      expect(client.call.mock.calls.map((row) => row[1])).toEqual(['/reads/records', '/reads/records']);
    }).pipe(Effect.scoped),
  );
  suite.effect(
    'one upload serves equal gallery and variant bytes, preserves order and prices, and a repeat only reads',
    () =>
      Effect.gen(function* upload() {
        const { directory, stored } = yield* fixture;
        const retained = '/shop/existing.png';
        const variant = { id: 'one', priceMinor: 120, sku: 'screw-1' };
        const before = {
          ...product,
          images: [url, retained],
          imageSrc: url,
          variants: [{ ...variant, imageSrc: `${base}other.png` }],
        };
        const after = { ...uploaded, images: [ref, retained], variants: [{ ...variant, imageSrc: ref }] };
        const client = clientWith(
          { products: [before] },
          { image: ref },
          { updatedAt: version },
          { revision: 5 },
          { products: [after] },
          stored,
          { products: [after] },
        );
        expect(yield* importProductMedia(client, directory, id, true)).toBe(2);
        expect(yield* importProductMedia(client, directory, id, true)).toBe(0);
        expect(client.call.mock.calls.filter((row) => row[5] === true).map((row) => row[3])).toMatchObject([
          {
            command: {
              change: { _tag: 'Stage', image: { full: { contentBase64: stored.contentBase64 } } },
              expectedUpdatedAt: product.updatedAt,
            },
          },
          { command: { change: { _tag: 'Set', images: after.images }, expectedUpdatedAt: product.updatedAt } },
          { command: { _tag: 'UpdateProduct', expectedUpdatedAt: version, patch: { variants: after.variants } } },
        ]);
      }).pipe(Effect.scoped),
  );
  suite.effect('a stale imported primary never replaces a staff gallery; read-back verifies actual bytes', () =>
    Effect.gen(function* stale() {
      const { directory, stored } = yield* fixture;
      const client = clientWith(
        { products: [{ ...uploaded, imageSrc: `${base}missing.jpg` }] },
        stored,
        { updatedAt: version },
        { products: [uploaded] },
        { ...stored, contentBase64: 'changed' },
      );
      expect(yield* Effect.flip(importProductMedia(client, directory, id, true))).toMatchObject({
        reason: `Media mismatch for ${id}`,
      });
      expect(client.call.mock.calls[2]?.[3]).toMatchObject({ command: { change: { _tag: 'Set', images: [ref] } } });
    }).pipe(Effect.scoped),
  );
  suite.effect('category changes require the reviewed old value and published photo and use the read revision', () =>
    Effect.gen(function* categories() {
      const photo = { products: [uploaded] };
      const imageSrc = `/obrazky/${id}/${ref.slice(6)}`;
      const client = clientWith(
        photo,
        category('/staff.png'),
        { products: [{ ...uploaded, published: false }] },
        photo,
        category(selection.previous),
        { revision: 10 },
        category(imageSrc),
        photo,
        category(imageSrc),
      );
      expect(yield* Effect.flip(linkCategory(client, selection, true))).toMatchObject({
        reason: 'Category 26 changed',
      });
      expect(yield* Effect.flip(linkCategory(client, selection, true))).toMatchObject({
        reason: 'Category 26 needs a published Core Media photo',
      });
      expect(yield* linkCategory(client, selection, true)).toBe(1);
      expect(yield* linkCategory(client, selection, true)).toBe(0);
      expect(client.call.mock.calls.filter((row) => row[5] === true).map((row) => row[3])).toEqual([
        { command: { _tag: 'UpdateCategory', id: '26', patch: { imageSrc } }, expectedRevision: 9 },
      ]);
    }),
  );
});
