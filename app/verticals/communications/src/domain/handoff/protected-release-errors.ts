import { Data } from 'effect';

/**
 * The source owner could not release now. It is uncertainty, never a refusal, and nothing is submitted on a guess.
 * `SOURCE_UNCONFIRMED`: the owner answered that it cannot yet see the operation as committed, which is not an outage.
 */
export class ProtectedReleaseUnavailable extends Data.TaggedError('ProtectedReleaseUnavailable')<{
  readonly reason: 'OWNER_UNAVAILABLE' | 'SOURCE_UNCONFIRMED';
}> {}
