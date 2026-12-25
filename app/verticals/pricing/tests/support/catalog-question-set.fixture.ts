import { Effect } from 'effect';

/** A Catalog that answers each question of a set by one scripted answer, in the order asked. */
export const answeringEach =
  <Question, Rest extends readonly unknown[], Answer, Failure, Services>(
    answer: (question: Question, ...rest: Rest) => Effect.Effect<Answer, Failure, Services>,
  ) =>
  ({ questions }: { readonly questions: readonly Question[] }, ...rest: Rest) =>
    Effect.forEach(questions, (question) => answer(question, ...rest), { concurrency: 1 }).pipe(
      Effect.map((answers) => ({ answers })),
    );
