import { Config, ConfigProvider, Context, Effect, Layer, Option, Predicate, Redacted, Schema } from 'effect';

import { imageCredentialKey } from './image-credentials.ts';
import type { ImageOwner } from './image-credentials.ts';
import { ImageObjectStorage, ObjectStorage, unconfiguredObjectStorage } from './object-storage.ts';
import { mediaRestoreHoldLayer } from './restore-hold.ts';
import { ObjectStorageConfigError, parseS3ObjectStorageProvider } from './s3-config.ts';
import { s3ObjectStorageLayerFor } from './s3-object-storage.ts';

// Only the account S3 API, never a public r2.dev URL, custom domain, proxy or emulator.
const R2_ORIGIN = /^https:\/\/[0-9a-f]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/u;

const imageKey = (name: string) => name.replace('CORE_MEDIA_S3_', 'CORE_MEDIA_IMAGE_S3_');
const imageProviderId = (id: string) => id.replace(/^s3:/u, 'r2-image:');

/** The same strict binding for image owners and migration. No bucket discovery, credential chain or startup IO. */
const r2ImageConfig = Effect.fn('R2ImageStorage.config')(function* r2ImageConfig(owner?: ImageOwner) {
  const provider = yield* ConfigProvider.ConfigProvider;
  // Map the whole namespace before lookup: a missing image setting must never inherit a document credential.
  const config = yield* provider.pipe(
    ConfigProvider.mapInput((path) =>
      path.map((part) => (Predicate.isString(part) ? imageCredentialKey(imageKey(part), owner) : part)),
    ),
    parseS3ObjectStorageProvider,
    // A provider or decoder cause can include a rejected value. Never forward it to a host or operator.
    Effect.mapError(
      ({ reason }) =>
        new ObjectStorageConfigError({
          reason: imageKey(reason).replace(/^CORE_MEDIA_IMAGE_S3_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY)/u, (key) =>
            imageCredentialKey(key, owner),
          ),
        }),
    ),
  );
  if (!R2_ORIGIN.test(config.endpoint.origin)) {
    return yield* new ObjectStorageConfigError({
      reason: 'CORE_MEDIA_IMAGE_S3_ENDPOINT must be an R2 account origin',
    });
  }
  if (config.bucket.includes('.')) {
    return yield* new ObjectStorageConfigError({ reason: 'CORE_MEDIA_IMAGE_S3_BUCKET must be an R2 bucket name' });
  }
  if (config.region !== 'auto' || config.addressingStyle !== 'path') {
    return yield* new ObjectStorageConfigError({
      reason: 'R2 images require CORE_MEDIA_IMAGE_S3_REGION=auto and CORE_MEDIA_IMAGE_S3_ADDRESSING_STYLE=path',
    });
  }
  if (config.conditionalCreate !== 'supported') {
    return yield* new ObjectStorageConfigError({
      reason: 'R2 images require CORE_MEDIA_IMAGE_S3_CONDITIONAL_CREATE=supported',
    });
  }
  if (Option.isNone(config.requestTimeoutMillis) || config.requestTimeoutMillis.value > 2_147_483_647) {
    return yield* new ObjectStorageConfigError({
      reason: 'R2 images require CORE_MEDIA_IMAGE_S3_REQUEST_TIMEOUT_MS within the platform timer range',
    });
  }
  const documents = yield* Config.all({
    accessKeyId: Config.option(Config.Redacted('CORE_MEDIA_S3_ACCESS_KEY_ID')),
    bucket: Config.option(Config.schema(Schema.Trim, 'CORE_MEDIA_S3_BUCKET')),
    secretAccessKey: Config.option(Config.Redacted('CORE_MEDIA_S3_SECRET_ACCESS_KEY')),
  })
    .parse(provider)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ObjectStorageConfigError({
            cause: Redacted.make(cause),
            reason: 'Cannot verify image bucket separation',
          }),
      ),
    );
  if (
    Option.contains(documents.bucket, config.bucket) ||
    Option.exists(documents.accessKeyId, (key) => Redacted.value(key).trim() === Redacted.value(config.accessKeyId)) ||
    Option.exists(
      documents.secretAccessKey,
      (key) => Redacted.value(key).trim() === Redacted.value(config.secretAccessKey),
    )
  ) {
    return yield* new ObjectStorageConfigError({ reason: 'Use a distinct private image bucket and credentials' });
  }
  return { ...config, providerId: imageProviderId(config.providerId) };
});

/** Migration must refuse invalid configuration before it starts processing any rows. */
export const r2ImageStorageLayer = s3ObjectStorageLayerFor(r2ImageConfig());

/** Leave unrelated operations and legacy reads available. The unavailable port cannot accept an image write. */
const r2ImageStorageLive = (owner?: ImageOwner) =>
  s3ObjectStorageLayerFor(r2ImageConfig(owner)).pipe(
    Layer.catchTag('ObjectStorageConfigError', ({ reason }) =>
      Layer.effect(
        ObjectStorage,
        Effect.logWarning('core.media.image-storage.unconfigured').pipe(
          Effect.annotateLogs({ reason }),
          Effect.as(unconfiguredObjectStorage),
        ),
      ),
    ),
  );

/** Owner Actions and approvals use the same image-only client. Resolve it from this layer's output, never from
 * ambient document storage. Both paths retain the restore gate even if the image binding is unavailable. */
export const r2ImageHostLayer = (owner: ImageOwner, options: Parameters<typeof mediaRestoreHoldLayer>[0] = {}) =>
  Layer.merge(
    r2ImageStorageLive(owner).pipe(
      Layer.flatMap((images) =>
        images.pipe(Context.add(ImageObjectStorage, Context.get(images, ObjectStorage)), Layer.succeedContext),
      ),
    ),
    mediaRestoreHoldLayer(options),
  );

/** Keep document authority separate. A document credential loaded by the Shell from its file may not be in the
 * process environment: compare the actual bound provider too, before any lifecycle operation can reach R2. */
export const r2ImageLifecycleLayer = r2ImageStorageLive().pipe(
  Layer.flatMap((context) => {
    const images = Context.get(context, ObjectStorage);
    return Layer.effect(
      ImageObjectStorage,
      Effect.gen(function* imageLifecycle() {
        const documents = yield* ObjectStorage;
        if (images !== unconfiguredObjectStorage && imageProviderId(documents.providerId) === images.providerId) {
          yield* Effect.logWarning('core.media.image-storage.provider-conflict');
          return unconfiguredObjectStorage;
        }
        return images;
      }),
    );
  }),
);
