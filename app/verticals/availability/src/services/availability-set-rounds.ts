import { Array as Arr, Deferred, Effect, Exit, Option } from 'effect';
import type { Result, Scope } from 'effect';

/** Asks owners for several items at once: one settled answer per question, in the order asked. */
export type AnswerTogether<Question, Answer, Failure> = (
  questions: readonly Question[],
) => Effect.Effect<readonly Result.Result<Answer, Failure>[]>;

export interface AvailabilitySetRounds {
  /** Outside a set, every question is put on its own. */
  readonly askTogether: <Question, Answer, Failure>(
    answer: AnswerTogether<Question, Answer, Failure>,
  ) => (question: Question) => Effect.Effect<Answer, Failure>;
  readonly forItems: <Item, Answer, Failure, Services>(
    items: readonly Item[],
    answerItem: (item: Item) => Effect.Effect<Answer, Failure, Services>,
  ) => Effect.Effect<readonly Answer[], Failure, Services>;
}

interface Asker<Question, Answer, Failure> {
  readonly question: Question;
  readonly settled: Deferred.Deferred<Option.Option<Result.Result<Answer, Failure>>>;
}

/** The items being answered: how many are still at work, and how many of those wait for a round. */
interface Gathering {
  asking: number;
  readonly scope: Scope.Scope;
  unanswered: number;
}

interface Rounds {
  gathering: Option.Option<Gathering>;
  /** For each kind of question: takes whoever waits for it now, and the round that answers them. */
  readonly kinds: ((scope: Scope.Scope) => Effect.Effect<void>)[];
}

const nobodyAsks = Option.none<Gathering>();

const beginWhenAllAsked = ({ kinds }: Rounds, present: Gathering) =>
  Effect.suspend(() => {
    if (present.asking === 0 || present.asking < present.unanswered) {
      return Effect.void;
    }
    present.asking = 0;
    // All are taken before any round begins: whoever asks once a round has answered belongs to the next.
    const begun = kinds.map((take) => take(present.scope));
    return Effect.all(begun, { concurrency: 1, discard: true });
  });

const askAlone = <Question, Answer, Failure>(answer: AnswerTogether<Question, Answer, Failure>, question: Question) =>
  answer([question]).pipe(
    Effect.flatMap(([only]) =>
      only === undefined ? Effect.die('A question put on its own was not answered') : Effect.fromResult(only),
    ),
  );

/** The round belongs to the set, not to the item that happened to ask last. Every asker is told how it ended. */
const beginRound = <Question, Answer, Failure>(
  answer: AnswerTogether<Question, Answer, Failure>,
  askers: readonly Asker<Question, Answer, Failure>[],
  scope: Scope.Scope,
) => {
  const tell = (exit: Exit.Exit<readonly Result.Result<Answer, Failure>[]>) =>
    Effect.forEach(
      askers,
      ({ settled }, index) =>
        Deferred.succeed(settled, Exit.isSuccess(exit) ? Option.fromUndefinedOr(exit.value[index]) : Option.none()),
      { concurrency: 1, discard: true },
    );
  return answer(askers.map(({ question }) => question)).pipe(
    Effect.onExit(tell),
    Effect.forkIn(scope, { startImmediately: true }),
    Effect.asVoid,
  );
};

const oneKind = <Question, Answer, Failure>(rounds: Rounds, answer: AnswerTogether<Question, Answer, Failure>) => {
  let waiting: Asker<Question, Answer, Failure>[] = [];
  rounds.kinds.push((scope) => {
    const askers = waiting;
    waiting = [];
    return askers.length === 0 ? Effect.void : beginRound(answer, askers, scope);
  });
  /** An item that is gone before its round began takes its question with it. */
  const withdraw = (asker: Asker<Question, Answer, Failure>, present: Gathering) =>
    Effect.sync(() => {
      if (waiting.includes(asker)) {
        waiting = waiting.filter((other) => other !== asker);
        present.asking -= 1;
      }
    });
  return (question: Question, present: Gathering) =>
    // Uninterruptible between asking and guarding it, so nobody waits for an item that is gone.
    Effect.uninterruptibleMask((restore) => {
      const asker: Asker<Question, Answer, Failure> = { question, settled: Deferred.makeUnsafe() };
      waiting.push(asker);
      present.asking += 1;
      return beginWhenAllAsked(rounds, present).pipe(
        Effect.andThen(restore(Deferred.await(asker.settled))),
        Effect.onInterrupt(() => withdraw(asker, present)),
        Effect.flatMap(Option.match({ onNone: () => restore(askAlone(answer, question)), onSome: Effect.fromResult })),
      );
    });
};

/** Answers one item and takes it out of the gathering, so that nobody waits for a question it will not ask. */
const answerAndLeave = <Answer, Failure, Services>(
  rounds: Rounds,
  present: Gathering,
  answering: Effect.Effect<Answer, Failure, Services>,
) =>
  answering.pipe(
    Effect.onExit((exit) => {
      present.unanswered -= 1;
      // A failed or interrupted item ends the whole set; nothing more is worth asking.
      return Exit.isSuccess(exit) ? beginWhenAllAsked(rounds, present) : Effect.void;
    }),
  );

const asksOfOneKind = <Question, Answer, Failure>(
  rounds: Rounds,
  answer: AnswerTogether<Question, Answer, Failure>,
) => {
  const askInRound = oneKind(rounds, answer);
  return (question: Question) =>
    Effect.suspend(() =>
      Option.match(rounds.gathering, {
        onNone: () => askAlone(answer, question),
        onSome: (present) => askInRound(question, present),
      }),
    );
};

/**
 * Items that take their steps together. Core lets one Read make 64 owner calls. Each item makes three of its own and a
 * step makes the rest once for all, so twelve items need 48 and leave room to read a changed one again. More at once
 * would spend the calls on beginnings and prove no item.
 */
const ITEMS_TOGETHER = 12;

const gather = <Item, Answer, Failure, Services>(
  rounds: Rounds,
  items: readonly Item[],
  answerItem: (item: Item) => Effect.Effect<Answer, Failure, Services>,
) =>
  Effect.scopedWith((scope) => {
    const present: Gathering = { asking: 0, scope, unanswered: items.length };
    rounds.gathering = Option.some(present);
    // Every item has to be at work: one that never started would keep all others waiting for its question.
    return Effect.forEach(items, (item) => answerAndLeave(rounds, present, answerItem(item)), {
      concurrency: ITEMS_TOGETHER,
    });
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        rounds.gathering = nobodyAsks;
      }),
    ),
  );

/**
 * The items of one set take the same steps. A round begins only once every item still at work has asked its question, so
 * whatever the owners answer was read after each asker asked; an item that asks later waits for the next round and is
 * read again. No answer outlives its round.
 *
 * Only an answer is shared. When a round dies or is interrupted, each of its askers puts its own question.
 *
 * Create one per Read. It must not outlive it.
 */
export const openAvailabilitySetRounds = (): AvailabilitySetRounds => {
  const rounds: Rounds = { gathering: nobodyAsks, kinds: [] };
  return {
    askTogether: (answer) => asksOfOneKind(rounds, answer),
    forItems: (items, answerItem) =>
      Effect.forEach(Arr.chunksOf(items, ITEMS_TOGETHER), (together) => gather(rounds, together, answerItem), {
        concurrency: 1,
      }).pipe(Effect.map((answers) => answers.flat())),
  };
};
