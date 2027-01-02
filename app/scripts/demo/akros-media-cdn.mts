// AKROS photos on the public R2 bucket behind the CDN. Objects are named by content and never change, so browsers and
// the CDN keep them for a year. The catalogue then names the CDN address instead of the old shop's.
import { detectImageMimeType } from '@app/core-runtime/media/image-contract';
import type { MediaImageMimeType } from '@app/core-runtime/media/image-contract';
import type { MediaDocumentMimeType } from '@app/core-runtime/media/document-contract';
import { ByteSize, Config, Console, DateTime, Effect, FileSystem, Option, Path, Schema } from 'effect';
import type { Duration } from 'effect';
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from 'effect/http';
import { createHash } from 'node:crypto';
import { EMPTY_PAYLOAD_SHA256, signS3Request } from '../../packages/core-runtime/src/media/s3-signing.ts';
import { readCopyRecords, sameCopyValue } from './akros-playground-copy.mts';
import type { CopyProduct } from './akros-playground-copy.mts';
import { catalogWrite, exportFilename, photoSourcesOf, readPhoto, readProduct } from './import-akros-media.mts';
import type { Client, PhotoKind } from './import-akros-media.mts';
import { DemoSeedError } from './seed-client.mts';

const IMMUTABLE = 'public, max-age=31536000, immutable';
const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
} satisfies Record<MediaImageMimeType, string>;
const KINDS = ['product', 'category'] as const;
const PAGE = 250;
const REQUEST_TIMEOUT = '60 seconds';
const fail = (reason: string) => new DemoSeedError({ reason });
type Sources = ReturnType<typeof photoSourcesOf>;
const pairsOf = (sources: Sources) => KINDS.flatMap((kind) => [...sources[kind]].map((src) => ({ kind, src })));

const fileOf = Effect.fn('AkrosCdn.file')(function* file(root: string, kind: PhotoKind, src: string) {
  const path = yield* Path.Path;
  const name = exportFilename(kind, src);
  return name === undefined ? yield* fail(`Unexpected ${kind} source ${src}`) : path.join(root, kind, name);
});

/** What is on disk, what the old shop answered 404 for, and what still has to be downloaded. */
export const planPhotoDownload = Effect.fn('AkrosCdn.plan')(function* plan(root: string, sources: Sources) {
  const fs = yield* FileSystem.FileSystem;
  const pending: PendingPhoto[] = [];
  let bytesOnDisk = 0;
  let gone = 0;
  let onDisk = 0;
  for (const { kind, src } of pairsOf(sources)) {
    const file = yield* fileOf(root, kind, src);
    if (yield* fs.exists(file)) {
      onDisk += 1;
      bytesOnDisk += Number((yield* fs.stat(file)).size);
    } else if (yield* fs.exists(`${file}.gone`)) {
      gone += 1;
    } else {
      pending.push({ file, src });
    }
  }
  return { bytesOnDisk, gone, onDisk, pending, total: sources.category.size + sources.product.size };
});

interface PendingPhoto {
  readonly file: string;
  readonly src: string;
}

const isMissing = (status: number) => status === 404 || status === 410;
/** Saves one photo, or an empty `.gone` for a missing one. Any other answer leaves nothing behind. */
const savePhoto = Effect.fn('AkrosCdn.savePhoto')(function* save({ file, src }: PendingPhoto) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const response = yield* http.get(src).pipe(Effect.timeout(REQUEST_TIMEOUT));
  const { status } = response;
  if (isMissing(status)) {
    yield* fs.writeFileString(`${file}.gone`, '');
  }
  if (status !== 200) {
    return { saved: false, status };
  }
  const bytes = new Uint8Array(
    yield* response.arrayBuffer.pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.updateService(HttpIncomingMessage.MaxBodySize, () => ByteSize.bytes(25 * 1024 * 1024)),
    ),
  );
  if (detectImageMimeType(bytes) === undefined) {
    return { saved: false, status };
  }
  // A stopped run never leaves half a photo under its final name.
  yield* fs.writeFile(`${file}.part`, bytes);
  yield* fs.rename(`${file}.part`, file);
  return { saved: true, status };
});
const unexpected = (status: number, src: string, downloaded: number) =>
  fail(
    status === 200
      ? `Not an image: ${src}. Stopped after ${downloaded} photos; rerun to resume.`
      : `Old shop answered ${status} after ${downloaded} photos; stopped. Rerun to resume.`,
  );

