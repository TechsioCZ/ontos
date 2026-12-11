/**
 * The Core identity reads of one admission, each asked once. Admitting one governed request asks the same identity
 * questions more than once: the scope resolution and the access gate both read the acting principal's kind and its
 * workload registration, each in a transaction of its own. Within one admission those answers are the same rows read
 * a few milliseconds apart, so the admission keeps each answer and asks again only for a question it has not asked.
 *
 * Nothing outlives the admission: the memo belongs to the one fiber region `withAdmissionReads` opens, a failed read is
 * never kept, and a read inside a transaction the caller owns is never served from it (that read belongs to that
 * transaction's instant). Every check that consumes an answer still runs.
 */
import { Context, Effect, Option } from 'effect';

type AdmissionMemo = Map<string, unknown>;

const AdmissionReadMemo = Context.Reference<Option.Option<AdmissionMemo>>(
  '@app/core-runtime/access/enforcement/admission-reads/AdmissionReadMemo',
  { defaultValue: Option.none },
);

/** Runs one admission with a fresh memo of its identity reads. */
export const withAdmissionReads = <A, E, R>(admission: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() =>
    // oxlint-disable-next-line effect-native/no-effect-provide-in-library -- The memo is the one admission's own state; it must not reach the composition root, where it would be shared across requests. expires: 2027-06-30.
    Effect.provideService(admission, AdmissionReadMemo, Option.some<AdmissionMemo>(new Map())),
  );

/**
 * `read`, answered once per admission for the same `key`: the key must name everything the answer depends on. Outside
 * an admission, or inside a transaction the caller owns, it is `read` itself.
 */
export const rememberedAdmissionRead = <A, E, R>(
  key: string,
  ownTransaction: boolean,
  read: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  AdmissionReadMemo.pipe(
    Effect.flatMap((memo) => {
      if (ownTransaction || Option.isNone(memo)) {
        return read;
      }
      const kept = memo.value;
      if (kept.has(key)) {
        // SAFETY: only `read` of this same key, whose success type is `A`, ever stores under it.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The memo is keyed by the question; a key is stored only by the read of that question. expires: 2027-06-30.
        return Effect.succeed(kept.get(key) as A);
      }
      return Effect.tap(read, (answer) => Effect.sync(() => kept.set(key, answer)));
    }),
  );
