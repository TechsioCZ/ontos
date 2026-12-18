import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { PublishedContentResponseSchema } from '@app/content-contracts/published-content';
import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import { PublishedContentSetResponseSchema } from '@app/content-contracts/published-content-set';
import { GatewayDelegationSourceError } from '@app/shared-contracts/gateway-context-server';
import { Effect, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { LanguageTagSchema, PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { RouteTargetSchema } from '../../../src/domain/items.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import { contentAskWith } from '../../../src/owners/clients.ts';
import type { OwnerCallAcquirer } from '../../../src/owners/clients.ts';
import { contentChangesSinceWith, contentOwnerPortsWith } from '../../../src/owners/content/ports.ts';
import type { ChangeRead } from '../../../src/ports/change-signals.ts';
import { ContentSelectionPort } from '../../../src/ports/content-selection.ts';
import { OfferTextPort } from '../../../src/ports/offer-text.ts';
import { OfferFactRequestSchema } from '../../../src/ports/offer-fact.ts';
import { sellingScopeOf } from '../../../src/domain/context.ts';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import { SitemapContentReadPort } from '../../../src/sitemap/content-read.ts';
import {
  lastPage,
  publishedEntry,
  publishedFeedText,
  publishedUse,
  unpublishedUse,
  id as contentId,
} from '../../support/content-owner.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { feedContext } from '../domain/fixtures.ts';

/*
 * The Content ports over the production calls (#1722, #2230), with a test Shell and a test Content: what is asked, under
 * which delegation, and what each answer and failure becomes. The real owner is asked by the composed integration test.
 */

const { application, channel } = feedContext();
const tenantId = contentId(900);

const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: contentId(1),
  compositionRevision: 'composition',
  deliveryId: contentId(2),
  domainEventId: contentId(3),
  messageId: contentId(4),
  producerModuleKey: 'commerce.channel-publication',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.channel-publication.refresh-admitted.v1',
  workerKey: 'commerce.channel-publication.build-revision',
};

interface Answer {
  readonly body: unknown;
  readonly status?: number;
}

/** A Shell that delegates and a Content that answers the given bodies in order, the last repeating. */
const world = (...answers: readonly Answer[]) => {
  const delegated: Parameters<OwnerCallAcquirer>[0][] = [];
  const asked: unknown[] = [];
  const acquire: OwnerCallAcquirer = (request) =>
    Effect.sync(() => {
      delegated.push(request);
      return {
        apiBaseUrl: 'https://content.test/content-api',
        authorization: 'Bearer test' as const,
        compositionRevision: 'composition',
        expiresAt: 0,
      };
    });
  let answered = 0;
  const fetch: typeof globalThis.fetch = (input, init) =>
    new Request(input, init).json().then((body) => {
      asked.push(body);
      const answer = answers[Math.min(answered, answers.length - 1)];
      answered += 1;
      return Response.json(answer?.body, { status: answer?.status ?? 200 });
    });
  return { acquire, asked, delegated, fetch };
};

type World = ReturnType<typeof world>;

const forDelivery = Option.some({ _tag: 'Delivery' as const, context: delivery });

const provided = <A, E>(
  owners: World,
  effect: Effect.Effect<A, E, ContentSelectionPort | OfferTextPort | SitemapContentReadPort>,
  authority: typeof OwnerReadAuthority.Service = forDelivery,
) =>
  effect.pipe(
    Effect.provide(contentOwnerPortsWith(contentAskWith(owners.acquire))),
    Effect.provideService(OwnerReadAuthority, authority),
    Effect.provideService(FetchHttpClient.Fetch, owners.fetch),
  );

const set = Schema.encodeSync(PublishedContentSetResponseSchema);
const published = Schema.encodeSync(PublishedContentResponseSchema);

const problem = (name: string, status: number): Answer => ({
  body: { _tag: name, detail: 'refused', status, title: 'refused', type: 'about:blank' },
  status,
});

const pages = () => [
  { body: set(lastPage([publishedEntry(1, 'about-us')], 10)) },
  { body: set(lastPage([publishedEntry(2, 'delivery')], 10)) },
  { body: set(lastPage([publishedEntry(3, 'returns')], 12)) },
];

const readPage = (cursor?: typeof OpaqueCursorSchema.Type) =>
  ContentSelectionPort.pipe(Effect.flatMap((port) => port.publishedContent(application, channel, cursor)));

const routeRead = Schema.decodeUnknownSync(RouteTargetSchema)({
  _tag: 'ContentRoute',
  contentId: contentId(1),
  pageUse: 'about-us',
  scope: { _tag: 'TenantContentScope' },
});
if (!Predicate.isTagged(routeRead, 'ContentRoute')) {
  throw new Error('a Content route was expected');
}
const route = routeRead;

const readRoute = (read: Parameters<(typeof SitemapContentReadPort.Service)['publishedRead']>[2] = route) =>
  SitemapContentReadPort.pipe(
    Effect.flatMap((port) => port.publishedRead(application, channel, read, LanguageTagSchema.make('cs'))),
  );

const changeRead = (scope: ChangeRead['scope']): ChangeRead => ({
  application,
  channel,
  owner: 'CONTENT',
  scope,
  tenantId: PublicationTenantIdSchema.make(tenantId),
});

const changesSince = (owners: World, read: ChangeRead, position?: typeof OpaqueCursorSchema.Type) =>
  contentChangesSinceWith(contentAskWith(owners.acquire))(read, position).pipe(
    Effect.provideService(OwnerReadAuthority, forDelivery),
    Effect.provideService(FetchHttpClient.Fetch, owners.fetch),
  );

const publication = { channel, ...application };

type Page = Effect.Success<ReturnType<typeof readPage>>;
const nextOf = (page: Page) => (Predicate.isTagged(page, 'MorePages') ? page.next : undefined);

describe('Content ports over the governed Reads (#1722, #2230)', () => {
  it.effect('walks the three scopes, delegated to the delivery for the Tenant and naming the publication', () =>
    Effect.gen(function* traversal() {
      const owners = world(...pages());
      const first = yield* provided(owners, readPage());
      expectTagged(first, 'MorePages');
      const second = yield* provided(owners, readPage(nextOf(first)));
      const third = yield* provided(owners, readPage(nextOf(second)));
      expectTagged(third, 'FinalPage');
      expectTagged(Predicate.isTagged(third, 'FinalPage') ? third.completeness : third, 'SetComplete');
      expect(owners.asked).toEqual([
        { context: {}, publication },
        { context: { channel }, publication },
        { context: { channel, storefrontAppId: application.storefrontAppId }, publication },
      ]);
      expect(owners.delegated[0]).toMatchObject({
        audience: 'content',
        legalEntityScope: 'tenant',
        subject: {
          _tag: 'RegisteredWorkload',
          declarationKey: 'commerce.content.published-set.read',
          operationRequirementKey: 'commerce.channel-publication.requirement.published-content-set',
        },
      });
    }),
  );

  it.effect('asks nothing outside a claimed delivery', () =>
    Effect.gen(function* noDelivery() {
      const owners = world(...pages());
      const listed = yield* provided(owners, readPage(), Option.none());
      expectTagged(listed, 'Unverifiable', { reason: 'NOT_ADMITTED' });
      const read = yield* provided(owners, readRoute(), Option.none());
      expectTagged(read, 'Unverifiable', { reason: 'NOT_ADMITTED' });
      expect(owners.delegated).toEqual([]);
    }),
  );

  it.effect('stops the context on a refusal of Content, and learns nothing from one of the Shell', () =>
    Effect.gen(function* refusals() {
      const forbidden = world(problem('PublishedContentSetForbiddenProblem', 403));
      expectTagged(yield* provided(forbidden, readPage()), 'OwnerRefused', { reason: 'NOT_PERMITTED' });
      const unconfirmed = world(problem('PublishedContentSetNotFoundProblem', 404));
      expectTagged(yield* provided(unconfirmed, readPage()), 'OwnerRefused', { reason: 'SCOPE_MISMATCH' });
      const undelegated: World = {
        ...world(...pages()),
        acquire: () => Effect.fail(new GatewayDelegationSourceError({ reason: 'not delegated' })),
      };
      expectTagged(yield* provided(undelegated, readPage()), 'Unverifiable', { reason: 'NOT_ADMITTED' });
    }),
  );

  it.effect('takes a NOT_FOUND of a listed page as unconfirmed, never as a page confirmed gone', () =>
    Effect.gen(function* notFound() {
      // the answer Content gives when the Channel stopped being public after the set was listed
      const owners = world({ body: published(unpublishedUse('NOT_FOUND')) });
      expectTagged(yield* provided(owners, readRoute()), 'Unverifiable', { reason: 'INDETERMINATE' });
    }),
  );

  it.effect('reads exactly the page a route names, and nothing answered for another one', () =>
    Effect.gen(function* oneRoute() {
      const owners = world({ body: published(publishedUse(1)) });
      expectTagged(yield* provided(owners, readRoute()), 'Usable', { value: 'READABLE' });
      expect(owners.asked).toEqual([
        {
          context: {},
          expectedContentRef: {
            moduleId: 'commerce.content',
            resourceId: route.contentId,
            resourceType: 'commerce.content.content',
            tenantId,
          },
          language: 'cs',
          publication,
          use: { useKey: 'about-us' },
        },
      ]);
      const other = world({ body: published(publishedUse(2)) });
      expectTagged(yield* provided(other, readRoute()), 'Unverifiable', { reason: 'OWNER_CONFLICT' });
      const foreign = yield* provided(
        owners,
        readRoute({ ...route, scope: { _tag: 'ChannelContentScope', channel: 'B2B' } }),
      );
      expectTagged(foreign, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
      expect(owners.asked).toHaveLength(1);
    }),
  );

  it.effect('keeps a change position to its own scope and loses a foreign one without asking', () =>
    Effect.gen(function* positions() {
      const owners = world({ body: { changes: [], complete: true, nextPosition: 9 } });
      const first = yield* changesSince(owners, changeRead('TENANT'));
      expectTagged(first, 'Usable');
      const resume = Predicate.isTagged(first, 'Usable') && 'resume' in first.value ? first.value.resume : undefined;
      expectTagged(yield* changesSince(owners, changeRead('TENANT'), resume), 'Usable');
      expectTagged(yield* changesSince(owners, changeRead('CHANNEL'), resume), 'SignalPositionLost');
      expectTagged(
        yield* changesSince(owners, changeRead('TENANT'), OpaqueCursorSchema.make('not-a-position')),
        'SignalPositionLost',
      );
      expect(owners.asked).toEqual([
        { after: 0, context: {}, publication },
        { after: 9, context: {}, publication },
      ]);
    }),
  );
});

const variantId = contentId(21);
const storefront = { channel, storefrontAppId: application.storefrontAppId };
const block = <Rest extends object>(n: number, rest: Rest) => ({ blockId: contentId(n), subjects: [], ...rest });
const words = (text: string) => ({ text, type: 'text' });

const askText = OfferTextPort.pipe(
  Effect.flatMap((port) =>
    port.approvedText(
      Schema.decodeUnknownSync(OfferFactRequestSchema)({
        scope: Schema.encodeSync(OfferFactRequestSchema.fields.scope)(sellingScopeOf(feedContext())),
        selection: { productId: contentId(20), quantity: { amount: '1', unit: 'ks' }, variantId },
      }),
      LanguageTagSchema.make('cs'),
    ),
  ),
);

const textFrom = (response: PublishedContentResponse) => provided(world({ body: published(response) }), askText);

describe('The approved feed description of a Variant (#1730)', () => {
  it.effect('asks the Variant’s own feed use of the application’s Storefront and takes its words only', () =>
    Effect.gen(function* approved() {
      const owners = world({
        body: published(
          publishedFeedText(
            variantId,
            [
              block(1, { level: 2, text: 'Drill', type: 'heading' }),
              block(2, {
                spans: [
                  words('Made for '),
                  {
                    link: { target: { type: 'external', url: 'https://example.cz/', usable: true }, text: 'wood' },
                    type: 'link',
                  },
                  words('.'),
                ],
                type: 'paragraph',
              }),
              block(3, { items: [[words('Light')], [words('Quiet')]], type: 'bulletList' }),
            ],
            storefront,
          ),
        ),
      });
      const outcome = yield* provided(owners, askText);
      expectTagged(outcome, 'Usable');
      expect(outcome).toMatchObject({ value: { text: 'Drill\nMade for wood.\nLight\nQuiet' } });
      expect(owners.asked).toMatchObject([
        {
          context: storefront,
          language: 'cs',
          publication: { channel, storefrontApplicationId: application.storefrontApplicationId },
          use: { subject: { resourceId: variantId }, useKey: 'product-feed-description' },
        },
      ]);
    }),
  );

  it.effect(
    'states none where nothing is approved, a withdrawn text included, and never a text it cannot keep whole',
    () =>
      Effect.gen(function* none() {
        for (const answer of ['NO_SELECTION', 'LANGUAGE_MISSING', 'SELECTED_WITHDRAWN'] as const) {
          expectTagged(yield* textFrom(unpublishedUse(answer)), 'Absent');
        }
        // A text with anything but headings, paragraphs and lists is not cut down to the rest: none of it is used.
        const more = [
          block(1, { level: 2, text: 'Drill', type: 'heading' }),
          block(4, { findings: [words('Tested.')], type: 'testResult' }),
        ];
        for (const blocks of [[], more]) {
          expectTagged(yield* textFrom(publishedFeedText(variantId, blocks, storefront)), 'Absent');
        }
      }),
  );

  it.effect('refuses a text about another Variant or in another language, and stops on a context Content drops', () =>
    Effect.gen(function* refused() {
      const one = [block(1, { level: 2, text: 'Drill', type: 'heading' })];
      for (const response of [
        publishedFeedText(contentId(22), one, storefront),
        publishedFeedText(variantId, one, storefront, 'de'),
      ]) {
        expectTagged(yield* textFrom(response), 'Unverifiable');
      }
      expectTagged(yield* textFrom(unpublishedUse('NOT_FOUND')), 'OwnerRefused');
    }),
  );
});
