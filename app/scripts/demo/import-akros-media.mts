#!/usr/bin/env node
// AKROS Merchandise (not ERP listings): import a reviewed batch from a local export, never a runtime mirror.
import { NodeServices } from '@effect/platform-node';
import { detectImageMimeType, MEDIA_IMAGE_LIMITS } from '@app/core-runtime/media/image-contract';
import { CatalogCategoryIdSchema, ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { isMediaImageReference, shownPhotosOf } from '@app/merchandise-storefront-contracts/product-images';
import { Config, Console, Effect, Exit, FileSystem, Layer, Path, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { Base64 } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import {
  ChangeProductImagesPayloadSchema,
  ChangeProductImagesResultSchema,
} from '../../verticals/merchandise/shared/actions/change-product-images.ts';
import { ManageCatalogPayloadSchema } from '../../verticals/merchandise/shared/actions/manage-catalog.ts';
import {
  akrosCopyDestination,
  copyMediaDigest,
  copyUploadsOf,
  readCopyMedia,
  readCopyRecords,
  sameCopyValue,
} from './akros-playground-copy.mts';
import type { CopyProduct } from './akros-playground-copy.mts';
import { connectSeedClient, DemoSeedError, validateSeedTarget } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';
import { seedCheckpointDirectory, seedWriteCheckpoint } from './seed-checkpoint.mts';

const Selection = Schema.Struct({
  categories: Schema.Array(
    Schema.Struct({
      id: Schema.toEncoded(CatalogCategoryIdSchema),
      previous: Schema.String,
      productId: Schema.toEncoded(ProductIdSchema),
    }),
  ),
  products: Schema.Array(Schema.toEncoded(ProductIdSchema)),
});
const Gallery = Schema.toEncoded(ChangeProductImagesPayloadSchema);
const Catalog = Schema.toEncoded(ManageCatalogPayloadSchema);
const Result = Schema.toEncoded(ChangeProductImagesResultSchema);
type Client = Pick<SeedClient, 'call'>;
const fail = (reason: string) => new DemoSeedError({ reason });
const oldOrigin = 'https://www.akros.cz/data/';
const sourcesOf = (product: CopyProduct) => shownPhotosOf(product).filter((src) => src.startsWith(oldOrigin));
const readProduct = Effect.fn('AkrosMedia.read')(function* read(client: Client, id: string) {
  const page = yield* readCopyRecords(client, { ordersLimit: 0, productId: id });
  const [product] = page.products;
  if (page.products.length !== 1 || product?.id !== id) {
    return yield* fail(`Missing product ${id}`);
  }
  return product;
});
const readPhoto = Effect.fn('AkrosMedia.photo')(function* photo(directory: string, src: string) {
  const file = /^https:\/\/www\.akros\.cz\/data\/product\/(?<name>[\w.~-]+\.(?:jpg|jpeg|png|webp))$/iu.exec(src)
    ?.groups?.['name'];
  if (file === undefined) {
    return yield* fail('Expected a product photo in the AKROS export.');
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const location = yield* fs.realPath(path.join(directory, file));
  if (
    path.dirname(location) !== directory ||
    Number((yield* fs.stat(location)).size) > MEDIA_IMAGE_LIMITS.fullMaxBytes
  ) {
    return yield* fail(`Invalid export file ${file}`);
  }
  const bytes = yield* fs.readFile(location);
  const mime = detectImageMimeType(bytes);
  if (!mime || bytes.length > MEDIA_IMAGE_LIMITS.fullMaxBytes) {
    return yield* fail(`Invalid image ${file}`);
  }
  const contentBase64 = Base64.encode(bytes);
  const hash = copyMediaDigest(contentBase64);
  return { hash, image: { filename: `${hash}.${mime.slice(6)}`, full: { contentBase64 } } };
});
const catalogWrite = (client: Client, command: typeof Catalog.Type.command, expectedRevision: number) =>
  client.call(
    'merchandise',
    '/merchandise/actions/manage-catalog',
    Catalog,
    { command, expectedRevision },
    Result,
    true,
  );

const changeGallery =
  (client: Client, id: string) => (edit: typeof Gallery.Type.command.change, expectedUpdatedAt: string) =>
    client.call(
      'merchandise',
      '/merchandise/actions/change-product-images',
      Gallery,
      {
        command: { _tag: 'ChangeProductImages', change: edit, expectedUpdatedAt, id },
        expectedRevision: 0,
      },
      Result,
      true,
    );

const preparePhotos = Effect.fn('AkrosMedia.prepare')(function* prepare(
  client: Client,
  directory: string,
  product: CopyProduct,
  apply: boolean,
) {
  const { id } = product;
  const change = changeGallery(client, id);
  const byHash = new Map<string, string>();
  const replacements = new Map<string, string>();
  if (apply) {
    for (const ref of copyUploadsOf(product)) {
      const existing = yield* readCopyMedia(client, id, ref, 'full');
      byHash.set(existing.contentSha256, ref);
    }
  }
  // An ordered gallery supersedes the legacy primary field. Saving it also clears a stale primary.
  const selected = (product.images?.length ?? 0) > 0 ? { ...product, imageSrc: '' } : product;
  for (const src of sourcesOf(selected)) {
    const { hash, image } = yield* readPhoto(directory, src);
    if (!apply) {
      continue;
    }
    const ref = byHash.get(hash) ?? (yield* change({ _tag: 'Stage', image }, product.updatedAt)).image;
    if (ref === undefined || !isMediaImageReference(ref)) {
      return yield* fail(`No asset for ${id}`);
    }
    byHash.set(hash, ref);
    replacements.set(src, ref);
  }
  return { byHash, replacements };
});

const savePhotos = Effect.fn('AkrosMedia.save')(function* save(
  client: Client,
  product: CopyProduct,
  replacements: ReadonlyMap<string, string>,
) {
  const { id } = product;
  const change = changeGallery(client, id);
  const replace = (src: string) => replacements.get(src) ?? src;
  const current = product.images ?? [];
  const mainOnly = current.length === 0 && product.imageSrc !== undefined && replacements.has(product.imageSrc);
  const images = [...new Set((mainOnly ? [product.imageSrc] : current).map(replace))];
  let version = product.updatedAt;
  if (!sameCopyValue(images, current) || product.imageSrc?.startsWith(oldOrigin) === true) {
    const saved = yield* change({ _tag: 'Set', images }, version);
    if (saved.updatedAt === undefined) {
      return yield* fail(`No gallery version for ${id}`);
    }
    version = saved.updatedAt;
  }
  const variants = product.variants?.map((row) =>
    row.imageSrc === undefined ? row : { ...row, imageSrc: replace(row.imageSrc) },
  );
  if (variants && !sameCopyValue(variants, product.variants)) {
    yield* catalogWrite(client, { _tag: 'UpdateProduct', expectedUpdatedAt: version, id, patch: { variants } }, 0);
  }
  const after = yield* readProduct(client, id);
  if (
    sourcesOf(after).length ||
    !sameCopyValue(after.images ?? [], images) ||
    !sameCopyValue(
      after.variants?.map((row) => row.imageSrc),
      variants?.map((row) => row.imageSrc),
    )
  ) {
    return yield* fail(`Incomplete photo migration for ${id}`);
  }
  return after;
});

/** No gallery removals while uploading. The owner's Set publishes the complete ordered replacement at once. */
export const importProductMedia = Effect.fn('AkrosMedia.importProduct')(function* importProduct(
  client: Client,
  directory: string,
  id: string,
  apply: boolean,
) {
  const product = yield* readProduct(client, id);
  const sources = sourcesOf(product);
  if (!sources.length) {
    return 0;
  }
  const { byHash, replacements } = yield* preparePhotos(client, directory, product, apply);
  if (!apply) {
    return sources.length;
  }
  yield* savePhotos(client, product, replacements);
  for (const [hash, ref] of byHash) {
    const stored = yield* readCopyMedia(client, id, ref, 'full');
    if (stored.contentSha256 !== hash || copyMediaDigest(stored.contentBase64) !== hash) {
      return yield* fail(`Media mismatch for ${id}`);
    }
  }
  return sources.length;
});

/** Categories can use a published product's cover, as in the staff picker. Never infer a substitute from its name. */
export const linkCategory = Effect.fn('AkrosMedia.category')(function* link(
  client: Client,
  selection: (typeof Selection.Type.categories)[number],
  apply: boolean,
) {
  const { id, previous, productId } = selection;
  const product = yield* readProduct(client, productId);
  const cover = product.images?.[0] ?? product.imageSrc ?? '';
  if (
    !product.active ||
    product.published === false ||
    product.demoArchive !== undefined ||
    !isMediaImageReference(cover)
  ) {
    return yield* fail(`Category ${id} needs a published Core Media photo`);
  }
  const imageSrc = `/obrazky/${encodeURIComponent(productId)}/${cover.slice('media:'.length)}`;
  const read = () =>
    readCopyRecords(client, { categoryId: id, includeCategories: true, limit: 0, ordersLimit: 0, summary: true });
  const page = yield* read();
  const source = page.categories?.find((row) => row.id === id)?.imageSrc;
  if (source === imageSrc) {
    return 0;
  }
  if (source !== previous || (previous !== '' && !previous.startsWith(`${oldOrigin}category/`))) {
    return yield* fail(`Category ${id} changed`);
  }
  if (apply) {
    yield* catalogWrite(client, { _tag: 'UpdateCategory', id, patch: { imageSrc } }, page.revision);
    if ((yield* read()).categories?.find((row) => row.id === id)?.imageSrc !== imageSrc) {
      return yield* fail(`Category ${id} did not save`);
    }
  }
  return 1;
});

const cli = Command.make(
  'import-akros-media',
  {
    apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)),
    directory: Flag.String('directory'),
    selection: Flag.String('selection'),
  },
  ({ apply, directory, selection }) =>
    Effect.gen(function* run() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(directory);
      const batch = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Selection))(
        yield* fs.readFileString(selection),
      );
      const target = { ...akrosCopyDestination, shellUrl: yield* Config.String('ONTOS_DEMO_SEED_URL') };
      yield* validateSeedTarget(target);
      const email = yield* Config.String('ONTOS_DEMO_SEED_EMAIL');
      const password = yield* Config.Redacted('ONTOS_DEMO_SEED_PASSWORD');
      const checkpoint = seedWriteCheckpoint(fs, seedCheckpointDirectory(target));
      const client = yield* Effect.acquireRelease(connectSeedClient(target, email, password, checkpoint), (c) =>
        c.signOut.pipe(Effect.ignore),
      );
      let photos = 0;
      let categories = 0;
      for (const id of batch.products) {
        photos += yield* importProductMedia(client, root, id, apply);
      }
      for (const row of batch.categories) {
        categories += yield* linkCategory(client, row, apply);
      }
      yield* Console.log({ apply, categories, photos });
    }).pipe(Effect.scoped),
);

if (import.meta.main) {
  const runtime = Layer.effectDiscard(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.tapError((e) =>
        Console.error(Schema.is(DemoSeedError)(e) ? e.reason : `AKROS image import stopped (${e._tag})`),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)));
  const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(runtime)));
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
