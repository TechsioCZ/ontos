import { Deferred, Effect, Exit, Option, Ref } from 'effect';

import type { AccessCheckItem, AccessCheckResult, DecisionCheckPort } from '../decision/engine.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';
import type { AccessDecisionUnavailable } from '../decision/errors.ts';

/**
 * One `CheckBulkPermissions` snapshot shared by a fixed set of list evaluations.
 *
 * Every participant runs the engine's own list path unchanged; its engine port is the participant's
 * view of this snapshot. A participant's first question is held until every participant has either
 * asked its first question or finished without one, then all questions travel as ONE engine call and
 * each participant receives exactly the answers to its own items, in its own order. The engine
 * therefore decides every unit against the same graph revision, and each unit's answer is the one
 * `list` gives for it alone.
 *
 * A failed or short engine answer is an unavailable engine for every participant (O48b): nobody
 * gets another participant's answers, and nobody is answered from a partial snapshot. A question a
 * participant asks after it already asked or finished is asked of the engine on its own, exactly as
 * `list` would ask it.
 *
 * When the held questions carry no item at all (nobody asked, or only empty questions were held), no
 * engine call is made and every held question is answered with an empty list, exactly as `list`
 * makes no engine call when it has no item.
 */
export interface SharedCheckSnapshot {
  /** Marks the participant as done; a participant that never asked releases the others. */
  readonly finish: (participant: number) => Effect.Effect<void>;
  /** The engine port of one participant. */
  readonly portOf: (participant: number) => DecisionCheckPort;
}

type CheckAnswer = Exit.Exit<readonly AccessCheckResult[], AccessDecisionUnavailable>;

interface HeldQuestion {
  readonly answer: Deferred.Deferred<readonly AccessCheckResult[], AccessDecisionUnavailable>;
  /** The projection token the participant asks at least as fresh as (one request, so one tenant). */
  readonly atLeastAsFresh: string | undefined;
  readonly items: readonly AccessCheckItem[];
  readonly participant: number;
}

interface SnapshotState {
  /** Participants that have neither asked their first question nor finished. */
  readonly open: ReadonlySet<number>;
  readonly questions: readonly HeldQuestion[];
}

/** What one participant's turn leaves its fiber to do. */
interface SnapshotTurn {
  /** False when the participant had already left: its question is asked of the engine on its own. */
  readonly joined: boolean;
  /** The held questions, when this turn closed the snapshot and its fiber must ask them. */
  readonly take: Option.Option<readonly HeldQuestion[]>;
}

const NOT_JOINED: SnapshotTurn = { joined: false, take: Option.none() };

/** Removes one participant from the open set; the last one to leave takes the snapshot. */
const leave = (
  state: SnapshotState,
  participant: number,
  question?: HeldQuestion,
): readonly [SnapshotTurn, SnapshotState] => {
  if (!state.open.has(participant)) {
    return [NOT_JOINED, state];
  }
  const open = new Set(state.open);
  open.delete(participant);
  const questions = question === undefined ? state.questions : [...state.questions, question];
  return open.size > 0
    ? [
        { joined: true, take: Option.none() },
        { open, questions },
      ]
    : [
        { joined: true, take: Option.some(questions) },
        { open, questions: [] },
      ];
};

/** The shared answer cut back into each question's own answers, in the order the questions were asked. */
const answersByQuestion = (
  results: readonly AccessCheckResult[],
  questions: readonly HeldQuestion[],
): readonly (readonly AccessCheckResult[])[] => {
  const answers: (readonly AccessCheckResult[])[] = [];
  let start = 0;
  for (const { items } of questions) {
    answers.push(results.slice(start, start + items.length));
    start += items.length;
  }
  return answers;
};

