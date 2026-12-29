import { CatalogPublicationSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import type {
  CatalogPublicationSourceRequest,
  CatalogPublicationSourceResponse,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import { Context, ConfigProvider, Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { OfferSelectionSchema } from '../../../src/domain/items.ts';
import { catalogPublicMediaWith, CORE_MEDIA_PUBLIC_BASE_URL_VARIABLE } from '../../../src/owners/catalog/media.ts';
import type { CatalogSourceAsk } from '../../../src/owners/catalog/source.ts';
import { PublicMediaPort } from '../../../src/ports/public-media.ts';
import { feedContext } from '../domain/fixtures.ts';
import { documentOf, offer, runFeed, contextOf, selectionOf } from '../../support/feed-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { firstFeedItem, textOf } from '../../support/xml-wellformed.ts';

/*
 * The public images of an offer (#1722, #1730): only what Core Media published, the assigned order kept, and no address
 * of any other kind. The Catalog's `media` answer is decoded by its own schema first.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const context = feedContext();
const scope = { application: context.application, channel: context.channel, commercial: context.commercial };
const selection = Schema.decodeUnknownSync(OfferSelectionSchema)({
  productId: id(2),
  quantity: { amount: '1', unit: 'ks' },
  variantId: id(3),
});
const state = {
  basis: { discoveryEpoch: '7', discoveryIncarnation: id(6), publicationEpoch: '9', tenantId: id(1) },
  observedAt: '2026-12-13T10:00:00.000000Z',
};
const resource = (digit: number, publicId?: string) => {
  const assigned = { moduleId: 'core.media', resourceId: id(digit), resourceType: 'core.media.asset', tenantId: id(1) };
  return publicId === undefined ? assigned : { ...assigned, publicId };
};
const media = (...resources: ReturnType<typeof resource>[]) => {
  const answered = { ...state, kind: 'media' };
  return Schema.decodeUnknownSync(CatalogPublicationSourceResponseSchema)(
    resources.length === 0 ? answered : { ...answered, media: { representation: 'EXACT_VARIANT', resources } },
  );
};

const bare = (kind: 'indeterminate' | 'not_found' | 'not_sellable') =>
  Schema.decodeUnknownSync(CatalogPublicationSourceResponseSchema)({ ...state, kind });

const BASE = 'https://obchod.cz/shell-super-app-api';
const publicImage = (response: CatalogPublicationSourceResponse, base = BASE) => {
  const ask: CatalogSourceAsk = () => Effect.succeed(response);
  const config = ConfigProvider.fromUnknown({ [CORE_MEDIA_PUBLIC_BASE_URL_VARIABLE]: base });
  return Effect.gen(function* answered() {
    const port = Context.get(
      yield* Layer.build(catalogPublicMediaWith(ask).pipe(Layer.provide(ConfigProvider.layer(config)))),
      PublicMediaPort,
    );
    return yield* port.publicImage({ scope, selection });
  });
};

describe('Public media of an offer (#1722, #1730)', () => {
  it.effect('asks what is published for the very application of the offer (#1730)', () =>
    Effect.gen(function* applicationAsked() {
      const asked: CatalogPublicationSourceRequest[] = [];
      const ask: CatalogSourceAsk = (request) => {
        asked.push(request);
        return Effect.succeed(media(resource(4, id(7))));
      };
      const port = Context.get(yield* Layer.build(catalogPublicMediaWith(ask)), PublicMediaPort);
      yield* port.publicImage({ scope, selection });
      expect(asked).toMatchObject([
        { kind: 'media', storefrontApplicationId: context.application.storefrontApplicationId },
      ]);
    }),
  );

  it.effect('states the published images in the assigned order under the anonymous route', () =>
    Effect.gen(function* published() {
      const outcome = yield* publicImage(media(resource(4), resource(5, id(7)), resource(6, id(8))));
      expectTagged(outcome, 'Usable');
      expect(outcome).toMatchObject({
        value: {
          answeredFor: { scope, selection },
          fact: {
            additionalUrls: [`${BASE}/core/media/public/${id(8)}`],
            url: `${BASE}/core/media/public/${id(7)}`,
          },
        },
      });
    }),
  );

  it.effect('is not public without a published image, and states no address without a public base', () =>
    Effect.gen(function* unpublished() {
      for (const response of [media(), media(resource(4), resource(5))]) {
        expectTagged(yield* publicImage(response), 'Absent', { reason: 'NOT_PUBLIC' });
      }
      const unstated = yield* publicImage(media(resource(4, id(7))), '');
      expectTagged(unstated, 'Unverifiable', { reason: 'CAPABILITY_MISSING' });
      const insecure = yield* publicImage(media(resource(4, id(7))), 'obchod.cz/api');
      expectTagged(insecure, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
    }),
  );

  it.effect('keeps a product that is gone, unsellable or undecided apart from one without images', () =>
    Effect.gen(function* notMedia() {
      expectTagged(yield* publicImage(bare('not_found')), 'Absent', { reason: 'NOT_FOUND' });
      expectTagged(yield* publicImage(bare('not_sellable')), 'Absent', { reason: 'NOT_SELLABLE' });
      expectTagged(yield* publicImage(bare('indeterminate')), 'Unverifiable', { reason: 'INDETERMINATE' });
    }),
  );
});

describe('Further images in the recipient documents (#1732)', () => {
  const second = 'https://obchod.cz/core/media/public/second';
  const pictured = offer(selectionOf(), { moreImages: [second] });

  it.effect.each([
    ['GOOGLE_MERCHANT', 'g:additional_image_link'],
    ['HEUREKA', 'IMGURL_ALTERNATIVE'],
  ] as const)('%s writes the further image in its own field', ([output, tag]) =>
    Effect.gen(function* further() {
      const document = documentOf(yield* runFeed(contextOf(output), [pictured]));
      expect(textOf(firstFeedItem(document), tag)).toBe(second);
    }),
  );
});
