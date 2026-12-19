import { Clock, Context, Deferred, Effect, Option } from 'effect';

/*
 * What one build, or one confirmation of a context, asks an owner once (#2244). An owner answer that two reads of the
 * same scope would ask for again is kept for the rest of that scope, and only for it: a scope is made fresh per build, so
 * nothing is taken over into another build, Tenant or confirmation. An answer is kept only as far as the owner states it
 * holds (`bound`, the instant the owner gave); a clock never decides how long it stays. Only an answer the caller names
 * keepable is kept: a failure or an answer that proves nothing is asked again by the next read.
 *
 * Reads of one key that overlap wait for the one in flight instead of asking again, because the builders ask the owners
 * with a bounded concurrency. Without a scope every read goes to the owner, as it did before.
 */

interface Kept<Answer> {
  /** The epoch millisecond until which the owner states the answer holds; none where the owner states no bound. */
  readonly bound: number | undefined;
  readonly value: Answer;
}

type Outcome<Answer> = Option.Option<Kept<Answer>>;
type Entries<Answer> = Map<string, Deferred.Deferred<Outcome<Answer>>>;

export interface ReadMemo<Answer> {
  /** Whether a scope is open, so a read ahead of the questions has something to keep its answers for. */
  readonly active: Effect.Effect<boolean>;
  /** `Option.some(bound)` keeps an answer until the owner's bound (none stated: for the scope); `Option.none()` keeps nothing. */
  readonly run: <Failure, Requirements>(
    key: string,
    read: Effect.Effect<Answer, Failure, Requirements>,
    keep: (answer: Answer) => Option.Option<number | undefined>,
  ) => Effect.Effect<Answer, Failure, Requirements>;
  /** The effect with a fresh scope of this memo: nothing is kept from before it and nothing outlives it. */
  readonly scoped: <Success, Failure, Requirements>(
    effect: Effect.Effect<Success, Failure, Requirements>,
  ) => Effect.Effect<Success, Failure, Requirements>;
  /** An answer that a batch read gave for the key, so the reads of that key in this scope do not ask again. */
  readonly seed: (key: string, answer: Answer, bound: number | undefined) => Effect.Effect<void>;
}

const heldAt = <Answer>(kept: Kept<Answer>, now: number) => kept.bound === undefined || kept.bound > now;

/** The first completion of a read in flight stands; one that ended without an answer to keep leaves no entry behind. */
const settle = <Answer>(
  entries: Entries<Answer>,
  key: string,
  mine: Deferred.Deferred<Outcome<Answer>>,
  result: Outcome<Answer>,
) =>
  Deferred.succeed(mine, result).pipe(
    Effect.flatMap((first) =>
      first && Option.isNone(result) && entries.get(key) === mine
        ? Effect.sync(() => entries.delete(key))
        : Effect.void,
    ),
  );

const asked = Effect.fn('ReadMemo.asked')(function* asked<Answer, Failure, Requirements>(
  entries: Entries<Answer>,
  key: string,
  read: Effect.Effect<Answer, Failure, Requirements>,
  keep: (answer: Answer) => Option.Option<number | undefined>,
) {
  const held = entries.get(key);
  if (held !== undefined) {
    const kept = yield* Deferred.await(held);
    if (Option.isSome(kept) && heldAt(kept.value, yield* Clock.currentTimeMillis)) {
      return kept.value.value;
    }
    // What was kept is not valid any more, or nothing was: this read asks the owner for itself.
    if (entries.get(key) === held) {
      entries.delete(key);
    }
  }
  const mine = Deferred.makeUnsafe<Outcome<Answer>>();
  entries.set(key, mine);
  return yield* read.pipe(
    Effect.tap((answer) =>
      settle(
        entries,
        key,
        mine,
        Option.map(keep(answer), (bound) => ({ bound, value: answer })),
      ),
    ),
    // A read that ended in a failure or an interruption leaves nothing kept.
    Effect.onExit(() => settle(entries, key, mine, Option.none())),
  );
});

export const readMemo = <Answer>(name: string): ReadMemo<Answer> => {
  const scope = Context.Reference<Option.Option<Entries<Answer>>>(`@app/channel-publication/ports/read-memo/${name}`, {
    defaultValue: () => Option.none(),
  });
  return {
    active: scope.pipe(Effect.map((entries) => Option.isSome(entries))),
    run: Effect.fn('ReadMemo.run')(function* run<Failure, Requirements>(
      key: string,
      read: Effect.Effect<Answer, Failure, Requirements>,
      keep: (answer: Answer) => Option.Option<number | undefined>,
    ) {
      const entries = yield* scope;
      return Option.isNone(entries) ? yield* read : yield* asked(entries.value, key, read, keep);
    }),
    scoped: (effect) => Effect.suspend(() => Effect.updateService(effect, scope, () => Option.some(new Map()))),
    seed: Effect.fn('ReadMemo.seed')(function* seed(key: string, answer: Answer, bound: number | undefined) {
      const entries = yield* scope;
      if (Option.isSome(entries) && !entries.value.has(key)) {
        const done = Deferred.makeUnsafe<Outcome<Answer>>();
        yield* Deferred.succeed(done, Option.some({ bound, value: answer }));
        entries.value.set(key, done);
      }
    }),
  };
};
