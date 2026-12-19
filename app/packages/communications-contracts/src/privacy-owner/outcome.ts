import { LegalEntityRefSchema } from '@app/core-runtime/resources/legal-entity';
import { DateTime, Match, Schema } from 'effect';
import { PrivacyOwnerExecutionStatusSchema, PrivacyOwnerScopeSchema } from '@app/shared-contracts';
import type {
  PrivacyMeasureEncoded,
  PrivacyOwnerCoverageResultEncoded,
  PrivacyOwnerExecutionOutcomeEncoded,
  PrivacyOwnerScopeEncoded,
} from '@app/shared-contracts';

import { COMMUNICATIONS_OWNER_CAPABILITY, GATE_OWNERS, INPUT_OWNER } from './inventory.ts';

/**
 * Communications' truthful answer to an approved Privacy Measure (#600-#602, D21 PRIV-COM-07/12/17).
 *
 * This module only EVALUATES. It performs no mutation of any kind and there is no DELETE, ANONYMIZE or PURGE Action in
 * Communications. Receiving a measure is not executing it: an exact scope reaches ACHIEVED or PARTIAL only from an
 * authoritative record of a SEPARATELY executed, human-confirmed owner Action for exactly this owner, tenant, scope,
 * measure and source decision revision (`OwnerExecutionEvidenceRecord`) AND a real enforcement signal for the claimed
 * targets (`OwnerEnforcementSignal`). A human's confirmation is a claim, never the enforcement: Communications has no
 * restriction gate, no rectification record and no disposition routine, so production supplies no signal and every claimed
 * result stays INDETERMINATE (R-D11). Evidence for anything else is ignored and named, never counted. The record's writer is
 * the `record-owner-execution-evidence` Action; it records what a human confirmed and executes nothing.
 */

/** The result an authorized human's owner Action reported for ONE target content reference. */
export const EvidencedTargetResultSchema = Schema.Literals([
  'ANONYMIZED',
  /** The Action failed and the owner PROVED that it changed nothing: a definite, retryable technical failure. */
  'FAILED_BEFORE_ANY_MUTATION',
  /** The Action failed and the owner cannot prove it changed nothing: reconciliation first, never a retry. */
  'FAILED_AFTER_POSSIBLE_MUTATION',
  'NOT_EXECUTED',
  'RECTIFIED',
  'REMOVED',
  'RESTRICTED',
]);
export type EvidencedTargetResult = typeof EvidencedTargetResultSchema.Type;

/**
 * - `RECEIVED`: the owner took the handed-over measure over and NOTHING has started (it carries no target result).
 * - `IN_PROGRESS`: a human-confirmed owner Action is running. It never counts a target as achieved.
 * - `COMPLETED`: the Action ended; only its results can reach ACHIEVED or PARTIAL.
 */
export const OwnerExecutionPhaseSchema = Schema.Literals(['COMPLETED', 'IN_PROGRESS', 'RECEIVED']);
export type OwnerExecutionPhase = typeof OwnerExecutionPhaseSchema.Type;

/**
 * One confirmed result for one target. `reconcilesEvidenceRef` is the explicit reconciliation fact: it names the EARLIER evidence
 * record whose FAILED_AFTER_POSSIBLE_MUTATION result for the same target the human has since resolved with this (different)
 * result. Without it, a possible mutation stays unresolved however many later results follow.
 */
export interface EvidencedTargetEntry {
  readonly contentRef: string;
  readonly reconcilesEvidenceRef?: string;
  readonly result: EvidencedTargetResult;
}

export interface OwnerExecutionEvidenceRecord {
  readonly confirmedAt: DateTime.Utc;
  /** The authorized human who separately confirmed THIS exact owner Action. Their identity is a reference only. */
  readonly confirmedByHumanRef: string;
  readonly evidenceRef: string;
  readonly measureRef: string;
  readonly phase: OwnerExecutionPhase;
  readonly results: readonly EvidencedTargetEntry[];
  /**
   * The EXACT owner scope the Action ran for: owner, tenant, controller, subject, requested scope, scope parts and trusted
   * lookups. Evidence for another subject, controller or lookup is never evidence for this measure.
   */
  readonly scope: PrivacyOwnerScopeEncoded;
  readonly sourceDecisionRef: string;
  readonly sourceDecisionRevision: string;
}

export interface OwnerMeasureBlocker {
  readonly blockerRef: string;
  readonly contentRefs: readonly string[];
  readonly kind: 'LEGAL_HOLD' | 'RETENTION_OBLIGATION';
}

/**
 * Privacy's explicit statement of blocker applicability for one measure: who assessed it and what it found. An empty list is
 * "no blocker assessed by `assessedByRef`". Communications has no hold source of its own, so it never invents either.
 */
export interface OwnerBlockerAssessment {
  readonly assessedByRef: string;
  readonly blockers: readonly OwnerMeasureBlocker[];
}

/**
 * A real, owner-observed signal that an owner Action took effect for exact target content: a gate that withholds restricted
 * content, a record of a rectification, or a disposition routine's own result. A human's confirmation is NOT such a signal.
 * Communications has none of them today, so the production composition never supplies one; absent means NO signal, and a
 * claimed target without one never counts as achieved.
 */
export interface OwnerEnforcementSignal {
  readonly enforcedContentRefs: readonly string[];
  /** The evidence reference of the signal; it is cited in the outcome's evidence. */
  readonly signalRef: string;
}

export interface OwnerMeasureEvaluationInput {
  /** Absent means NOT ASSESSED, which is never read as "no blocker": an unassessed measure can never be ACHIEVED. */
  readonly blockerAssessment?: OwnerBlockerAssessment | undefined;
  readonly confirmedAt: PrivacyOwnerExecutionOutcomeEncoded['confirmedAt'];
  readonly coverage: PrivacyOwnerCoverageResultEncoded;
  /** Absent means no enforcement signal: every claimed result stays INDETERMINATE. */
  readonly enforcement?: OwnerEnforcementSignal | undefined;
  readonly evidence: readonly OwnerExecutionEvidenceRecord[];
  readonly evidenceRefs: readonly string[];
  readonly measure: PrivacyMeasureEncoded;
  readonly outcomeRef: string;
  /** The measure as first delivered under the same idempotency key, when this is a retry. */
  readonly previousMeasure?: PrivacyMeasureEncoded;
}

