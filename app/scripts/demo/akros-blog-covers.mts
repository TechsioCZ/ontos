import { detectDocumentMimeType } from '../../packages/core-runtime/src/media/media-document-contract.ts';
import { detectImageMimeType } from '../../packages/core-runtime/src/media/media-image-contract.ts';
import { createHash } from 'node:crypto';
import { Console, Effect, FileSystem } from 'effect';
import { HttpClient } from 'effect/http';
import { DemoSeedError } from './seed-client.mts';

const coverPath = (inventory: string, url: string) =>
  `${inventory}/covers/${createHash('sha256').update(url).digest('hex')}`;
export const readCover = Effect.fn('AKROS.readCover')(function* readCover(inventory: string, url: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(coverPath(inventory, url));
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) {
    return yield* new DemoSeedError({ reason: `${url}: unsupported image` });
  }
  return {
    bytes,
    filename: decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? ''),
    mimeType,
  };
});

/** A downloaded PDF a page offers, such as a product catalogue. */
export const readDocument = Effect.fn('AKROS.readDocument')(function* readDocument(inventory: string, url: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(coverPath(inventory, url));
  const mime = detectDocumentMimeType(bytes);
  return mime === undefined
    ? yield* new DemoSeedError({ reason: `${url}: not a PDF` })
    : { bytes, hash: createHash('sha256').update(bytes).digest('hex'), mime };
});

/** The source site requests 15 seconds between requests. Cache by the exact OG URL across import runs. */
export const downloadCovers = Effect.fn('AKROS.downloadCovers')(function* downloadCovers(
  inventory: string,
  images: readonly string[],
  documents: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  yield* fs.makeDirectory(`${inventory}/covers`, { recursive: true });
  for (const url of new Set([...images, ...documents])) {
    const path = coverPath(inventory, url);
    if (!(yield* fs.exists(path))) {
      yield* Effect.sleep('15 seconds');
      const response = yield* http
        .get(url, { headers: { 'user-agent': 'Mozilla/5.0' } })
        .pipe(Effect.timeout('45 seconds'));
      if (response.status !== 200) {
        return yield* new DemoSeedError({ reason: `${url}: HTTP ${response.status}` });
      }
      const bytes = new Uint8Array(yield* response.arrayBuffer);
      yield* fs.writeFile(`${path}.part`, bytes);
      yield* fs.rename(`${path}.part`, path);
    }
    const { bytes } = yield* documents.has(url) ? readDocument(inventory, url) : readCover(inventory, url);
    yield* Console.log(`${url}: ${bytes.length} bytes`);
  }
  return yield* Effect.void;
});
