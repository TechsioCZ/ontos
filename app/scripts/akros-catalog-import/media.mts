import { detectImageMimeType, MEDIA_IMAGE_LIMITS } from '@app/core-runtime/media/image-contract';
import { ByteSize, Cache, Effect, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpIncomingMessage } from 'effect/http';
import {
  AssignCatalogMediaPayloadSchema,
  CatalogMediaChangeResultSchema,
} from '../../verticals/catalog/shared/actions/catalog-media.ts';
import {
  CatalogMediaCurrentRequestSchema,
  CatalogMediaCurrentResponseSchema,
} from '../../verticals/catalog/shared/apis/catalog-media-current.ts';
import { fail } from '../n1-catalog-import/owner.mts';
import type { Owners } from '../n1-catalog-import/owner.mts';

export const assignmentId = (api: Owners, productId: string, image: string) =>
  api.id(`assignment:${productId}:${image}`);
/** Each Product needs its own Core Media link, but siblings usually share the same source gallery. */
export const groupPictures = (groupId: string) =>
  Cache.make({
    capacity: 3,
    lookup: (image: string) =>
      Effect.gen(function* loadPicture() {
        const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
        if (Option.isNone(init) || init.value.redirect !== 'error') {
          return yield* fail('External images require redirects disabled.');
        }
        const client = yield* HttpClient.HttpClient;
        const url = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(image);
        if (
          url.origin !== 'https://www.akros.cz' ||
          url.username ||
          url.password ||
          !url.pathname.startsWith('/data/product/')
        ) {
          return yield* fail(`Unapproved image for ${groupId}`);
        }
        const response = yield* client.get(url.href).pipe(Effect.timeout('30 seconds'));
        if (response.status !== 200) {
          return yield* fail(`Image unavailable for ${groupId}`);
        }
        const body = yield* response.arrayBuffer.pipe(
          Effect.updateService(HttpIncomingMessage.MaxBodySize, () => ByteSize.bytes(MEDIA_IMAGE_LIMITS.fullMaxBytes)),
        );
        const bytes = Buffer.from(body);
        const mime = detectImageMimeType(bytes);
        if (!mime || bytes.length > MEDIA_IMAGE_LIMITS.fullMaxBytes) {
          return yield* fail(`Unsupported image for ${groupId}`);
        }
        return { contentBase64: bytes.toString('base64'), mime };
      }),
  });
/** ERP products already exist. Append only missing links; the order on the group never reorders the ERP gallery. */
export const attachPictures = Effect.fn('Akros.attachPictures')(function* attachPictures(
  api: Owners,
  groupId: string,
  productId: string,
  images: readonly string[],
  pictures: Effect.Success<ReturnType<typeof groupPictures>>,
) {
  if (!images.length || !api.apply) {
    return yield* Effect.void;
  }
  const subjectRef = api.product(productId);
  const current = yield* api.read(
    'catalog',
    'catalog-media-current',
    CatalogMediaCurrentRequestSchema,
    { target: subjectRef },
    CatalogMediaCurrentResponseSchema,
  );
  let expectedSetRevision = current.setRevision;
  let order = current.ordered.length;
  for (const image of images) {
    const id = assignmentId(api, productId, image);
    if (current.ordered.some((entry) => entry.assignment.assignmentId === id)) {
      continue;
    }
    const { contentBase64, mime } = yield* Cache.get(pictures, image);
    order += 1;
    const created = yield* api.write(
      'catalog',
      'assign-catalog-media',
      AssignCatalogMediaPayloadSchema,
      {
        assignmentId: id,
        evidenceRefs: [groupId],
        expectedSetRevision,
        order,
        purpose: 'PRODUCT_IMAGE',
        reason: api.reason,
        resourceKind: 'MEDIA',
        resourceRef: api.ref('core.media', 'core.media.asset', api.id(`asset:${productId}:${image}`)),
        subjectRef,
        upload: { filename: `${id}.${mime.slice(6)}`, full: { contentBase64 } },
      },
      CatalogMediaChangeResultSchema,
    );
    if (!created) {
      return yield* fail(`Missing media result for ${groupId}`);
    }
    expectedSetRevision = created.setRevision;
  }
  return yield* Effect.void;
});
