import { Effect } from 'effect';
import type { Duration } from 'effect';

import type { AvailabilityTally, GuestRead } from './outcomes.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { browseQuestion, judgeListing, recordSettled, settle, wordQuestion } from './settle.mts';
import type { ListingExpectation } from './settle.mts';

/*
 * Direct Category versus the whole Category branch, and a Category move without any Product edit (#1684, #1686): the
 * storefront Category filter means the selected Category and all its current descendants. The run's tree is
 * `parent` with `child` under it and an empty `other` branch; one run Product is assigned directly to `child`, another
 * to both Categories. Browsing `parent` and `child` must list both once each, `other` nothing, and the run word must
 * count each Category's branch. Then Catalog moves `child` under `other`, touching no Product: the old counts and
 * memberships must go and the new ones appear, within the freshness bound.
 */

export interface CategoryTree {
  readonly child: string;
  readonly other: string;
  readonly parent: string;
}

export interface CategoryMoveInput<R = never> {
  /** The run Product assigned directly to `child` only. */
  readonly inChild: string;
  /** The run Product assigned directly to `parent` and to `child`: two paths under `parent`. */
  readonly inParent: string;
  /** Moves `child` under `other`; answers whether Catalog committed it (its own check is already recorded). */
  readonly move: Effect.Effect<boolean, never, R>;
  readonly query: string;
  readonly read: GuestRead;
  readonly tally: AvailabilityTally;
  readonly timeout: Duration.Duration;
  readonly tree: CategoryTree;
}

interface Question {
  readonly body: ReturnType<typeof browseQuestion>;
  readonly expected: ListingExpectation;
  readonly step: string;
  readonly want: string;
}

const browse = (categoryId: string) => browseQuestion(STOREFRONT_LOCALE, [categoryId]);

/** Exactly these Products, the selected Category counting them (adding it again changes nothing). */
const selected = (categoryId: string, productIds: readonly string[]): ListingExpectation => ({
  categoryCounts: { [categoryId]: productIds.length },
  categoryFiltered: true,
  productIds,
});

/** What each question must answer while `child` hangs under `parent`, and after it moved under `other`. */
export const branchQuestions = (input: Pick<CategoryMoveInput, 'inChild' | 'inParent' | 'query' | 'tree'>) => {
  const { inChild, inParent, query, tree } = input;
  const children = [inChild, inParent];
  const ask = (step: string, body: Question['body'], expected: ListingExpectation, want: string): Question => ({
    body,
    expected,
    step: `category branch: ${step}`,
    want,
  });
  const before: readonly Question[] = [
    ask(
      'the parent lists and counts each Product once across assignment paths',
      browse(tree.parent),
      selected(tree.parent, [inChild, inParent]),
      'both run Products, counted once each under the parent (whole branch)',
    ),
    ask(
      'the child lists its direct assignments',
      browse(tree.child),
      selected(tree.child, children),
      'all Products assigned to the child once',
    ),
    ask(
      'the other branch is empty',
      browse(tree.other),
      { categoryFiltered: true, productIds: [] },
      'a complete empty page, total 0',
    ),
    ask(
      'the run word counts each branch',
      wordQuestion(STOREFRONT_LOCALE, query),
      {
        categoryCounts: { [tree.child]: 2, [tree.other]: 0, [tree.parent]: 2 },
        productIds: [inChild, inParent],
      },
      'parent 2, child 2, other 0',
    ),
  ];
  const after: readonly Question[] = [
    ask(
      'after the move the run word counts the new branches',
      wordQuestion(STOREFRONT_LOCALE, query),
      {
        categoryCounts: { [tree.child]: 2, [tree.other]: 2, [tree.parent]: 1 },
        productIds: [inChild, inParent],
      },
      'parent 1, child 2, other 2: the old counts gone without any Product edit',
    ),
    ask(
      'after the move the old parent keeps only its direct Product',
      browse(tree.parent),
      selected(tree.parent, [inParent]),
      'only the Product assigned to the parent itself',
    ),
    ask(
      'after the move the new parent lists the moved child’s Products',
      browse(tree.other),
      selected(tree.other, children),
      'all child Products, through its new parent',
    ),
    ask(
      'after the move the child keeps its direct assignments',
      browse(tree.child),
      selected(tree.child, children),
      'all direct child assignments',
    ),
  ];
  return { after, before };
};

const askAll = <R,>(input: CategoryMoveInput<R>, questions: readonly Question[]) =>
  Effect.forEach(
    questions,
    ({ body, expected, step, want }) =>
      settle(input.read, 'listing', body, (answer) => judgeListing(answer, expected), input.timeout, input.tally).pipe(
        Effect.tap((settled) => recordSettled(step, want, settled)),
        Effect.map((settled) => settled.judgement.verdict === 'PASS'),
      ),
    { discard: false },
  );

export const runCategoryMoveChecks = <R,>(input: CategoryMoveInput<R>) =>
  Effect.gen(function* categoryMoves() {
    const { after, before } = branchQuestions(input);
    const ready = yield* askAll(input, before);
    if (!ready.every(Boolean)) {
      yield* record(
        check('storefront', 'category branch: move of the child Category', 'BLOCKED', {
          expected: 'the branch answered as expected before the move',
        }),
      );
      return;
    }
    if (yield* input.move) {
      yield* askAll(input, after);
    }
  });
