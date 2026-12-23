import { Effect, Option, Schema, Struct } from 'effect';

import { during, productRequests } from '../../commerce-storefront-world.ts';
import { rewrittenOwner } from '../faults.ts';
import { timed } from '../recorder.ts';

import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { browserTests } from './browser-tests.ts';
import { openConsumer } from './consumer-api.ts';
import type { Lookup } from './consumer-api.ts';
import type { AcceptanceRunner } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { recordEdge, tokenOf } from './harness.ts';
import { pageAnswer } from './page-answer.ts';
import { ask, holdsNone, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';

/*
 * The DS rows: what the Product page of a running deployment does with a choice of Variant, as a real browser sees it,
 * and what the consumer API says of an exact link and of a navigation hint.
 */

const MULTI = 'dep-multi';

const answerOf = ({ navigationHint, outcome, reason, url }: Lookup) =>
  [outcome, reason ?? url ?? '', navigationHint ?? ''].join(' ').trim();

const answers = (name: string, expected: string, answer: Lookup): Check =>
  check(name, answerOf(answer) === expected, expected, answerOf(answer));

const exactLinkAndHint: AcceptanceRunner = {
  id: 'DS-1646',
  run: Effect.fn('DS.DS-1646')(function* linkAndHint(context) {
    const browser = yield* browserTests(context, 'DS-1646');
    const artifacts: Artifact[] = [...browser.artifacts];
    const consumer = yield* openConsumer(context, 'DS-1646', MULTI);
    const page = publishedPage(context, MULTI, { language: 'cs' });
    const url = `https://${page.host}${page.path}`;
    const product = `/products/${page.productId}`;
    const [own = ''] = context.acceptance.shown[0].variantIds;
    const [foreign = ''] = context.acceptance.shown[1].variantIds;
    const asked = [
      { note: 'the exact link of a Variant', query: {}, route: `${product}/variants/${own}` },
      { note: 'a hint the Product can apply', query: { hint: `variant:${own}` }, route: product },
      { note: 'a hint it cannot apply', query: { hint: `variant:${foreign}` }, route: product },
      { note: 'the exact link of a foreign Variant', query: {}, route: `${product}/variants/${foreign}` },
    ];
    const read: Lookup[] = [];
    for (const { note, query, route } of asked) {
      const { answer, artifact } = yield* consumer.lookup(route, { language: 'cs', ...query }, note);
      artifacts.push(artifact);
      read.push(answer);
    }
    const [exact, applied, skipped, refused] = read;
    if (exact === undefined || applied === undefined || skipped === undefined || refused === undefined) {
      return yield* Effect.fail('a lookup was not answered');
    }
    return {
      artifacts,
      checks: [
        ...browser.checks,
        answers('an exact Variant link names its Variant', `RESOLVED ${url}?variant=${own}`, exact),
        answers('an applied hint is the Product address and says so', `RESOLVED ${url} APPLIED`, applied),
        answers('a hint not applied is the same address and says so', `RESOLVED ${url} NOT_APPLIED`, skipped),
        answers(
          'an exact link that cannot be made is refused, never the plain address',
          'NOT_RESOLVED UNKNOWN',
          refused,
        ),
      ],
    };
  }),
};

const states: AcceptanceRunner = {
  id: 'DS-1647-STATES',
  run: (context) => browserTests(context, 'DS-1647-STATES'),
};
const inPlace: AcceptanceRunner = { id: 'DS-1689', run: (context) => browserTests(context, 'DS-1689') };

const NO_VARIANTS = '>Tento produkt nemá žádné varianty k výběru.<';
const DETAIL_READ = '/customer-product-detail';
const EMPTIED =
  "the Shell interceptor on the Storefront API's relay to the Catalog owner: its Product detail lists no Variant";

const decodeDetailAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeDetailAnswer = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeVariants = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ variants: Schema.Array(Schema.Unknown) })),
);

