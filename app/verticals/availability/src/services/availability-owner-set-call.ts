import type { CallOutcome } from '@app/core-runtime/sdk';
import { INVENTORY_READ_ITEMS_MAXIMUM } from '@app/inventory/launch-scope';
import { Array as Arr, Effect, Predicate, Result } from 'effect';

/** How many calls of one kind a Read has under way at one owner. */
export const OWNER_CALL_CONCURRENCY = 4;

export const ok = <Value>(value: Value): CallOutcome<Value> => ({ _tag: 'Ok', value });

export const mapAnswer = <Value, Answer>(
  outcome: CallOutcome<Value>,
  answer: (value: Value) => Answer,
): CallOutcome<Answer> => (Predicate.isTagged(outcome, 'Ok') ? ok(answer(outcome.value)) : outcome);

/** The one answer to a question several askers share, as each of them reads it. */
export const sameAnswerForAll = <Value>(
  askers: readonly unknown[],
  outcome: CallOutcome<Value>,
): CallOutcome<readonly CallOutcome<Value>[]> => mapAnswer(outcome, (answer) => askers.map(() => ok(answer)));

/** Only what is the same question may rest on one call. */
export const sameQuestions = <Question>(
  questions: readonly Question[],
  same: (left: Question, right: Question) => boolean,
): readonly Arr.NonEmptyReadonlyArray<Question>[] => {
  const groups: Arr.NonEmptyArray<Question>[] = [];
  for (const question of questions) {
    const group = groups.find(([first]) => same(first, question));
    if (group === undefined) {
      groups.push([question]);
    } else {
      group.push(question);
    }
  }
  return groups;
};

/** One owner read for several askers: one outcome each, in the order asked. */
export type AskOwnerTogether<Asker, Answer> = (
  askers: Arr.NonEmptyReadonlyArray<Asker>,
) => Effect.Effect<CallOutcome<readonly CallOutcome<Answer>[]>>;

/**
 * Puts the questions of several askers in one owner read and hands each asker its own outcome. Only an answer is
 * shared: when the read answers nothing, or not one item per asker, each asker asks alone and keeps what it is told.
 */
export const askTogether = Effect.fnUntraced(function* askTogether<Asker, Answer>(
  askers: readonly Asker[],
  ask: AskOwnerTogether<Asker, Answer>,
  askersMaximum: number = INVENTORY_READ_ITEMS_MAXIMUM,
): Effect.fn.Return<(asker: Asker) => CallOutcome<Answer>> {
  const outcomes = new Map<Asker, CallOutcome<Answer>>();
  const settle = (part: readonly Asker[], together: CallOutcome<readonly CallOutcome<Answer>[]>): void => {
    for (const [index, asker] of part.entries()) {
      const own = Predicate.isTagged(together, 'Ok') ? together.value[index] : together;
      if (own !== undefined) {
        outcomes.set(asker, own);
      }
    }
  };
  yield* Effect.forEach(
    Arr.chunksOf(askers, askersMaximum),
    Effect.fnUntraced(function* askPart(part) {
      const together = yield* ask(part);
      if (part.length === 1 || (Predicate.isTagged(together, 'Ok') && together.value.length === part.length)) {
        settle(part, together);
        return;
      }
      yield* Effect.forEach(part, (asker) => ask([asker]).pipe(Effect.map((alone) => settle([asker], alone))), {
        concurrency: OWNER_CALL_CONCURRENCY,
        discard: true,
      });
    }),
    { concurrency: OWNER_CALL_CONCURRENCY, discard: true },
  );
  return (asker) => outcomes.get(asker) ?? { _tag: 'NotFound', reason: 'The owner answered nothing about the item' };
});

interface OwnerSetRead<Question, Answer> {
  readonly ask: AskOwnerTogether<Question, Answer>;
  /** How many questions the owner answers in one read. */
  readonly askersMaximum: number;
  /** Whether two questions may rest on one read. */
  readonly same: (left: Question, right: Question) => boolean;
}

/**
 * One owner read for all questions of a round that may rest on the same call, and each question's own outcome in the
 * order asked. What the outcome means is left to whoever asked.
 */
export const outcomesForSet = Effect.fnUntraced(function* outcomesForSet<Question, Answer>(
  questions: readonly Question[],
  { ask, askersMaximum, same }: OwnerSetRead<Question, Answer>,
) {
  const outcomes = yield* Effect.forEach(
    sameQuestions(questions, same),
    Effect.fnUntraced(function* askGroup(askers) {
      const outcomeFor = yield* askTogether(askers, ask, askersMaximum);
      return askers.map((asker) => [asker, outcomeFor(asker)] as const);
    }),
    { concurrency: OWNER_CALL_CONCURRENCY },
  );
  const byAsker = new Map(outcomes.flat());
  return questions.flatMap((question) => {
    const outcome = byAsker.get(question);
    return outcome === undefined ? [] : [Result.succeed(outcome)];
  });
});
