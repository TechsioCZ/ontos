import { Duration, Effect, Fiber } from 'effect';
import { HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { branchQuestions, runCategoryMoveChecks } from './category-moves.mts';
import type { Exchange, JsonBody } from './http.mts';
import { newTally } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import { judgeListing } from './settle.mts';

/*
 * Direct Category versus the whole branch, and a Category move without a Product edit (#1684, #1686), judged from the
 * answers DEV could give: the parent's browse must hold its child's Product, the counts must follow the move, and an
 * answer still showing the old tree is waited out to the bound and then fails.
 */

const inChild = '2f6d0b64-4a4e-4e43-9a51-3c3f7a1d2b01';
const inParent = '8c1e5f2a-9b3d-4c7e-8f60-1a2b3c4d5e6f';
const tree = {
  child: '11111111-1111-4111-8111-111111111111',
  other: '22222222-2222-4222-8222-222222222222',
  parent: '33333333-3333-4333-8333-333333333333',
};
const query = 'alfazkabcdefghijeb';

const hit = (productId: string) => ({
  link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
  matches: [],
  name: `Šroubovák nerezový ${query}`,
  productId,
});
/** One complete page of these Products with these Category bucket counts. */
const page = (ids: readonly string[], counts: Readonly<Record<string, number>>): Exchange => ({
  body: JSON.stringify({
    facets: {
      items: [
        {
          key: { kind: 'category' },
          kind: 'values',
          values: Object.entries(counts).map(([categoryId, count]) => ({
            count,
            value: { categoryId, kind: 'category' },
          })),
        },
      ],
      state: 'ready',
    },
    items: ids.map(hit),
    sort: 'RELEVANCE',
    state: 'results',
    total: ids.length,
  }),
  elapsedMs: 1,
  status: 200,
});

const BEFORE = [
  page([inChild, inParent], { [tree.child]: 2, [tree.parent]: 2 }),
  // Prospective counts under a Category filter: adding the parent (OR) would answer both Products.
  page([inChild, inParent], { [tree.child]: 2, [tree.parent]: 2 }),
  page([], {}),
  page([inChild, inParent], { [tree.child]: 2, [tree.parent]: 2 }),
];
const AFTER = [
  page([inChild, inParent], { [tree.child]: 2, [tree.other]: 2, [tree.parent]: 1 }),
  page([inParent], { [tree.other]: 2, [tree.parent]: 1 }),
  page([inChild, inParent], { [tree.child]: 2, [tree.other]: 2 }),
  page([inChild, inParent], { [tree.child]: 2 }),
];

const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

const scripted = (answers: Exchange[]) => {
  const asked: JsonBody[] = [];
  const read: GuestRead = (_route, body) =>
    Effect.suspend(() => {
      asked.push(body);
      const next = answers.shift();
      return next === undefined ? Effect.die('Unexpected question') : Effect.succeed(next);
    });
  return { asked, read };
};

const runScripted = (answers: Exchange[], committed = true) =>
  Effect.gen(function* run() {
    let moved = 0;
    const { asked, read } = scripted(answers);
    const fiber = yield* runCategoryMoveChecks({
      inChild,
      inParent,
      move: Effect.sync(() => {
        moved += 1;
        return committed;
      }),
      query,
      read,
      tally: newTally(),
      timeout: Duration.seconds(5),
      tree,
    }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp), Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(60));
    yield* Fiber.join(fiber);
    const checks = yield* (yield* ProofRecorder).checks;
    return { asked, checks, moved, verdicts: checks.map(({ verdict }) => verdict) };
  });

it.effect('passes the whole branch before the move and the new branches after it', () =>
  Effect.gen(function* moves() {
    const { asked, moved, verdicts } = yield* runScripted([...BEFORE, ...AFTER]);
    expect(moved).toBe(1);
    expect(verdicts).toEqual(Array.from({ length: 8 }, () => 'PASS'));
    expect(asked[0]).toEqual({ facets: true, filters: { categoryIds: [tree.parent] }, limit: 24, locale: 'cs' });
    expect(asked[3]).toEqual({ facets: true, limit: 24, locale: 'cs', query });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('waits for the moved branch and fails an answer that keeps the old counts to the bound', () =>
  Effect.gen(function* stale() {
    const old = page([inChild, inParent], { [tree.child]: 2, [tree.parent]: 2 });
    const waited = yield* runScripted([...BEFORE, old, ...AFTER]);
    expect(waited.verdicts).toEqual(Array.from({ length: 8 }, () => 'PASS'));
    const { verdicts } = yield* runScripted([...BEFORE, ...Array.from({ length: 5 }, () => old), ...AFTER.slice(1)]);
    expect(verdicts.slice(8)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'PASS', 'PASS', 'PASS']);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('blocks the move when the branch is wrong before it and never moves a Category it could not judge', () =>
  Effect.gen(function* wrongBefore() {
    // The parent's browse holds only its direct Product: DIRECT was served where the branch (SUBTREE) was asked.
    const direct = page([inParent], { [tree.parent]: 1 });
    const { moved, verdicts } = yield* runScripted([...Array.from({ length: 5 }, () => direct), ...BEFORE.slice(1)]);
    expect(moved).toBe(0);
    expect(verdicts).toEqual(['FAIL', 'PASS', 'PASS', 'PASS', 'BLOCKED']);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('judges counts exactly: a missing bucket is zero and an over-count fails', () =>
  Effect.sync(() => {
    const { before } = branchQuestions({ inChild, inParent, query, tree });
    const word = before.at(3);
    expect(word === undefined ? 'none' : judgeListing(BEFORE.at(3) ?? page([], {}), word.expected).verdict).toBe(
      'PASS',
    );
    const overCounted = page([inChild, inParent], { [tree.child]: 2, [tree.parent]: 3 });
    expect(word === undefined ? 'none' : judgeListing(overCounted, word.expected).verdict).toBe('FAIL');
    // A page with more to come never proves membership.
    const partial: Exchange = {
      body: JSON.stringify({
        items: [hit(inChild)],
        nextCursor: 'more',
        sort: 'RELEVANCE',
        state: 'results',
        total: 2,
      }),
      elapsedMs: 1,
      status: 200,
    };
    expect(judgeListing(partial, { productIds: [inChild] }).verdict).toBe('FAIL');
  }),
);

for (const duplicate of [true, false]) {
  it.effect(`rejects two assignment paths as two ${duplicate ? 'hits' : 'counts'}`, () =>
    Effect.gen(function* paths() {
      const wrong = page(duplicate ? [inChild, inParent, inParent] : [inChild, inParent], {
        [tree.parent]: duplicate ? 2 : 3,
      });
      const { checks, moved } = yield* runScripted([...Array.from({ length: 5 }, () => wrong), ...BEFORE.slice(1)]);
      expect(moved).toBe(0);
      expect(checks[0]).toMatchObject({
        step: 'category branch: the parent lists and counts each Product once across assignment paths',
        verdict: 'FAIL',
      });
    }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
  );
}