const canonical = (references: readonly string[]): readonly string[] => [...references].toSorted();
const sameSet = (left: readonly string[], right: readonly string[]): boolean => {
  const a = canonical(left);
  const b = canonical(right);
  return a.length === b.length && a.every((reference, index) => reference === b[index]);
};

const subjectKey = (subject: PrivacyMeasureEncoded['scope']['subject']): string =>
  Match.value(subject).pipe(
    Match.tag('RESOLVED_DATA_SUBJECT', ({ subjectRef }) => `S:${subjectRef}`),
    Match.tag('ANONYMOUS_PRIVACY_CONTEXT', ({ contextRef }) => `A:${contextRef}`),
    Match.exhaustive,
  );

/** Exact owner-scope equality; reference lists compare as sets because their order carries no meaning. */
export const isSameOwnerScope = (
  left: PrivacyMeasureEncoded['scope'],
  right: PrivacyMeasureEncoded['scope'],
): boolean =>
  left.controllerRef === right.controllerRef &&
  (left.dsrControllerObligationRef ?? '') === (right.dsrControllerObligationRef ?? '') &&
  left.ownerCapability === right.ownerCapability &&
  left.requestedScopeRef === right.requestedScopeRef &&
  left.tenantId === right.tenantId &&
  subjectKey(left.subject) === subjectKey(right.subject) &&
  sameSet(left.requestedScopePartRefs, right.requestedScopePartRefs) &&
  sameSet(left.trustedLookupRefs, right.trustedLookupRefs);

/** Measure identity: a retry of the same Privacy Measure must carry exactly this meaning. */
export const isSameMeasureIdentity = (left: PrivacyMeasureEncoded, right: PrivacyMeasureEncoded): boolean =>
  left.idempotencyKey === right.idempotencyKey &&
  left.intendedOutcome === right.intendedOutcome &&
  left.measureRef === right.measureRef &&
  left.requestedAt === right.requestedAt &&
  left.sourceDecisionRef === right.sourceDecisionRef &&
  left.sourceDecisionRevision === right.sourceDecisionRevision &&
  isSameOwnerScope(left.scope, right.scope) &&
  sameSet(left.expectedEvidenceRefs, right.expectedEvidenceRefs) &&
  sameSet(left.preconditionRefs, right.preconditionRefs) &&
  sameSet(left.targetContentRefs, right.targetContentRefs);

/** The repository's opaque Privacy reference (non-blank, trimmed, bounded): the same schema the measure's references use. */
const isOpaquePrivacyReference = Schema.is(PrivacyOwnerScopeSchema.fields.controllerRef);

/**
 * Evidence counts only when a human confirmed it (a well-formed, non-blank reference) and it names exactly this owner,
 * tenant, controller, subject, requested scope and lookups, measure and source decision revision.
 */
export const evidenceBelongsToMeasure = (
  record: OwnerExecutionEvidenceRecord,
  measure: PrivacyMeasureEncoded,
): boolean =>
  isOpaquePrivacyReference(record.confirmedByHumanRef) &&
  isOpaquePrivacyReference(record.evidenceRef) &&
  record.scope.ownerCapability === COMMUNICATIONS_OWNER_CAPABILITY &&
  measure.scope.ownerCapability === COMMUNICATIONS_OWNER_CAPABILITY &&
  isSameOwnerScope(record.scope, measure.scope) &&
  record.measureRef === measure.measureRef &&
  record.sourceDecisionRef === measure.sourceDecisionRef &&
  record.sourceDecisionRevision === measure.sourceDecisionRevision;

const achievedFor = {
  ANONYMIZE: ['ANONYMIZED'],
  DELETE: ['REMOVED'],
  ENFORCE_DISPOSITION_RESTRICTION: ['RESTRICTED'],
  ENFORCE_PROCESSING_RESTRICTION: ['RESTRICTED'],
  RECTIFY: ['RECTIFIED'],
} as const satisfies Record<PrivacyMeasureEncoded['intendedOutcome'], readonly EvidencedTargetResult[]>;

type OutcomeStatus = PrivacyOwnerExecutionOutcomeEncoded['status'];

const outcomeOf = (
  input: OwnerMeasureEvaluationInput,
  status: OutcomeStatus,
  reason: string,
  partition: { readonly affected: readonly string[]; readonly remaining: readonly string[] },
  evidenceRefs: readonly string[] = input.evidenceRefs,
): PrivacyOwnerExecutionOutcomeEncoded => ({
  affectedContentRefs: [...partition.affected],
  confirmedAt: input.confirmedAt,
  evidenceRefs: [...evidenceRefs],
  measureRef: input.measure.measureRef,
  outcomeRef: input.outcomeRef,
  reason,
  reconciliationRequired: status === 'INDETERMINATE',
  remainingContentRefs: [...partition.remaining],
  scope: input.measure.scope,
  sourceDecisionRef: input.measure.sourceDecisionRef,
  sourceDecisionRevision: input.measure.sourceDecisionRevision,
  status,
});

const untouched = (measure: PrivacyMeasureEncoded) => ({ affected: [], remaining: [...measure.targetContentRefs] });

const byConfirmation = (left: OwnerExecutionEvidenceRecord, right: OwnerExecutionEvidenceRecord): number =>
  DateTime.toEpochMillis(left.confirmedAt) - DateTime.toEpochMillis(right.confirmedAt);

/** The latest result reported per exact target by the given (already scope-bound, human-confirmed) records. */
const latestResults = (
  records: readonly OwnerExecutionEvidenceRecord[],
): ReadonlyMap<string, EvidencedTargetResult> => {
  const latest = new Map<string, EvidencedTargetResult>();
  for (const record of records.toSorted(byConfirmation)) {
    for (const { contentRef, result } of record.results) {
      latest.set(contentRef, result);
    }
  }
  return latest;
};

/**
 * A possible-mutation failure is resolved only by an explicit reconciliation fact: a LATER, COMPLETED record whose result for the
 * same target names this very failure (`reconcilesEvidenceRef`) and settles it with a result other than another possible
 * mutation. A later result that merely follows it, however definite it looks, resolves nothing.
 */
const isReconciled = (
  records: readonly OwnerExecutionEvidenceRecord[],
  failed: OwnerExecutionEvidenceRecord,
  contentRef: string,
): boolean =>
  records.some(
    (later) =>
      later !== failed &&
      later.phase === 'COMPLETED' &&
      byConfirmation(failed, later) <= 0 &&
      later.results.some(
        (entry) =>
          entry.contentRef === contentRef &&
          entry.reconcilesEvidenceRef === failed.evidenceRef &&
          entry.result !== 'FAILED_AFTER_POSSIBLE_MUTATION',
      ),
  );

