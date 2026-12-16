import { Effect, Option, Schema } from 'effect';

import { StorefrontProductsListResponseSchema } from '../../../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { during, isOwnerCall, productRequests } from '../../commerce-storefront-world.ts';
import type { ShellInterceptor } from '../../commerce-storefront-world.ts';
import { collectionLabels, externalGuide } from '../content-documents.ts';
import { answeringOwner, rewrittenOwner } from '../faults.ts';
import { COLLECTION_USE_KEY } from '../profiles.ts';
import { timed } from '../recorder.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { recordEdge, tokenOf } from './harness.ts';
import { ask, holdsNone, show, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';

/*
 * E1-06.listing: the Product list of the Storefront API. The application itself has no listing page (its route targets
 * are the homepage, Product, Product Category and Content), so the list is asked of the Storefront API as a storefront
 * asks it, and the deployment answers only for the Product page of what the list holds or omits.
 */

/** A member of a list answer that would state how much there is. */
const TOTAL_FIELD = /"(?:total|count|totalCount)"/u;
const ROW = 'E1-06.listing';
const MULTI = 'dep-multi';
const WHOLE = 'locale=en&limit=50';
/** Small enough that the Products of the world take more than one page. */
const SHORT = 'locale=en&limit=2';
const MOST_PAGES = 10;
const CATALOG_PAGE = '/customer-product-page';
const LISTING_READ = '/reads/storefront-product-listing';
const VISIBILITY_READ = '/reads/storefront-product-visibility';
/** The candidate pages one request may ask before it has to have a full page or the end (`PRODUCT_SCAN_PAGE_BUDGET`). */
const SCAN_PAGES = 4;
const UNFINISHED =
  "the Shell interceptor on the Storefront API's relay to the Catalog owner: its candidate pages never end";

const decodeList = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductsListResponseSchema));
const decodeKeys = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const decodeProblem = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ code: Schema.String })));
const ProductIdSchema = Schema.String.pipe(Schema.brand('ProductId'));
const UseKeySchema = Schema.String.pipe(Schema.brand('UseKey'));
const decodeCandidates = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      nextCursor: Schema.optionalKey(Schema.String),
      productIds: Schema.Array(ProductIdSchema),
      view: Schema.Literal('CANDIDATES'),
    }),
  ),
);
const encodeCandidates = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface Listed {
  readonly codes: string;
  readonly ids: readonly string[];
  readonly keys: readonly string[];
  readonly next: string | undefined;
  readonly status: number;
  readonly text: string;
}

const listedOf = (status: number, text: string): Listed => {
  const page = Option.getOrUndefined(decodeList(text));
  return {
    codes: Option.match(decodeProblem(text), { onNone: () => 'none', onSome: ({ code }) => code }),
    ids: page?.items.map(({ productId }) => productId) ?? [],
    keys: Option.match(decodeKeys(text), {
      onNone: (): readonly string[] => [],
      onSome: (body) => Object.keys(body).toSorted(),
    }),
    next: page?.nextCursor,
    status,
    text,
  };
};

const list = Effect.fn('E1.list')(function* listed(
  context: RunContext,
  bearer: string,
  query: string,
  note: string,
  injection?: { readonly fault: string; readonly point: string },
) {
  const answer = yield* timed(productRequests(context.acceptance.world, bearer).list(query));
  const artifact = yield* recordEdge(context, ROW, MULTI, `products?${query}`, note, answer, injection);
  return { artifact, page: listedOf(answer.status, answer.text) };
});

/** Catalog says more candidates remain after every page, so no request reaches the end of them. */
const endlessCandidates = (asked: { after: string; pages: number }): ShellInterceptor =>
  rewrittenOwner('catalog', CATALOG_PAGE, (text) => {
    const candidates = Option.getOrUndefined(decodeCandidates(text));
    if (candidates === undefined) {
      return text;
    }
    asked.pages += 1;
    asked.after = candidates.productIds.at(-1) ?? asked.after;
    return encodeCandidates({
      completeness: 'MORE_CANDIDATES',
      nextCursor: candidates.nextCursor ?? asked.after,
      productIds: candidates.productIds,
      view: candidates.view,
    });
  });

