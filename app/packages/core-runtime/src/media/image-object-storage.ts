import { Context } from 'effect';
import type { ObjectStorageService } from './object-storage.ts';

/** Separately credentialed image bucket, available only to the disposal and restore hosts alongside documents. */
export class ImageObjectStorage extends Context.Service<ImageObjectStorage, ObjectStorageService>()(
  '@app/core-runtime/media/image-object-storage/ImageObjectStorage',
) {}
