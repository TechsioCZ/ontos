import { Duration, Effect, Fiber } from 'effect';
import { HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { judgeFullProducts, runDisclosureChecks } from './assortment-disclosure.mts';
import type { Exchange, JsonValue } from './http.mts';
import { newTally } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * Safe disclosure under an Assortment rule (#1693), judged from the answers DEV could give: the Product is first
 * served and counted, then every answer after the DENY rule must list, total and count only the visible Products. A
 * total or bucket that still counts the hidden one fails, even when the hidden hit itself is gone.
 */

const inChild = '2f6d0b64-4a4e-4e43-9a51-3c3f7a1d2b01';
const inParent = '8c1e5f2a-9b3d-4c7e-8f60-1a2b3c4d5e6f';
const hidden = '5d2c1b0a-7e6f-4a3b-9c8d-0e1f2a3b4c5d';
const categoryId = '33333333-3333-4333-8333-333333333333';
const childCategoryId = '11111111-1111-4111-8111-111111111111';
const query = 'alfazkabcdefghijeb';

const answer = (body: JsonValue): Exchange => ({ body: JSON.stringify(body), elapsedMs: 1, status: 200 });
const hit = (productId: string) => ({
  link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
  matches: [],
  name: `Šroubovák nerezový ${query}`,
  productId,
});
const listing = (ids: readonly string[], parent: number, child: number, total = ids.length) =>
  answer({
    facets: {
      items: [
        {
          key: { kind: 'category' },
          kind: 'values',
          values: [
            { count: parent, value: { categoryId, kind: 'category' } },
            { count: child, value: { categoryId: childCategoryId, kind: 'category' } },
          ],
        },
      ],
      state: 'ready',
    },
    items: ids.map(hit),
    sort: 'RELEVANCE',
    state: 'results',
    total,
  });
const full = (ids: readonly string[], total = ids.length) =>
  answer({
    categories: { items: [], state: 'ready' },
    content: { items: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { items: ids.map(hit), total },
    state: 'results',
  });
const visible = [inChild, inParent] as const;

const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

/** A Guest reader answering each question with the next scripted answer. */
const scriptedRead =
  (answers: Exchange[]): GuestRead =>
  () =>
    Effect.suspend(() => {
      const next = answers.shift();
      return next === undefined ? Effect.die('Unexpected question') : Effect.succeed(next);
    });

const runScripted = (answers: Exchange[], committed = true) =>
  Effect.gen(function* run() {
    let hides = 0;
    const read = scriptedRead(answers);
    const fiber = yield* runDisclosureChecks({
      categoryId,
      childCategoryId,
      hidden,
      hide: Effect.sync(() => {
        hides += 1;
        return committed;
      }),
      query,
      read,
      tally: newTally(),
      timeout: Duration.seconds(3),
      visible,
    }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp), Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(60));
    yield* Fiber.join(fiber);
    const recorder = yield* ProofRecorder;
    expect((yield* recorder.checks).map(({ step }) => step)).not.toContain(
      'disclosure: the same answers for a company',
    );
    return {
      hides,
      needs: yield* recorder.needsOnDev,
      verdicts: (yield* recorder.checks).map(({ verdict }) => verdict),
    };
  });

it.effect('passes Guest answers that count only the visible Products after the rule', () =>
  Effect.gen(function* disclosed() {
    const { hides, needs, verdicts } = yield* runScripted([
      listing([...visible, hidden], 3, 2),
      // The rule is not applied yet: waited out until the answer counts only what stays visible.
      listing([...visible, hidden], 3, 2),
      listing(visible, 2, 2),
      listing(visible, 2, 2),
      full(visible),
    ]);
    expect(hides).toBe(1);
    expect(verdicts).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
    expect(needs).toEqual([]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a total or bucket that still counts the hidden Product once its hit is gone', () =>
  Effect.gen(function* leaks() {
    const { verdicts } = yield* runScripted([
      listing([...visible, hidden], 3, 2),
      ...Array.from({ length: 3 }, () => listing(visible, 3, 2)),
      ...Array.from({ length: 3 }, () => listing(visible, 2, 2, 3)),
      ...Array.from({ length: 3 }, () => full(visible, 3)),
    ]);
    expect(verdicts).toEqual(['PASS', 'FAIL', 'FAIL', 'FAIL']);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a header or a hit name that leaks the hidden Product after the rule hides it', () =>
  Effect.gen(function* sharedLeakCheck() {
    const headerLeak = { ...listing(visible, 2, 2), headers: [['x-ontos-debug', hidden] as const] };
    const fullBodyLeak: Exchange = {
      ...full(visible),
      body: JSON.stringify({
        categories: { items: [], state: 'ready' },
        content: { items: [], state: 'ready' },
        groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
        products: { items: visible.map((id) => ({ ...hit(id), name: hidden })), total: visible.length },
        state: 'results',
      }),
    };
    const { verdicts } = yield* runScripted([
      listing([...visible, hidden], 3, 2),
      ...Array.from({ length: 3 }, () => headerLeak),
      ...Array.from({ length: 3 }, () => listing(visible, 2, 2)),
      ...Array.from({ length: 3 }, () => fullBodyLeak),
    ]);
    expect(verdicts).toEqual(['PASS', 'FAIL', 'PASS', 'FAIL']);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('never hides a Product the storefront did not serve first, nor judges answers without the rule', () =>
  Effect.gen(function* notServed() {
    const neverServed = yield* runScripted(Array.from({ length: 3 }, () => listing(visible, 2, 2)));
    expect(neverServed.hides).toBe(0);
    expect(neverServed.verdicts).toEqual(['FAIL', 'BLOCKED']);
    const refused = yield* runScripted([listing([...visible, hidden], 3, 2)], false);
    expect(refused.verdicts.slice(2)).toEqual(['PASS', 'BLOCKED']);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('judges Full Search Products only from a complete group with an explicit total', () =>
  Effect.sync(() => {
    expect(judgeFullProducts(full(visible), visible).verdict).toBe('PASS');
    expect(judgeFullProducts(full([...visible, hidden]), visible).verdict).toBe('FAIL');
    expect(judgeFullProducts(full(visible, 3), visible).verdict).toBe('FAIL');
    expect(
      judgeFullProducts(
        answer({
          categories: { items: [], state: 'ready' },
          content: { items: [], state: 'ready' },
          groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
          products: { items: visible.map(hit) },
          state: 'results',
        }),
        visible,
      ).verdict,
    ).toBe('FAIL');
  }),
);
