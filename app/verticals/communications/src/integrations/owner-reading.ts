import { Context, Data, Effect, HashMap, Option, Ref } from 'effect';

import { resourceRefKey } from '../domain/catalog/vocabulary.ts';
import type { CommunicationResourceRef } from '../domain/catalog/vocabulary.ts';

/** An owner that did not answer a question of this reading. */
export class OwnerAnswerUnavailable extends Data.TaggedError('OwnerAnswerUnavailable') {}

/**
 * ONE reading of the owners about one recipient (#1617): the stretch of work inside which identical owner questions are the
 * same question. A reading lives only in the fiber that runs it, so a later evaluation, the final reading, a redelivery and a
 * restart each start a new one and ask again.
 */
interface OwnerReading {
  /** What this reading has already asked; it goes with the reading, so nothing outlives the evaluation. */
  readonly asked: Ref.Ref<HashMap.HashMap<string, Effect.Effect<unknown, OwnerAnswerUnavailable>>>;
  readonly recipientRef: CommunicationResourceRef;
}

/** The reading in progress; an owner adapter reads it to know what it may share. None outside a reading. */
export const CurrentOwnerReading = Context.Reference<Option.Option<OwnerReading>>(
  '@app/communications/integrations/owner-reading/CurrentOwnerReading',
  { defaultValue: () => Option.none() },
);

/** Runs a program as one new reading: every execution gets its own, never the one of an earlier run. */
export const withOwnerReading = ({ recipientRef }: Pick<OwnerReading, 'recipientRef'>) =>
  Effect.updateService(CurrentOwnerReading, () =>
    Option.some<OwnerReading>({ asked: Ref.makeUnsafe(HashMap.empty()), recipientRef }),
  );

/**
 * The reading of one intake decision: of the one recipient its request names. A request that names several has no one
 * recipient to read about, so nothing is shared in it and every adapter asks for itself.
 */
export const withSoleRecipientReading =
  (recipientRefs: readonly CommunicationResourceRef[]) =>
  <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) => {
    const [first, ...others] = recipientRefs;
    return first !== undefined && others.every((ref) => resourceRefKey(ref) === resourceRefKey(first))
      ? withOwnerReading({ recipientRef: first })(program)
      : program;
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
  const reading = yield* CurrentOwnerReading;
  if (Option.isNone(reading)) {
    return yield* ask;
  }
  const once = yield* Effect.cached(ask);
  // looked up and recorded in one atomic step, so two concurrent askers can never both become the first
  const answer = yield* Ref.modify(reading.value.asked, (asked) =>
    Option.match(HashMap.get(asked, question), {
      onNone: () => [once, HashMap.set(asked, question, once)] as const,
      onSome: (known) => [known, asked] as const,
    }),
  );
  return yield* answer;
});