/** Which Assortment reads the Storefront API relays during a step. */
const assortmentReads =
  (seen: string[]): ShellInterceptor =>
  (call, forward) => {
    if (isOwnerCall(call.pathname, 'assortment') && call.pathname.includes('/reads/storefront-')) {
      seen.push(call.pathname.slice(call.pathname.indexOf('/reads/')));
    }
    return forward;
  };

const noPage = (label: string, { codes, keys, status }: Listed, expected: number, code: string): readonly Check[] => [
  check(`${label} answers ${expected}`, status === expected, String(expected), String(status)),
  check(`${label} is the declared ${code}`, codes === code, code, codes),
  check(
    `${label} holds no Products and no cursor`,
    !keys.includes('items') && !keys.includes('nextCursor'),
    'neither items nor nextCursor',
    show(keys),
  ),
];

const same = (label: string, expected: readonly string[], seen: readonly string[]): Check =>
  check(label, expected.join(',') === seen.join(','), show(expected), show(seen));

/** Every page from the first, following the cursor each one states. */
const walk = Effect.fn('E1.walkList')(function* walked(context: RunContext, bearer: string) {
  const artifacts: Artifact[] = [];
  const pages: Listed[] = [];
  let query = SHORT;
  while (pages.length < MOST_PAGES) {
    const { artifact, page } = yield* list(context, bearer, query, `Short page ${pages.length + 1} of the list`);
    artifacts.push(artifact);
    pages.push(page);
    if (page.next === undefined) {
      break;
    }
    query = `${SHORT}&cursor=${page.next}`;
  }
  return { artifacts, pages };
});

