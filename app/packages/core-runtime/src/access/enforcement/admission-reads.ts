/**
 * The Core identity reads of one admission, each asked once. Admitting one governed request asks the same identity
 * questions more than once: the scope resolution and the access gate both read the acting principal's kind and its
 * workload registration, each in a transaction of its own. Within one admission those answers are the same rows read
 * a few milliseconds apart, so the admission keeps each answer and asks again only for a question it has not asked.
 *
 * Nothing outlives the admission: the memo belongs to the one fiber region `withAdmissionReads` opens, a failed read is
 * never kept, and a read inside a transaction the caller owns is never served from it (that read belongs to that
 * transaction's instant), except inside the one governed transaction the whole admission runs in
 * (`admitReadsWithin`): there every answer was read in that same transaction. The read's body runs in a transaction
 * value of its own, so its reads are always asked again. Every check that consumes an answer still runs.
 */
import { Context, Effect, Option } from 'effect';
import { constVoid } from 'effect/Function';

import type { CoreTransaction } from '../../db/types.ts';

/** The answers one admission has read so far, each under the typed key of its question and parameters. */
interface AdmissionMemo {
  answers: Context.Context<never>;
  /** The governed transaction this admission runs in; its reads are asked once like the admission's own. */
  transaction: Option.Option<CoreTransaction>;
}

const AdmissionReadMemo = Context.Reference<Option.Option<AdmissionMemo>>(
  '@app/core-runtime/access/enforcement/admission-reads/AdmissionReadMemo',
  { defaultValue: Option.none },
);

/** One kind of identity question, declared once with the type of its answer. */
export interface AdmissionQuestion<A> {
  /** The memo key of this question asked with `parameters`; the parameters must name everything the answer depends on. */
  readonly asked: (parameters: readonly string[]) => Context.Key<A, A>;
}

/** Declares a question named `name` whose answer is an `A`; `name` must be unique among admission questions. */
export const admissionQuestion = <A>(name: string): AdmissionQuestion<A> => ({
  asked: (parameters) => Context.Service<A>([name, ...parameters].join('\u0000')),
});

const keep = <A>(memo: AdmissionMemo, key: Context.Key<A, A>, answer: A) =>
  Effect.sync(() => {
    memo.answers = Context.add(memo.answers, key, answer);
  });

/** Runs one admission with a fresh memo of its identity reads. */
export const withAdmissionReads = <A, E, R>(admission: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() =>
    admission.pipe(
      Effect.updateService(AdmissionReadMemo, () =>
        Option.some<AdmissionMemo>({ answers: Context.empty(), transaction: Option.none() }),
      ),
    ),
  );

/** Names `transaction` as the one governed transaction the current admission runs in, from its first read on. */
export const admitReadsWithin = (transaction: CoreTransaction): Effect.Effect<void> =>
  AdmissionReadMemo.pipe(
    Effect.map(
      Option.match({
        onNone: constVoid,
        onSome: (memo) => {
          memo.transaction = Option.some(transaction);
        },
      }),
    ),
  );

/** Whether `transaction` is the one governed transaction the admission of `memo` runs in. */
const isAdmissionTransaction = (memo: AdmissionMemo, transaction: CoreTransaction) =>
  Option.isSome(memo.transaction) && memo.transaction.value === transaction;

/** Keeps an answer another read of the admission's own transaction already carried. */
export const rememberAdmissionAnswer = <A>(
  question: AdmissionQuestion<A>,
  parameters: readonly string[],
  transaction: CoreTransaction,
  answer: A,
): Effect.Effect<void> =>
  AdmissionReadMemo.pipe(
    Effect.flatMap((memo) =>
      Option.isSome(memo) && isAdmissionTransaction(memo.value, transaction)
        ? keep(memo.value, question.asked(parameters), answer)
        : Effect.void,
    ),
  );

/**
 * `read`, answered once per admission for the same question and parameters. Outside an admission, or inside a
 * transaction the caller owns that is not the admission's own, it is `read` itself.
 */
export const rememberedAdmissionRead = <A, E, R>(
  question: AdmissionQuestion<A>,
  parameters: readonly string[],
  transaction: CoreTransaction | undefined,
  read: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  AdmissionReadMemo.pipe(
    Effect.flatMap((memo) => {
      if (Option.isNone(memo) || (transaction !== undefined && !isAdmissionTransaction(memo.value, transaction))) {
        return read;
      }
      const kept = memo.value;
      const key = question.asked(parameters);
      return kept.answers.pipe(
        Context.getOption(key),
        Option.match({
          onNone: () => Effect.tap(read, (answer) => keep(kept, key, answer)),
          onSome: (answer) => Effect.succeed(answer),
        }),
      );
    }),
  );