const hasUnresolvedPossibleMutation = (records: readonly OwnerExecutionEvidenceRecord[], contentRef: string): boolean =>
  records.some(
    (record) =>
      record.results.some(
        ({ contentRef: ref, result }) => ref === contentRef && result === 'FAILED_AFTER_POSSIBLE_MUTATION',
      ) && !isReconciled(records, record, contentRef),
  );

/**
 * Partitions the exact targets by what matching, human-confirmed evidence reports for each of them. ONLY the results of a
 * COMPLETED Action can make a target achieved: a result inside an IN_PROGRESS or RECEIVED record never counts, even when it
 * sits next to a COMPLETED one. A failure that may have mutated is read from every record, whatever its phase, and stays
 * unresolved until an explicit reconciliation fact settles it: a possible mutation is never ignored and never erased by a
 * later result.
 */
const partitionByEvidence = (measure: PrivacyMeasureEncoded, evidence: readonly OwnerExecutionEvidenceRecord[]) => {
  const accepted = new Set<EvidencedTargetResult>(achievedFor[measure.intendedOutcome]);
  const completed = latestResults(evidence.filter(({ phase }) => phase === 'COMPLETED'));
  const affected = measure.targetContentRefs.filter((ref) => {
    const result = completed.get(ref);
    return result !== undefined && accepted.has(result);
  });
  const affectedSet = new Set(affected);
  return {
    affected,
    failedWithoutMutation: measure.targetContentRefs.filter(
      (ref) => completed.get(ref) === 'FAILED_BEFORE_ANY_MUTATION',
    ),
    remaining: measure.targetContentRefs.filter((ref) => !affectedSet.has(ref)),
    uncertain: measure.targetContentRefs.filter((ref) => hasUnresolvedPossibleMutation(evidence, ref)),
  };
};

const currentlyFoundRefs = (coverage: PrivacyOwnerCoverageResultEncoded): ReadonlySet<string> =>
  new Set(coverage.coverageParts.flatMap(({ foundContentRefs }) => foundContentRefs));

const heldRefsOf = (assessment: OwnerBlockerAssessment | undefined): ReadonlySet<string> =>
  new Set((assessment?.blockers ?? []).flatMap(({ contentRefs }) => contentRefs));

/**
 * A claimed result must be consistent with what the owner CURRENTLY holds, for every operation:
 * - DELETE and ANONYMIZE take the data away from the data subject's exact-reference lookup (identifiability removed is the point
 *   of ANONYMIZE), so a claimed target that the lookup still FINDS is a contradiction that only reconciliation settles.
 * - RECTIFY and RESTRICT keep the data, so a claimed target the owner does not hold cannot be achieved: absence from complete
 *   coverage contradicts the claim, and absence from incomplete coverage proves nothing either way.
 * Consistency with the current coverage is necessary, never sufficient: `unverifiedReasonOf` additionally requires a real
 * enforcement signal for every claimed target.
 */
const contradictionOf = (
  outcome: PrivacyMeasureEncoded['intendedOutcome'],
  affected: readonly string[],
  coverage: PrivacyOwnerCoverageResultEncoded,
): string | undefined => {
  const found = currentlyFoundRefs(coverage);
  if (outcome === 'DELETE') {
    return affected.some((ref) => found.has(ref)) ? 'CLAIMED_REMOVAL_CONTRADICTED_BY_CURRENT_COVERAGE' : undefined;
  }
  if (outcome === 'ANONYMIZE') {
    return affected.some((ref) => found.has(ref))
      ? 'CLAIMED_ANONYMIZATION_CONTRADICTED_BY_CURRENT_COVERAGE'
      : undefined;
  }
  if (affected.every((ref) => found.has(ref))) {
    return undefined;
  }
  return coverage.coverageStatus === 'COMPLETE'
    ? 'CLAIMED_RESULT_TARGET_NOT_HELD_BY_OWNER'
    : 'COMMUNICATIONS_OWNER_SCOPE_COVERAGE_INCOMPLETE';
};

const UNVERIFIED_REASON = {
  ANONYMIZE: 'OWNER_DISPOSITION_NOT_VERIFIABLE_NO_DISPOSITION_ROUTINE',
  DELETE: 'OWNER_DISPOSITION_NOT_VERIFIABLE_NO_DISPOSITION_ROUTINE',
  ENFORCE_DISPOSITION_RESTRICTION: 'OWNER_RESTRICTION_ENFORCEMENT_NOT_VERIFIABLE',
  ENFORCE_PROCESSING_RESTRICTION: 'OWNER_RESTRICTION_ENFORCEMENT_NOT_VERIFIABLE',
  RECTIFY: 'OWNER_RECTIFICATION_NOT_VERIFIABLE',
} as const satisfies Record<PrivacyMeasureEncoded['intendedOutcome'], string>;

/**
 * R-D11: a claimed target counts only with a real enforcement signal for exactly that target. Communications enforces no
 * restriction, records no rectification and has no disposition routine, so a human's claim alone is never a result.
 */
const unverifiedReasonOf = (
  outcome: PrivacyMeasureEncoded['intendedOutcome'],
  affected: readonly string[],
  enforcement: OwnerEnforcementSignal | undefined,
): string | undefined => {
  const enforced = new Set(enforcement?.enforcedContentRefs);
  return affected.some((ref) => !enforced.has(ref)) ? UNVERIFIED_REASON[outcome] : undefined;
};

