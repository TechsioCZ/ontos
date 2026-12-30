import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import {
  ClearRetailPaymentTermPreferenceViewRequestSchema,
  SetRetailPaymentTermPreferenceViewRequestSchema,
} from '@app/commerce-customer-context-contracts/retail-payment-term-preference';
import {
  CreateCounterpartyAccessInvitationViewRequestSchema,
  ResendCounterpartyAccessInvitationViewRequestSchema,
  RevokeCounterpartyAccessInvitationViewRequestSchema,
} from '@app/commerce-customer-context-contracts/counterparty-access-invitations';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontChangeChannelContext,
  StorefrontChannelRequestContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontCounterpartyInvitationCreateRequest } from '@app/commerce-storefront-api-contracts/counterparty-invitation';
import { StorefrontContentSchema } from '@app/commerce-storefront-api-contracts/product-content';
import { PublishedContentSetCursorSchema } from '@app/content-contracts/published-content-set';
import { namedCatalog, PublishedContentSchema } from '@app/content-contracts/published-projection';
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Struct,
} from 'effect';
import { TestClock } from 'effect/testing';
import { Aead, Mac, SecureRandom } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { answerChanged, answerRemoved } from '../../api/ingress/change-semantics.ts';
import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import { ChannelRequestState } from '../../api/ingress/channel-request-state.ts';
import { channelRouteOwnerAttempts, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { ownerFactsOf } from '../../api/ingress/channel-telemetry.ts';
import type { ChannelRequestRecord, OwnerTrail } from '../../api/ingress/channel-telemetry.ts';
import { ContentCursorRefused, openContentCursor, sealContentCursor } from '../../api/ingress/content-cursor.ts';
import type { ContentCursorBinding } from '../../api/ingress/content-cursor.ts';
import { contentOutcomeRefusals, mapContentReadFailure } from '../../api/ingress/content-outcome-mapping.ts';
import { projectContent } from '../../api/ingress/content-withholding.ts';
import type { ShownCatalog } from '../../api/ingress/content-withholding.ts';
import { answerChanges, answerList, answerRead, answerVariantRead } from '../../api/application/read-content.ts';
import {
  answerCreate,
  answerDeliver,
  answerRevoke,
  createInvitationPayload,
  invitationChangePayload,
} from '../../api/ingress/counterparty-invitation-ingress.ts';
import { answerRead as answerInvitationRead } from '../../api/ingress/counterparty-invitation-detail-ingress.ts';
import {
  answerClear,
  answerSet,
  clearPreferencePayload,
  setPreferencePayload,
} from '../../api/ingress/retail-payment-term-preference-ingress.ts';
import { client, decodeJson, json, makeWire, unroutedStorefront } from './storefront-wire-edge.ts';

/*
 * The Content routes answer only what the storefront's public visibility shows, and the two change routes forward one
 * owner Action against the revision in `If-Match`. Each is run against scripted owners: what reached them and what the
 * storefront was answered.
 */

const { tenantId } = client;
const company = '22222222-2222-4222-8222-222222222222';
const shownProduct = '33333333-3333-4333-8333-333333333333';
const hiddenProduct = '44444444-4444-4444-8444-444444444444';
const variantId = '55555555-5555-4555-8555-555555555555';
const contentId = '66666666-6666-4666-8666-666666666666';
const counterpartyId = '77777777-7777-4777-8777-777777777777';
const invitationId = '88888888-8888-4888-8888-888888888888';
const profileId = '99999999-9999-4999-8999-999999999999';

const catalog = (resourceType: 'product' | 'variant', resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});
const contentRef = (resourceType: string) => ({
  moduleId: 'commerce.content',
  resourceId: contentId,
  resourceType: `commerce.content.${resourceType}`,
  tenantId,
});
const paragraph = (blockId: string, subjects: readonly object[] = []) => ({
  blockId,
  spans: [{ text: `Text ${blockId}`, type: 'text' }],
  subjects,
  type: 'paragraph',
});

/** One published text: a free block, a block about each Product, a table with a row and a column of each. */
interface TextOverrides {
  readonly subject?: object;
  readonly titleSubjects?: readonly object[];
  readonly use?: object;
}

const publishedOf = (overrides: TextOverrides = {}) => ({
  blocks: [
    paragraph('free'),
    paragraph('about-shown', [catalog('product', shownProduct)]),
    paragraph('about-hidden', [catalog('product', hiddenProduct)]),
    {
      blockId: 'compare',
      columns: [
        { header: 'Shown', key: 'shown', subject: catalog('product', shownProduct), subjects: [] },
        { header: 'Hidden', key: 'hidden', subject: catalog('product', hiddenProduct), subjects: [] },
      ],
      rows: [
        {
          cells: { hidden: [{ text: 'b', type: 'text' }], shown: [{ text: 'a', type: 'text' }] },
          label: 'Weight',
          rowId: 'weight',
          subjects: [],
        },
        {
          cells: { shown: [{ text: 'c', type: 'text' }] },
          label: 'Hidden row',
          rowId: 'hidden-row',
          subject: catalog('product', hiddenProduct),
          subjects: [],
        },
      ],
      subjects: [],
      type: 'comparisonTable',
    },
    {
      alt: 'Graf',
      assetRef: { moduleId: 'core.media', resourceId: contentId, resourceType: 'core.media.asset', tenantId },
      blockId: 'chart',
      dataBlockId: 'about-hidden',
      subjects: [],
      type: 'mediaPlacement',
    },
  ],
  catalogVerification: 'NOT_VERIFIED_BY_CONTENT',
  changePosition: 42,
  contentRef: contentRef('content'),
  dependencies: {
    assetRefs: [],
    blockVariantIds: [],
    hostKeys: [],
    linkedTargets: [
      { contentId, subjectKey: `commerce.catalog.product|${hiddenProduct}`, useKey: 'product-description' },
      { contentId, subjectKey: '', useKey: 'about-us' },
    ],
  },
  kind: 'PAGE',
  language: 'cs-CZ',
  matchedTarget: { kind: 'TENANT' },
  outcome: 'PUBLISHED',
  revisionRef: contentRef('content-revision'),
  scope: { kind: 'TENANT' },
  title: 'O nás',
  titleSubjects: [],
  use: { useKey: 'about-us' },
  variantRef: contentRef('content-variant'),
  ...overrides,
});

const decodePublished = (text: ReturnType<typeof publishedOf>) =>
  Schema.decodeUnknownEffect(PublishedContentSchema)(text);

const onlyShown: ShownCatalog = { product: (id) => id === shownProduct, variant: () => false };

describe('Content withholding', () => {
  it.effect('names every Catalog Product and Variant inside a text, also by a stored subject key', () =>
    Effect.gen(function* named() {
      const content = yield* decodePublished(publishedOf());
      const { productIds, variantIds } = namedCatalog(content);
      expect([...productIds].toSorted()).toStrictEqual([shownProduct, hiddenProduct].toSorted());
      expect([...variantIds]).toStrictEqual([]);
    }),
  );

  it.effect('withholds each unit about a hidden Product whole, and says nothing of it', () =>
    Effect.gen(function* withheld() {
      const content = yield* decodePublished(publishedOf());
      const projected = Option.getOrThrow(projectContent(content, onlyShown));
      expect(projected.blocks.map(({ blockId }) => blockId)).toStrictEqual(['free', 'about-shown', 'compare']);
      expect(projected.blocks.at(2)).toMatchObject({
        columns: [{ key: 'shown' }],
        rows: [{ cells: { shown: [{ text: 'a', type: 'text' }] }, rowId: 'weight' }],
      });
      expect(JSON.stringify(projected)).not.toContain(hiddenProduct);
      expect(projected.dependencies.linkedTargets.map(({ useKey }) => useKey)).toStrictEqual(['about-us']);
      expect(Schema.is(StorefrontContentSchema)(projected)).toBe(true);
      expect(projected).toMatchObject({ contentId, revisionId: contentId, useKey: 'about-us', variantId: contentId });
      expect(Object.keys(projected)).not.toContain('scope');
      expect(Object.keys(projected)).not.toContain('contentRef');
    }),
  );

  it.effect('answers no text whose title unit names a hidden Product, and a Variant only of the route Product', () =>
    Effect.gen(function* titleUnit() {
      const aboutHidden = yield* decodePublished(publishedOf({ titleSubjects: [catalog('product', hiddenProduct)] }));
      expect(Option.isNone(projectContent(aboutHidden, onlyShown))).toBe(true);
      const variantText = yield* decodePublished(publishedOf({ subject: catalog('variant', variantId) }));
      expect(Option.isNone(projectContent(variantText, onlyShown))).toBe(true);
      const ofProduct: ShownCatalog = { ...onlyShown, variant: (id) => id === variantId };
      expect(Option.getOrThrow(projectContent(variantText, ofProduct)).subject).toStrictEqual({ variantId });
    }),
  );
});

const statusOf = (status: number) => ({ status });

