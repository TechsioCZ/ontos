import { executeArticleImage } from '@app/content-contracts/article-image/client';
import { Effect, Random, Predicate } from 'effect';
import { Base64 } from 'effect/encoding';

/** A draft is not public: ask Content for a fresh staff decision for this variant and asset. */
export const downloadImage = Effect.fn('ArticleMedia.download')(function* downloadImage(
  variantId: string,
  assetId: string,
) {
  const correlation = `article-image:${yield* Random.nextInt}:${yield* Random.nextInt}`;
  const image = yield* executeArticleImage({ assetId, preview: true, rendition: 'full', variantId }, correlation).pipe(
    Effect.mapError((error) =>
      Predicate.hasProperty(error, 'status') && error.status === 403 ? 'forbidden' : 'unavailable',
    ),
  );
  const bytes = yield* Effect.fromResult(Base64.decode(image.contentBase64));
  return new Blob([new Uint8Array(bytes)], { type: image.mimeType });
});
