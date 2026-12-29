import { Duration, Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import type { JsonValue } from './http.mts';
import { runOrderChecks } from './order.mts';
import type { OrderPair } from './order.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { answerOf, currentSku, productHit } from './product-answers.fixture.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The code-before-title order against scripted Guest answers: the Product whose current SKU is the question must lead
 * the Product titled exactly the question on every route, each with its own disclosed reason, and the listing asked
 * again must answer the same order.
 */

const pair: OrderPair = {
  codeProductId: '0b9a6c1e-6a0f-4f1c-8f66-2f0c3c1d1a01',
  query: 'kodzkabcdefghij',
  titleProductId: '0b9a6c1e-6a0f-4f1c-8f66-2f0c3c1d1a02',
};
const otherProductId = '0b9a6c1e-6a0f-4f1c-8f66-2f0c3c1d1a03';
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

const code = productHit(pair.codeProductId, 'Šroubovák nerezový alfazkabcdefghijwa', [], [currentSku]);
const title = productHit(pair.titleProductId, pair.query, ['EXACT_TITLE']);
const other = productHit(otherProductId, 'Šroubovák nerezový kodzkabcdefghik', ['TYPO']);

/** A storefront that answers each route with its scripted hits; the n-th listing answer is `listings[n]`. */
const scripted = (
  answers: Partial<Record<GuestRoute, readonly JsonValue[]>>,
  listings: readonly (readonly JsonValue[])[] = [],
): GuestRead => {
  let listing = 0;
  return (route) =>
    Effect.suspend(() => {
      if (route === 'listing' && listings.length > 0) {
        const items = listings[Math.min(listing, listings.length - 1)] ?? [];
        listing += 1;
        return answerOf(route, items);
      }
      return answerOf(route, answers[route] ?? []);
    });
};

const run = (read: GuestRead) =>
  Effect.gen(function* order() {
    yield* runOrderChecks({ pair, read, timeout: Duration.seconds(1) }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    return checks.map(({ step, verdict }) => [step, verdict]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

const ROUTE_STEPS = [
  'listing: an exact current SKU leads an exact title',
  'full search: an exact current SKU leads an exact title',
  'suggestions: an exact current SKU leads an exact title',
];
const AGAIN = 'listing: the same question asked again answers the same order';
const everywhere = (items: readonly JsonValue[]) => ({ full: items, listing: items, suggestions: items });

it.live('passes when the code-matched Product leads the exact title on every route, stably', () =>
  Effect.gen(function* passes() {
    const steps = yield* run(scripted(everywhere([code, title, other])));
    expect(steps).toEqual([...ROUTE_STEPS.map((step) => [step, 'PASS']), [AGAIN, 'PASS']]);
  }),
);

it.live('fails every route that puts the exact title first, and leaves the stability check blocked', () =>
  Effect.gen(function* titleFirst() {
    const steps = yield* run(scripted({ ...everywhere([code, title]), listing: [title, code] }));
    expect(steps).toEqual([
      [ROUTE_STEPS[0], 'FAIL'],
      [ROUTE_STEPS[1], 'PASS'],
      [ROUTE_STEPS[2], 'PASS'],
      [AGAIN, 'BLOCKED'],
    ]);
  }),
);

it.live('fails an order that holds without the reasons Search must disclose', () =>
  Effect.gen(function* reasons() {
    const plainCode = productHit(pair.codeProductId, 'Šroubovák nerezový alfazkabcdefghijwa', ['DIRECT']);
    const plainTitle = productHit(pair.titleProductId, pair.query, ['DIRECT']);
    const steps = yield* run(scripted(everywhere([plainCode, plainTitle])));
    expect(steps.slice(0, 3).map(([, verdict]) => verdict)).toEqual(['FAIL', 'FAIL', 'FAIL']);
  }),
);

it.live('fails a listing that answers the same question in another order the second time', () =>
  Effect.gen(function* unstable() {
    const steps = yield* run(
      scripted(everywhere([code, title, other]), [
        [code, title, other],
        [code, other, title],
      ]),
    );
    expect(steps).toEqual([...ROUTE_STEPS.map((step) => [step, 'PASS']), [AGAIN, 'FAIL']]);
  }),
);