/** Each question's answer: its own slice, or the same unavailable engine for everybody. */
const outcomesOf = (shared: CheckAnswer, questions: readonly HeldQuestion[], asked: number): readonly CheckAnswer[] => {
  if (Exit.isFailure(shared)) {
    return questions.map(() => shared);
  }
  if (shared.value.length !== asked) {
    const short: CheckAnswer = Exit.fail(
      accessDecisionUnavailable('The authorization engine did not answer every list item'),
    );
    return questions.map(() => short);
  }
  return answersByQuestion(shared.value, questions).map((answers): CheckAnswer => Exit.succeed(answers));
};

/**
 * Asks the shared question and answers every held participant. It is uninterruptible: the others
 * wait on these answers, so an interrupted taker must still release them.
 */
const takeSnapshot = Effect.fn('SharedCheckSnapshot.take')(function* takeSnapshotProgram(
  check: DecisionCheckPort,
  held: readonly HeldQuestion[],
) {
  const questions = held.toSorted((left, right) => left.participant - right.participant);
  const items = questions.flatMap((question) => question.items);
  // One token when every participant asked as of the same one; tokens of two tenants (or of a write that
  // landed between two participants' reads) cannot be ordered, so the snapshot is then fully consistent.
  const tokens = new Set(questions.map((question) => question.atLeastAsFresh));
  const [atLeastAsFresh] = tokens.size === 1 ? tokens : [undefined];
  const noAnswers: CheckAnswer = Exit.succeed([]);
  const shared = items.length === 0 ? noAnswers : yield* Effect.exit(check.checkBulk(items, atLeastAsFresh));
  const outcomes = outcomesOf(shared, questions, items.length);
  yield* Effect.forEach(questions, (question, index) => Deferred.done(question.answer, outcomes[index] ?? shared), {
    concurrency: 1,
    discard: true,
  });
}, Effect.uninterruptible);

/** Closes the snapshot when this turn was the last one to leave. */
const takeIfLast = (check: DecisionCheckPort, turn: SnapshotTurn): Effect.Effect<void> =>
  Option.match(turn.take, { onNone: () => Effect.void, onSome: (held) => takeSnapshot(check, held) });

const askShared = Effect.fn('SharedCheckSnapshot.ask')(function* askSharedProgram(params: {
  readonly atLeastAsFresh: string | undefined;
  readonly check: DecisionCheckPort;
  readonly items: readonly AccessCheckItem[];
  readonly participant: number;
  readonly state: Ref.Ref<SnapshotState>;
}) {
  const { atLeastAsFresh, check, items, participant } = params;
  const answer = yield* Deferred.make<readonly AccessCheckResult[], AccessDecisionUnavailable>();
  const turn = yield* Ref.modify(params.state, (current) =>
    leave(current, participant, { answer, atLeastAsFresh, items, participant }),
  );
  if (!turn.joined) {
    return yield* check.checkBulk(items, atLeastAsFresh);
  }
  yield* takeIfLast(check, turn);
  return yield* Deferred.await(answer);
});

const finishShared = Effect.fn('SharedCheckSnapshot.finish')(function* finishSharedProgram(
  check: DecisionCheckPort,
  state: Ref.Ref<SnapshotState>,
  participant: number,
) {
  const turn = yield* Ref.modify(state, (current) => leave(current, participant));
  yield* takeIfLast(check, turn);
});

/**
 * A snapshot for `participants` list evaluations (numbered from 0). Every participant must run
 * concurrently and must call `finish` when it ends, whatever its outcome, so the last one releases
 * the shared engine call.
 */
export const openSharedCheckSnapshot = Effect.fn('SharedCheckSnapshot.open')(function* openSharedCheckSnapshotProgram(
  check: DecisionCheckPort,
  participants: number,
) {
  const state = yield* Ref.make<SnapshotState>({
    open: new Set(Array.from({ length: participants }, (_unused, participant) => participant)),
    questions: [],
  });
  const snapshot: SharedCheckSnapshot = {
    finish: (participant) => finishShared(check, state, participant),
    portOf: (participant) => ({
      checkBulk: (items, atLeastAsFresh) => askShared({ atLeastAsFresh, check, items, participant, state }),
    }),
  };
  return snapshot;
});