const evaluateWithEvidence = (
  input: OwnerMeasureEvaluationInput,
  matching: readonly OwnerExecutionEvidenceRecord[],
): PrivacyOwnerExecutionOutcomeEncoded => {
  const { measure } = input;
  const partition = partitionByEvidence(measure, matching);
  const evidenceRefs = [
    ...new Set([
      ...input.evidenceRefs,
      ...matching.map(({ evidenceRef }) => evidenceRef),
      ...(input.enforcement === undefined ? [] : [input.enforcement.signalRef]),
    ]),
  ];
  const conclude = (
    status: OutcomeStatus,
    reason: string,
    affected = partition.affected,
    remaining = partition.remaining,
  ) => outcomeOf(input, status, reason, { affected, remaining }, evidenceRefs);
  if (partition.uncertain.length > 0) {
    // A failure after a possible mutation is never retried or settled by a guess: the owner reconciles first.
    return conclude('INDETERMINATE', 'OWNER_ACTION_FAILED_AFTER_POSSIBLE_MUTATION');
  }
  const { blockerAssessment } = input;
  const held = heldRefsOf(blockerAssessment);
  if (partition.affected.length === 0 && measure.targetContentRefs.some((ref) => held.has(ref))) {
    // The same current blocker that stops the evidence-free answer stops a measure whose Action has settled nothing.
    return conclude('BLOCKED', 'LEGAL_HOLD_OR_RETENTION_OBLIGATION_IS_CURRENT', [], [...measure.targetContentRefs]);
  }
  const [latest] = matching.toSorted((left, right) => byConfirmation(right, left));
  // The Action's own latest word wins while it has not ended: a started Action is IN_PROGRESS, a taken-over one RECEIVED.
  if (latest?.phase === 'IN_PROGRESS' && partition.remaining.length > 0) {
    return conclude('IN_PROGRESS', 'OWNER_ACTION_IN_PROGRESS_CONFIRMED_BY_HUMAN');
  }
  if (latest?.phase === 'RECEIVED' && partition.affected.length === 0) {
    return conclude('RECEIVED', 'MEASURE_RECEIVED_BY_OWNER_NOTHING_STARTED');
  }
  let { affected, remaining } = partition;
  // What the evidence says must be consistent with what the owner currently holds, exactly as the evidence-free answer is.
  const contradiction = contradictionOf(measure.intendedOutcome, affected, input.coverage);
  if (contradiction !== undefined) {
    return conclude('INDETERMINATE', contradiction);
  }
  const unverified = unverifiedReasonOf(measure.intendedOutcome, affected, input.enforcement);
  if (unverified !== undefined) {
    // Nothing proves the human-confirmed Action took effect: the claim is held, never reported as achieved or partial.
    return conclude('INDETERMINATE', unverified, [], [...measure.targetContentRefs]);
  }
  if (affected.length > 0 && blockerAssessment === undefined) {
    // Blocker applicability was never assessed by Privacy: no target counts as achieved, whatever a human confirmed.
    return conclude('BLOCKED', 'HOLD_APPLICABILITY_NOT_ASSESSED', [], [...measure.targetContentRefs]);
  }
  if (affected.some((ref) => held.has(ref))) {
    // A current Legal Hold or retention obligation on a target never lets that target count as achieved.
    const unresolved = new Set(remaining);
    remaining = measure.targetContentRefs.filter((ref) => held.has(ref) || unresolved.has(ref));
    affected = affected.filter((ref) => !held.has(ref));
    return affected.length === 0
      ? conclude('BLOCKED', 'LEGAL_HOLD_OR_RETENTION_OBLIGATION_IS_CURRENT_ON_EVIDENCED_TARGET', affected, remaining)
      : conclude(
          'PARTIAL',
          'LEGAL_HOLD_OR_RETENTION_OBLIGATION_IS_CURRENT_ON_PART_OF_THE_EVIDENCED_TARGETS',
          affected,
          remaining,
        );
  }
  if (remaining.length === 0) {
    return conclude('ACHIEVED', 'EVERY_TARGET_EVIDENCED_BY_CONFIRMED_OWNER_ACTION');
  }
  if (affected.length > 0) {
    return conclude('PARTIAL', 'ONLY_PART_OF_THE_EXACT_SCOPE_IS_EVIDENCED');
  }
  if (partition.failedWithoutMutation.length > 0) {
    // Definite failure, nothing changed: the one outcome a later, separately confirmed attempt may follow.
    return conclude('TECHNICAL_FAILED', 'OWNER_ACTION_FAILED_BEFORE_ANY_MUTATION');
  }
  return conclude('PENDING', 'CONFIRMED_OWNER_ACTION_EVIDENCED_NO_TARGET', [], [...measure.targetContentRefs]);
};

/** NO_DATA is only believed when EVERY part is complete and nothing was found: the aggregate is re-derived, not trusted. */
const provesNoData = (coverage: PrivacyOwnerCoverageResultEncoded): boolean =>
  coverage.contentStatus === 'NO_DATA' &&
  coverage.coverageStatus === 'COMPLETE' &&
  coverage.coverageParts.every(
    ({ coverageStatus, foundContentRefs }) => coverageStatus === 'COMPLETE' && foundContentRefs.length === 0,
  );

/**
 * Evaluates Communications' truthful owner response to one approved Privacy Measure. Without matching, human-confirmed
 * evidence the answer is never ACHIEVED, PARTIAL or an anti-resurrection protection: it is PENDING (awaiting the human),
 * BLOCKED (a Current Legal Hold or retention obligation), NOT_APPLICABLE (complete coverage proves no such data) or
 * INDETERMINATE (the coverage cannot say). A retry carrying a changed identity is rejected. No caller-supplied previous
 * outcome is ever trusted.
 */
