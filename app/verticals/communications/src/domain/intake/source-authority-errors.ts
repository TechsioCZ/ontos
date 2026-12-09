import { Data } from 'effect';

/**
 * The source owner could not state the current facts of the occurrence; no decision is made on a guess.
 * `SOURCE_UNCONFIRMED`: the owner answered, but cannot yet see the operation as committed. Like an outage it proves
 * nothing and is asked again; it is kept apart so history tells a not-yet-committed source from an outage (#1663).
 */
export class SourceOccurrenceUnavailable extends Data.TaggedError('SourceOccurrenceUnavailable')<{
  readonly reason: 'OWNER_UNAVAILABLE' | 'SOURCE_UNCONFIRMED' | 'OCCURRENCE_UNKNOWN';
}> {}