describe('Content outcomes', () => {
  it('maps every owner refusal to one public answer, and nothing unknown to an empty selection', () => {
    expect(mapContentReadFailure('published')(statusOf(403))).toStrictEqual({ code: 'STOREFRONT_NOT_PERMITTED' });
    expect(mapContentReadFailure('published')(statusOf(422))).toStrictEqual({ code: 'CONTENT_NOT_FOUND' });
    expect(mapContentReadFailure('published')(statusOf(503))).toStrictEqual({ code: 'CONTENT_UNAVAILABLE' });
    expect(mapContentReadFailure('published')({ retryAfterSeconds: 4.2, status: 503 })).toStrictEqual({
      code: 'CONTENT_UNAVAILABLE',
      retryAfterSeconds: 5,
    });
    expect(mapContentReadFailure('changes')(statusOf(409))).toStrictEqual({ code: 'CONTENT_CHANGES_RESTART_REQUIRED' });
    expect(mapContentReadFailure('set')(statusOf(422))).toStrictEqual({ code: 'REQUEST_INVALID' });
    expect(mapContentReadFailure('set')(new Error('transport'))).toStrictEqual({ code: 'CONTENT_UNAVAILABLE' });
    expect(contentOutcomeRefusals.LANGUAGE_MISSING).toStrictEqual({ code: 'CONTENT_LANGUAGE_MISSING' });
    expect(contentOutcomeRefusals.SELECTED_WITHDRAWN).toStrictEqual({ code: 'CONTENT_NOT_FOUND' });
    expect(contentOutcomeRefusals.NO_SELECTION).toStrictEqual({ code: 'CONTENT_NOT_FOUND' });
  });
});

const cursorServices = Aead.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
it.layer(cursorServices)('Content discovery cursor', (suite) => {
  const binding: ContentCursorBinding = {
    channel: 'B2C',
    language: 'cs-CZ',
    marketSelector: null,
    scope: 'TENANT',
    sellingLegalEntityId: company,
    storefrontAppId: 'shop-cz',
    tenantId,
    useKey: null,
  };
  const position = Schema.decodeUnknownSync(PublishedContentSetCursorSchema)({
    changePosition: 42,
    language: 'cs-CZ',
    predicateRef: 'all',
    subjectKey: `commerce.catalog.product|${hiddenProduct}`,
    useKey: 'product-description',
  });

  suite.effect('leaves the edge sealed and opens only for the storefront and filters it was answered for', () =>
    Effect.gen(function* cursor() {
      const key = yield* Aead.key(Aead.aes256Gcm, new Uint8Array(32).fill(7));
      const sealed = yield* sealContentCursor(key, binding, { position, undecidedUseLeftOut: false });
      expect(sealed).not.toContain(hiddenProduct);
      expect(yield* openContentCursor(key, binding, sealed)).toStrictEqual({ position, undecidedUseLeftOut: false });
      const foreign = yield* openContentCursor(key, { ...binding, storefrontAppId: 'shop-sk' }, sealed).pipe(
        Effect.flip,
      );
      expect(foreign).toBeInstanceOf(ContentCursorRefused);
      const edited = yield* openContentCursor(key, binding, `${sealed.slice(0, -2)}AA`).pipe(Effect.flip);
      expect(edited).toBeInstanceOf(ContentCursorRefused);
    }),
  );
});

interface OwnerCall {
  readonly body: unknown;
  readonly url: string;
}

const decodeSentBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const delegation = (audience: string) => ({
  apiBaseUrl: new URL(`https://owner.example.test/${audience}-api`),
  authorization: Redacted.make('Bearer assertion'),
  compositionRevision: 'revision-1',
});

const changeOf = (expectedRevision?: number): StorefrontChangeChannelContext['change'] => {
  const sent = { forwarding: Effect.void, idempotencyKey: 'storefront intent #1' };
  return expectedRevision === undefined ? sent : { ...sent, expectedRevision };
};

const channelOf = (expectedRevision?: number): StorefrontChangeChannelContext => ({
  change: changeOf(expectedRevision),
  channel: 'B2C',
  correlationId: 'support-42',
  customer: { delegate: (audience) => Effect.succeed(delegation(audience)) },
  delegate: (audience) => Effect.succeed(delegation(audience)),
  refuse: (cause) => makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
  sellingLegalEntityId: company,
  startedAtMillis: 0,
  storefrontAppId: 'shop-cz',
  tenantId,
});

/** An owner that takes the question and never answers it, until the edge stops waiting. */
const HANGS = Symbol('owner never answers');

/** Owners scripted by path. */
type Owners = Readonly<Record<string, (sent: string) => Response | typeof HANGS>>;

const routeDeadlineMillis = 8000;
/** The deployment document of the route limits, as the edge reads it per request. */
const routeLimits = ConfigProvider.fromUnknown({
  /** 32 bytes of 7, base64: the key the discovery cursor is sealed with. */
  ONTOS_STOREFRONT_CURSOR_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
  ONTOS_STOREFRONT_ROUTE_LIMITS: JSON.stringify(
    Object.fromEntries(
      Struct.keys(channelRoutes).map((routeKey) => [
        routeKey,
        {
          deadlineMillis: routeDeadlineMillis,
          maxBodyBytes: 65_536,
          maxOwnerAttempts: channelRouteOwnerAttempts(routeKey),
        },
      ]),
    ),
  ),
});

const routeServices = Layer.merge(
  FetchHttpClient.layer,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
);

/** Runs one route against owners scripted by path and records every question that reached them. */
const run = <Answer, Failure, Requirements>(
  route: (channel: StorefrontChangeChannelContext) => Effect.Effect<Answer, Failure, Requirements>,
  owners: Owners,
  expectedRevision?: number,
  called: readonly string[] = [],
  hung: Deferred.Deferred<boolean> = Deferred.makeUnsafe<boolean>(),
) =>
  Effect.gen(function* runRoute() {
    const calls: OwnerCall[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const outbound = new Request(input, init);
      const text = await outbound.text();
      const body = text === '' ? undefined : decodeSentBody(text);
      calls.push({ body, url: outbound.url });
      const owner = Object.entries(owners).find(([path]) => outbound.url.endsWith(path))?.[1];
      if (owner === undefined) {
        return new Response(null, { status: 599 });
      }
      const answer = owner(text);
      if (answer !== HANGS) {
        return answer;
      }
      Deferred.doneUnsafe(hung, Exit.succeed(true));
      // the status arrives and the body never does: the edge waits until it stops waiting
      return new Response(new ReadableStream(), { status: 200 });
    };
    const replayed = yield* Ref.make(false);
    const trail = yield* Ref.make<OwnerTrail>({ called });
    const state = {
      answered: yield* Ref.make<Pick<ChannelRequestRecord, 'outcomeCode' | 'status'>>({
        outcomeCode: 'SUCCESS',
        status: 200,
      }),
      owners: trail,
      replayed,
    };
    const result = yield* route(channelOf(expectedRevision)).pipe(
      Effect.match({
        onFailure: (problem) => ({ problem }),
        onSuccess: (answer) => ({ answer }),
      }),
      Effect.provideContext(Context.make(ChannelRequestState, state)),
      Effect.provideContext(channelOutboundTransport),
      Effect.provideContext(yield* Layer.build(routeServices)),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(ConfigProvider.ConfigProvider, routeLimits),
    );
    return { calls, replayed: yield* Ref.get(replayed), result, trail: yield* Ref.get(trail) };
  });

const ownerProblem = (tag: string, status: number, code?: string) => () => {
  const problem = { _tag: tag, detail: 'refused', status, title: 'refused', type: 'https://ontos.dev/problems/owner' };
  return Response.json(code === undefined ? problem : { ...problem, code }, {
    headers: { 'content-type': 'application/problem+json' },
    status,
  });
};

const publishedRead = '/content-api/reads/published-content';
const productListing = '/assortment-api/reads/storefront-product-listing';
const read = (channel: StorefrontChannelRequestContext) =>
  answerRead({ params: { useKey: 'about-us' }, query: { language: 'cs-CZ' } }, channel);

const variantRead = (routeVariantId: string) => (channel: StorefrontChannelRequestContext) =>
  answerVariantRead(
    {
      params: { productId: shownProduct, useKey: 'variant-description', variantId: routeVariantId },
      query: { language: 'cs-CZ' },
    },
    channel,
  );

const link = (id: string, text: string) => ({
  link: {
    target: { productRef: catalog('product', id), type: 'product', verification: 'NOT_VERIFIED_BY_CONTENT' },
    text,
  },
  type: 'link',
});

