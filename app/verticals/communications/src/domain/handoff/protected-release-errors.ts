import { Data } from 'effect';

/** The source owner could not release now. It is uncertainty, never a refusal, and nothing is submitted on a guess. */
export class ProtectedReleaseUnavailable extends Data.TaggedError('ProtectedReleaseUnavailable')<{
  readonly reason: 'OWNER_UNAVAILABLE';
}> {}