/** One request at a time with a pause between them. Any unexpected answer stops the run; a rerun resumes from disk. */
export const downloadPhotos = Effect.fn('AkrosCdn.download')(function* download(
  pending: readonly PendingPhoto[],
  interval: Duration.Duration,
) {
  let downloaded = 0;
  for (const [index, photo] of pending.entries()) {
    if (index > 0) {
      yield* Effect.sleep(interval);
    }
    const { saved, status } = yield* savePhoto(photo);
    if (saved) {
      downloaded += 1;
    } else if (!isMissing(status)) {
      return yield* unexpected(status, photo.src, downloaded);
    }
  }
  return downloaded;
});

const RAISE_AFTER = 50;
const MAX_HALVINGS = 3;
export const startLimit = (concurrency: number) => ({ clean: 0, halvings: 0, limit: Math.min(4, concurrency) });
/** Two more requests at once after every 50 clean answers, half as many after a round with a refusal. */
export const nextLimit = (
  state: ReturnType<typeof startLimit>,
  round: { readonly answers: number; readonly refused: number },
  concurrency: number,
) => {
  if (round.refused > 0) {
    return { clean: 0, halvings: state.halvings + 1, limit: Math.max(1, Math.floor(state.limit / 2)) };
  }
  const clean = state.clean + round.answers;
  return clean < RAISE_AFTER
    ? { ...state, clean, halvings: 0 }
    : { clean: clean - RAISE_AFTER, halvings: 0, limit: Math.min(concurrency, state.limit + 2) };
};
/** A timeout or a dropped connection, which has no HTTP status. */
const UNREACHABLE = 0;
const isRefusal = (status: number) => status === UNREACHABLE || status === 403 || status === 429 || status >= 500;

/** Rounds of parallel requests. A refusal backs off and is retried last; three refused rounds in a row stop the run. */
export const downloadPhotosInParallel = Effect.fn('AkrosCdn.downloadInParallel')(function* parallel(
  pending: readonly PendingPhoto[],
  concurrency: number,
  backOff: Duration.Duration,
) {
  const queue = [...pending];
  let state = startLimit(concurrency);
  let downloaded = 0;
  let highestClean = 0;
  while (queue.length > 0) {
    const round = yield* Effect.forEach(
      queue.splice(0, state.limit),
      (photo) =>
        savePhoto(photo).pipe(
          Effect.catchTags({
            HttpClientError: () => Effect.succeed({ saved: false, status: UNREACHABLE }),
            TimeoutError: () => Effect.succeed({ saved: false, status: UNREACHABLE }),
          }),
          Effect.map((answer) => ({ ...answer, photo })),
        ),
      { concurrency: 'unbounded' },
    );
    downloaded += round.filter(({ saved }) => saved).length;
    const refused = round.filter(({ status }) => isRefusal(status));
    for (const { photo, saved, status } of round) {
      if (!saved && !isMissing(status) && !isRefusal(status)) {
        return yield* unexpected(status, photo.src, downloaded);
      }
    }
    queue.push(...refused.map(({ photo }) => photo));
    const before = state.limit;
    state = nextLimit(state, { answers: round.length, refused: refused.length }, concurrency);
    if (refused.length === 0) {
      highestClean = Math.max(highestClean, round.length);
    }
    if (state.halvings === MAX_HALVINGS) {
      return yield* fail(
        `Old shop refused ${MAX_HALVINGS} rounds in a row (last: ${refused[0]?.status}) after ${downloaded} photos; stopped. Rerun to resume.`,
      );
    }
    if (refused.length > 0 || state.limit !== before) {
      yield* Console.log({
        downloaded,
        left: queue.length,
        limit: state.limit,
        refused: refused.map(({ status }) => status),
      });
    }
    if (refused.length > 0) {
      yield* Effect.sleep(backOff);
    }
  }
  return { downloaded, highestClean };
});

const Origin = Schema.String.check(Schema.isPattern(/^https:\/\/[a-z0-9.-]+$/u));
/** The public bucket and the address the CDN serves it under. */
export const cdnConfig = Config.all({
  accessKeyId: Config.Redacted('MEDIA_CDN_S3_ACCESS_KEY_ID'),
  bucket: Config.schema(Schema.String.check(Schema.isPattern(/^[a-z0-9-]{3,63}$/u)), 'MEDIA_CDN_S3_BUCKET'),
  endpoint: Config.schema(Origin, 'MEDIA_CDN_S3_ENDPOINT'),
  publicOrigin: Config.schema(Origin, 'MEDIA_CDN_ORIGIN'),
  secretAccessKey: Config.Redacted('MEDIA_CDN_S3_SECRET_ACCESS_KEY'),
});
type CdnConfig = Config.Success<typeof cdnConfig>;
export const cdnKey = (hash: string, mime: MediaDocumentMimeType | MediaImageMimeType) =>
  mime === 'application/pdf' ? `files/${hash}.pdf` : `images/${hash}.${EXTENSIONS[mime]}`;

