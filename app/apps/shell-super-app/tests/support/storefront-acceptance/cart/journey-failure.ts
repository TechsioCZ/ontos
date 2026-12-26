import { Effect, Schema } from 'effect';

/** A step of a browser journey that did not go as the scenario expects: the journey is FAILED, not blocked. */
export class JourneyFailure extends Schema.TaggedError<JourneyFailure>()('JourneyFailure', { step: Schema.String }) {}

/** Fails the journey at `step` unless the expectation holds. */
export const check = (holds: boolean, step: string) =>
  holds ? Effect.void : Effect.fail(new JourneyFailure({ step }));
