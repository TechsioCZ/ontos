/**
 * The Core identity reads of one admission, each asked once. Admitting one governed request asks the same identity
 * questions more than once: the scope resolution and the access gate both read the acting principal's kind and its
 * workload registration, each in a transaction of its own. Within one admission those answers are the same rows read
 * a few milliseconds apart, so the admission keeps each answer and asks again only for a question it has not asked.
 *
 * Nothing outlives the admission: the memo belongs to the one fiber region `withAdmissionReads` opens, a failed read is
 * never kept, and a read inside a transaction the caller owns is never served from it (that read belongs to that
 * transaction's instant). Only the transaction the scope resolution opens for the admission itself keeps the answers
 * read in it (`inAdmissionTransaction`). Every check that consumes an answer still runs.
 */
import { Context, Effect, Option } from 'effect';

/** The answers one admission has read so far, each under the typed key of its question and parameters. */
interface AdmissionMemo {
  answers: Context.Context<never>;
}

const AdmissionReadMemo = Context.Reference<Option.Option<AdmissionMemo>>(
  '@app/core-runtime/access/enforcement/admission-reads/AdmissionReadMemo',
  { defaultValue: Option.none },
);

/** Whether the transaction the reads are handed was opened by the admission itself, for its own identity reads. */
const AdmissionOwnsTransaction = Context.Reference<boolean>(
  '@app/core-runtime/access/enforcement/admission-reads/AdmissionOwnsTransaction',
  { defaultValue: () => false },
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
      Effect.updateService(AdmissionReadMemo, () => Option.some<AdmissionMemo>({ answers: Context.empty() })),
    ),
  );

/** Runs `reads` only inside an admission: outside one nothing would keep their answers. */
export const inAdmissionTransaction = <A, E, R>(reads: Effect.Effect<A, E, R>): Effect.Effect<void, E, R> =>
  AdmissionReadMemo.pipe(
    Effect.flatMap((memo) =>
      Option.isNone(memo)
        ? Effect.void
        : reads.pipe(
            Effect.updateService(AdmissionOwnsTransaction, () => true),
            Effect.asVoid,
          ),
    ),
  );

/** Keeps an answer the admission already holds, so the question is not asked again. */
export const rememberAdmissionAnswer = <A>(
  question: AdmissionQuestion<A>,
  parameters: readonly string[],
  answer: A,
): Effect.Effect<void> =>
  AdmissionReadMemo.pipe(
    Effect.flatMap((memo) =>
      Option.isNone(memo) ? Effect.void : keep(memo.value, question.asked(parameters), answer),
    ),
  );

/**
 * `read`, answered once per admission for the same question and parameters. Outside an admission, or inside a
 * transaction the caller owns, it is `read` itself; the admission's own transaction reads and keeps the answer.
 */
export const rememberedAdmissionRead = <A, E, R>(
  question: AdmissionQuestion<A>,
  parameters: readonly string[],
  ownTransaction: boolean,
  read: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.all([AdmissionReadMemo, AdmissionOwnsTransaction], { concurrency: 1 }).pipe(
    Effect.flatMap(([memo, admissionTransaction]) => {
      if (Option.isNone(memo) || (ownTransaction && !admissionTransaction)) {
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