const s3 = Effect.fn('AkrosCdn.s3')(function* s3(
  config: CdnConfig,
  method: 'HEAD' | 'PUT',
  key: string,
  upload?: { readonly bytes: Uint8Array; readonly hash: string; readonly mime: string },
) {
  const http = yield* HttpClient.HttpClient;
  const url = new URL(`${config.endpoint}/${config.bucket}/${key}`);
  const headers = signS3Request({
    accessKeyId: config.accessKeyId,
    headers:
      upload === undefined ? {} : { 'cache-control': IMMUTABLE, 'content-type': upload.mime, 'if-none-match': '*' },
    method,
    now: yield* DateTime.now,
    payloadSha256: upload?.hash ?? EMPTY_PAYLOAD_SHA256,
    region: 'auto',
    secretAccessKey: config.secretAccessKey,
    url,
  });
  const request = HttpClientRequest.make(method)(url.href).pipe(HttpClientRequest.setHeaders(headers));
  return yield* http
    .execute(upload === undefined ? request : HttpClientRequest.bodyUint8Array(request, upload.bytes, upload.mime))
    .pipe(Effect.timeout(REQUEST_TIMEOUT));
});

/** Uploads once, then proves the public address answers with the same bytes before anything may name it. */
export const publishPhoto = Effect.fn('AkrosCdn.publish')(function* publish(
  config: CdnConfig,
  photo: {
    readonly bytes: Uint8Array;
    readonly hash: string;
    readonly mime: MediaDocumentMimeType | MediaImageMimeType;
  },
) {
  const key = cdnKey(photo.hash, photo.mime);
  const stored = yield* s3(config, 'HEAD', key);
  if (stored.status === 404) {
    const put = yield* s3(config, 'PUT', key, photo);
    // 412: another run created the same content first.
    if (put.status !== 200 && put.status !== 412) {
      return yield* fail(`Bucket refused ${key}: HTTP ${put.status}`);
    }
  } else if (stored.status !== 200) {
    return yield* fail(`Bucket is not readable: HTTP ${stored.status}`);
  }
  const http = yield* HttpClient.HttpClient;
  const address = `${config.publicOrigin}/${key}`;
  const served = yield* http.get(address).pipe(Effect.timeout(REQUEST_TIMEOUT));
  const body = new Uint8Array(yield* served.arrayBuffer.pipe(Effect.timeout(REQUEST_TIMEOUT)));
  if (served.status !== 200 || createHash('sha256').update(body).digest('hex') !== photo.hash) {
    return yield* fail(`CDN does not serve ${address}: HTTP ${served.status}`);
  }
  return address;
});

const readCategory = Effect.fn('AkrosCdn.readCategory')(function* read(client: Client, id: string) {
  const page = yield* readCopyRecords(client, {
    categoryId: id,
    includeCategories: true,
    limit: 0,
    ordersLimit: 0,
    summary: true,
  });
  const category = page.categories?.find((row) => row.id === id);
  return category === undefined
    ? yield* fail(`Category ${id} was not returned`)
    : { category, revision: page.revision };
});

/** The live catalogue: every product with its gallery and variants, and every category picture. */
export const readLivePhotos = Effect.fn('AkrosCdn.live')(function* live(client: Client) {
  const head = yield* readCopyRecords(client, { includeCategories: true, limit: 0, ordersLimit: 0, summary: true });
  const total = head.totalProducts ?? 0;
  const ids = new Set<string>();
  for (let offset = 0; offset < total; offset += PAGE) {
    const page = yield* readCopyRecords(client, { limit: PAGE, offset, ordersLimit: 0, summary: true });
    for (const { id } of page.products) {
      ids.add(id);
    }
  }
  const products = yield* Effect.forEach(ids, (id) => readProduct(client, id), { concurrency: 4 });
  // The staff tree carries a picture only for the category the read names.
  const categories = yield* Effect.forEach(
    head.categories ?? [],
    ({ id }) => readCategory(client, id).pipe(Effect.map(({ category }) => category)),
    { concurrency: 4 },
  );
  return { categories, products };
});