export const evaluateCommunicationsOwnerMeasure = (
  input: OwnerMeasureEvaluationInput,
): PrivacyOwnerExecutionOutcomeEncoded => {
  const { coverage, measure } = input;
  if (input.previousMeasure !== undefined && !isSameMeasureIdentity(input.previousMeasure, measure)) {
    return outcomeOf(input, 'BUSINESS_REJECTED', 'IDEMPOTENCY_IDENTITY_OR_MEASURE_SCOPE_CONFLICT', untouched(measure));
  }
  if (measure.scope.ownerCapability !== COMMUNICATIONS_OWNER_CAPABILITY) {
    return outcomeOf(input, 'BUSINESS_REJECTED', 'MEASURE_IS_NOT_FOR_COMMUNICATIONS', untouched(measure));
  }
  if (!isSameOwnerScope(coverage.scope, measure.scope)) {
    return outcomeOf(
      input,
      'BUSINESS_REJECTED',
      'OWNER_COVERAGE_SCOPE_DOES_NOT_MATCH_MEASURE_SCOPE',
      untouched(measure),
    );
  }
  const matching = input.evidence.filter((record) => evidenceBelongsToMeasure(record, measure));
  if (matching.length > 0) {
    return evaluateWithEvidence(input, matching);
  }
  if (provesNoData(coverage)) {
    return outcomeOf(input, 'NOT_APPLICABLE', 'COMPLETE_OWNER_SCOPE_CONFIRMS_NO_DATA', { affected: [], remaining: [] });
  }
  if (coverage.coverageStatus !== 'COMPLETE' && coverage.contentStatus !== 'FOUND') {
    return outcomeOf(input, 'INDETERMINATE', 'COMMUNICATIONS_OWNER_SCOPE_COVERAGE_INCOMPLETE', untouched(measure));
  }
  const held = heldRefsOf(input.blockerAssessment);
  if (measure.targetContentRefs.some((contentRef) => held.has(contentRef))) {
    return outcomeOf(input, 'BLOCKED', 'LEGAL_HOLD_OR_RETENTION_OBLIGATION_IS_CURRENT', untouched(measure));
  }
  const currentContent = currentlyFoundRefs(coverage);
  if (!measure.targetContentRefs.every((contentRef) => currentContent.has(contentRef))) {
    // Absence from partial coverage proves nothing; only complete coverage settles a target that is not there.
    return coverage.coverageStatus === 'COMPLETE'
      ? outcomeOf(
          input,
          'BUSINESS_REJECTED',
          'TARGET_CONTENT_NOT_IN_CURRENT_COMMUNICATIONS_COVERAGE',
          untouched(measure),
        )
      : outcomeOf(input, 'INDETERMINATE', 'COMMUNICATIONS_OWNER_SCOPE_COVERAGE_INCOMPLETE', untouched(measure));
  }
  return outcomeOf(
    input,
    'PENDING',
    input.blockerAssessment === undefined ? 'HOLD_APPLICABILITY_NOT_ASSESSED' : 'AWAITING_HUMAN_CONFIRMED_OWNER_ACTION',
    untouched(measure),
  );
};

/* ------------------------------------------------------------------------------------------------ */
/* Handoff record: who owns a pending obligation and what happens next                              */
/* ------------------------------------------------------------------------------------------------ */

export const ResponsibleOwnerSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('ASSIGNED_HUMAN_OWNER'), ownerRef: Schema.String }),
  Schema.Struct({
    escalateTo: Schema.Literals(GATE_OWNERS),
    kind: Schema.Literal('UNASSIGNED_ESCALATE'),
    missingInput: Schema.Literal('HUMAN_DISPOSITION_OWNER'),
  }),
]);
export type ResponsibleOwner = typeof ResponsibleOwnerSchema.Type;

export const NextStepSchema = Schema.Literals([
  'ASSIGN_HUMAN_DISPOSITION_OWNER',
  'COMPLETE_REMAINING_TARGETS',
  'CONFIRM_EXACT_OWNER_ACTION_BY_AUTHORIZED_HUMAN',
  'RECONCILE_OWNER_STATE_BEFORE_ANY_RETRY',
  'RESOLVE_CURRENT_BLOCKER',
]);
export type NextStep = typeof NextStepSchema.Type;

/**
 * The traceable record of an obligation Privacy handed over. It carries NO deadline: the time limit is the law's and the
 * approved process's, and no SLA is invented here. `destructiveActionPerformed` is a literal `false`: the type cannot say
 * otherwise. Repeating the handoff or reaching a retention boundary yields the same record.
 */
export const MeasureHandoffRecordSchema = Schema.Struct({
  destructiveActionPerformed: Schema.Literal(false),
  measureRef: Schema.String,
  nextStep: NextStepSchema,
  outcomeStatus: PrivacyOwnerExecutionStatusSchema,
  remainingContentRefs: Schema.Array(Schema.String),
  responsibleOwner: ResponsibleOwnerSchema,
  sourceDecisionRef: Schema.String,
  sourceDecisionRevision: Schema.String,
  timeLimit: Schema.Literal('SET_BY_APPROVED_PROCESS_NOT_BY_THIS_OWNER'),
});
export type MeasureHandoffRecord = typeof MeasureHandoffRecordSchema.Type;

const nextStepOf = (status: OutcomeStatus, assigned: boolean): NextStep => {
  if (status === 'BLOCKED') {
    return 'RESOLVE_CURRENT_BLOCKER';
  }
  if (status === 'INDETERMINATE') {
    return 'RECONCILE_OWNER_STATE_BEFORE_ANY_RETRY';
  }
  if (!assigned) {
    return 'ASSIGN_HUMAN_DISPOSITION_OWNER';
  }
  return status === 'PARTIAL' ? 'COMPLETE_REMAINING_TARGETS' : 'CONFIRM_EXACT_OWNER_ACTION_BY_AUTHORIZED_HUMAN';
};

export const handoffRecordOf = (
  outcome: PrivacyOwnerExecutionOutcomeEncoded,
  humanDispositionOwnerRef?: string,
): MeasureHandoffRecord => ({
  destructiveActionPerformed: false,
  measureRef: outcome.measureRef,
  nextStep: nextStepOf(outcome.status, humanDispositionOwnerRef !== undefined),
  outcomeStatus: outcome.status,
  remainingContentRefs: [...outcome.remainingContentRefs],
  responsibleOwner:
    humanDispositionOwnerRef === undefined
      ? {
          escalateTo: INPUT_OWNER.HUMAN_DISPOSITION_OWNER,
          kind: 'UNASSIGNED_ESCALATE',
          missingInput: 'HUMAN_DISPOSITION_OWNER',
        }
      : { kind: 'ASSIGNED_HUMAN_OWNER', ownerRef: humanDispositionOwnerRef },
  sourceDecisionRef: outcome.sourceDecisionRef,
  sourceDecisionRevision: outcome.sourceDecisionRevision,
  timeLimit: 'SET_BY_APPROVED_PROCESS_NOT_BY_THIS_OWNER',
});

/** An outcome counts as an open obligation until the owner evidences every exact target. */
export const isOpenObligation = (outcome: PrivacyOwnerExecutionOutcomeEncoded): boolean =>
  outcome.status !== 'ACHIEVED' && outcome.status !== 'NOT_APPLICABLE' && outcome.status !== 'BUSINESS_REJECTED';

/* ------------------------------------------------------------------------------------------------ */
/* External copy inventory (#603)                                                                   */
/* ------------------------------------------------------------------------------------------------ */

/**
 * What the owner's records prove about ONE attempt that may have reached a provider:
 * - `ACCEPTED`: the provider took the message (never delivery, retention or every copy);
 * - `POSSIBLE`: nobody knows whether it did, or the evidence disagrees;
 * - `TRANSMITTED_NOT_ACCEPTED`: it was refused or proven not accepted. That proves no acceptance, never that the
 *   provider holds no log or other data.
 * An attempt that provably made no request has no external fact at all.
 */
