// AKROS Merchandise: link existing Core Media photos by digest. Never send image bytes to catalog Actions.
import { detectImageMimeType, MEDIA_IMAGE_LIMITS } from '@app/core-runtime/media/image-contract';
import { CatalogCategoryIdSchema, ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { isMediaImageReference, shownPhotosOf } from '@app/merchandise-storefront-contracts/product-images';
import { Effect, FileSystem, Option, Path, Schema } from 'effect';
import { createHash } from 'node:crypto';
import {
  ChangeProductImagesPayloadSchema,
  ChangeProductImagesResultSchema,
} from '../../verticals/merchandise/shared/actions/change-product-images.ts';
import { ManageCatalogPayloadSchema } from '../../verticals/merchandise/shared/actions/manage-catalog.ts';
import {
  copyMediaDigest,
  copyUploadsOf,
  readCopyMedia,
  readCopyRecords,
  sameCopyValue,
} from './akros-playground-copy.mts';
import type { CopyProduct } from './akros-playground-copy.mts';
import { imageSize } from 'image-size';
import { DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

export const PhotoSelection = Schema.Struct({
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
export type Client = Pick<SeedClient, 'call'>;
const fail = (reason: string) => new DemoSeedError({ reason });
const oldOrigin = 'https://www.akros.cz/data/';
export const sourcesOf = (product: Parameters<typeof shownPhotosOf>[0]) =>
  shownPhotosOf(product).filter((src) => src.startsWith(oldOrigin));
export const readProduct = Effect.fn('AkrosMedia.read')(function* read(client: Client, id: string) {
  const page = yield* readCopyRecords(client, { ordersLimit: 0, productId: id });
  const [product] = page.products;
  if (page.products.length !== 1 || product?.id !== id) {
    return yield* fail(`Missing product ${id}`);
  }
  return product;
});
const PhotoKindSchema = Schema.Literals(['product', 'category']);
export type PhotoKind = typeof PhotoKindSchema.Type;
export const exportFilename = (kind: PhotoKind, src: string) => {
  const prefix = `${oldOrigin}${kind}/`;
  const file = src.slice(prefix.length);
  return src.startsWith(prefix) && /^[\w.~-]+\.(?:jpg|jpeg|png|webp)$/iu.test(file) ? file : undefined;
};
export const readPhoto = Effect.fn('AkrosMedia.photo')(function* photo(
  directory: string,
  src: string,
  kind: PhotoKind,
) {
  const file = exportFilename(kind, src);
  if (file === undefined) {
    return yield* fail(`Expected a ${kind} photo in the AKROS export.`);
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
  const { height, width } = yield* Effect.try({
    catch: () => fail(`Unreadable image ${file}`),
    try: () => imageSize(bytes),
  });
  if (Math.min(height, width) < 1 || Math.max(height, width) > MEDIA_IMAGE_LIMITS.maxDimension) {
    return yield* fail(`Invalid dimensions for ${file}`);
  }
  return { bytes, byteSize: bytes.byteLength, hash: createHash('sha256').update(bytes).digest('hex'), mime };
});
interface PhotoCatalog {
  readonly categories?: readonly { readonly imageSrc?: string }[] | undefined;
  readonly products: readonly Parameters<typeof shownPhotosOf>[0][];
}
/** Every distinct original on the old shop, including variant-only photos and dedicated category artwork. */
export const photoSourcesOf = (catalog: PhotoCatalog) => ({
  category: new Set(
    (catalog.categories ?? []).map((row) => row.imageSrc ?? '').filter((src) => src.startsWith(oldOrigin)),
  ),
  product: new Set(catalog.products.flatMap(shownPhotosOf).filter((src) => src.startsWith(oldOrigin))),
});
/** Offline only. Check both kinds of originals, including variant-only photos and dedicated category artwork. */
export const checkPhotoExport = Effect.fn('AkrosMedia.checkExport')(function* check(
  root: string,
  catalog: PhotoCatalog,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { category, product } = photoSourcesOf(catalog);
  let validBytes = 0;
  const invalid: string[] = [];
  const missing: string[] = [];
  for (const kind of ['product', 'category'] as const) {
    const directory = path.join(root, kind);
    for (const src of kind === 'product' ? product : category) {
      const file = exportFilename(kind, src);
      if (file === undefined) {
        return yield* fail(`Unexpected ${kind} source in AKROS catalog`);
      }
      if (!(yield* fs.exists(path.join(directory, file)))) {
        missing.push(`${kind}/${file}`);
        continue;
      }
      const photo = yield* Effect.option(readPhoto(directory, src, kind));
      if (Option.isNone(photo)) {
        invalid.push(`${kind}/${file}`);
      } else {
        validBytes += photo.value.byteSize;
      }
    }
  }
  return { category: category.size, invalid, missing, product: product.size, validBytes };
});

export const catalogWrite = (client: Client, command: typeof Catalog.Type.command, expectedRevision: number) =>
  client.call(
    'merchandise',
    '/merchandise/actions/manage-catalog',
    Catalog,
    { command, expectedRevision },
    Result,
    true,
  );

const changeGallery = (client: Client, id: string) => (images: readonly string[], expectedUpdatedAt: string) =>
  client.call(
    'merchandise',
    '/merchandise/actions/change-product-images',
    Gallery,
    {
      command: { _tag: 'ChangeProductImages', change: { _tag: 'Set', images }, expectedUpdatedAt, id },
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
  // An ordered gallery supersedes the legacy primary field. Saving it also clears a stale primary.
  const selected = (product.images?.length ?? 0) > 0 ? { ...product, imageSrc: '' } : product;
  const hashes = new Map<string, string>();
  for (const src of sourcesOf(selected)) {
    hashes.set(src, (yield* readPhoto(directory, src, 'product')).hash);
  }
  const byHash = new Map<string, string>();
  const replacements = new Map<string, string>();
  if (apply) {
    // Stage would write a new bytea rendition. Only reuse assets already readable for this exact product.
    const shown = new Set(copyUploadsOf(product));
    const candidates = new Set([...shown, ...(product.photoLibrary ?? []).filter(isMediaImageReference)]);
    const missing = new Set(hashes.values());
    for (const ref of candidates) {
      if (missing.size === 0 && !shown.has(ref)) {
        break;
      }
      const existing = yield* readCopyMedia(client, id, ref, 'full');
      if (copyMediaDigest(existing.contentBase64) !== existing.contentSha256) {
        return yield* fail(`Media mismatch for ${id}`);
      }
      if (missing.has(existing.contentSha256) || shown.has(ref)) {
        missing.delete(existing.contentSha256);
        byHash.set(existing.contentSha256, ref);
      }
    }
    for (const [src, hash] of hashes) {
      const ref = byHash.get(hash);
      if (ref === undefined) {
        return yield* fail(`Missing matching Core Media asset for ${id}`);
      }
      replacements.set(src, ref);
    }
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
    const saved = yield* change(images, version);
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

/** The owner's Set publishes the ordered references only after all matching assets are verified. */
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
  selection: (typeof PhotoSelection.Type.categories)[number],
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
