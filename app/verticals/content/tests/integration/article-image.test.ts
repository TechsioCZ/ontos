import { crc32 } from 'node:zlib';
import { ContentRevisionPreviewResponseSchema } from '@app/content-contracts/content-revision-preview';
import { ArticleImageResponseSchema } from '@app/content-contracts/article-image';
import { Effect, Layer, Match, Option } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { it, expect } from 'effect-rstest';
import { makeContentApiRuntime } from '../../api/index.ts';
import { SaveRevisionResultSchema, UploadArticleImageResultSchema } from '../../shared/action-contracts.ts';
import { acceptedBody, nativeServices } from '../support/production-http.fixture.ts';
import { publishedTenant } from '../support/published.fixture.ts';

const images = {
  CORE_MEDIA_IMAGE_S3_ADDRESSING_STYLE: 'path',
  CORE_MEDIA_IMAGE_S3_BUCKET: 'synthetic-images',
  CORE_MEDIA_IMAGE_S3_CONDITIONAL_CREATE: 'supported',
  CORE_MEDIA_IMAGE_S3_CONTENT_ACCESS_KEY_ID: 'synthetic-access',
  CORE_MEDIA_IMAGE_S3_CONTENT_SECRET_ACCESS_KEY: 'synthetic-secret',
  CORE_MEDIA_IMAGE_S3_ENDPOINT: `https://${'0'.repeat(32)}.r2.cloudflarestorage.com`,
  CORE_MEDIA_IMAGE_S3_REGION: 'auto',
  CORE_MEDIA_IMAGE_S3_REQUEST_TIMEOUT_MS: '10000',
};

// Replace only R2's transport. Both Tenants see the same bucket through the real conditional-write adapter.
const imageBucket = () => {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const client = HttpClient.make((request, url) => {
    const reply = (response: Response) => Effect.succeed(HttpClientResponse.fromWeb(request, response));
    const found = objects.get(url.href);
    const bytes = Match.value(request.body).pipe(
      Match.tag('Uint8Array', ({ body }) => body),
      Match.orElse(() => null),
    );
    if (request.method === 'PUT' && bytes !== null && request.headers['if-none-match'] === '*') {
      if (found !== undefined) {
        return reply(new Response(null, { status: 412 }));
      }
      objects.set(url.href, new Uint8Array(bytes));
      return reply(new Response(null));
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      return found === undefined
        ? reply(new Response(null, { status: 404 }))
        : reply(
            new Response(request.method === 'GET' ? found : null, {
              headers: { 'content-length': String(found.byteLength) },
            }),
          );
    }
    return reply(new Response(null, { status: 403 }));
  });
  const transport = Layer.succeed(HttpClient.HttpClient, client);
  return {
    mount: () => publishedTenant((configuration) => makeContentApiRuntime(configuration, transport), images),
    objects,
  };
};

