import { Effect, Schema } from 'effect';

/** The parts of an answer of the application's own backend that a test reads. */
const AnswerSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  guest: Schema.optionalKey(Schema.Struct({ continuity: Schema.String })),
  parameter: Schema.optionalKey(Schema.String),
  retryCommand: Schema.optionalKey(Schema.Boolean),
  token: Schema.optionalKey(Schema.String),
});

/** What a response says, read as the backend writes it. */
export const answerOf = (response: Response) =>
  Effect.promise(async () => await response.clone().json()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AnswerSchema)),
  );

/** The text of a response. */
export const textOf = (response: Response) => Effect.promise(async () => await response.clone().text());