/** How many Variants a Product detail lists, or that the answer is no detail. */
const variantsOf = (text: string) =>
  Option.match(decodeVariants(text), {
    onNone: () => 'no detail',
    onSome: ({ variants }) => String(variants.length),
  });

const emptied = rewrittenOwner('catalog', DETAIL_READ, (text) =>
  Option.match(decodeDetailAnswer(text), {
    onNone: () => text,
    // Axes describe only listed Variants, so a detail that lists none states none.
    onSome: (detail) => encodeDetailAnswer({ ...Struct.omit(detail, ['variantAxes']), variants: [] }),
  }),
);

/**
 * The browser half is the pending, overtaken, disabled and unavailable states. The safe-empty state needs a Product
 * detail without a Variant, which the seeded owners do not produce: it is injected at Catalog's answer, and the public
 * page and the Storefront API are observed with it.
 */
const emptyAndOtherStates: AcceptanceRunner = {
  id: 'DS-1647',
  run: Effect.fn('DS.DS-1647')(function* safeEmpty(context) {
    const browser = yield* browserTests(context, 'DS-1647');
    const { world } = context.acceptance;
    const [shown] = context.acceptance.shown;
    const deployment = yield* deploymentOfRun(context, MULTI);
    const bearer = yield* tokenOf(context, MULTI);
    const { host, path } = publishedPage(context, MULTI, { language: 'cs' });
    const detailPath = `products/${shown.productId}?locale=en`;
    const visit = (note: string, injection?: { readonly fault: string; readonly point: string }) =>
      ask(context, 'DS-1647', deployment, host, { path }, note, { injection });
    const injection = { fault: 'a Product detail without a Variant', point: EMPTIED };

    const before = yield* visit('The Product page with its Variants');
    const mark = context.ownerCalls().length;
    const empty = yield* during(world, emptied, visit('The page of a Product with no Variant', injection));
    const calls = context.ownerCalls().slice(mark);
    const detail = yield* during(world, emptied, timed(productRequests(world, bearer).detail(shown.productId)));
    const after = yield* visit('The page once Catalog lists the Variants again');
    const answer = pageAnswer(calls[0]);
    return {
      artifacts: [
        ...browser.artifacts,
        before.artifact,
        empty.artifact,
        yield* recordEdge(context, 'DS-1647', MULTI, detailPath, 'The detail with no Variant', detail, injection),
        after.artifact,
      ],
      checks: [
        ...browser.checks,
        statusIs('the page with its Variants', 200, before.response),
        check(
          'the page with Variants does not say it has none',
          !before.response.body.includes(NO_VARIANTS),
          'not said',
          before.response.body.includes(NO_VARIANTS) ? 'said' : 'not said',
        ),
        check(
          'the Storefront API answers a detail with no Variant',
          detail.status === 200 && variantsOf(detail.text) === '0',
          '200 with 0 Variants',
          `${detail.status} with ${variantsOf(detail.text)}`,
        ),
        statusIs('the page of the Product with no Variant, at the same address', 200, empty.response),
        check(
          'the page says in words that there is nothing to choose',
          empty.response.body.includes(NO_VARIANTS),
          NO_VARIANTS,
          empty.response.body.includes(NO_VARIANTS) ? NO_VARIANTS : 'not said',
        ),
        holdsNone('the empty page offers no Variant and states no Offer', empty.response, [
          ...shown.variantIds,
          '"offers"',
          'priceCurrency',
        ]),
        check(
          'one detail read with no Variant asks for no price or availability',
          calls.length === 1 &&
            answer?.page.product?.variants.length === 0 &&
            answer.page.purchase === undefined &&
            !answer.query.has('variantId') &&
            !answer.query.has('quantity'),
          'one empty detail without purchase',
          `${calls.length} calls`,
        ),
        statusIs('the page once the Variants are listed again', 200, after.response),
      ],
    };
  }),
};

export const dsRunners: readonly AcceptanceRunner[] = [exactLinkAndHint, states, emptyAndOtherStates, inPlace];