describe('Content routes', () => {
  it.live('routes a full-length use key and lets the schema reject the next character', () =>
    Effect.gen(function* useKeyBoundary() {
      const useKey = 'a'.repeat(120);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) => {
        // The Content read completes verified URLs from the Registry's hosts; this storefront has no public address.
        if (pathname.endsWith('/reads/storefront-application-hosts')) {
          return unroutedStorefront();
        }
        if (pathname === publishedRead) {
          return Response.json(publishedOf({ use: { useKey } }));
        }
        return pathname === productListing
          ? json(200, {
              channel: 'B2C',
              disclosableProductIds: [shownProduct],
              marketId: tenantId,
              outcome: 'EVALUATED',
            })
          : undefined;
      });
      const get = (key: string) =>
        wire.send({
          channel: 'B2C',
          headers: { 'ontos-customer-session': null },
          method: 'GET',
          path: `/contents/${key}?language=cs-CZ`,
        });
      const accepted = yield* get(useKey);
      expect(accepted.status).toBe(200);
      expect(decodeJson(accepted.text)).toMatchObject({ useKey });
      const refused = yield* get(`${useKey}a`);
      expect(refused.status).toBe(400);
      expect(decodeJson(refused.text)).toMatchObject({ code: 'REQUEST_INVALID' });
      expect(wire.calls.filter(({ pathname }) => pathname === publishedRead).map(({ body }) => body)).toEqual([
        { context: {}, language: 'cs-CZ', use: { useKey } },
      ]);
    }),
  );

  it.effect('reads article product links without Assortment and keeps hidden link text', () =>
    Effect.gen(function* article() {
      const visible = link(shownProduct, 'Shop');
      const { calls, result } = yield* run(
        (channel) =>
          read({
            ...channel,
            delegate: (owner, scope) =>
              owner === 'assortment'
                ? channel.refuse({ code: 'STOREFRONT_NOT_PERMITTED' })
                : channel.delegate(owner, scope),
            storefrontAppId: 'akros-storefront',
          }),
        {
          '/merchandise-api/reads/records': () =>
            Response.json({
              orders: [],
              products: [
                {
                  active: true,
                  category: 'Tools',
                  createdAt: '2026-01-01T00:00:00Z',
                  currentPriceMinor: 100,
                  id: shownProduct,
                  lowStock: false,
                  lowStockThreshold: 0,
                  name: 'Bolt',
                  priceHistory: [],
                  sku: 'B',
                  stockOnHand: 1,
                  stockValueMinor: 100,
                  unit: 'ks',
                  updatedAt: '2026-01-01T00:00:00Z',
                },
              ],
              revision: 1,
            }),
          [publishedRead]: () =>
            Response.json({
              ...publishedOf(),
              blocks: [{ ...paragraph('links'), spans: [visible, link(hiddenProduct, 'Hidden')] }],
              kind: 'ARTICLE',
            }),
        },
      );
      expect(result).toMatchObject({ answer: { blocks: [{ spans: [visible, { text: 'Hidden', type: 'text' }] }] } });
      expect(calls[1]?.body).toMatchObject({
        view: {
          storefront: true,
          storefrontCatalog: {
            productIds: expect.arrayContaining([shownProduct, hiddenProduct]),
            storefrontAppId: 'akros-storefront',
          },
        },
      });
    }),
  );

  it.effect('reads the Tenant context only and withholds what Assortment does not disclose', () =>
    Effect.gen(function* readText() {
      const { calls, result } = yield* run(read, {
        [productListing]: () =>
          Response.json({
            channel: 'B2C',
            disclosableProductIds: [shownProduct],
            marketId: tenantId,
            outcome: 'EVALUATED',
          }),
        [publishedRead]: () => Response.json(publishedOf()),
      });
      expect(calls.map(({ url }) => new URL(url).pathname)).toStrictEqual([publishedRead, productListing]);
      expect(calls[0]?.body).toStrictEqual({
        context: {},
        language: 'cs-CZ',
        use: { useKey: 'about-us' },
      });
      expect(calls[1]?.body).toStrictEqual({ productIds: expect.arrayContaining([shownProduct, hiddenProduct]) });
      expect('answer' in result && JSON.stringify(result.answer)).not.toContain(hiddenProduct);
    }),
  );

  it.effect('asks for public media ids only as the application the Registry confirmed, never unscoped', () =>
    Effect.gen(function* asksAsApplication() {
      const storefrontApplicationId = '6f1c2b1e-5d0a-4f43-9a52-2a3f2c8d9b10';
      const owners = {
        [productListing]: () =>
          Response.json({
            channel: 'B2C',
            disclosableProductIds: [shownProduct],
            marketId: tenantId,
            outcome: 'EVALUATED',
          }),
        [publishedRead]: () => Response.json(publishedOf()),
      };
      const confirmed = yield* run((channel) => read({ ...channel, storefrontApplicationId }), owners);
      expect(confirmed.calls[0]?.body).toMatchObject({ mediaPublicUse: { storefrontApplicationId } });
      const unconfirmed = yield* run(read, owners);
      expect(unconfirmed.calls[0]?.body).not.toHaveProperty('mediaPublicUse');
    }),
  );

  it.effect('answers a missing language and an outage as their own problems, never another text', () =>
    Effect.gen(function* refusals() {
      const missing = yield* run(read, {
        [publishedRead]: () => Response.json({ changePosition: 4, outcome: 'LANGUAGE_MISSING' }),
      });
      expect(missing.result).toMatchObject({ problem: { code: 'CONTENT_LANGUAGE_MISSING', status: 404 } });
      const withdrawn = yield* run(read, {
        [publishedRead]: () =>
          Response.json({
            changePosition: 4,
            contentRef: contentRef('content'),
            outcome: 'SELECTED_WITHDRAWN',
            variantRef: contentRef('content-variant'),
          }),
      });
      expect(withdrawn.result).toMatchObject({ problem: { code: 'CONTENT_NOT_FOUND', status: 404 } });
      const outage = yield* run(read, { [publishedRead]: ownerProblem('PublishedContentUnavailableProblem', 503) });
      expect(outage.result).toMatchObject({ problem: { code: 'CONTENT_UNAVAILABLE', status: 503 } });
    }),
  );

  it.effect('reads a Variant use only for a Variant Catalog names for the shown Product', () =>
    Effect.gen(function* variant() {
      const owners = {
        '/assortment-api/reads/storefront-product-visibility': () =>
          Response.json({ channel: 'B2C', marketId: tenantId, outcome: 'DISCLOSABLE' }),
        '/catalog-api/reads/customer-product-detail': () =>
          Response.json({
            locale: 'cs-CZ',
            name: 'Židle',
            productId: shownProduct,
            translationStatus: 'PRESENT',
            variants: [{ variantId }],
          }),
        [productListing]: () =>
          Response.json({ channel: 'B2C', disclosableProductIds: [], marketId: tenantId, outcome: 'EVALUATED' }),
        [publishedRead]: () =>
          Response.json(
            publishedOf({
              subject: catalog('variant', variantId),
              use: { subject: catalog('variant', variantId), useKey: 'variant-description' },
            }),
          ),
      };
      const unknown = yield* run(variantRead(contentId), owners);
      expect(unknown.calls.some(({ url }) => url.includes('/content-api/'))).toBe(false);
      expect(unknown.result).toMatchObject({ problem: { code: 'PRODUCT_NOT_FOUND_OR_VISIBLE', status: 404 } });
      const named = yield* run(variantRead(variantId), owners);
      expect(named.calls.find(({ url }) => url.endsWith(publishedRead))?.body).toMatchObject({
        context: {},
        use: { subject: catalog('variant', variantId), useKey: 'variant-description' },
      });
      expect(named.result).toMatchObject({ answer: { subject: { variantId } } });
      expect(JSON.stringify(named.result)).not.toContain(hiddenProduct);
    }),
  );

  it.effect('tells a storefront ahead of every change to start again', () =>
    Effect.gen(function* restart() {
      const { result } = yield* run((channel) => answerChanges({ query: { after: 9000 } }, channel), {
        '/content-api/reads/content-changes': ownerProblem('ContentChangesPolicyConflictProblem', 409),
      });
      expect(result).toMatchObject({ problem: { code: 'CONTENT_CHANGES_RESTART_REQUIRED', status: 409 } });
    }),
  );
});

const contentSetRead = '/content-api/reads/published-content-set';
const contentChangesRead = '/content-api/reads/content-changes';
const completeness = {
  observedAt: '2026-12-11T10:00:00.000Z',
  ownerRevision: 'rev-1',
  scope: { kind: 'EXACT_PREDICATE', predicateRef: 'all' },
};
const afterPage = { changePosition: 7, language: 'cs-CZ', predicateRef: 'all', subjectKey: '', useKey: 'a' };
type CatalogSubject = ReturnType<typeof catalog>;
const unselected = (subject: CatalogSubject, useKey: string) => ({
  language: 'cs-CZ',
  outcome: 'NO_SELECTION',
  use: { subject, useKey },
});
const disclosing =
  (...productIds: readonly string[]) =>
  () =>
    Response.json({ channel: 'B2C', disclosableProductIds: productIds, marketId: tenantId, outcome: 'EVALUATED' });
const listed = (entries: readonly ReturnType<typeof unselected>[], next?: typeof afterPage) => () =>
  Response.json({
    changePosition: 7,
    entries,
    traversalFinished: next === undefined,
    ...(next === undefined ? { completeness } : { nextCursor: next }),
  });
const selection = (subject: CatalogSubject, changePosition: number) => ({
  changePosition,
  kind: 'SELECTION_CHANGED',
  language: 'cs-CZ',
  target: { kind: 'TENANT' },
  use: { subject, useKey: 'variant-description' },
});

const listPage =
  (query: { readonly cursor?: string } = {}) =>
  (channel: StorefrontChannelRequestContext) =>
    answerList({ query }, channel);