const ExternalDisclosureCertaintySchema = Schema.Literals(['ACCEPTED', 'POSSIBLE', 'TRANSMITTED_NOT_ACCEPTED']);
export type ExternalDisclosureCertainty = typeof ExternalDisclosureCertaintySchema.Type;

/** What kind of data a submission carries. Technical kinds, never Privacy's Personal Data Categories. */
const DisclosedDataKindSchema = Schema.Literals([
  'DOCUMENT_LINK',
  'MESSAGE_CONTENT',
  'PROVIDER_CORRELATION',
  'RECIPIENT_ENDPOINT',
]);
export type DisclosedDataKind = typeof DisclosedDataKindSchema.Type;

/** One attempt's disclosure to a provider account, in safe references only: never an address, content, link or secret. */
export const ExternalDisclosureSchema = Schema.Struct({
  attemptRef: Schema.String,
  certainty: ExternalDisclosureCertaintySchema,
  /** The sender configuration the attempt was bound to before it could be called; absent without a binding. */
  configurationRef: Schema.optionalKey(Schema.String),
  /** The Personal Data Categories the source declared, as stored; absent means the whole intended use. References only. */
  dataCategoryRefs: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  dataKinds: Schema.Array(DisclosedDataKindSchema),
  /** The message's document pins whose links the copy carries: the pin, never the Media Asset or the link itself. */
  documentPinRefs: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  /** The Privacy intended use the message was decided under, as stored; a reference, never a permission. */
  intendedUse: Schema.optionalKey(Schema.Struct({ ref: Schema.String, version: Schema.String })),
  intentRef: Schema.String,
  /** The Legal Entity the message's request was scoped to; absent for a request of the Tenant alone. */
  legalEntityId: Schema.optionalKey(LegalEntityRefSchema.fields.resourceId),
  /** The ORIGINAL business event of the copy; no later switch, callback or lookup moves it. */
  preparedAt: Schema.DateTimeUtcFromString,
  providerRef: Schema.optionalKey(Schema.String),
});
export type ExternalDisclosure = typeof ExternalDisclosureSchema.Type;

/**
 * One fact that a message may have reached a provider: an attempt, or a provider observation of one. Without a
 * `providerKey` no stored fact names the provider, and the possible effect is listed all the same.
 */
export interface ProviderObservationFact {
  readonly accountRef?: string;
  readonly disclosure?: ExternalDisclosure;
  readonly environment?: string;
  readonly observedAtMillis: number;
  readonly providerKey?: string;
}

/**
 * A Processing Relationship an authoritative owner supplied for one provider account. Nothing here is derived from a
 * provider key, route or host. A `subprocessor` stands behind the provider, whose own facts say nothing about it.
 */
export interface ExternalProcessingRelationship {
  readonly processingRelationshipRef: string;
  readonly providerKey: string;
  readonly subprocessor?: boolean;
  /** When the owner says the relationship held: from `validFromMillis`, up to but not including `validUntilMillis`. */
  readonly validFromMillis: number;
  readonly validUntilMillis?: number;
}

/**
 * What a provider DOCUMENTS it can do about a Privacy request on its copies of messages (#1677, T2-4). Closed values only;
 * none of them says that anything was deleted, restricted or proven:
 * - `MANUAL_REQUEST_NO_PROOF_DOCUMENTED`: the provider documents a manual request (no API) to remove specific copies, and no
 *   proof of the result for a single copy (Resend; see `docs/integrations/resend.md`, "Privacy requests at the provider");
 * - `NONE_DOCUMENTED`: nothing is documented to Communications (another provider, a subprocessor behind the provider, or a
 *   copy whose provider no stored fact names).
 */
export const ProviderMeasureCapabilitySchema = Schema.Literals([
  'MANUAL_REQUEST_NO_PROOF_DOCUMENTED',
  'NONE_DOCUMENTED',
]);
export type ProviderMeasureCapability = typeof ProviderMeasureCapabilitySchema.Type;

/** The documented capability of each provider, by the provider part of its key (`<provider>:<account>:<environment>`). */
const DOCUMENTED_PROVIDER_MEASURE_CAPABILITY: Readonly<Record<string, ProviderMeasureCapability>> = Object.freeze({
  resend: 'MANUAL_REQUEST_NO_PROOF_DOCUMENTED',
});

/**
 * The handoff of the obligation for the provider-side copies of one holder to Privacy (AD-11). It is a descriptor, not a
 * status: Privacy stays the process owner and records the obligation through its own External Obligation Action, with the
 * Communications module (the D22 Messaging Adapter owner) as the owner responsible for the provider-side request and its
 * evidence. Whether it is open, achieved or anything else is stated ONLY by Privacy's External Obligation ledger
 * (`statusAuthority`); this Read never claims a status, so it can never contradict that ledger.
 */
export const ProviderSideObligationSchema = Schema.Struct({
  nextStep: Schema.Literals([
    'RESPONSIBLE_OWNER_ESTABLISHES_A_PROVIDER_PROCEDURE',
    'RESPONSIBLE_OWNER_REQUESTS_THE_PROVIDER_MEASURE_MANUALLY',
  ]),
  processOwner: Schema.Literal('privacy.core'),
  recordedThrough: Schema.Literal('privacy.core.record-external-obligation'),
  requiredResult: Schema.Literal('PROVIDER_SIDE_COPY_MEASURE_EVIDENCED'),
  responsibleOwner: Schema.Literal(COMMUNICATIONS_OWNER_CAPABILITY),
  statusAuthority: Schema.Literal('PRIVACY_EXTERNAL_OBLIGATION_LEDGER'),
});
export type ProviderSideObligation = typeof ProviderSideObligationSchema.Type;

const providerSideObligationOf = (capability: ProviderMeasureCapability): ProviderSideObligation => ({
  nextStep:
    capability === 'MANUAL_REQUEST_NO_PROOF_DOCUMENTED'
      ? 'RESPONSIBLE_OWNER_REQUESTS_THE_PROVIDER_MEASURE_MANUALLY'
      : 'RESPONSIBLE_OWNER_ESTABLISHES_A_PROVIDER_PROCEDURE',
  processOwner: 'privacy.core',
  recordedThrough: 'privacy.core.record-external-obligation',
  requiredResult: 'PROVIDER_SIDE_COPY_MEASURE_EVIDENCED',
  responsibleOwner: COMMUNICATIONS_OWNER_CAPABILITY,
  statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER',
});

