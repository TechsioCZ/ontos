import { DateTime, Match, Schema } from 'effect';

import { heldCopyRuleOf } from '../owners/content/failures.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import { impactOf } from './outcome-matrix.ts';
import type { Situation } from './outcome-matrix.ts';

/*
 * What an output does while an owner cannot say (#1724 rules 5, 6 and 9): the most continuity that is still safe, and
 * nothing else. There are three allowed branches, in the order a fresher safe result is preferred: a new partial output
 * only where the recipient's reading of it is proven, otherwise the previous revision only while the evidence it needs is
 * still usable, otherwise nothing is issued for the affected output. The baseline is a complete XML file at a recipient
 * that replaces its source as a whole, so no recipient interpretation of a partial file is proven today and the partial
 * branch cannot be reached by the three confirmed formats. Age, a time to live, an earlier success and the absence of a
 * signal are not evidence that a disclosure continues, so nothing here invents a time to live: only an owner's own
 * `validUntil` bounds a previous revision, and evidence that states none cannot by itself prove that the revision is still
 * safe (`UNBOUNDED_EVIDENCE`). Whether an owner may be given a configurable bound is an open product decision recorded in
 * `CHANNEL_PUBLICATION_GAPS.md`; until it is taken the revision stops rather than continues on a guess.
 *
 * A known loss of disclosure, an owner's refusal of the whole context and a withdrawal decide first: no partial output and
 * no previous revision outranks them. The Content rule of D23 (after any failure a held copy is not served until a read
 * confirms it) is read from the failing owner named by the situation, never from a list the caller may forget to pass.
 */

export interface PreviousRevision {
  /**
   * The owner evidence the revision was built from: every offer verdict lists its disclosure (Assortment) evidence beside
   * its commercial facts, so a lifecycle that collects the evidence of the verdicts names the disclosure too, and an
   * expired or withdrawn one stops the revision. Without any evidence, nothing proves the revision is still safe.
   */
  readonly evidence: readonly OwnerEvidence[];
  /** An invalidation or withdrawal that is known and binds this revision. */
  readonly knownInvalidation: boolean;
}

export interface ContinuityInput {
  readonly now: DateTime.Utc;
  /** Whether the recipient's reading of a partial output is proven for this format. Not for any baseline format. */
  readonly partialInterpretation: 'PROVEN' | 'NOT_PROVEN';
  readonly previous: PreviousRevision | undefined;
  readonly situation: Situation;
}

const StopReasonSchema = Schema.Literals([
  'KNOWN_LOSS_OF_DISCLOSURE',
  'NO_PREVIOUS_REVISION',
  'PREVIOUS_REVISION_NOT_SAFE',
  /** A piece of evidence the revision needs states no bound, and no time to live is invented in its place. */
  'UNBOUNDED_EVIDENCE',
  'OWNER_HOLDS_COPY',
]);

const OutputDecisionSchema = Schema.Union([
  Schema.TaggedStruct('IssueCurrent', {}),
  Schema.TaggedStruct('AssessEmptyReplacement', {}),
  Schema.TaggedStruct('IssueSafePartial', {}),
  /** The previous revision keeps being issued and is never reported as newly generated. */
  Schema.TaggedStruct('ContinuePreviousRevision', { reportedAs: Schema.Literal('NOT_NEWLY_GENERATED') }),
  Schema.TaggedStruct('StopIssuing', { reason: StopReasonSchema }),
  /** A withdrawn target is not issued again by any generation or retry. */
  Schema.TaggedStruct('Withdrawn', {}),
]);
export type OutputDecision = typeof OutputDecisionSchema.Type;

/** Whether the previous revision was built from an owner whose own contract forbids a held copy after its failure. */
const holdsCopy = (previous: PreviousRevision, failed: Situation): boolean =>
  'owner' in failed &&
  heldCopyRuleOf(failed.owner) !== undefined &&
  previous.evidence.some(({ owner }) => owner === failed.owner);

/** What the evidence of a previous revision still proves: only an owner's own bound can say, never an age. */
const standingOf = ({ validUntil }: OwnerEvidence, now: DateTime.Utc): 'USABLE' | 'EXPIRED' | 'UNBOUNDED' => {
  if (validUntil === undefined) {
    return 'UNBOUNDED';
  }
  return DateTime.isGreaterThan(validUntil, now) ? 'USABLE' : 'EXPIRED';
};

/** What a stopped or unresolved situation comes to, once a partial output has been excluded. */
const continuityDecision = ({ now, previous, situation }: ContinuityInput): OutputDecision => {
  if (previous === undefined) {
    return { _tag: 'StopIssuing', reason: 'NO_PREVIOUS_REVISION' };
  }
  if (previous.knownInvalidation || previous.evidence.length === 0) {
    return { _tag: 'StopIssuing', reason: 'PREVIOUS_REVISION_NOT_SAFE' };
  }
  if (holdsCopy(previous, situation)) {
    return { _tag: 'StopIssuing', reason: 'OWNER_HOLDS_COPY' };
  }
  const standings = new Set(previous.evidence.map((item) => standingOf(item, now)));
  if (standings.has('EXPIRED')) {
    return { _tag: 'StopIssuing', reason: 'PREVIOUS_REVISION_NOT_SAFE' };
  }
  return standings.has('UNBOUNDED')
    ? { _tag: 'StopIssuing', reason: 'UNBOUNDED_EVIDENCE' }
    : { _tag: 'ContinuePreviousRevision', reportedAs: 'NOT_NEWLY_GENERATED' };
};

/** The decision for an output that met `situation`. A known loss and a withdrawal decide before any continuity does. */
export const decideOutput = (input: ContinuityInput): OutputDecision => {
  const { output, previousRevision } = impactOf(input.situation);
  return Match.value(output).pipe(
    Match.withReturnType<OutputDecision>(),
    Match.when('WITHDRAWN_NO_ISSUANCE', () => ({ _tag: 'Withdrawn' })),
    Match.whenOr('UNAFFECTED', 'ISSUE_REMAINING_ITEMS', () => ({ _tag: 'IssueCurrent' })),
    Match.when('ASSESS_EMPTY_REPLACEMENT', () => ({ _tag: 'AssessEmptyReplacement' })),
    Match.orElse(() => {
      if (previousRevision === 'NEVER') {
        return { _tag: 'StopIssuing', reason: 'KNOWN_LOSS_OF_DISCLOSURE' };
      }
      return input.partialInterpretation === 'PROVEN' ? { _tag: 'IssueSafePartial' } : continuityDecision(input);
    }),
  );
};
