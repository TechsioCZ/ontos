import { ByteSize, Effect, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpIncomingMessage } from 'effect/http';
import { detectImageMimeType, MEDIA_IMAGE_LIMITS } from '@app/core-runtime/media/image-contract';
import { MediaRequestSchema, MediaResponseSchema } from '../../verticals/merchandise/shared/apis/media.ts';
import {
  CatalogMediaCurrentRequestSchema,
  CatalogMediaCurrentResponseSchema,
} from '../../verticals/catalog/shared/apis/catalog-media-current.ts';
import {
  AssignCatalogMediaPayloadSchema,
  CatalogMediaChangeResultSchema,
  ReorderCatalogMediaPayloadSchema,
} from '../../verticals/catalog/shared/actions/catalog-media.ts';
import { fail } from './owner.mts';
import type { Owners } from './owner.mts';
import type { SourceProduct } from './source.mts';

const imagesFor = (row: SourceProduct) => [
  ...new Set(
    [
      ...(row.images ?? []),
      row.imageSrc,
      ...(row.variantRecords ?? []).filter((item) => item.active).map((item) => item.imageSrc),
    ].filter((image): image is string => Boolean(image)),
  ),
];

export const checkImages = (products: readonly SourceProduct[], hosts: ReadonlySet<string>) =>
  Effect.gen(function* verifyImages() {
    for (const row of products) {
      for (const image of imagesFor(row)) {
        if (image.startsWith('media:')) {
          continue;
        }
        const url = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(image).pipe(
          Effect.mapError(() => fail(`Invalid image reference for ${row.id}.`)),
        );
        if (url.protocol !== 'https:' || url.username || url.password || !hosts.has(url.host)) {
          return yield* fail(`Unapproved image host for ${row.id}.`);
        }
      }
    }
    return yield* Effect.void;
  });

const imageBytes = (api: Owners, productId: string, image: string, hosts: ReadonlySet<string>) =>
  Effect.gen(function* readImage() {
    if (image.startsWith('media:')) {
      const result = yield* api.read(
        'merchandise',
        'media',
        MediaRequestSchema,
        { image, productId, rendition: 'full' },
        MediaResponseSchema,
      );
      return Buffer.from(result.contentBase64, 'base64');
    }
    const url = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(image);
    if (url.protocol !== 'https:' || url.username || url.password || !hosts.has(url.host)) {
      return yield* fail(`Unapproved image host for ${productId}.`);
    }
    const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
    if (Option.isNone(init) || init.value.redirect !== 'error') {
      return yield* fail('External images require redirects disabled.');
    }
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(url.href).pipe(Effect.timeout('30 seconds'));
    if (response.status !== 200) {
      return yield* fail(`Image unavailable for ${productId}.`);
    }
    const bytes = yield* response.arrayBuffer.pipe(
      Effect.updateService(HttpIncomingMessage.MaxBodySize, () => ByteSize.bytes(MEDIA_IMAGE_LIMITS.fullMaxBytes)),
    );
    return Buffer.from(bytes);
  });

/** A Merchandise link does not grant Catalog access to the bytes. Upload through the Catalog Action under its own link. */
export const media = (
  api: Owners,
  row: SourceProduct,
  subjectRef: ReturnType<Owners['product']>,
  hosts: ReadonlySet<string>,
  existing: boolean,
) =>
  Effect.gen(function* syncMedia() {
    const { id, reason, ref } = api;
    const images = imagesFor(row);
    if (!images.length) {
      return yield* Effect.void;
    }
    const current = existing
      ? yield* api.read(
          'catalog',
          'catalog-media-current',
          CatalogMediaCurrentRequestSchema,
          { target: subjectRef },
          CatalogMediaCurrentResponseSchema,
        )
      : undefined;
    let expectedSetRevision = current?.setRevision ?? 0;
    for (const [index, image] of images.entries()) {
      const key = `${subjectRef.resourceId}:${image}`;
      const assignmentId = id(`assignment:${key}`);
      const order = index + 1;
      const previous = current?.ordered.find((entry) => entry.assignment.assignmentId === assignmentId);
      const common = { assignmentId, evidenceRefs: [row.id], expectedSetRevision, order, reason, subjectRef };
      if (previous) {
        if (previous.assignment.order !== order) {
          const moved = yield* api.write(
            'catalog',
            'reorder-catalog-media',
            ReorderCatalogMediaPayloadSchema,
            common,
            CatalogMediaChangeResultSchema,
          );
          expectedSetRevision = moved?.setRevision ?? expectedSetRevision + 1;
        }
        continue;
      }
      const bytes = api.apply ? yield* imageBytes(api, row.id, image, hosts) : undefined;
      const mime = bytes && detectImageMimeType(bytes);
      if (bytes && (!mime || bytes.length > MEDIA_IMAGE_LIMITS.fullMaxBytes)) {
        return yield* fail(`Unsupported image for ${row.id}.`);
      }
      const assignment: typeof AssignCatalogMediaPayloadSchema.Encoded = {
        ...common,
        purpose: 'PRODUCT_IMAGE',
        resourceKind: 'MEDIA',
        resourceRef: ref('core.media', 'core.media.asset', id(`asset:${key}`)),
      };
      const payload =
        bytes && mime
          ? {
              ...assignment,
              upload: {
                filename: `${assignmentId}.${mime.slice(6)}`,
                full: { contentBase64: bytes.toString('base64') },
              },
            }
          : assignment;
      const assigned = yield* api.write(
        'catalog',
        'assign-catalog-media',
        AssignCatalogMediaPayloadSchema,
        payload,
        CatalogMediaChangeResultSchema,
      );
      expectedSetRevision = assigned?.setRevision ?? expectedSetRevision + 1;
    }
    return yield* Effect.void;
  });