it.layer(cursorServices)((suite) => {
  suite.effect('bounds list and feed visibility to one batch per 50 distinct products and refuses over-delivery', () =>
    Effect.gen(function* boundedVisibility() {
      for (const size of [1, 100]) {
        const ids = Array.from({ length: size }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`);
        const subjects = ids.map((id) => catalog('product', id));
        const visibility = (text: string) => {
          const { productIds } = Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontProductListingRequestSchema))(
            text,
          );
          return disclosing(...productIds)();
        };
        const scripted = {
          [contentChangesRead]: () =>
            Response.json({
              changes: subjects.map((subject, i) => selection(subject, i + 2)),
              complete: true,
              nextPosition: size + 1,
            }),
          [contentSetRead]: listed(subjects.map((subject) => unselected(subject, 'product-description'))),
          [productListing]: visibility,
        };
        for (const limit of size === 1 ? [1] : [100, 99]) {
          const list = yield* run((channel) => answerList({ query: { limit } }, channel), scripted);
          const feed = yield* run((channel) => answerChanges({ query: { after: 1, limit } }, channel), scripted);
          for (const { calls, result } of [list, feed]) {
            if (size > limit) {
              expect(result).toMatchObject({ problem: { code: 'CONTENT_UNAVAILABLE' } });
              expect(calls).toHaveLength(1);
            } else {
              expect(calls.filter(({ url }) => url.endsWith(productListing)).map(({ body }) => body)).toStrictEqual(
                size === 1 ? [{ productIds: ids }] : [{ productIds: ids.slice(0, 50) }, { productIds: ids.slice(50) }],
              );
              expect(result).toMatchObject({ answer: { complete: true } });
            }
          }
          if (size <= limit) {
            expect('answer' in list.result && list.result.answer.entries.length).toBe(size);
            expect('answer' in feed.result && feed.result.answer.changes.length).toBe(size);
          }
        }
      }
    }),
  );
});
/*
 * No owner states the Product of a Variant, so the edge cannot decide whether a Variant use is one the storefront shows
 * (`contents.variant-read` can: the Product is in its path). A list that leaves such a use out must not say the
 * traversal is complete, or a consumer would drop the Variant text it holds by that read. The feed cannot state a
 * Variant selection change either, and has no traversal to flag: that gap is told by the list never completing.
 */
it.layer(cursorServices)('Content discovery of Variant uses', (suite) => {
  suite.effect('leaves a Variant use out and then does not answer complete', () =>
    Effect.gen(function* variantInList() {
      const { result } = yield* run(listPage(), {
        [contentSetRead]: listed([
          unselected(catalog('product', shownProduct), 'product-description'),
          unselected(catalog('variant', variantId), 'variant-description'),
        ]),
        [productListing]: disclosing(shownProduct),
      });
      expect(result).toMatchObject({ answer: { complete: false } });
      const { entries } = 'answer' in result ? result.answer : { entries: [] };
      expect(entries.map(({ useKey }) => useKey)).toStrictEqual(['product-description']);
    }),
  );

  suite.effect('still answers complete for a set whose only withheld uses are about hidden Products', () =>
    Effect.gen(function* hiddenOnly() {
      const { result } = yield* run(listPage(), {
        [contentSetRead]: listed([
          unselected(catalog('product', shownProduct), 'product-description'),
          unselected(catalog('product', hiddenProduct), 'product-description'),
        ]),
        [productListing]: disclosing(shownProduct),
      });
      expect(result).toMatchObject({ answer: { complete: true } });
    }),
  );

  suite.effect('remembers a Variant use left out of an earlier page in the sealed cursor of the traversal', () =>
    Effect.gen(function* acrossPages() {
      const first = yield* run(listPage(), {
        [contentSetRead]: listed([unselected(catalog('variant', variantId), 'variant-description')], afterPage),
        [productListing]: disclosing(),
      });
      const cursor = 'answer' in first.result ? first.result.answer.nextCursor : undefined;
      expect(cursor).toBeDefined();
      const last = yield* run(listPage({ cursor: cursor ?? '' }), {
        [contentSetRead]: listed([unselected(catalog('product', shownProduct), 'product-description')]),
        [productListing]: disclosing(shownProduct),
      });
      expect(last.result).toMatchObject({ answer: { complete: false } });
    }),
  );

  suite.effect('keeps a Variant selection out of the change feed, which only tells the owner position it reached', () =>
    Effect.gen(function* variantInFeed() {
      const { result } = yield* run((channel) => answerChanges({ query: { after: 1 } }, channel), {
        [contentChangesRead]: () =>
          Response.json({
            changes: [selection(catalog('variant', variantId), 2), selection(catalog('product', shownProduct), 3)],
            complete: true,
            nextPosition: 3,
          }),
        [productListing]: disclosing(shownProduct),
      });
      expect(result).toMatchObject({ answer: { complete: true, nextPosition: 3 } });
      const changes = 'answer' in result ? result.answer.changes : [];
      expect(changes.map((change) => ('subject' in change ? change.subject : undefined))).toStrictEqual([
        { productId: shownProduct },
      ]);
    }),
  );
});

const revokeAction = '/commerce-customer-context/actions/revoke-counterparty-access-invitation';
const revoke = (channel: StorefrontChangeChannelContext) =>
  answerRevoke({ params: { counterpartyId, invitationId }, query: { scope: 'STOREFRONT' } }, channel);

describe('Counterparty invitation revoke', () => {
  it('states only references from the token and the path, which the owner view accepts', () => {
    const payload = invitationChangePayload(channelOf(3), { counterpartyId, invitationId }, { scope: 'STOREFRONT' }, 3);
    expect(Schema.is(RevokeCounterpartyAccessInvitationViewRequestSchema)(payload)).toBe(true);
    expect(payload).toMatchObject({ expectedRevision: 3, scope: { kind: 'storefront', storefrontKey: 'shop-cz' } });
  });

  it.effect('refuses a revoke without If-Match before the owner is asked', () =>
    Effect.gen(function* withoutRevision() {
      const { calls, result } = yield* run(revoke, {});
      expect(calls).toStrictEqual([]);
      expect(result).toMatchObject({ problem: { code: 'ACTION_REVISION_REQUIRED', status: 428 } });
    }),
  );

  it.effect('forwards one revoke and answers 204, also for an invitation already revoked', () =>
    Effect.gen(function* revoked() {
      for (const outcome of ['REVOKED', 'ALREADY_REVOKED']) {
        const { calls, result } = yield* run(
          revoke,
          { [revokeAction]: () => Response.json({ invitation: { revision: 4, state: 'REVOKED' }, outcome }) },
          3,
        );
        expect(calls).toHaveLength(1);
        expect(calls[0]?.body).toMatchObject({ expectedRevision: 3, reason: 'storefront-customer-request' });
        expect(result).toStrictEqual({ answer: yield* answerRemoved });
      }
    }),
  );

  it.effect('answers a stale If-Match as 412', () =>
    Effect.gen(function* stale() {
      const { result } = yield* run(
        revoke,
        {
          [revokeAction]: ownerProblem(
            'RevokeCounterpartyAccessInvitationActionConflictProblem',
            409,
            'invitation_revision_conflict',
          ),
        },
        3,
      );
      expect(result).toMatchObject({ problem: { code: 'ACTION_REVISION_CONFLICT', status: 412 } });
    }),
  );
});

const createAction = '/commerce-customer-context/actions/create-counterparty-access-invitation';
const resendAction = '/commerce-customer-context/actions/resend-counterparty-access-invitation';
const contactPointId = 'abababab-abab-4bab-8bab-abababababab';
/** Never in an answer: what the owner keeps about the delivery, the inviter and the secret. */
const secret = 'fictional-claim-proof-secret';
const inviterId = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
const createBody: StorefrontCounterpartyInvitationCreateRequest = {
  contactPoint: { contactPointId, revision: 2 },
  expiresAt: '2026-12-15T10:00:00.000Z',
  permissions: ['counterparty.profile.read'],
  scope: 'COUNTERPARTY',
};
const create = (channel: StorefrontChangeChannelContext) =>
  answerCreate({ params: { counterpartyId }, payload: createBody }, channel);
const deliverInvitation = (channel: StorefrontChangeChannelContext) =>
  answerDeliver({ params: { counterpartyId, invitationId }, query: { scope: 'COUNTERPARTY' } }, channel);

/** The owner's whole invitation, with the members the view and the edge must leave behind. */
const ownerInvitationFacts = (revision: number) => ({
  catalogVersion: '1',
  claimProofVersion: 'commerce-invitation-proof.v1',
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  },
  createdAt: '2026-12-08T10:00:00.000Z',
  deliveryMethod: 'VERIFIED_CONTACT_POINT',
  deliveryReference: `${contactPointId}:2`,
  expiresAt: '2026-12-15T10:00:00.000Z',
  grantProgress: [],
  intendedPermissions: ['counterparty.profile.read'],
  invitationRef: {
    moduleId: 'commerce.customer-context',
    resourceId: invitationId,
    resourceType: 'commerce.customer-context.counterparty-access-invitation',
    tenantId,
  },
  invitedBy: { principalId: inviterId, tenantId },
  reason: 'storefront-customer-request',
  revision,
  scope: { kind: 'counterparty' },
  secret,
  state: 'PENDING',
});

const ownerInvitation = (revision: number, outcome: string) => () =>
  Response.json({ claimProof: secret, invitation: ownerInvitationFacts(revision), outcome });

/** The owner's invitation Read: the whole invitation and the delivery it recorded, with what the edge must leave behind. */
const invitationReadPath = '/reads/counterparty-access-invitation-read';
/** The owner's answer is wire JSON: a test may state a delivery the contract does not admit (`delivery` is any record). */
const ownerRead = (revision: number, delivery?: Readonly<Record<string, string>>) => () =>
  Response.json({ delivery: delivery ?? { state: 'NOT_OBSERVED' }, invitation: ownerInvitationFacts(revision) });

const shownInvitation = (revision: number) => ({
  createdAt: '2026-12-08T10:00:00.000Z',
  expiresAt: '2026-12-15T10:00:00.000Z',
  invitationId,
  permissions: ['counterparty.profile.read'],
  revision,
  scope: 'COUNTERPARTY',
  state: 'PENDING',
});
const unconfirmed = {
  code: 'INVITATION_DELIVERY_UNCONFIRMED',
  component: 'invitation',
  messageKey: 'storefront.invitation.deliveryUnconfirmed',
  retryable: false,
  severity: 'warning',
};
const location = `/commerce-storefront-api-api/storefront/v1/counterparties/${counterpartyId}/invitations/${invitationId}`;

/** Nothing the owner keeps about the delivery, the inviter or the secret reaches the storefront. */
const keepsOwnerFactsBack = (text: string) => {
  for (const kept of [secret, contactPointId, inviterId, 'storefront-customer-request', 'deliveryReference']) {
    expect(text).not.toContain(kept);
  }
};

/** The owner's refusal of an expiry outside the invitation's lifetime, before it writes anything. */
const expiryRefusal = (detail: string) => () =>
  Response.json(
    {
      _tag: 'CreateCounterpartyAccessInvitationActionIneligibleProblem',
      code: 'invitation_invalid',
      detail,
      status: 422,
      title: 'refused',
      type: 'https://ontos.dev/problems/owner',
    },
    { headers: { 'content-type': 'application/problem+json' }, status: 422 },
  );

describe('Counterparty invitation create', () => {
  it('states the invitee as the one contact revision and the expiry as the owner instant, which the view accepts', () => {
    const payload = createInvitationPayload(channelOf(), { params: { counterpartyId }, payload: createBody });
    expect(Schema.is(CreateCounterpartyAccessInvitationViewRequestSchema)(payload)).toBe(true);
    expect(payload).toMatchObject({
      counterpartyRef: { resourceId: counterpartyId, tenantId },
      deliveryMethod: 'VERIFIED_CONTACT_POINT',
      deliveryReference: `${contactPointId}:2`,
      expiresAt: '2026-12-15T10:00:00.000Z',
      intendedPermissions: ['counterparty.profile.read'],
      scope: { kind: 'counterparty' },
    });
  });

  it.effect(
    'forwards one create, then reads the delivery the owner recorded, and answers 201 with Location and ETag, never the secret',
    () =>
      Effect.gen(function* created() {
        for (const outcome of ['CREATED', 'ALREADY_PENDING']) {
          const { calls, result } = yield* run(create, {
            [createAction]: ownerInvitation(1, outcome),
            [invitationReadPath]: ownerRead(1),
          });
          expect(calls.map(({ url }) => new URL(url).pathname)).toStrictEqual([
            `/commerce-customer-context-api${createAction}`,
            `/commerce-customer-context-api${invitationReadPath}`,
          ]);
          // the Read asks about exactly the invitation the Action answered, in the scope the owner answered it in
          expect(calls[1]?.body).toStrictEqual({
            counterpartyRef: {
              moduleId: 'party.registry',
              resourceId: counterpartyId,
              resourceType: 'party.registry.counterparty',
              tenantId,
            },
            invitationRef: {
              moduleId: 'commerce.customer-context',
              resourceId: invitationId,
              resourceType: 'commerce.customer-context.counterparty-access-invitation',
              tenantId,
            },
            scope: { kind: 'counterparty' },
          });
          expect(result).toMatchObject({
            answer: {
              body: {
                delivery: { state: 'NOT_OBSERVED' },
                invitation: shownInvitation(1),
                notices: [unconfirmed],
                outcome,
              },
              headers: { etag: 1, location },
            },
          });
          const shown = 'answer' in result ? result.answer.body.invitation : {};
          expect(Object.keys(shown).toSorted()).toStrictEqual(Object.keys(shownInvitation(1)).toSorted());
          keepsOwnerFactsBack(JSON.stringify(result));
        }
      }),
  );

  it.effect(
    'states the delivery from the owner record as it is, not from the Action answer, and keeps the notice',
    () =>
      Effect.gen(function* recorded() {
        const observedAt = '2026-12-09T08:02:00.000Z';
        for (const state of [
          'NOT_OBSERVED',
          'NOT_SUBMITTED',
          'PENDING',
          'PROVIDER_ACCEPTED',
          'NOT_SENT',
          'FAILED',
          'UNCERTAIN',
        ]) {
          const delivery = state === 'NOT_OBSERVED' ? { state } : { observedAt, state };
          // a repeat is answered from the owner's saved reply, `CREATED` as on the first send: the record decides
          const { result } = yield* run(create, {
            [createAction]: ownerInvitation(1, 'CREATED'),
            [invitationReadPath]: ownerRead(1, delivery),
          });
          expect(result).toMatchObject({ answer: { body: { delivery, notices: [unconfirmed], outcome: 'CREATED' } } });
          keepsOwnerFactsBack(JSON.stringify(result));
        }
      }),
  );

  it.effect('answers a committed create with an unknown delivery when the owner record cannot be read', () =>
    Effect.gen(function* unreadable() {
      const refusals = [
        ownerProblem('CounterpartyAccessInvitationReadUnavailableProblem', 503),
        ownerProblem('CounterpartyAccessInvitationReadForbiddenProblem', 403),
        ownerProblem('CounterpartyAccessInvitationReadNotFoundProblem', 404),
        undefined,
      ];
      for (const refusal of refusals) {
        const { calls, result } = yield* run(
          create,
          refusal === undefined
            ? { [createAction]: ownerInvitation(1, 'CREATED') }
            : { [createAction]: ownerInvitation(1, 'CREATED'), [invitationReadPath]: refusal },
        );
        // the change is committed: it is answered, once, with nothing stated about its delivery
        expect(calls.filter(({ url }) => url.endsWith(createAction))).toHaveLength(1);
        expect(result).toMatchObject({
          answer: {
            body: { delivery: { state: 'UNKNOWN' }, invitation: shownInvitation(1), notices: [unconfirmed] },
            headers: { etag: 1, location },
          },
        });
        expect('answer' in result && 'observedAt' in result.answer.body.delivery).toBe(false);
        keepsOwnerFactsBack(JSON.stringify(result));
      }
    }),
  );

  it.effect('does not state a failed owner for a committed create whose follow-up Read was refused', () =>
    Effect.gen(function* telemetry() {
      const { result, trail } = yield* run(
        create,
        {
          [createAction]: ownerInvitation(1, 'CREATED'),
          [invitationReadPath]: ownerProblem('CounterpartyAccessInvitationReadUnavailableProblem', 503),
        },
        undefined,
        ['commerce-customer-context'],
      );
      expect(result).toMatchObject({ answer: { body: { delivery: { state: 'UNKNOWN' } } } });
      // the Read's refusal stays in the owner trail, but a record states it only for the request's own refusal
      expect(trail.failed).toBeDefined();
      expect(
        ownerFactsOf(trail, { outcomeCode: 'SUCCESS', routeKey: 'counterparty-invitation.create' }),
      ).not.toHaveProperty('failedOwner');
    }),
  );

  it.effect('answers a committed create with an unknown delivery when the owner record is not read in time', () =>
    Effect.gen(function* slow() {
      const started = yield* Deferred.make<boolean>();
      const fiber = yield* Effect.forkChild(
        run(
          create,
          { [createAction]: ownerInvitation(1, 'CREATED'), [invitationReadPath]: () => HANGS },
          undefined,
          [],
          started,
        ),
      );
      yield* Deferred.await(started);
      yield* Effect.yieldNow;
      // a quarter of the route's deadline is left to the boundary, which would answer a timeout for a committed change
      yield* TestClock.adjust(`${(routeDeadlineMillis * 3) / 4 - 1} millis`);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust('1 millis');
      const { calls, result } = yield* Fiber.join(fiber);
      expect(calls.filter(({ url }) => url.endsWith(createAction))).toHaveLength(1);
      expect(result).toMatchObject({
        answer: {
          body: { delivery: { state: 'UNKNOWN' }, invitation: shownInvitation(1), notices: [unconfirmed] },
          headers: { etag: 1, location },
        },
      });
    }),
  );

  it.effect('answers a repeat as the owner Action answers it: its saved reply, a committed one, or another body', () =>
    Effect.gen(function* repeated() {
      const owners = { [createAction]: ownerInvitation(1, 'CREATED'), [invitationReadPath]: ownerRead(1) };
      const first = yield* run(create, owners);
      const repeat = yield* run(create, owners);
      expect(repeat.result).toStrictEqual(first.result);
      // one Action, whatever the repeat, and one Read of its record
      expect(repeat.calls.filter(({ url }) => url.endsWith(createAction))).toHaveLength(1);
      const committed = yield* run(create, {
        [createAction]: () =>
          Response.json(
            {
              _tag: 'CreateCounterpartyAccessInvitationActionAlreadyCommittedProblem',
              code: 'action_already_committed',
              detail: 'committed',
              invocationId: 'invocation-1',
              status: 409,
              title: 'committed',
              type: 'https://ontos.dev/problems/owner',
            },
            { headers: { 'content-type': 'application/problem+json' }, status: 409 },
          ),
      });
      expect(committed.result).toMatchObject({ problem: { code: 'ACTION_ALREADY_COMMITTED', status: 409 } });
      const otherBody = yield* run(create, {
        [createAction]: ownerProblem(
          'CreateCounterpartyAccessInvitationActionConflictProblem',
          409,
          'action_request_hash_conflict',
        ),
      });
      expect(otherBody.result).toMatchObject({ problem: { code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 422 } });
    }),
  );

  it.effect(
    'answers the owner refusals: a foreign Counterparty, an untied contact, an expiry outside 7 days, an unreachable Party Registry',
    () =>
      Effect.gen(function* refusals() {
        const cases = [
          [
            ownerProblem('CreateCounterpartyAccessInvitationActionForbiddenProblem', 403, 'action_permission_denied'),
            'ACTION_PERMISSION_DENIED',
            403,
          ],
          [
            ownerProblem('CreateCounterpartyAccessInvitationActionForbiddenProblem', 403, 'grantor_not_authorized'),
            'INVITATION_NOT_AUTHORIZED',
            403,
          ],
          [
            // a contact Party Registry does not tie to the Counterparty's company, as the owner answers it
            ownerProblem('CreateCounterpartyAccessInvitationActionIneligibleProblem', 422, 'invitation_invalid'),
            'ACTION_INVALID_INPUT',
            422,
          ],
          [
            // an expiry that is not in the future, refused by the owner before it writes: input, never unavailable
            expiryRefusal('An invitation must expire in the future'),
            'ACTION_INVALID_INPUT',
            422,
          ],
          [
            // an expiry more than 7 days ahead, beyond the invitation's lifetime
            expiryRefusal('An invitation must expire no later than 7 days from now'),
            'ACTION_INVALID_INPUT',
            422,
          ],
          [
            () =>
              Response.json(
                {
                  _tag: 'CreateCounterpartyAccessInvitationActionUnavailableProblem',
                  code: 'counterparty_access_unavailable',
                  detail: 'Party Registry could not say whether the delivery contact may be used',
                  retryable: true,
                  status: 503,
                  title: 'unavailable',
                  type: 'https://ontos.dev/problems/owner',
                },
                { headers: { 'content-type': 'application/problem+json' }, status: 503 },
              ),
            'ACTION_SERVICE_UNAVAILABLE',
            503,
          ],
        ] as const;
        for (const [answer, code, status] of cases) {
          const { result } = yield* run(create, { [createAction]: answer });
          expect(result).toMatchObject({ problem: { code, status } });
          keepsOwnerFactsBack(JSON.stringify(result));
        }
      }),
  );
});

describe('Counterparty invitation deliveries', () => {
  it('states only references from the token and the path, which the owner view accepts', () => {
    const payload = invitationChangePayload(
      channelOf(3),
      { counterpartyId, invitationId },
      { scope: 'COUNTERPARTY' },
      3,
    );
    expect(Schema.is(ResendCounterpartyAccessInvitationViewRequestSchema)(payload)).toBe(true);
  });

  it.effect('refuses a resend without If-Match before the owner is asked', () =>
    Effect.gen(function* withoutRevision() {
      const { calls, result } = yield* run(deliverInvitation, {});
      expect(calls).toStrictEqual([]);
      expect(result).toMatchObject({ problem: { code: 'ACTION_REVISION_REQUIRED', status: 428 } });
    }),
  );

  it.effect('forwards one resend and answers 201 with the new revision and the delivery the owner recorded', () =>
    Effect.gen(function* resent() {
      for (const outcome of ['RESENT', 'ALREADY_SENT']) {
        const { calls, result } = yield* run(
          deliverInvitation,
          {
            [invitationReadPath]: ownerRead(4, { observedAt: '2026-12-09T08:02:00.000Z', state: 'PROVIDER_ACCEPTED' }),
            [resendAction]: ownerInvitation(4, outcome),
          },
          3,
        );
        expect(calls.map(({ url }) => new URL(url).pathname)).toStrictEqual([
          `/commerce-customer-context-api${resendAction}`,
          `/commerce-customer-context-api${invitationReadPath}`,
        ]);
        expect(calls[0]?.body).toMatchObject({ expectedRevision: 3, invitationRef: { resourceId: invitationId } });
        expect(result).toMatchObject({
          answer: {
            body: {
              delivery: { observedAt: '2026-12-09T08:02:00.000Z', state: 'PROVIDER_ACCEPTED' },
              invitation: shownInvitation(4),
              notices: [unconfirmed],
              outcome,
            },
            headers: { etag: 4, location },
          },
        });
        keepsOwnerFactsBack(JSON.stringify(result));
      }
    }),
  );

  it.effect('answers a committed resend with an unknown delivery when the owner record is not read in time', () =>
    Effect.gen(function* slow() {
      const started = yield* Deferred.make<boolean>();
      const fiber = yield* Effect.forkChild(
        run(
          deliverInvitation,
          { [invitationReadPath]: () => HANGS, [resendAction]: ownerInvitation(2, 'RESENT') },
          1,
          [],
          started,
        ),
      );
      yield* Deferred.await(started);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(`${(routeDeadlineMillis * 3) / 4} millis`);
      const { result } = yield* Fiber.join(fiber);
      expect(result).toMatchObject({
        answer: { body: { delivery: { state: 'UNKNOWN' }, notices: [unconfirmed], outcome: 'RESENT' } },
      });
    }),
  );

  it.effect('answers a committed resend with an unknown delivery when the owner record cannot be read', () =>
    Effect.gen(function* unreadable() {
      const { result } = yield* run(
        deliverInvitation,
        {
          [invitationReadPath]: ownerProblem('CounterpartyAccessInvitationReadUnavailableProblem', 503),
          [resendAction]: ownerInvitation(4, 'RESENT'),
        },
        3,
      );
      expect(result).toMatchObject({
        answer: { body: { delivery: { state: 'UNKNOWN' }, notices: [unconfirmed], outcome: 'RESENT' } },
      });
    }),
  );

  it.effect('answers an unknown invitation as not found and a stale If-Match as 412', () =>
    Effect.gen(function* refused() {
      const unknown = yield* run(
        deliverInvitation,
        {
          [resendAction]: ownerProblem(
            'ResendCounterpartyAccessInvitationActionNotFoundProblem',
            404,
            'invitation_not_found',
          ),
        },
        3,
      );
      expect(unknown.result).toMatchObject({ problem: { code: 'CUSTOMER_DATA_NOT_FOUND', status: 404 } });
      const stale = yield* run(
        deliverInvitation,
        {
          [resendAction]: ownerProblem(
            'ResendCounterpartyAccessInvitationActionConflictProblem',
            409,
            'invitation_revision_conflict',
          ),
        },
        3,
      );
      expect(stale.result).toMatchObject({ problem: { code: 'ACTION_REVISION_CONFLICT', status: 412 } });
    }),
  );
});

const readInvitation =
  (scope: 'COUNTERPARTY' | 'STOREFRONT' = 'COUNTERPARTY') =>
  (channel: StorefrontChangeChannelContext) =>
    answerInvitationRead({ params: { counterpartyId, invitationId }, query: { scope } }, channel);

describe('Counterparty invitation read', () => {
  it.effect('reads one invitation and the delivery the owner recorded, with its revision as ETag', () =>
    Effect.gen(function* reads() {
      for (const scope of ['COUNTERPARTY', 'STOREFRONT'] as const) {
        const { calls, result } = yield* run(readInvitation(scope), {
          [invitationReadPath]: ownerRead(2, { observedAt: '2026-12-09T08:02:00.000Z', state: 'PROVIDER_ACCEPTED' }),
        });
        expect(calls.map(({ url }) => new URL(url).pathname)).toStrictEqual([
          `/commerce-customer-context-api${invitationReadPath}`,
        ]);
        // references from the token and the path, the scope from the query
        expect(calls[0]?.body).toMatchObject({
          counterpartyRef: { resourceId: counterpartyId, tenantId },
          invitationRef: { resourceId: invitationId, tenantId },
          scope: scope === 'COUNTERPARTY' ? { kind: 'counterparty' } : { kind: 'storefront', storefrontKey: 'shop-cz' },
        });
        expect(result).toMatchObject({
          answer: {
            body: {
              delivery: { observedAt: '2026-12-09T08:02:00.000Z', state: 'PROVIDER_ACCEPTED' },
              invitation: shownInvitation(2),
              notices: [unconfirmed],
            },
            headers: { etag: 2 },
          },
        });
        keepsOwnerFactsBack(JSON.stringify(result));
      }
    }),
  );

  it.effect('keeps the unconfirmed notice on every recorded state: no state states a delivery', () =>
    Effect.gen(function* everyState() {
      for (const state of [
        'NOT_OBSERVED',
        'NOT_SUBMITTED',
        'PENDING',
        'PROVIDER_ACCEPTED',
        'NOT_SENT',
        'FAILED',
        'UNCERTAIN',
      ]) {
        const delivery = state === 'NOT_OBSERVED' ? { state } : { observedAt: '2026-12-09T08:04:00.000Z', state };
        const { result } = yield* run(readInvitation(), { [invitationReadPath]: ownerRead(2, delivery) });
        expect(result).toMatchObject({ answer: { body: { delivery, notices: [unconfirmed] } } });
        expect('answer' in result && JSON.stringify(result.answer.body)).not.toContain('DELIVERED');
      }
    }),
  );

  it.effect('refuses an outcome the owner records beyond what the storefront publishes, instead of stating it', () =>
    Effect.gen(function* unknownState() {
      const { result } = yield* run(readInvitation(), {
        [invitationReadPath]: ownerRead(2, { observedAt: '2026-12-09T08:04:00.000Z', state: 'DELIVERED' }),
      });
      expect(result).toMatchObject({ problem: { code: 'CUSTOMER_DATA_UNAVAILABLE' } });
      keepsOwnerFactsBack(JSON.stringify(result));
    }),
  );

  it.effect('answers an absent or foreign invitation, a refusal and an outage as the owner declared them', () =>
    Effect.gen(function* refusals() {
      for (const [answer, code, status] of [
        [ownerProblem('CounterpartyAccessInvitationReadNotFoundProblem', 404), 'CUSTOMER_DATA_NOT_FOUND', 404],
        [ownerProblem('CounterpartyAccessInvitationReadForbiddenProblem', 403), 'PROFILE_ACCESS_DENIED', 403],
        [ownerProblem('CounterpartyAccessInvitationReadUnavailableProblem', 503), 'CUSTOMER_DATA_UNAVAILABLE', 503],
      ] as const) {
        const { calls, result } = yield* run(readInvitation(), { [invitationReadPath]: answer });
        expect(calls).toHaveLength(1);
        expect(result).toMatchObject({ problem: { code, status } });
        keepsOwnerFactsBack(JSON.stringify(result));
      }
    }),
  );
});

const entitlementRead = '/commerce-customer-context-api/reads/customer-payment-term-entitlement-read';
const preferenceAction = '/actions/change-retail-payment-term-preference';
const heldTerm = contentId;
const otherTerm = shownProduct;
const storedFrom = '2026-12-01T08:00:00.000Z';

const hashConflict = ownerProblem(
  'ChangeRetailPaymentTermPreferenceActionConflictProblem',
  409,
  'action_request_hash_conflict',
);

/**
 * Core under the storefront's one Idempotency-Key: the first send binds the key to its content and records its outcome;
 * a repeat of that content is answered with that outcome (Core waits on a first send still running, and answers a
 * recorded reply or refusal); other content is refused as Core refuses a reused key.
 */
const coreUnderOneKey = (recorded: () => Response) => {
  const sends: string[] = [];
  const owner = (sent: string) => {
    sends.push(sent);
    return sent === sends[0] ? recorded() : hashConflict();
  };
  return { owner, sends };
};

/** The same request sent twice at once, the second stated 5 seconds later by the edge's clock. */
const repeatWhileRunning = <Answer, Failure, Requirements>(
  route: (channel: StorefrontChangeChannelContext) => Effect.Effect<Answer, Failure, Requirements>,
  owners: Owners,
  expectedRevision: number,
) =>
  Effect.all(
    [
      run(route, owners, expectedRevision),
      TestClock.adjust('5 seconds').pipe(Effect.andThen(run(route, owners, expectedRevision))),
    ],
    { concurrency: 'unbounded' },
  );

/** The same request sent again a minute after the owner answered the first. */
const repeatAfterAnswer = <Answer, Failure, Requirements>(
  route: (channel: StorefrontChangeChannelContext) => Effect.Effect<Answer, Failure, Requirements>,
  owners: Owners,
  expectedRevision: number,
) =>
  Effect.gen(function* repeat() {
    const first = yield* run(route, owners, expectedRevision);
    yield* TestClock.adjust('1 minute');
    return [first, yield* run(route, owners, expectedRevision)] as const;
  });

const preferenceRefusal = () =>
  ownerProblem('ChangeRetailPaymentTermPreferenceActionIneligibleProblem', 422, 'PROFILE_INELIGIBLE')();

const clear = (channel: StorefrontChangeChannelContext) => answerClear({ params: { profileId } }, channel);
const termsOf = (revision: number, preference: boolean) => () => {
  const terms = { _tag: 'CUSTOMER_PAYMENT_TERMS', currentEntitlements: [], state: { revision } };
  const currentPreference = { effectiveFrom: '2026-01-01T00:00:00.000Z', paymentTermRef: { resourceId: contentId } };
  return Response.json(preference ? { ...terms, currentPreference } : terms);
};

describe('Retail payment term preference clear', () => {
  it('states a CLEAR_PREFERENCE the owner view accepts, with no instant of the edge', () => {
    const payload = clearPreferencePayload(channelOf(2), { profileId }, 2);
    expect(Schema.is(ClearRetailPaymentTermPreferenceViewRequestSchema)(payload)).toBe(true);
    expect(Object.keys(payload.change)).toStrictEqual(['_tag']);
  });

  it.effect('answers 204 without a change when no preference is held, also on a repeat', () =>
    Effect.gen(function* alreadyClear() {
      const { calls, result } = yield* run(clear, { [entitlementRead]: termsOf(3, false) }, 2);
      expect(calls.map(({ url }) => new URL(url).pathname)).toStrictEqual([entitlementRead]);
      expect(result).toStrictEqual({ answer: yield* answerRemoved });
    }),
  );

  it.effect('refuses a revision other than If-Match as 412 without forwarding', () =>
    Effect.gen(function* stale() {
      const { calls, result } = yield* run(clear, { [entitlementRead]: termsOf(3, true) }, 2);
      expect(calls).toHaveLength(1);
      expect(result).toMatchObject({ problem: { code: 'ACTION_REVISION_CONFLICT', status: 412 } });
    }),
  );

  it.effect('forwards one clear against the read revision and answers 204', () =>
    Effect.gen(function* cleared() {
      const { calls, result } = yield* run(
        clear,
        {
          [entitlementRead]: termsOf(3, true),
          [preferenceAction]: () => Response.json({ changed: true, state: { preferences: [], revision: 4 } }),
        },
        3,
      );
      expect(calls.map(({ url }) => url)).toStrictEqual([
        expect.stringMatching(/reads\/customer-payment-term-entitlement-read$/u),
        expect.stringMatching(/actions\/change-retail-payment-term-preference$/u),
      ]);
      expect(calls[1]?.body).toStrictEqual(clearPreferencePayload(channelOf(3), { profileId }, 3));
      expect(result).toStrictEqual({ answer: yield* answerRemoved });
    }),
  );

  it.effect('sends a repeat while the first clear still runs as the same content, so it waits for its answer', () =>
    Effect.gen(function* repeatWhileClearing() {
      const core = coreUnderOneKey(() => Response.json({ changed: true, state: { preferences: [], revision: 4 } }));
      const [first, second] = yield* repeatWhileRunning(
        clear,
        { [entitlementRead]: termsOf(3, true), [preferenceAction]: core.owner },
        3,
      );
      expect(core.sends[1]).toBe(core.sends[0]);
      expect(first.result).toStrictEqual({ answer: yield* answerRemoved });
      expect(second.result).toStrictEqual(first.result);
    }),
  );

  it.effect('answers a repeat after the owner refused the clear with the recorded refusal', () =>
    Effect.gen(function* repeatRefusedClear() {
      const core = coreUnderOneKey(preferenceRefusal);
      const [first, second] = yield* repeatAfterAnswer(
        clear,
        { [entitlementRead]: termsOf(3, true), [preferenceAction]: core.owner },
        3,
      );
      expect(core.sends).toHaveLength(2);
      expect(core.sends[1]).toBe(core.sends[0]);
      expect(first.result).toMatchObject({ problem: { status: 422 } });
      expect(second.result).toStrictEqual(first.result);
    }),
  );
});

const set = (paymentTermId: string) => (channel: StorefrontChangeChannelContext) =>
  answerSet({ params: { profileId }, payload: { paymentTermId } }, channel);
/** The profile holds `heldTerm` and `otherTerm`; `preferred` is its stored preference, if any. */
const holding = (revision: number, preferred?: string, preferredTo?: string) => (): Response => {
  const terms = {
    _tag: 'CUSTOMER_PAYMENT_TERMS',
    currentEntitlements: [heldTerm, otherTerm].map((resourceId) => ({
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      paymentTermRef: { resourceId },
      semanticRevisionId: variantId,
    })),
    state: { revision },
  };
  if (preferred === undefined) {
    return Response.json(terms);
  }
  const stored = { effectiveFrom: storedFrom, paymentTermRef: { resourceId: preferred } };
  return Response.json({
    ...terms,
    currentPreference: preferredTo === undefined ? stored : { ...stored, effectiveTo: preferredTo },
  });
};
/** An owner answer that states no preference. */
const answered = (changed: boolean, revision: number) => () =>
  Response.json({ changed, state: { preferences: [], revision } });
/** The owner's answer: the stored preferences, `heldTerm` open from `from`. */
const ownerAnswer =
  (changed: boolean, revision: number, from: string, ended: readonly object[] = []) =>
  (): Response =>
    Response.json({
      changed,
      state: { preferences: [...ended, { effectiveFrom: from, paymentTermRef: { resourceId: heldTerm } }], revision },
    });
const committedFrom = '2026-12-08T09:00:00.000Z';

describe('Retail payment term preference set', () => {
  it('states a SET_PREFERENCE of a catalog term the owner view accepts, and nothing the storefront or the edge chose', () => {
    const payload = setPreferencePayload(channelOf(2), { profileId }, { paymentTermId: heldTerm }, 2);
    expect(Schema.is(SetRetailPaymentTermPreferenceViewRequestSchema)(payload)).toBe(true);
    expect(Object.keys(payload.change).toSorted()).toStrictEqual(['_tag', 'paymentTermRef']);
    expect(payload.change.paymentTermRef).toStrictEqual({
      moduleId: 'payment.term-catalog',
      resourceId: heldTerm,
      resourceType: 'payment.term-catalog.payment-term',
      tenantId,
    });
  });

  it.effect('refuses a set without If-Match before the owner is asked', () =>
    Effect.gen(function* withoutRevision() {
      const { calls, result } = yield* run(set(heldTerm), {});
      expect(calls).toStrictEqual([]);
      expect(result).toMatchObject({ problem: { code: 'ACTION_REVISION_REQUIRED', status: 428 } });
    }),
  );

  it.effect('refuses a term the profile does not hold as 422 without forwarding', () =>
    Effect.gen(function* notHeld() {
      const { calls, result } = yield* run(set(hiddenProduct), { [entitlementRead]: holding(2) }, 2);
      expect(calls.map(({ url }) => new URL(url).pathname)).toStrictEqual([entitlementRead]);
      expect(result).toMatchObject({ problem: { code: 'ACTION_INVALID_INPUT', status: 422 } });
    }),
  );

  it.effect('refuses a revision other than If-Match as 412 without forwarding', () =>
    Effect.gen(function* stale() {
      const { calls, result } = yield* run(set(heldTerm), { [entitlementRead]: holding(3, otherTerm) }, 2);
      expect(calls).toHaveLength(1);
      expect(result).toMatchObject({ problem: { code: 'ACTION_REVISION_CONFLICT', status: 412 } });
    }),
  );

  it.effect('refuses another profile as the owner’s read refuses it, before any change', () =>
    Effect.gen(function* foreign() {
      const { calls, result } = yield* run(
        set(heldTerm),
        { [entitlementRead]: ownerProblem('CustomerPaymentTermEntitlementReadForbiddenProblem', 403) },
        2,
      );
      expect(calls).toHaveLength(1);
      expect(result).toMatchObject({ problem: { code: 'ACTION_PERMISSION_DENIED', status: 403 } });
    }),
  );

  it.effect('forwards one set against the read revision and answers the stored preference with its ETag', () =>
    Effect.gen(function* setOnce() {
      const { calls, replayed, result } = yield* run(
        set(heldTerm),
        { [entitlementRead]: holding(2, otherTerm), [preferenceAction]: ownerAnswer(true, 3, committedFrom) },
        2,
      );
      expect(calls.map(({ url }) => new URL(url).pathname)).toStrictEqual([
        entitlementRead,
        expect.stringMatching(/actions\/change-retail-payment-term-preference$/u),
      ]);
      expect(calls[1]?.body).toStrictEqual(
        setPreferencePayload(channelOf(2), { profileId }, { paymentTermId: heldTerm }, 2),
      );
      expect(replayed).toBe(false);
      expect(result).toStrictEqual({
        answer: answerChanged(
          { outcome: 'SET', preference: { effectiveFrom: committedFrom, paymentTermId: heldTerm } },
          3,
        ),
      });
    }),
  );

  it.effect('sends a repeat while the first set still runs as the same content, so it waits for its answer', () =>
    Effect.gen(function* repeatWhileSetting() {
      const core = coreUnderOneKey(ownerAnswer(true, 3, committedFrom));
      const [first, second] = yield* repeatWhileRunning(
        set(heldTerm),
        { [entitlementRead]: holding(2, otherTerm), [preferenceAction]: core.owner },
        2,
      );
      expect(core.sends[1]).toBe(core.sends[0]);
      expect(first.result).toMatchObject({ answer: { body: { outcome: 'SET' } } });
      expect(second.result).toStrictEqual(first.result);
    }),
  );

  it.effect('answers a repeat after the owner refused the set with the recorded refusal', () =>
    Effect.gen(function* repeatRefusedSet() {
      const core = coreUnderOneKey(preferenceRefusal);
      const [first, second] = yield* repeatAfterAnswer(
        set(heldTerm),
        { [entitlementRead]: holding(2, otherTerm), [preferenceAction]: core.owner },
        2,
      );
      expect(core.sends).toHaveLength(2);
      expect(core.sends[1]).toBe(core.sends[0]);
      expect(first.result).toMatchObject({ problem: { status: 422 } });
      expect(second.result).toStrictEqual(first.result);
    }),
  );

  it.effect('forwards a repeat of a committed set past the read revision and marks the saved reply as replayed', () =>
    Effect.gen(function* repeatCommitted() {
      // The first send committed revision 3 with `heldTerm` preferred: the repeat reads that and still sends If-Match 2.
      const { calls, replayed, result } = yield* run(
        set(heldTerm),
        { [entitlementRead]: holding(3, heldTerm), [preferenceAction]: ownerAnswer(true, 3, storedFrom) },
        2,
      );
      expect(calls[1]?.body).toStrictEqual(
        setPreferencePayload(channelOf(2), { profileId }, { paymentTermId: heldTerm }, 2),
      );
      expect(replayed).toBe(true);
      expect(result).toStrictEqual({
        answer: answerChanged(
          { outcome: 'SET', preference: { effectiveFrom: storedFrom, paymentTermId: heldTerm } },
          3,
        ),
      });
    }),
  );

  it.effect('answers a term already preferred at the read revision UNCHANGED, never as a replay', () =>
    Effect.gen(function* unchanged() {
      const { replayed, result } = yield* run(
        set(heldTerm),
        { [entitlementRead]: holding(3, heldTerm), [preferenceAction]: ownerAnswer(false, 3, storedFrom) },
        3,
      );
      expect(replayed).toBe(false);
      expect(result).toMatchObject({ answer: { body: { outcome: 'UNCHANGED' } } });
    }),
  );

  it.effect('never marks a new set of a preferred term that ends as a replay', () =>
    Effect.gen(function* endingPreference() {
      // The stored preference ends, so the owner starts the term again at its commit: a change at a new revision.
      const ended = { effectiveFrom: storedFrom, effectiveTo: committedFrom, paymentTermRef: { resourceId: heldTerm } };
      const { replayed, result } = yield* run(
        set(heldTerm),
        {
          [entitlementRead]: holding(3, heldTerm, '2027-01-01T00:00:00.000Z'),
          [preferenceAction]: ownerAnswer(true, 4, committedFrom, [ended]),
        },
        3,
      );
      expect(replayed).toBe(false);
      expect(result).toStrictEqual({
        answer: answerChanged(
          { outcome: 'SET', preference: { effectiveFrom: committedFrom, paymentTermId: heldTerm } },
          4,
        ),
      });
    }),
  );

  it.effect('leaves a stale If-Match for a term already preferred to the owner, whose 412 it answers', () =>
    Effect.gen(function* staleRepeat() {
      const { calls, result } = yield* run(
        set(heldTerm),
        {
          [entitlementRead]: holding(3, heldTerm),
          [preferenceAction]: ownerProblem(
            'ChangeRetailPaymentTermPreferenceActionConflictProblem',
            409,
            'REVISION_CONFLICT',
          ),
        },
        2,
      );
      expect(calls).toHaveLength(2);
      expect(result).toMatchObject({ problem: { code: 'ACTION_REVISION_CONFLICT', status: 412 } });
    }),
  );

  it.effect('answers the owner’s refusal of a key reused with another term as 422', () =>
    Effect.gen(function* reused() {
      const { result } = yield* run(
        set(heldTerm),
        {
          [entitlementRead]: holding(3, heldTerm),
          [preferenceAction]: ownerProblem(
            'ChangeRetailPaymentTermPreferenceActionConflictProblem',
            409,
            'action_request_hash_conflict',
          ),
        },
        2,
      );
      expect(result).toMatchObject({ problem: { code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 422 } });
    }),
  );

  it.effect('never answers a preference the owner did not state', () =>
    Effect.gen(function* unstatedPreference() {
      const { result } = yield* run(
        set(heldTerm),
        { [entitlementRead]: holding(2), [preferenceAction]: answered(true, 3) },
        2,
      );
      expect(result).toMatchObject({ problem: { code: 'ACTION_COMMIT_UNCONFIRMED' } });
    }),
  );
});