const listing: AcceptanceRunner = {
  id: ROW,
  run: Effect.fn('E1.E1-06.listing')(function* productList(context) {
    const { acceptance } = context;
    const { hidden, listed, shown, world } = acceptance;
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const deployment = yield* deploymentOfRun(context, MULTI);
    const bearer = yield* tokenOf(context, MULTI);
    const omittable = listed.product.productId;

    const whole = yield* list(context, bearer, WHOLE, 'Every visible Product on one page');
    artifacts.push(whole.artifact);
    const everything = whole.page.ids;
    const wanted = [...shown.map(({ productId }) => productId), omittable];
    checks.push(
      check('the whole list answers 200', whole.page.status === 200, '200', String(whole.page.status)),
      check(
        'the whole list holds the Products the storefront shows',
        wanted.every((id) => everything.includes(id)),
        show(wanted),
        show(everything),
      ),
      check(
        'the whole list omits the Product Assortment denies',
        !whole.page.text.includes(hidden.productId),
        'absent',
        whole.page.text.includes(hidden.productId) ? hidden.productId : 'absent',
      ),
      same(
        'the last page states no total, count or omission',
        ['channel', 'items', 'listing', 'visibilityContext'],
        whole.page.keys,
      ),
    );

    const walked = yield* walk(context, bearer);
    artifacts.push(...walked.artifacts);
    const collected = walked.pages.flatMap(({ ids }) => ids);
    checks.push(
      same('the short pages together are the whole list, each Product once', everything, collected),
      check(
        'every short page but the last is full and states where the next one starts',
        walked.pages.length > 1 &&
          walked.pages.slice(0, -1).every(({ ids, next }) => ids.length === 2 && next !== undefined) &&
          walked.pages.at(-1)?.next === undefined,
        'full pages, then an end',
        walked.pages.map(({ ids, next }) => `${ids.length}${next === undefined ? ' end' : ''}`).join(', '),
      ),
    );

    const asked = { after: omittable, pages: 0 };
    const incomplete = yield* during(
      world,
      endlessCandidates(asked),
      list(context, bearer, WHOLE, 'The candidates never end', { fault: 'endless candidate pages', point: UNFINISHED }),
    );
    artifacts.push(incomplete.artifact);
    checks.push(
      ...noPage('an incomplete scan', incomplete.page, 503, 'PRODUCT_DATA_UNAVAILABLE'),
      check(
        'the scan stopped at its page budget',
        asked.pages === SCAN_PAGES,
        `${SCAN_PAGES} candidate pages`,
        `${asked.pages} candidate pages`,
      ),
    );
    const retried = yield* list(context, bearer, WHOLE, 'The same request after the fault is removed');
    artifacts.push(retried.artifact);
    checks.push(same('the retry of the incomplete request is the whole list', everything, retried.page.ids));

    const [first] = walked.pages;
    // A page larger than what is left, so that the request has to reach the end of the candidates.
    const continued = `${WHOLE}&cursor=${first?.next ?? ''}`;
    const interrupted = yield* during(
      world,
      endlessCandidates({ after: omittable, pages: 0 }),
      list(context, bearer, continued, 'The second page while the candidates never end', {
        fault: 'endless candidate pages',
        point: UNFINISHED,
      }),
    );
    const resumed = yield* list(context, bearer, continued, 'The second page with the same cursor, after the fault');
    artifacts.push(interrupted.artifact, resumed.artifact);
    checks.push(
      ...noPage('an incomplete continuation', interrupted.page, 503, 'PRODUCT_DATA_UNAVAILABLE'),
      same(
        'the same cursor continues where the first page stopped',
        everything.slice(first?.ids.length ?? 0),
        resumed.page.ids,
      ),
    );

    const sealed = first?.next ?? '';
    const tampered = `${SHORT}&cursor=${sealed.slice(0, -4)}${sealed.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;
    const otherLocale = `locale=cs-CZ&limit=2&cursor=${first?.next ?? ''}`;
    for (const [query, label] of [
      [tampered, 'a cursor the edge did not seal'],
      [otherLocale, 'a cursor of another locale'],
    ] as const) {
      const refused = yield* list(context, bearer, query, label);
      artifacts.push(refused.artifact);
      checks.push(...noPage(label, refused.page, 400, 'REQUEST_INVALID'));
    }

    // Disclosure in a list and on a page are two reads of Assortment, and each is asked when it is needed.
    const listReads: string[] = [];
    const detailReads: string[] = [];
    yield* during(world, assortmentReads(listReads), productRequests(world, bearer).list(WHOLE));
    yield* during(world, assortmentReads(detailReads), productRequests(world, bearer).detail(omittable));
    const unlisted = yield* during(
      world,
      (call, forward) =>
        call.pathname.endsWith(LISTING_READ) ? answeringOwner('assortment', 503)(call, forward) : forward,
      Effect.all(
        [
          list(context, bearer, WHOLE, 'Assortment cannot answer for a list', {
            fault: 'answer 503',
            point: "the Shell interceptor on Assortment's list disclosure read",
          }),
          timed(productRequests(world, bearer).detail(omittable)),
        ],
        { concurrency: 1 },
      ),
    );
    const [failedList, detailBeside] = unlisted;
    artifacts.push(
      failedList.artifact,
      yield* recordEdge(
        context,
        ROW,
        MULTI,
        `products/${omittable}?locale=en`,
        'The Product detail while Assortment cannot answer for a list',
        detailBeside,
      ),
    );
    checks.push(
      same('the list asks Assortment its list disclosure read', [LISTING_READ], [...new Set(listReads)]),
      same('the detail asks Assortment its Current Visibility read', [VISIBILITY_READ], [...new Set(detailReads)]),
      ...noPage('a list without its disclosure read', failedList.page, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE'),
      check(
        'the detail does not depend on the list disclosure',
        detailBeside.status === 200,
        '200',
        String(detailBeside.status),
      ),
    );

    // A Product the list held a moment ago is revoked: the list omits it, and its page asks Current Visibility itself.
    const page = publishedPage(context, MULTI, { language: 'cs', state: 'LISTED' });
    const before = yield* ask(context, ROW, deployment, page.host, { path: page.path }, 'The page of a listed Product');
    yield* listed.revoke;
    const after = yield* ask(context, ROW, deployment, page.host, { path: page.path }, 'Its page after the revoke');
    const omitted = yield* list(context, bearer, WHOLE, 'The list after the revoke');
    const gone = yield* timed(productRequests(world, bearer).detail(omittable));
    artifacts.push(
      before.artifact,
      after.artifact,
      omitted.artifact,
      yield* recordEdge(context, ROW, MULTI, `products/${omittable}?locale=en`, 'Its detail after the revoke', gone),
    );
    checks.push(
      statusIs('the page of a listed Product', 200, before.response),
      statusIs('its page after the revoke', 404, after.response),
      same(
        'the list omits exactly the revoked Product',
        everything.filter((id) => id !== omittable),
        omitted.page.ids,
      ),
      same(
        'the list says nothing of what it omitted',
        ['channel', 'items', 'listing', 'visibilityContext'],
        omitted.page.keys,
      ),
      check('its detail is not disclosed', gone.status === 404, '404', String(gone.status)),
    );
    return { artifacts, checks };
  }),
};

/*
 * E1-06.content: a Content collection. A collection is placed, never routed, so its public page is the homepage that
 * places it in a configured use; the Content list of the Storefront API states the uses of a scope page by page.
 */

const COLLECTION_ROW = 'E1-06.content';
const PATHS = 'dep-paths';
const CONTENT_LIST = 'contents?limit=2';
const MOST_CONTENT_PAGES = 30;
const CONTENT_POINT = "the Shell interceptor on the Storefront API's relay to the Content owner";
const CONTENT_FAULT = { fault: 'answer 503', point: CONTENT_POINT };

const decodeContentPage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      complete: Schema.Boolean,
      entries: Schema.Array(Schema.Struct({ useKey: UseKeySchema })),
      nextCursor: Schema.optionalKey(Schema.String),
    }),
  ),
);

const contentList = Effect.fn('E1.contentList')(function* contents(
  context: RunContext,
  bearer: string,
  path: string,
  note: string,
  injection?: { readonly fault: string; readonly point: string },
) {
  const answer = yield* timed(context.acceptance.world.storefrontCall({ bearer, path }));
  const artifact = yield* recordEdge(context, COLLECTION_ROW, 'dep-paths', path, note, answer, injection);
  return { answer, artifact, page: Option.getOrUndefined(decodeContentPage(answer.text)) };
});

const walkContents = Effect.fn('E1.walkContents')(function* walked(context: RunContext, bearer: string) {
  const artifacts: Artifact[] = [];
  const answers: Effect.Success<ReturnType<typeof contentList>>[] = [];
  let path = CONTENT_LIST;
  while (answers.length < MOST_CONTENT_PAGES) {
    const read = yield* contentList(context, bearer, path, `Content list page ${answers.length + 1}`);
    artifacts.push(read.artifact);
    answers.push(read);
    if (read.page?.nextCursor === undefined) {
      break;
    }
    path = `${CONTENT_LIST}&cursor=${read.page.nextCursor}`;
  }
  return { answers, artifacts };
});

/** The labels of the items a Guest may see, in the order the editor gave; the denied Product's item is withheld. */
const SHOWN_ITEMS = [collectionLabels.product, collectionLabels.page, collectionLabels.external];

/** The position of each shown item in the page, -1 for one that is not there. */
const placesOf = (body: string) => SHOWN_ITEMS.map((label) => body.indexOf(label));

const collection: AcceptanceRunner = {
  id: COLLECTION_ROW,
  run: Effect.fn('E1.E1-06.content')(function* contentCollection(context) {
    const { acceptance } = context;
    const { hidden, world } = acceptance;
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const bearer = yield* tokenOf(context, PATHS);
    const deployment = yield* deploymentOfRun(context, PATHS);
    const page = yield* Effect.fromNullishOr(
      context.textPages.find((text) => text.deployment === PATHS && text.key === 'homepage' && text.language === 'cs'),
    ).pipe(Effect.mapError(() => 'the run published no Czech homepage of the path-language deployment'));
    const visit = (note: string, injection?: typeof CONTENT_FAULT) =>
      ask(context, COLLECTION_ROW, deployment, page.host, { path: page.path }, note, { injection, language: 'cs' });

    const whole = yield* visit('The homepage that places a published collection');
    artifacts.push(whole.artifact);
    const { body } = whole.response;
    const places = placesOf(body);
    const linked = `https://${page.host}${publishedPage(context, PATHS, { language: 'cs' }).path}`;
    const denied = publishedPage(context, PATHS, { language: 'cs', state: 'HIDDEN' }).path;
    checks.push(
      statusIs('the homepage with the collection', 200, whole.response),
      check(
        'the page shows the items a Guest may see in the order the editor gave',
        places.every((place, index) => place > (places[index - 1] ?? -1)),
        'every label, in order',
        places.join(', '),
      ),
      check(
        'an item of a shown Product leads to its canonical page',
        body.includes(`href="${linked}"`),
        linked,
        body.includes(`href="${linked}"`) ? linked : 'no such link',
      ),
      holdsNone('the item of a denied Product is withheld whole', whole.response, [
        collectionLabels.hidden,
        denied,
        hidden.productId,
      ]),
      check(
        'the external item leads where the editor said',
        body.includes(`href="${externalGuide}"`),
        externalGuide,
        body.includes(`href="${externalGuide}"`) ? externalGuide : 'no such link',
      ),
      holdsNone('the page states no total', whole.response, ['numberOfItems', 'totalItems']),
    );

    const failed = yield* during(
      world,
      answeringOwner('content', 503),
      visit('The collection while Content cannot answer', CONTENT_FAULT),
    );
    const recovered = yield* visit('The collection after the fault');
    artifacts.push(failed.artifact, recovered.artifact);
    checks.push(
      statusIs('the homepage while Content fails', 503, failed.response),
      holdsNone('the declared error shows no item', failed.response, Object.values(collectionLabels)),
      statusIs('the homepage after the fault', 200, recovered.response),
    );

    const walked = yield* walkContents(context, bearer);
    artifacts.push(...walked.artifacts);
    const uses = walked.answers.flatMap(({ page: read }) => read?.entries.map((entry): string => entry.useKey) ?? []);
    const completeness = walked.answers.map(({ page: read }) => (read === undefined ? 'no page' : `${read.complete}`));
    checks.push(
      check(
        'the Content list takes several pages and only the last says it is complete',
        walked.answers.length > 1 &&
          completeness.slice(0, -1).every((complete) => complete === 'false') &&
          completeness.at(-1) === 'true',
        'false, ..., true',
        completeness.join(', '),
      ),
      check(
        'the Content list names the use of the collection',
        uses.includes(COLLECTION_USE_KEY),
        COLLECTION_USE_KEY,
        show(uses),
      ),
      check(
        'the Content list states no total',
        !walked.answers.some(({ answer }) => TOTAL_FIELD.test(answer.text)),
        'no total field',
        walked.answers.some(({ answer }) => TOTAL_FIELD.test(answer.text)) ? 'a total field' : 'no total field',
      ),
    );

    const refused = yield* during(
      world,
      answeringOwner('content', 503),
      contentList(context, bearer, CONTENT_LIST, 'The Content list while Content cannot answer', CONTENT_FAULT),
    );
    artifacts.push(refused.artifact);
    const keys = Option.match(decodeKeys(refused.answer.text), {
      onNone: (): readonly string[] => [],
      onSome: (problem) => Object.keys(problem).toSorted(),
    });
    checks.push(
      check(
        'the Content list is a declared error while Content fails',
        refused.answer.status === 503,
        '503',
        String(refused.answer.status),
      ),
      check(
        'the declared error holds no entries and no cursor',
        !keys.includes('entries') && !keys.includes('nextCursor'),
        'neither entries nor nextCursor',
        show(keys),
      ),
    );
    return { artifacts, checks };
  }),
};

export const e1ListingRunners: readonly AcceptanceRunner[] = [listing, collection];
