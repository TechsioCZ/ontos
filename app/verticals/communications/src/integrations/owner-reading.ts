import { Context, Data, Effect, HashMap, Option, Ref } from 'effect';

import { resourceRefKey } from '../domain/catalog/vocabulary.ts';
import type { CommunicationResourceRef } from '../domain/catalog/vocabulary.ts';
import type { OriginalRecipientBinding } from '../domain/recipient/original-binding.ts';

/** An owner that did not answer a question of this reading. */
export class OwnerAnswerUnavailable extends Data.TaggedError('OwnerAnswerUnavailable') {}

/**
 * ONE reading of the owners about one recipient (#1617): the stretch of work inside which identical owner questions are the
 * same question. A reading lives only in the fiber that runs it, so a later evaluation, the final reading, a redelivery and a
 * restart each start a new one and ask again.
 */
interface OwnerReading {
  /**
   * How the source evidenced that recipient: its original contact and scope. An owner whose question is not answered by
   * the recipient alone (the invitation owner, #1405) builds it from these; absent when no one binding can be named.
   */
  readonly original?: Pick<OriginalRecipientBinding, 'originalContact' | 'scope'>;
  readonly recipientRef: CommunicationResourceRef;
}

/** The reading in progress; an owner adapter reads it to know what it may share. None outside a reading. */
export const CurrentOwnerReading = Context.Reference<Option.Option<OwnerReading>>(
  '@app/communications/integrations/owner-reading/CurrentOwnerReading',
  { defaultValue: () => Option.none() },
);

/** What the reading in progress has already asked; it goes with the reading, so nothing outlives the evaluation. */
type AskedQuestions = Ref.Ref<HashMap.HashMap<string, Effect.Effect<unknown, OwnerAnswerUnavailable>>>;
const CurrentAskedQuestions = Context.Reference<Option.Option<AskedQuestions>>(
  '@app/communications/integrations/owner-reading/CurrentAskedQuestions',
  { defaultValue: () => Option.none() },
);

/** Runs a program as one new reading: every execution gets its own, never the one of an earlier run. */
export const withOwnerReading =
  (reading: OwnerReading) =>
  <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) =>
    program.pipe(
      Effect.updateService(CurrentOwnerReading, () => Option.some(reading)),
      Effect.updateService(CurrentAskedQuestions, () =>
        HashMap.empty<string, Effect.Effect<unknown, OwnerAnswerUnavailable>>().pipe(Ref.makeUnsafe, Option.some),
      ),
    );

/**
 * The reading of one intake decision: of the one recipient its request names. A request that names several has no one
 * recipient to read about, so nothing is shared in it and every adapter asks for itself. How the recipient was bound is
 * carried only when the request binds it once.
 */
export const withSoleRecipientReading =
  (bindings: readonly Pick<OriginalRecipientBinding, 'originalContact' | 'recipientRef' | 'scope'>[]) =>
  <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) => {
    const [first, ...others] = bindings;
    if (
      first === undefined ||
      !others.every(({ recipientRef }) => resourceRefKey(recipientRef) === resourceRefKey(first.recipientRef))
    ) {
      return program;
    }
    const reading = { recipientRef: first.recipientRef };
    return withOwnerReading(others.length === 0 ? { ...reading, original: first } : reading)(program);
  };

/**
 * One owner question that two adapters of one owner share inside a reading (#1632): the first asker asks, every later asker of
 * the SAME question in the SAME reading gets that one answer, or the one failure to answer. Each asker still reads the raw
 * answer itself. Outside a reading every asker asks for itself.
 */
export const askOncePerReading = Effect.fn('CommunicationsOwnerReading.askOnce')(function* askOnce(
  question: string,
  ask: Effect.Effect<unknown, OwnerAnswerUnavailable>,
) {
  const questions = yield* CurrentAskedQuestions;
  if (Option.isNone(questions)) {
    return yield* ask;
  }
  const once = yield* Effect.cached(ask);
  // looked up and recorded in one atomic step, so two concurrent askers can never both become the first
  const answer = yield* Ref.modify(questions.value, (asked) =>
    asked.pipe(
      HashMap.get(question),
      Option.match({
        onNone: () => [once, HashMap.set(asked, question, once)] as const,
        onSome: (known) => [known, asked] as const,
      }),
    ),
  );
  return yield* answer;
});