// A valid PNG with a text chunk brings the replacement to the size reported on a saved draft.
const largePng = (png: string) => {
  const bytes = Buffer.from(png, 'base64');
  const chunk = Buffer.alloc(2_190_000, 65);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write('tEXtTitle\0', 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([bytes.subarray(0, -12), chunk, bytes.subarray(-12)]).toString('base64');
};

it.layer(nativeServices, { excludeTestServices: true })('article image delivery', (suite) => {
  const contentBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII=';
  suite.effect(
    'saves a cover with each revision and keeps the previous image readable',
    () =>
      Effect.gen(function* covers() {
        const bucket = imageBucket();
        const site = yield* bucket.mount();
        const variant = yield* site.newVariant('ARTICLE');
        const save = (alt: string, bytes: string, expectedHeadRevisionId?: string) =>
          site.post(site.editor, 'save-revision', {
            ...variant,
            ...(expectedHeadRevisionId !== undefined && { expectedHeadRevisionId }),
            coverUpload: { alt, image: { filename: 'foto.png', full: { contentBase64: bytes, height: 1, width: 1 } } },
            document: { blocks: [], title: 'Novinky' },
          });
        const replacement = largePng(contentBase64);
        const first = yield* acceptedBody(SaveRevisionResultSchema, yield* save('Šroub', contentBase64));
        const second = yield* acceptedBody(
          SaveRevisionResultSchema,
          yield* save('Matice', replacement, first.revisionId),
        );
        expect((yield* save('Zastaralý', contentBase64, first.revisionId)).status).toBe(409);
        expect(bucket.objects.size).toBe(2);
        for (const [saved, alt, bytes] of [
          [first, 'Šroub', contentBase64],
          [second, 'Matice', replacement],
        ] as const) {
          const { coverAssetRef, revisionId } = saved;
          const preview = yield* site.read(site.editor, 'content-revision-preview', { ...variant, revisionId });
          const { revision } = yield* acceptedBody(ContentRevisionPreviewResponseSchema, preview);
          expect(revision.document.coverImage).toEqual({ alt, assetRef: coverAssetRef });
          const image = yield* site.read(site.editor, 'article-image', {
            assetId: Option.getOrThrow(Option.fromUndefinedOr(coverAssetRef)).resourceId,
            preview: true,
            rendition: 'full',
            variantId: variant.variantId,
          });
          expect(yield* acceptedBody(ArticleImageResponseSchema, image)).toEqual({
            contentBase64: bytes,
            mimeType: 'image/png',
          });
        }
      }),
    300_000,
  );
  for (const kind of ['ARTICLE', 'SERVICE_PAGE'] as const) {
    suite.effect(
      `serves only linked images of a selected ${kind} publication, never a staged, foreign or withdrawn asset`,
      () =>
        Effect.gen(function* delivery() {
          const bucket = imageBucket();
          const site = yield* bucket.mount();
          const variant = yield* site.newVariant(kind);
          const upload = Effect.fnUntraced(function* upload() {
            const response = yield* site.post(site.editor, 'upload-article-image', {
              ...variant,
              image: { filename: 'foto.png', full: { contentBase64, height: 1, width: 1 } },
            });
            return (yield* acceptedBody(UploadArticleImageResultSchema, response)).mediaAssetRef;
          });
          const assetRef = yield* upload();
          const staged = yield* upload();
          const cover = yield* upload();
          expect(bucket.objects.size).toBe(3);
          const revisionId = yield* site.save(variant, {
            blocks: [{ alt: 'Fotografie', assetRef, blockId: 'foto', type: 'mediaPlacement' }],
            coverImage: { alt: 'Obálka', assetRef: cover },
            title: 'Novinky',
          });
          const useKey = kind === 'ARTICLE' ? 'blog-novinky' : 'page-kontakty';
          const query = {
            assetId: assetRef.resourceId,
            rendition: 'full',
            revisionId,
            useKey,
            variantId: variant.variantId,
          };
          const ask = (assetId = assetRef.resourceId) =>
            site.read(site.storefront, 'article-image', { ...query, assetId });
          const preview = {
            assetId: staged.resourceId,
            preview: true,
            rendition: 'full',
            variantId: variant.variantId,
          };
          expect((yield* site.read(site.editor, 'article-image', preview)).status).toBe(200);
          expect((yield* site.read(site.storefront, 'article-image', preview)).status).toBe(404);
          yield* site.select(variant, { useKey });
          expect((yield* ask()).status).toBe(404);
          yield* site.publish(variant, revisionId);
          expect(yield* acceptedBody(ArticleImageResponseSchema, yield* ask())).toEqual({
            contentBase64,
            mimeType: 'image/png',
          });
          expect((yield* ask(cover.resourceId)).status).toBe(200);
          expect((yield* ask(staged.resourceId)).status).toBe(404);
          expect(yield* site.shown({ useKey })).toMatchObject({
            blocks: [{ image: { alt: 'Fotografie', height: 1, width: 1 } }],
            coverImage: { alt: 'Obálka', height: 1, width: 1 },
          });
          const other = yield* bucket.mount();
          expect((yield* other.read(other.storefront, 'article-image', query)).status).toBe(404);
          const next = yield* site.save(variant, { blocks: [], title: 'Bez obrázku' }, revisionId);
          expect((yield* ask()).status).toBe(200);
          yield* site.publish(variant, next, 1);
          expect((yield* ask()).status).toBe(404);
          expect((yield* site.read(site.storefront, 'article-image', { ...query, revisionId: next })).status).toBe(404);
          yield* site.publish(variant, revisionId, 2);
          yield* site.withdraw(variant, 3);
          expect((yield* ask()).status).toBe(404);
        }),
      300_000,
    );
  }
});