/** The provider part of a provider key; a key without one names no provider family. */
const providerOf = (providerKey: string | undefined): string | undefined => {
  const [provider] = providerKey?.split(':') ?? [];
  return provider === undefined || provider === '' ? undefined : provider;
};

const capabilityOf = (providerKey: string | undefined): ProviderMeasureCapability => {
  const provider = providerOf(providerKey);
  return (provider === undefined ? undefined : DOCUMENTED_PROVIDER_MEASURE_CAPABILITY[provider]) ?? 'NONE_DOCUMENTED';
};

export const ExternalCopyRelationshipSchema = Schema.Literals([
  'CURRENT_TRANSPORT',
  'HISTORICAL_TRANSPORT',
  'PRIOR_ACCOUNT_SAME_PROVIDER',
  'PRIOR_PROVIDER',
]);

export interface ExternalCopyHolder {
  readonly accountRef?: string;
  readonly disclosures: readonly ExternalDisclosure[];
  readonly environment?: string;
  readonly firstObservedAt: DateTime.Utc;
  /** A technical reference to the transport account, NOT a legal role holder. */
  readonly holderRef: string;
  readonly lastObservedAt: DateTime.Utc;
  readonly processingRelationshipRef?: string;
  /** What this holder documents it can do about a Privacy request on its copies; never a result. */
  readonly providerMeasureCapability: ProviderMeasureCapability;
  /** A provider request is never evidence of provider-side disposition: that evidence is step 22's. */
  readonly providerSideDispositionEvidence: 'NOT_HELD_BY_COMMUNICATIONS';
  /** The obligation for this holder's copies, handed to Privacy with its responsible owner; its status is Privacy's (AD-11). */
  readonly providerSideObligation: ProviderSideObligation;
  /**
   * - `CURRENT_TRANSPORT`: the deployment SAID that this is the provider it uses now;
   * - `PRIOR_ACCOUNT_SAME_PROVIDER`: it was handed messages under another account or environment of the provider the
   *   deployment says is current: the route to that provider changed, the provider was not replaced (#1671);
   * - `PRIOR_PROVIDER`: it was handed messages and the deployment says a DIFFERENT provider is current now;
   * - `HISTORICAL_TRANSPORT`: it was handed messages and nobody told Communications which provider is current, so it
   *   claims neither. The latest fact is never taken for the current transport: it only says who was handed a message last.
   */
  readonly relationship: typeof ExternalCopyRelationshipSchema.Type;
  /** No authoritative Processing Relationship was supplied: who legally holds the copy is open. */
  readonly unresolvedHolder: boolean;
}

/** What every entry of one provider shares, while it is put together. */
type SharedHolder = Omit<ExternalCopyHolder, 'disclosures' | 'unresolvedHolder'>;
type HolderDraft = { -readonly [Key in keyof SharedHolder]: SharedHolder[Key] };

interface ProviderFacts {
  accountRef: string | undefined;
  readonly disclosures: Map<string, ExternalDisclosure>;
  environment: string | undefined;
  first: number;
  last: number;
  readonly providerKey: string | undefined;
}

const factsByProvider = (facts: readonly ProviderObservationFact[]): readonly ProviderFacts[] => {
  const byProvider = new Map<string | undefined, ProviderFacts>();
  for (const { accountRef, disclosure, environment, observedAtMillis, providerKey } of facts) {
    const known = byProvider.get(providerKey) ?? {
      accountRef,
      disclosures: new Map<string, ExternalDisclosure>(),
      environment,
      first: observedAtMillis,
      last: observedAtMillis,
      providerKey,
    };
    known.accountRef ??= accountRef;
    known.environment ??= environment;
    known.first = Math.min(known.first, observedAtMillis);
    known.last = Math.max(known.last, observedAtMillis);
    if (disclosure !== undefined) {
      known.disclosures.set(disclosure.attemptRef, disclosure);
    }
    byProvider.set(providerKey, known);
  }
  // a possible effect with no known provider sorts last
  return [...byProvider.values()].toSorted((left, right) =>
    (left.providerKey ?? '\uFFFF').localeCompare(right.providerKey ?? '\uFFFF', 'en'),
  );
};

const relationshipOf = (
  providerKey: string | undefined,
  currentProviderKey: string | undefined,
): ExternalCopyHolder['relationship'] => {
  if (providerKey === undefined || currentProviderKey === undefined) {
    return 'HISTORICAL_TRANSPORT';
  }
  if (providerKey === currentProviderKey) {
    return 'CURRENT_TRANSPORT';
  }
  const provider = providerOf(providerKey);
  return provider !== undefined && provider === providerOf(currentProviderKey)
    ? 'PRIOR_ACCOUNT_SAME_PROVIDER'
    : 'PRIOR_PROVIDER';
};

const byPreparation = (left: ExternalDisclosure, right: ExternalDisclosure): number =>
  DateTime.toEpochMillis(left.preparedAt) - DateTime.toEpochMillis(right.preparedAt) ||
  left.attemptRef.localeCompare(right.attemptRef, 'en');

const millisOf = ({ preparedAt }: ExternalDisclosure): number => DateTime.toEpochMillis(preparedAt);

const heldAt = ({ validFromMillis, validUntilMillis }: ExternalProcessingRelationship, millis: number): boolean =>
  millis >= validFromMillis && (validUntilMillis === undefined || millis < validUntilMillis);

/** For a holder known only from observations, with no listed attempt: every one of them falls into the period. */
const heldThroughout = (relationship: ExternalProcessingRelationship, first: number, last: number): boolean =>
  heldAt(relationship, first) && heldAt(relationship, last);

