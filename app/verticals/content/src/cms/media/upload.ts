import {
  detectImageMimeType,
  MEDIA_IMAGE_LIMITS,
  MEDIA_IMAGE_MIME_TYPES,
  MediaImageUploadSchema,
} from '@app/core-runtime/media/image-contract';
import type { MediaImageUpload } from '@app/core-runtime/media/image-contract';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import { SecureRandom } from 'effect/crypto';
import { Data, Effect, Schema } from 'effect';
import { Base64 } from 'effect/encoding';

export const articleImageConstraints = {
  accept: [...MEDIA_IMAGE_MIME_TYPES],
  maxFileSize: MEDIA_IMAGE_LIMITS.fullMaxBytes,
};

const UploadStageSchema = Schema.Literals(['reading', 'uploading', 'ready']);
export type UploadStage = typeof UploadStageSchema.Type;

const dimensions = (src: string) =>
  Effect.callback<{ readonly height: number; readonly width: number }, 'invalid-image'>((resume) => {
    const image = new Image();
    image.addEventListener(
      'load',
      () => {
        resume(Effect.succeed({ height: image.naturalHeight, width: image.naturalWidth }));
      },
      { once: true },
    );
    image.addEventListener(
      'error',
      () => {
        resume(Effect.fail('invalid-image'));
      },
      { once: true },
    );
    image.src = src;
    return Effect.sync(() => {
      image.src = '';
    });
  }).pipe(Effect.timeout('30 seconds'));
export class PreparedImage extends Data.Class<{
  readonly image: MediaImageUpload;
  readonly src: string;
}> {
  readonly uploadId = SecureRandom.uuidV4Unsafe();
}

export const prepareImage = Effect.fn('ArticleMedia.prepare')(function* prepareImage(
  file: File,
  measure: typeof dimensions = dimensions,
) {
  if (file.size > articleImageConstraints.maxFileSize) {
    return yield* Effect.fail('too-large');
  }
  const buffer = yield* Effect.tryPromise(file.arrayBuffer.bind(file)).pipe(Effect.timeout('30 seconds'));
  const bytes = new Uint8Array(buffer);
  const mime = detectImageMimeType(bytes);
  if (mime === undefined) {
    return yield* Effect.fail('unsupported-image');
  }
  const contentBase64 = Base64.encode(bytes);
  const src = `data:${mime};base64,${contentBase64}`;
  const size = yield* measure(src);
  const image = yield* Schema.decodeUnknownEffect(MediaImageUploadSchema)({
    filename: file.name,
    full: { ...size, contentBase64 },
  });
  return new PreparedImage({ image, src });
});

export const uploadImage = Effect.fn('ArticleMedia.upload')(function* uploadImage<E, R>(
  file: File,
  store: (image: MediaImageUpload) => Effect.Effect<MediaAssetRef, E, R>,
  progress: (stage: UploadStage) => void,
  measure: typeof dimensions = dimensions,
) {
  yield* Effect.sync(() => progress('reading'));
  const { image } = yield* prepareImage(file, measure);
  yield* Effect.sync(() => progress('uploading'));
  const asset = yield* store(image);
  yield* Effect.sync(() => progress('ready'));
  return asset;
});
