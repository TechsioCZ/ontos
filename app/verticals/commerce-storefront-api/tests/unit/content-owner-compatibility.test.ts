import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  StorefrontContentChangesPageSchema,
  StorefrontContentPageSchema,
  StorefrontContentSchema,
} from '@app/commerce-storefront-api-contracts/product-content';
import { ContentChangesResponseSchema } from '@app/content-contracts/content-changes';
import { PublishedContentResponseSchema } from '@app/content-contracts/published-content';
import { PublishedContentSetResponseSchema } from '@app/content-contracts/published-content-set';
import { PublishedContentSchema } from '@app/content-contracts/published-projection';
import { ConfigProvider, Context, Effect, Layer, Redacted, Ref, Result, Schema, Struct } from 'effect';
import { Aead, Mac, SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import { ChannelRequestState } from '../../api/ingress/channel-request-state.ts';
import { channelRouteOwnerAttempts, channelRoutes } from '../../api/ingress/channel-routes.ts';
import type { ChannelRequestRecord, OwnerTrail } from '../../api/ingress/channel-telemetry.ts';
import { answerChanges, answerList, answerRead, answerVariantRead } from '../../api/application/read-content.ts';

/*
 * The public Content schemas are the contracts package's own (audit T3-11): a change in Content's owner schema can no
 * longer change the Storefront REST contract by itself. This test is the other half of that. It runs what Content's
 * owner emits through the real Content routes and asserts the public encoded form is exactly what the committed
 * contract has always carried, so an owner change that the edge can no longer pass on fails here, loudly, instead of
 * silently changing or breaking the REST contract.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = '22222222-2222-4222-8222-222222222222';
const uuid = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

const routeProductId = uuid(1);
const otherProductId = uuid(7);
const variantId = uuid(2);
const categoryId = uuid(3);

const catalog = (resourceType: 'product' | 'variant' | 'product-category', resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: `commerce.catalog.${resourceType}` as const,
  tenantId,
});
const contentRef = (resourceType: string, index: number) => ({
  moduleId: 'commerce.content' as const,
  resourceId: uuid(index),
  resourceType: `commerce.content.${resourceType}` as const,
  tenantId,
});
const assetRef = (index: number) => ({
  moduleId: 'core.media' as const,
  resourceId: uuid(index),
  resourceType: 'core.media.asset' as const,
  tenantId,
});

const words = (text: string) => ({ text, type: 'text' as const });
interface JudgedTarget {
  readonly type: string;
}
const linkTo = (target: JudgedTarget, text = 'here') => ({ link: { target, text }, type: 'link' as const });

const toContent = { contentRef: contentRef('content', 10), type: 'content', usable: true, useKey: 'terms' } as const;
const toGoneContent = { reason: 'NO_SELECTION', type: 'content', usable: false } as const;
const toProduct = (resourceId: string) =>
  ({ productRef: catalog('product', resourceId), type: 'product', verification: 'NOT_VERIFIED_BY_CONTENT' }) as const;
const toVariant = {
  type: 'variant',
  variantRef: catalog('variant', variantId),
  verification: 'NOT_VERIFIED_BY_CONTENT',
} as const;
const toCategory = {
  productCategoryRef: catalog('product-category', categoryId),
  type: 'productCategory',
  verification: 'NOT_VERIFIED_BY_CONTENT',
} as const;
const toUrl = { type: 'external', url: 'https://example.org/page', usable: true } as const;
const toRefusedUrl = { type: 'external', usable: false } as const;

const unit = <Fields extends object>(fields: Fields, subjects: readonly Schema.JsonObject[] = []) => ({
  ...fields,
  subjects,
});

/** One block of every family, as Content's owner projects them: links judged, every unit stating its products. */
const generalBlocks = [
  unit({ blockId: 'intro', level: 2, text: 'How to choose', type: 'heading' }),
  unit(
    {
      blockId: 'lead',
      claimOrigin: 'Own measurement',
      spans: [words('Read '), linkTo(toContent, 'our terms'), words(', see '), linkTo(toVariant), linkTo(toRefusedUrl)],
      type: 'paragraph',
    },
    [catalog('product', otherProductId), catalog('variant', variantId), catalog('product-category', categoryId)],
  ),
  unit({ blockId: 'list', items: [[words('One')], [linkTo(toCategory)]], type: 'bulletList' }),
  unit({
    blockId: 'steps',
    steps: [{ spans: [words('First'), linkTo(toProduct(otherProductId))] }, { spans: [words('Then '), linkTo(toUrl)] }],
    type: 'procedure',
  }),
  unit({
    blockId: 'compare',
    caption: [words('Compared: '), linkTo(toProduct(otherProductId))],
    columns: [
      unit({ header: 'Weight', key: 'weight', unit: 'kg' }),
      unit({ header: 'Alternative', key: 'alternative', subject: catalog('product', otherProductId) }),
    ],
    rows: [
      unit({
        cells: { alternative: [linkTo(toProduct(otherProductId))], weight: [words('1.2')] },
        label: 'Model A',
        rowId: 'model-a',
        subject: catalog('variant', variantId),
      }),
      unit({ cells: { weight: [words('1.4')] }, label: 'Model B', rowId: 'model-b', unit: 'kg' }),
    ],
    type: 'comparisonTable',
  }),
  unit({
    answer: [words('Yes, see '), linkTo(toContent)],
    blockId: 'faq',
    otherPhrasings: ['Can I return it?'],
    question: 'May I return the goods?',
    type: 'questionAnswer',
  }),
  unit({
    blockId: 'test',
    conditions: '20 °C',
    findings: [words('It lasted, like '), linkTo(toProduct(otherProductId))],
    method: 'Drop test',
    source: { link: { target: toProduct(otherProductId), text: 'Report' }, text: 'Our lab' },
    testedOn: '2026-10-01',
    type: 'testResult',
  }),
  unit({
    alt: 'A scale',
    assetRef: assetRef(22),
    blockId: 'photo',
    caption: [linkTo(toContent)],
    dataBlockId: 'compare',
    publicId: uuid(30),
    purpose: 'Illustration',
    summary: [words('A scale')],
    transcript: [words('Nothing is said')],
    type: 'mediaPlacement',
  }),
] as const;

const attribution = unit(
  {
    author: 'A. Author',
    authorExperience: 'Ten seasons of testing',
    factualUpdatedOn: '2026-11-01',
    method: 'Hands-on',
    reviewer: 'R. Reviewer',
    sources: [{ link: { target: toProduct(otherProductId), text: 'Data sheet' }, text: 'Manufacturer' }],
    testedOn: '2026-10-31',
  },
  [catalog('product', otherProductId)],
);

const dependencies = {
  assetRefs: [assetRef(22)],
  blockVariantIds: [uuid(26)],
  hostKeys: ['a'.repeat(64)],
  linkedTargets: [
    { contentId: uuid(10), subjectKey: '', useKey: 'terms' },
    { contentId: uuid(11), subjectKey: `commerce.catalog.product|${otherProductId}`, useKey: 'product-description' },
  ],
};

/** The published text of one Variant use, as Content's published read answers it. */
const ownerPublished = {
  attribution,
  blocks: [
    ...generalBlocks,
    unit({
      blockId: 'shared',
      blockVariantRef: contentRef('content-variant', 26),
      content: {
        attribution,
        blocks: generalBlocks,
        revisionRef: contentRef('content-revision', 27),
        status: 'PUBLISHED',
        title: 'Shared',
        titleSubjects: [catalog('product', otherProductId)],
      },
      contentRef: contentRef('content', 26),
      type: 'blockReference',
    }),
    unit({
      blockId: 'gone',
      blockVariantRef: contentRef('content-variant', 28),
      content: { reason: 'WITHDRAWN', status: 'UNAVAILABLE' },
      contentRef: contentRef('content', 28),
      type: 'blockReference',
    }),
    unit({
      blockId: 'copy',
      headline: 'Light',
      sellingArgument: [linkTo(toProduct(otherProductId))],
      topicalText: [linkTo(toCategory)],
      type: 'marketing',
    }),
    unit({
      blockId: 'banner',
      headline: 'Winter',
      link: { target: toProduct(otherProductId), text: 'Shop' },
      text: [linkTo(toUrl)],
      type: 'banner',
    }),
    unit({ blockId: 'item', label: 'Pick', target: toUrl, text: [linkTo(toGoneContent)], type: 'collectionItem' }),
  ],
  catalogVerification: 'NOT_VERIFIED_BY_CONTENT',
  changePosition: 42,
  contentRef: contentRef('content', 4),
  dependencies,
  kind: 'PAGE',
  language: 'cs-CZ',
  legal: { context: 'Distance selling', purpose: 'Information duty' },
  matchedTarget: { kind: 'TENANT' },
  mediaPublicUse: 'ANSWERED',
  outcome: 'PUBLISHED',
  revisionRef: contentRef('content-revision', 8),
  scope: { kind: 'TENANT' },
  seo: {
    entries: [unit({ field: 'title', text: 'Choosing well' }, [catalog('product', otherProductId)])],
    publisher: unit({ about: 'A shop', contact: 'help@example.org', name: 'Shop' }, [
      catalog('product', otherProductId),
    ]),
  },
  subject: catalog('variant', variantId),
  title: 'Guide',
  titleSubjects: [],
  use: { subject: catalog('variant', variantId), useKey: 'variant-description' },
  variantRef: contentRef('content-variant', 9),
};

const placement = (blockId: string, asset: number, publicId: string) =>
  unit({
    alt: blockId,
    assetRef: assetRef(asset),
    blockId,
    caption: [words(blockId)],
    publicId,
    purpose: 'Illustration',
    summary: [words(blockId)],
    transcript: [words(blockId)],
    type: 'mediaPlacement' as const,
  });

/** The published text of a Tenant use that names no subject, attribution or SEO unit. */
const ownerPlain = {
  ...Struct.omit(ownerPublished, ['attribution', 'seo', 'subject']),
  use: { useKey: 'about-us' },
};

const strict = { onExcessProperty: 'error' } as const;

const query = { language: 'cs-CZ' } as const;

/** What the storefront has always been answered for `ownerPublished`: the owner's units, under the public names. */
const publicText = {
  attribution,
  blocks: ownerPublished.blocks,
  changePosition: 42,
  contentId: uuid(4),
  dependencies,
  kind: 'PAGE',
  language: 'cs-CZ',
  legal: ownerPublished.legal,
  mediaPublicUse: 'ANSWERED',
  revisionId: uuid(8),
  seo: ownerPublished.seo,
  subject: { variantId },
  title: 'Guide',
  useKey: 'variant-description',
  variantId: uuid(9),
};

const ownerSetEntries = [
  {
    contentId: uuid(4),
    dependencies,
    language: 'cs-CZ',
    outcome: 'PUBLISHED',
    publishedAt: '2027-01-01T10:15:30.000Z',
    revisionId: uuid(8),
    use: { subject: catalog('product', otherProductId), useKey: 'product-description' },
    variantId: uuid(9),
  },
  {
    contentId: uuid(4),
    language: 'cs-CZ',
    outcome: 'SELECTED_NOT_PUBLISHED',
    use: { useKey: 'about-us' },
    variantId: uuid(9),
  },
  { language: 'en', outcome: 'NO_SELECTION', use: { useKey: 'returns' } },
] as const;
const ownerSet = { changePosition: 42, entries: ownerSetEntries, traversalFinished: true };
const publicEntries = [
  {
    contentId: uuid(4),
    dependencies,
    language: 'cs-CZ',
    outcome: 'PUBLISHED',
    publishedAt: '2027-01-01T10:15:30.000Z',
    revisionId: uuid(8),
    subject: { productId: otherProductId },
    useKey: 'product-description',
    variantId: uuid(9),
  },
  { contentId: uuid(4), language: 'cs-CZ', outcome: 'SELECTED_NOT_PUBLISHED', useKey: 'about-us', variantId: uuid(9) },
  { language: 'en', outcome: 'NO_SELECTION', useKey: 'returns' },
];

const ownerChanges = {
  changes: [
    { changePosition: 43, contentId: uuid(4), kind: 'PUBLICATION_CHANGED', revisionId: uuid(8), variantId: uuid(9) },
    {
      changePosition: 44,
      contentId: uuid(4),
      kind: 'REFERENCE_BINDING_CHANGED',
      revisionId: uuid(8),
      variantId: uuid(9),
    },
    {
      changePosition: 45,
      contentId: uuid(4),
      kind: 'SELECTION_CHANGED',
      language: 'cs-CZ',
      previousVariantId: uuid(12),
      target: { kind: 'TENANT' },
      use: { subject: catalog('product', otherProductId), useKey: 'product-description' },
      variantId: uuid(9),
    },
    { changePosition: 46, hostKey: 'b'.repeat(64), kind: 'EXTERNAL_DOMAIN_CHANGED' },
  ],
  complete: true,
  nextPosition: 46,
};
const publicChanges = [
  { changePosition: 43, contentId: uuid(4), kind: 'PUBLICATION_CHANGED', revisionId: uuid(8), variantId: uuid(9) },
  {
    changePosition: 44,
    contentId: uuid(4),
    kind: 'REFERENCE_BINDING_CHANGED',
    revisionId: uuid(8),
    variantId: uuid(9),
  },
  {
    changePosition: 45,
    contentId: uuid(4),
    kind: 'SELECTION_CHANGED',
    language: 'cs-CZ',
    previousVariantId: uuid(12),
    subject: { productId: otherProductId },
    useKey: 'product-description',
    variantId: uuid(9),
  },
  { changePosition: 46, hostKey: 'b'.repeat(64), kind: 'EXTERNAL_DOMAIN_CHANGED' },
];

const toJson = Schema.decodeUnknownSync(Schema.Json);

const jsonSchemaOf = (fields: Schema.Struct.Fields) => Schema.toJsonSchemaDocument(Schema.Struct(fields));

const roundTrips = <Type>(schema: Schema.Codec<Type, unknown>, input: Schema.Json) =>
  Schema.encodeUnknownSync(schema)(Schema.decodeUnknownSync(schema, strict)(input));

const delegation = (audience: string) => ({
  apiBaseUrl: new URL(`https://owner.example.test/${audience}-api`),
  authorization: Redacted.make('Bearer assertion'),
  compositionRevision: 'revision-1',
});

const channel: StorefrontChannelRequestContext = {
  channel: 'B2C',
  correlationId: 'support-42',
  customer: { delegate: (audience) => Effect.succeed(delegation(audience)) },
  delegate: (audience) => Effect.succeed(delegation(audience)),
  refuse: (cause) => makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
  sellingLegalEntityId: company,
  startedAtMillis: 0,
  storefrontAppId: 'shop-cz',
  tenantId,
};

/** An owner is scripted by what the edge sent it. */
type Owners = Readonly<Record<string, (body: string) => Response>>;

const cursorKey = btoa(String.fromCodePoint(...new Uint8Array(32).fill(7)));
const config = ConfigProvider.fromUnknown({
  ONTOS_STOREFRONT_CURSOR_KEY: cursorKey,
  ONTOS_STOREFRONT_ROUTE_LIMITS: JSON.stringify(
    Object.fromEntries(
      Struct.keys(channelRoutes).map((routeKey) => [
        routeKey,
        { deadlineMillis: 8000, maxBodyBytes: 65_536, maxOwnerAttempts: channelRouteOwnerAttempts(routeKey) },
      ]),
    ),
  ),
});

const scriptedFetch =
  (owners: Owners): typeof globalThis.fetch =>
  async (input, init) => {
    const request = new Request(input, init);
    const owner = Object.entries(owners).find(([path]) => request.url.endsWith(path))?.[1];
    return owner === undefined ? new Response(null, { status: 599 }) : owner(await request.text());
  };

/** Runs a Content route against owners scripted by path, and answers what the storefront was answered. */
const answered = <Answer, Failure, Requirements>(
  route: (context: StorefrontChannelRequestContext) => Effect.Effect<Answer, Failure, Requirements>,
  owners: Owners,
  context: StorefrontChannelRequestContext = channel,
) =>
  Effect.gen(function* answeredRoute() {
    const state = {
      answered: yield* Ref.make<Pick<ChannelRequestRecord, 'outcomeCode' | 'status'>>({
        outcomeCode: 'SUCCESS',
        status: 200,
      }),
      owners: yield* Ref.make<OwnerTrail>({ called: [] }),
      replayed: yield* Ref.make(false),
    };
    return yield* route(context).pipe(
      Effect.provideContext(Context.make(ChannelRequestState, state)),
      Effect.provideContext(channelOutboundTransport),
      Effect.provideService(FetchHttpClient.Fetch, scriptedFetch(owners)),
      Effect.provideService(ConfigProvider.ConfigProvider, config),
    );
  });

const listing = '/assortment-api/reads/storefront-product-listing';
const disclosed = () =>
  Response.json({
    channel: 'B2C',
    disclosableProductIds: [otherProductId],
    marketId: tenantId,
    outcome: 'EVALUATED',
  });

it.layer(
  Layer.mergeAll(FetchHttpClient.layer, Aead.layerWebCrypto, Mac.layerWebCrypto).pipe(
    Layer.provideMerge(SecureRandom.layerWebCrypto),
  ),
)('Content owner compatibility', (suite) => {
  it('has samples that Content owner schemas accept and encode back unchanged', () => {
    expect(roundTrips(PublishedContentResponseSchema, toJson(ownerPublished))).toStrictEqual(ownerPublished);
    expect(roundTrips(PublishedContentSetResponseSchema, toJson(ownerSet))).toStrictEqual(ownerSet);
    expect(roundTrips(ContentChangesResponseSchema, toJson(ownerChanges))).toStrictEqual(ownerChanges);
  });

  it("describes every shared Content field exactly as Content's owner schema does", () => {
    const shared = [
      'attribution',
      'blocks',
      'changePosition',
      'dependencies',
      'kind',
      'language',
      'legal',
      'mediaPublicUse',
      'seo',
      'title',
    ] as const;
    expect(jsonSchemaOf(Struct.pick(StorefrontContentSchema.fields, shared))).toStrictEqual(
      jsonSchemaOf(Struct.pick(PublishedContentSchema.fields, shared)),
    );
  });

  it('accepts every kind the owner can publish', () => {
    for (const kind of PublishedContentSchema.fields.kind.literals) {
      expect(Schema.is(StorefrontContentSchema.fields.kind)(kind), kind).toBe(true);
    }
  });

  suite.effect("answers a published text with the owner's units unchanged", () =>
    Effect.gen(function* publishedText() {
      const text = yield* answered(
        (context) =>
          answerVariantRead(
            {
              params: { productId: routeProductId, useKey: 'variant-description', variantId },
              query: { language: 'cs-CZ' },
            },
            context,
          ),
        {
          '/assortment-api/reads/storefront-product-visibility': () =>
            Response.json({ channel: 'B2C', marketId: tenantId, outcome: 'DISCLOSABLE' }),
          '/catalog-api/reads/customer-product-detail': () =>
            Response.json({
              locale: 'cs-CZ',
              name: 'Židle',
              productId: routeProductId,
              translationStatus: 'PRESENT',
              variants: [{ variantId }],
            }),
          '/content-api/reads/published-content': () => Response.json(ownerPublished),
          [listing]: disclosed,
        },
      );
      expect(yield* Schema.encodeUnknownEffect(StorefrontContentSchema)(text)).toStrictEqual(publicText);
    }),
  );

  suite.effect(
    'asks for media as the application the Registry confirmed and relays that Core Media gave no answer',
    () =>
      Effect.gen(function* registeredApplication() {
        const asked: string[] = [];
        const text = yield* answered(
          (context) => answerRead({ params: { useKey: 'about-us' }, query }, context),
          {
            '/content-api/reads/published-content': (body) => {
              asked.push(body);
              return Response.json({ ...ownerPlain, blocks: [], mediaPublicUse: 'UNAVAILABLE' });
            },
            [listing]: disclosed,
          },
          { ...channel, storefrontApplicationId: uuid(50) },
        );
        expect(asked.map((body) => toJson(JSON.parse(body)))).toMatchObject([
          { mediaPublicUse: { storefrontApplicationId: uuid(50) } },
        ]);
        expect(text.mediaPublicUse).toBe('UNAVAILABLE');
      }),
  );

  suite.effect('leaves no public id of a placement bound to a withheld data block in the answer', () =>
    Effect.gen(function* withheldMedia() {
      const text = yield* answered((context) => answerRead({ params: { useKey: 'about-us' }, query }, context), {
        '/content-api/reads/published-content': () =>
          Response.json({
            ...ownerPlain,
            blocks: [
              unit({ blockId: 'gated', level: 2, text: 'Data', type: 'heading' }, [catalog('product', otherProductId)]),
              { ...placement('of-gated', 40, uuid(41)), dataBlockId: 'gated' },
              placement('free', 42, uuid(43)),
            ],
            dependencies: { ...dependencies, linkedTargets: [] },
            titleSubjects: [],
          }),
        [listing]: () =>
          Response.json({ channel: 'B2C', disclosableProductIds: [], marketId: tenantId, outcome: 'EVALUATED' }),
      });
      const encoded = JSON.stringify(yield* Schema.encodeUnknownEffect(StorefrontContentSchema)(text));
      expect(text.blocks.map(({ blockId }) => blockId)).toStrictEqual(['free']);
      expect(encoded).toContain(uuid(43));
      expect(encoded).not.toContain(uuid(41));
    }),
  );

  suite.effect("answers a page of uses with the owner's entries under the public names", () =>
    Effect.gen(function* page() {
      const entries = yield* answered((context) => answerList({ query: {} }, context), {
        '/content-api/reads/published-content-set': () =>
          Response.json({
            ...ownerSet,
            nextCursor: {
              changePosition: 42,
              language: 'cs-CZ',
              predicateRef: 'all',
              subjectKey: '',
              useKey: 'about-us',
            },
          }),
        [listing]: disclosed,
      });
      const encoded = yield* Schema.encodeUnknownEffect(StorefrontContentPageSchema)(entries);
      expect(encoded).toStrictEqual({
        changePosition: 42,
        complete: false,
        entries: publicEntries,
        nextCursor: expect.stringMatching(/^[\w-]+$/u),
      });
    }),
  );

  suite.effect('keeps a shown entry subject when linked targets name more Products than the budget holds', () =>
    Effect.gen(function* beyondBudget() {
      const manyTargets = Array.from({ length: 100 }, (_, index) => ({
        contentId: uuid(11),
        subjectKey: `commerce.catalog.product|${uuid(1000 + index)}`,
        useKey: 'product-description',
      }));
      const [published] = ownerSetEntries;
      const invalidRequests: Schema.SchemaError[] = [];
      const asked = Schema.decodeUnknownResult(Schema.fromJsonString(StorefrontProductListingRequestSchema));
      const page = yield* answered((context) => answerList({ query: {} }, context), {
        '/content-api/reads/published-content-set': () =>
          Response.json({
            ...ownerSet,
            entries: [
              {
                ...published,
                dependencies: { ...dependencies, linkedTargets: manyTargets },
                use: { useKey: 'about-us' },
              },
              published,
            ],
          }),
        [listing]: (body) => {
          const request = asked(body);
          if (Result.isFailure(request)) {
            invalidRequests.push(request.failure);
            return new Response(null, { status: 400 });
          }
          return Response.json({
            channel: 'B2C',
            disclosableProductIds: request.success.productIds,
            marketId: tenantId,
            outcome: 'EVALUATED',
          });
        },
      });
      expect(invalidRequests).toEqual([]);
      expect(page.entries.map(({ useKey }) => useKey)).toStrictEqual(['about-us', 'product-description']);
    }),
  );

  suite.effect("answers the change feed with the owner's changes under the public names", () =>
    Effect.gen(function* feed() {
      const changes = yield* answered((context) => answerChanges({ query: { after: 41 } }, context), {
        '/content-api/reads/content-changes': () => Response.json(ownerChanges),
        [listing]: disclosed,
      });
      expect(yield* Schema.encodeUnknownEffect(StorefrontContentChangesPageSchema)(changes)).toStrictEqual({
        changes: publicChanges,
        complete: true,
        nextPosition: 46,
      });
    }),
  );
});
