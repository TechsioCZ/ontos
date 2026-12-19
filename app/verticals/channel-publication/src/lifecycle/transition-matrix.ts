import { Schema } from 'effect';

/*
 * The DEV-05 transition matrix (#1735, #1737) as data. Each row is one event that can reach a target, the condition it
 * meets, what it does to the published state, what a public request then answers, and who enforces it. The same rows
 * are printed in `CHANNEL_PUBLICATION.md`; the lifecycle tests name the row they prove, so a row without a test is
 * visible. It states no behaviour of its own: the database triggers, `decideSwitch`, `decideServing` and `withdraw`
 * decide, and a test checks this table against them.
 */

const EnforcerSchema = Schema.Literals(['DATABASE', 'DOMAIN', 'SERVICE']);

const PublicAnswerSchema = Schema.Literals(['DOCUMENT_200', 'NOT_FOUND_404', 'NOT_ISSUED_503', 'UNCHANGED']);

const TransitionRowSchema = Schema.Struct({
  /** What an anonymous request for the target's document answers afterwards. */
  answers: PublicAnswerSchema,
  /** What the event does to the published pointer and to the stored bytes. */
  effect: Schema.String,
  /** Where the rule is enforced; `DATABASE` rows hold whatever code path reaches the table. */
  enforcedBy: EnforcerSchema,
  event: Schema.String,
  /** The condition of the target at the moment of the event. */
  given: Schema.String,
  id: Schema.String.check(Schema.isPattern(/^T\d{2}$/u)),
  /** The refusal reason the database or the service states, when the event is refused. */
  refusal: Schema.optionalKey(Schema.String),
});
export type TransitionRow = typeof TransitionRowSchema.Type;

export const TRANSITION_MATRIX: readonly TransitionRow[] = [
  {
    answers: 'DOCUMENT_200',
    effect:
      'The candidate becomes the published revision; the issuance is logged; the replaced revision keeps metadata only',
    enforcedBy: 'DATABASE',
    event: 'Issue a completed, validated candidate',
    given:
      'Active in the candidate epoch, configuration current, no newer invalidation, evidence inside its bound, expected previous is the published one',
    id: 'T01',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Nothing changes; the answer names the issuance that already took effect',
    enforcedBy: 'SERVICE',
    event: 'Repeat the issue of a revision (lost response, retry)',
    given: 'The revision already has its issuance',
    id: 'T02',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Refused; the published revision stays; the candidate is never issued',
    enforcedBy: 'DATABASE',
    event: 'Issue a candidate built for an older activation epoch',
    given: 'The target was withdrawn and activated again, or is withdrawn',
    id: 'T03',
    refusal: 'ACTIVATION_EPOCH_CHANGED',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Refused; the published revision stays',
    enforcedBy: 'DATABASE',
    event: 'Issue a candidate built on an older configuration version',
    given: 'A newer configuration version is current',
    id: 'T04',
    refusal: 'CONFIGURATION_SUPERSEDED',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Refused; the candidate cannot use evidence that a newer invalidation made older than the world',
    enforcedBy: 'DATABASE',
    event: 'Issue a candidate older than a recorded invalidation',
    given: 'The invalidation sequence of the target is higher than the one the candidate saw',
    id: 'T05',
    refusal: 'INVALIDATED_AFTER_EVIDENCE',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Refused',
    enforcedBy: 'DATABASE',
    event: 'Issue a candidate whose evidence bound has passed',
    given: 'The earliest owner bound of the candidate is not in the future',
    id: 'T06',
    refusal: 'EVIDENCE_EXPIRED',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Refused; a late finisher never overtakes the published revision',
    enforcedBy: 'DATABASE',
    event: 'Issue a candidate from an older generation',
    given: 'A newer generation is already published',
    id: 'T07',
    refusal: 'OLDER_THAN_PUBLISHED',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Refused; the caller reads the published revision again',
    enforcedBy: 'DATABASE',
    event: 'Issue against a published revision that is no longer the one the caller saw',
    given: 'Another switch committed first',
    id: 'T08',
    refusal: 'PUBLISHED_REVISION_CHANGED',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Refused; a revision without every declared chunk is never answered',
    enforcedBy: 'DATABASE',
    event: 'Issue a candidate whose bytes are incomplete or were removed',
    given: 'A chunk count or length differs from the artifact it declares, or a newer candidate removed the bytes',
    id: 'T09',
    refusal: 'ARTIFACTS_INCOMPLETE',
  },
  {
    answers: 'UNCHANGED',
    effect: 'Refused; a feed without its held recipient registration is never issued',
    enforcedBy: 'DATABASE',
    event: 'Issue a feed candidate',
    given: 'The target holds no recipient registration claim',
    id: 'T10',
    refusal: 'REGISTRATION_NOT_HELD',
  },
  {
    answers: 'NOT_FOUND_404',
    effect:
      'The pointer is removed, the bytes are removed, running attempts are superseded, a withdrawal of the epoch is recorded with every path unverified',
    enforcedBy: 'DATABASE',
    event: 'Withdraw the target in its current epoch',
    given: 'Active',
    id: 'T11',
  },
  {
    answers: 'NOT_FOUND_404',
    effect: 'Nothing changes; the answer names the withdrawal that already took effect',
    enforcedBy: 'DOMAIN',
    event: 'Repeat a withdrawal of the same epoch',
    given: 'Withdrawn in that epoch',
    id: 'T12',
  },
  {
    answers: 'DOCUMENT_200',
    effect: 'Nothing changes; a stale withdrawal never stops a later activation',
    enforcedBy: 'DOMAIN',
    event: 'Withdraw with an epoch older than the current one',
    given: 'Active in a later epoch',
    id: 'T13',
    refusal: 'STALE_EPOCH',
  },
  {
    answers: 'NOT_FOUND_404',
    effect: 'A running attempt can no longer complete; a revision is never built for a withdrawn epoch',
    enforcedBy: 'DATABASE',
    event: 'A worker finishes an attempt after the withdrawal',
    given: 'Withdrawn',
    id: 'T14',
    refusal: 'TARGET_NOT_ACTIVE',
  },
  {
    answers: 'NOT_ISSUED_503',
    effect: 'The published revision stays but is answered as not issued until a newer revision is issued',
    enforcedBy: 'DATABASE',
    event: 'Record an invalidation',
    given: 'A revision is published',
    id: 'T15',
  },
  {
    answers: 'NOT_ISSUED_503',
    effect: 'The published revision stays but is answered as not issued; nothing is withdrawn',
    enforcedBy: 'DATABASE',
    event: 'The evidence bound of the published revision passes',
    given: 'A revision is published with an owner bound',
    id: 'T16',
  },
  {
    answers: 'NOT_ISSUED_503',
    effect: 'Nothing is answered for the Tenant until an operator lifts the hold with a recorded reconciliation',
    enforcedBy: 'SERVICE',
    event: 'The deployment holds the Tenant for a restore',
    given: 'Any published revision',
    id: 'T17',
  },
  {
    answers: 'DOCUMENT_200',
    effect: 'The attempt ends failed; the published revision is untouched and keeps its own evidence',
    enforcedBy: 'SERVICE',
    event: 'A new attempt cannot be built or staged',
    given: 'A revision is published',
    id: 'T18',
  },
];

/** The effect of a refusal on an anonymous request is none: the published state is whatever it was before. */
export const refusalRows = TRANSITION_MATRIX.filter((row) => row.refusal !== undefined);