const holdersOfProvider = (
  { accountRef, disclosures, environment, first, last, providerKey }: ProviderFacts,
  currentProviderKey: string | undefined,
  relationships: readonly ExternalProcessingRelationship[],
): readonly ExternalCopyHolder[] => {
  const held: HolderDraft = {
    firstObservedAt: DateTime.makeUnsafe(first),
    holderRef: `step-22-provider:${providerKey ?? 'unresolved'}`,
    lastObservedAt: DateTime.makeUnsafe(last),
    providerMeasureCapability: capabilityOf(providerKey),
    providerSideDispositionEvidence: 'NOT_HELD_BY_COMMUNICATIONS',
    providerSideObligation: providerSideObligationOf(capabilityOf(providerKey)),
    relationship: relationshipOf(providerKey, currentProviderKey),
  };
  if (accountRef !== undefined) {
    held.accountRef = accountRef;
  }
  if (environment !== undefined) {
    held.environment = environment;
  }
  const listed = [...disclosures.values()].toSorted(byPreparation);
  const supplied = relationships.filter((relationship) => relationship.providerKey === providerKey);
  const direct = supplied.filter(({ subprocessor }) => subprocessor !== true);
  const directHolders: ExternalCopyHolder[] = direct.flatMap((relationship) => {
    const { processingRelationshipRef } = relationship;
    const covered = listed.filter((disclosure) => heldAt(relationship, millisOf(disclosure)));
    const applies = listed.length === 0 ? heldThroughout(relationship, first, last) : covered.length > 0;
    return applies ? [{ ...held, disclosures: covered, processingRelationshipRef, unresolvedHolder: false }] : [];
  });
  // what no supplied relationship covers keeps an open holder: a later relationship never inherits an earlier copy
  const uncovered = listed.filter((disclosure) =>
    direct.every((relationship) => !heldAt(relationship, millisOf(disclosure))),
  );
  if (uncovered.length > 0 || directHolders.length === 0) {
    directHolders.unshift({ ...held, disclosures: uncovered, unresolvedHolder: true });
  }
  // what the provider proved says nothing about a further processor: its copy of each message stays only possible
  const furtherHolders = supplied.flatMap((relationship): ExternalCopyHolder[] => {
    const { processingRelationshipRef, subprocessor } = relationship;
    const possible = listed.flatMap((disclosure): ExternalDisclosure[] =>
      heldAt(relationship, millisOf(disclosure)) ? [{ ...disclosure, certainty: 'POSSIBLE' }] : [],
    );
    const applies = listed.length === 0 ? heldThroughout(relationship, first, last) : possible.length > 0;
    // what the provider documents binds the provider only: nothing is documented for a processor behind it
    return subprocessor === true && applies
      ? [
          {
            ...held,
            disclosures: possible,
            processingRelationshipRef,
            providerMeasureCapability: 'NONE_DOCUMENTED',
            providerSideObligation: providerSideObligationOf('NONE_DOCUMENTED'),
            unresolvedHolder: false,
          },
        ]
      : [];
  });
  return [...directHolders, ...furtherHolders];
};

/**
 * The known external holders of a copy, from every attempt that may have reached a provider and every provider
 * observation. Replacing a provider keeps every earlier holder: a provider change never erases a historical obligation
 * (#603) and nothing here asks any provider to delete anything. `currentProviderKey` is a deployment fact (step 22's
 * configured transport); without it no holder is called current. `relationships` are the owners' own, each for its own
 * period; whatever none of them covers stays an unresolved holder.
 */
export const externalCopyInventoryOf = (
  facts: readonly ProviderObservationFact[],
  currentProviderKey?: string,
  relationships: readonly ExternalProcessingRelationship[] = [],
): readonly ExternalCopyHolder[] =>
  factsByProvider(facts).flatMap((provider) => holdersOfProvider(provider, currentProviderKey, relationships));

/* ------------------------------------------------------------------------------------------------ */
/* The manual-operable disposition process (AC-13), as a typed contract                             */
/* ------------------------------------------------------------------------------------------------ */

export const DispositionStepActorSchema = Schema.Literals([
  'AUTHORIZED_HUMAN',
  'COMMUNICATIONS_OBSERVATION_ONLY',
  'OWNER_ACTION',
  'PRIVACY_PROCESS',
]);
export type DispositionStepActor = typeof DispositionStepActorSchema.Type;

export interface ManualDispositionStep {
  readonly actor: DispositionStepActor;
  /** True only for the one step that may change owner data; it is never automated and never created by this lane. */
  readonly changesOwnerData: boolean;
  readonly key:
    | 'ANTI_RESURRECTION_PROTECTION_RECORDED'
    | 'AUTHORIZED_HUMAN_CONFIRMS_EXACT_OWNER_ACTION'
    | 'CURRENT_BLOCKERS_AND_LEGAL_HOLD_RECHECKED'
    | 'OBLIGATION_IDENTIFIED_AND_HANDED_TO_PRIVACY'
    | 'OWNER_ACTION_EXECUTED_FOR_THE_EXACT_SCOPE'
    | 'OWNER_EVIDENCES_THE_EXACT_OUTCOME'
    | 'PRIVACY_APPROVES_THE_EXACT_MEASURE';
}

/**
 * The process an approved obligation follows, as data. Only the owner Action step changes data, only a human starts it, and
 * the steps before and after it observe, decide, evidence or protect. The responsible owner and any time limit are inputs the
 * approved process supplies (`MeasureHandoffRecord.timeLimit`); none is invented here, and disabling automatic deletion is
 * not this process: an open obligation stays open and escalates through the handoff record until it is evidenced. No Action in
 * Communications performs the data-changing step today (every personal-data table blocks UPDATE and DELETE): it is a human act
 * outside the application, and its result counts only with a real enforcement signal (`OwnerEnforcementSignal`).
 */
export const manualDispositionProcess: readonly ManualDispositionStep[] = Object.freeze([
  {
    actor: 'COMMUNICATIONS_OBSERVATION_ONLY',
    changesOwnerData: false,
    key: 'OBLIGATION_IDENTIFIED_AND_HANDED_TO_PRIVACY',
  },
  { actor: 'PRIVACY_PROCESS', changesOwnerData: false, key: 'PRIVACY_APPROVES_THE_EXACT_MEASURE' },
  { actor: 'PRIVACY_PROCESS', changesOwnerData: false, key: 'CURRENT_BLOCKERS_AND_LEGAL_HOLD_RECHECKED' },
  { actor: 'AUTHORIZED_HUMAN', changesOwnerData: false, key: 'AUTHORIZED_HUMAN_CONFIRMS_EXACT_OWNER_ACTION' },
  { actor: 'OWNER_ACTION', changesOwnerData: true, key: 'OWNER_ACTION_EXECUTED_FOR_THE_EXACT_SCOPE' },
  { actor: 'COMMUNICATIONS_OBSERVATION_ONLY', changesOwnerData: false, key: 'OWNER_EVIDENCES_THE_EXACT_OUTCOME' },
  { actor: 'PRIVACY_PROCESS', changesOwnerData: false, key: 'ANTI_RESURRECTION_PROTECTION_RECORDED' },
]);
