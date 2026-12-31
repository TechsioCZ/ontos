import { Effect, Option } from 'effect';

import type { ObjectStorageService } from './object-storage.ts';
import { ImageObjectStorage, ObjectStorage } from './object-storage.ts';

export const isImageProvider = (providerId: string) => /^r2-image:[0-9a-f]{16}$/u.test(providerId);

/** Disposal and restore use the row's exact provider. Never look for an image in a document store or vice versa. */
export const assetStorage = Effect.fn('CoreMedia.assetStorage')(function* assetStorage(providerId: string) {
  const documents = yield* ObjectStorage;
  const images = yield* Effect.serviceOption(ImageObjectStorage);
  if (Option.isSome(images) && images.value.providerId === providerId) {
    return !isImageProvider(providerId) || documents.providerId === providerId
      ? Option.none<{ readonly image: boolean; readonly storage: ObjectStorageService }>()
      : Option.some({ image: true, storage: images.value });
  }
  if (providerId !== documents.providerId || providerId.startsWith('r2-image:')) {
    return Option.none<{ readonly image: boolean; readonly storage: ObjectStorageService }>();
  }
  return Option.some({ image: false, storage: documents });
});