type PhotoProduct = Pick<CopyProduct, 'id' | 'images' | 'imageSrc' | 'variants'>;
interface PhotoPatch {
  images?: readonly string[];
  imageSrc?: string;
  variants?: NonNullable<CopyProduct['variants']>;
}
/** The product edit that swaps published photos and drops those mapped to ''. OntOS uploads and the order stay. */
export const productPatch = (product: PhotoProduct, published: ReadonlyMap<string, string>) => {
  const replace = (src: string) => published.get(src) ?? src;
  const current = product.images ?? [];
  const images = [...new Set(current.map(replace))].filter((src) => src !== '');
  const primary = product.imageSrc === undefined ? undefined : replace(product.imageSrc);
  const variants = product.variants?.map((row) =>
    row.imageSrc === undefined ? row : { ...row, imageSrc: replace(row.imageSrc) },
  );
  const patch: PhotoPatch = {};
  if (!sameCopyValue(images, current)) {
    // Saving a gallery also sets the main photo.
    patch.images = images;
  } else if (primary !== undefined && primary !== product.imageSrc) {
    patch.imageSrc = primary;
  }
  if (variants !== undefined && !sameCopyValue(variants, product.variants)) {
    patch.variants = variants;
  }
  return patch;
};

const relinkProduct = Effect.fn('AkrosCdn.product')(function* relink(
  client: Client,
  id: string,
  published: ReadonlyMap<string, string>,
) {
  const product = yield* readProduct(client, id);
  const patch = productPatch(product, published);
  if (Object.keys(patch).length === 0) {
    return 0;
  }
  yield* catalogWrite(client, { _tag: 'UpdateProduct', expectedUpdatedAt: product.updatedAt, id, patch }, 0);
  const after = yield* readProduct(client, id);
  return Object.keys(productPatch(after, published)).length === 0 ? 1 : yield* fail(`Product ${id} did not save`);
});

const relinkCategory = Effect.fn('AkrosCdn.category')(function* relink(
  client: Client,
  id: string,
  published: ReadonlyMap<string, string>,
) {
  const before = yield* readCategory(client, id);
  const imageSrc = published.get(before.category.imageSrc ?? '');
  if (imageSrc === undefined) {
    return 0;
  }
  yield* catalogWrite(client, { _tag: 'UpdateCategory', id, patch: { imageSrc } }, before.revision);
  const after = yield* readCategory(client, id);
  return (after.category.imageSrc ?? '') === imageSrc ? 1 : yield* fail(`Category ${id} did not save`);
});

/**
 * Publishes the photos on disk and rewrites the live references. A photo marked `.gone` (404 at the old shop) leaves
 * the catalogue, so the shop shows its placeholder; any other missing or invalid photo keeps its old address.
 */
export const publishCatalogPhotos = Effect.fn('AkrosCdn.catalog')(function* publishCatalog(
  client: Client,
  root: string,
  live: {
    readonly categories: readonly { readonly id: string; readonly imageSrc?: string }[];
    readonly products: readonly PhotoProduct[];
  },
  sources: Sources,
  config: CdnConfig | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const published = new Map<string, string>();
  const removed: string[] = [];
  const unavailable: string[] = [];
  let bytes = 0;
  for (const { kind, src } of pairsOf(sources)) {
    const photo = yield* Effect.option(readPhoto(path.join(root, kind), src, kind));
    if (Option.isNone(photo)) {
      const name = exportFilename(kind, src);
      if (name !== undefined && (yield* fs.exists(path.join(root, kind, `${name}.gone`)))) {
        published.set(src, '');
        removed.push(src);
      } else {
        unavailable.push(src);
      }
      continue;
    }
    bytes += photo.value.byteSize;
    published.set(
      src,
      config === undefined ? cdnKey(photo.value.hash, photo.value.mime) : yield* publishPhoto(config, photo.value),
    );
  }
  const products = live.products.filter((row) => Object.keys(productPatch(row, published)).length > 0);
  const categories = live.categories.filter((row) => published.has(row.imageSrc ?? ''));
  if (config !== undefined) {
    for (const { id } of products) {
      yield* relinkProduct(client, id, published);
    }
    for (const { id } of categories) {
      yield* relinkCategory(client, id, published);
    }
  }
  return {
    bytes,
    categories: categories.length,
    photos: published.size - removed.length,
    products: products.length,
    removed,
    unavailable,
  };
});

/** The cutover check: reads the live catalogue again and fails while anything still names the old shop. */
export const proveNoOldPhotos = Effect.fn('AkrosCdn.prove')(function* prove(client: Client) {
  const left = pairsOf(photoSourcesOf(yield* readLivePhotos(client))).map(({ src }) => src);
  return left.length === 0
    ? 0
    : yield* fail(`Not finished: ${left.length} photos still load from the old shop:\n${left.join('\n')}`);
});
