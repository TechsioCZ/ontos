import { ArticleImageResponseSchema } from '@app/content-contracts/article-image';
import { Effect } from 'effect';
import { describe, it, expect } from 'effect-rstest';
import { makeContentApiRuntime } from '../../api/index.ts';
import { UploadArticleImageResultSchema } from '../../shared/action-contracts.ts';
import { acceptedBody, nativeServices } from '../support/production-http.fixture.ts';
import { publishedTenant } from '../support/published.fixture.ts';

describe('article image delivery', () => {
  for (const kind of ['ARTICLE', 'SERVICE_PAGE'] as const) {
    it.live(
      `serves only linked images of a selected ${kind} publication, never a staged, foreign or withdrawn asset`,
      () =>
        Effect.gen(function* delivery() {
          const site = yield* publishedTenant(makeContentApiRuntime);
          const variant = yield* site.newVariant(kind);
          const contentBase64 =
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJxQAAAAASUVORK5CYII=';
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
          const other = yield* publishedTenant(makeContentApiRuntime);
          expect((yield* other.read(other.storefront, 'article-image', query)).status).toBe(404);
          const next = yield* site.save(variant, { blocks: [], title: 'Bez obrázku' }, revisionId);
          expect((yield* ask()).status).toBe(200);
          yield* site.publish(variant, next, 1);
          expect((yield* ask()).status).toBe(404);
          expect((yield* site.read(site.storefront, 'article-image', { ...query, revisionId: next })).status).toBe(404);
          yield* site.publish(variant, revisionId, 2);
          yield* site.withdraw(variant, 3);
          expect((yield* ask()).status).toBe(404);
        }).pipe(Effect.scoped, Effect.provide(nativeServices)),
      300_000,
    );
  }
});
