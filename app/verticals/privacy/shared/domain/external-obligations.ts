import { PrivacyIsoTimestampSchema } from './privacy-subject.ts';
import { Effect, Schema } from 'effect';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const Timestamp = PrivacyIsoTimestampSchema;

export const ExternalPrivacyRoleSchema = Schema.Literals(['CONTROLLER', 'PROCESSOR', 'RECIPIENT']);
export type ExternalPrivacyRole = typeof ExternalPrivacyRoleSchema.Type;

export const ExternalObligationStatusSchema = Schema.Literals([
  'PENDING',
  'ACHIEVED',
  'PARTIAL',
  'BUSINESS_REJECTED',
  'NOT_APPLICABLE',
  'FAILED',
  'BLOCKED',
  'INDETERMINATE',
]);
export type ExternalObligationStatus = typeof ExternalObligationStatusSchema.Type;

export const ExternalDeliveryStatusSchema = Schema.Literals([
  'NOT_REQUIRED',
  'PENDING',
  'SENT',
  'ACKNOWLEDGED',
  'FAILED',
  'INDETERMINATE',
]);
export type ExternalDeliveryStatus = typeof ExternalDeliveryStatusSchema.Type;

export const ExternalRoleHolderSchema = Schema.Struct({
  role: ExternalPrivacyRoleSchema,
  /** A real role holder reference, never an External Business System or route. */
  holderKnown: Schema.Boolean,
  holderRef: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  unknownReason: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
});
export type ExternalRoleHolder = typeof ExternalRoleHolderSchema.Type;

/**
 * What a piece of evidence of an External Obligation IS (#1677, #1752 AC7, AD-6). Only an EXECUTION_EFFECT can show that a
 * measure took effect. An acknowledgement, a queue receipt, an approval or a human confirmation without an effect is
 * never one, however it is labelled in prose.
 */
export const ExternalObligationEvidenceKindSchema = Schema.Literals([
  'ACKNOWLEDGEMENT',
  'APPROVAL',
  'EXECUTION_EFFECT',
]);
export type ExternalObligationEvidenceKind = typeof ExternalObligationEvidenceKindSchema.Type;

export const ExternalObligationEvidenceSchema = Schema.Struct({
  kind: ExternalObligationEvidenceKindSchema,
  ref: Ref,
  /** Who issued it. Absent only on a reference recorded before evidence was typed, which counts as an acknowledgement. */
  issuerRef: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  /** The exact target it is about: the role holder or one affected scope of this obligation. */
  targetRef: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  /** When the issuer observed what it states. */
  observedAt: Timestamp.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
});
export type ExternalObligationEvidence = typeof ExternalObligationEvidenceSchema.Type;

export const ExternalObligationSchema = Schema.Struct({
  measureId: Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyMeasureId'))),
  obligationId: Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyObligationId'))),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  roleHolder: ExternalRoleHolderSchema,
  sourceDecisionRef: Ref,
  sourceDecisionRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  subjectRef: Ref,
  tenantId: Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyTenantId'))),
  /** Original processing/disclosure relation, retained across route changes. */
  affectedScopeRefs: Schema.Array(Ref).check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  createdAt: Timestamp,
  evidence: Schema.Array(ExternalObligationEvidenceSchema).check(Schema.isMaxLength(128)),
  executionStatus: ExternalObligationStatusSchema,
  forwardingStatus: ExternalDeliveryStatusSchema,
  notificationStatus: ExternalDeliveryStatusSchema,
  processingRelationshipRef: Ref,
  provenanceRefs: Schema.Array(Ref).check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  reason: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  requiredResult: Ref,
  /**
   * The owner responsible for executing and evidencing the measure at this holder, when Privacy handed it to one (for
   * provider-side copies of messages: the Communications module, AD-11). Privacy stays the process owner.
   */
  responsibleOwnerRef: Ref.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  updatedAt: Timestamp,
});
export type ExternalObligation = typeof ExternalObligationSchema.Type;

export interface ExternalObligationSet {
  readonly complete: boolean;
  readonly obligations: readonly ExternalObligation[];
  readonly unresolvedObligationIds: readonly string[];
}

const terminalExecution = new Set<ExternalObligationStatus>(['ACHIEVED', 'BUSINESS_REJECTED', 'NOT_APPLICABLE']);
const deliveryComplete = (status: ExternalDeliveryStatus): boolean =>
  status === 'NOT_REQUIRED' || status === 'ACKNOWLEDGED';

/** A write that can never succeed as it stands: a refusal of its content, not an unavailable ledger. */
export class ExternalObligationInvariantError extends Schema.TaggedError<ExternalObligationInvariantError>()(
  'ExternalObligationInvariantError',
  { reason: Schema.String },
) {}

/** Statuses that state an effect happened, in whole or in part: a claim, an acknowledgement or a receipt is none. */
const statesAnEffect = new Set<ExternalObligationStatus>(['ACHIEVED', 'PARTIAL']);

/**
 * The evidence that shows an effect: an EXECUTION_EFFECT issued by the role holder or the responsible owner, about the
 * holder or one affected scope of THIS obligation. A reference the obligation names itself by (its approval, subject,
 * scope, holder and provenance) existed before any effect, so it may be carried but never counts.
 */
const effectsOf = (obligation: ExternalObligation): readonly ExternalObligationEvidence[] => {
  const ownRefs = new Set<string | null>([
    obligation.measureId,
    obligation.obligationId,
    obligation.processingRelationshipRef,
    obligation.roleHolder.holderRef,
    obligation.sourceDecisionRef,
    obligation.subjectRef,
    ...obligation.affectedScopeRefs,
    ...obligation.provenanceRefs,
  ]);
  const issuers = new Set(
    [obligation.roleHolder.holderRef, obligation.responsibleOwnerRef].filter((ref) => ref !== null),
  );
  const targets = new Set(
    [obligation.roleHolder.holderRef, ...obligation.affectedScopeRefs].filter((ref) => ref !== null),
  );
  return obligation.evidence.filter(
    ({ issuerRef, kind, observedAt, ref, targetRef }) =>
      kind === 'EXECUTION_EFFECT' &&
      !ownRefs.has(ref) &&
      observedAt !== null &&
      issuerRef !== null &&
      issuers.has(issuerRef) &&
      targetRef !== null &&
      targets.has(targetRef),
  );
};

/** Whether an effect names each affected scope itself, rather than only the role holder as a whole. */
const evidencesEveryScope = (obligation: ExternalObligation): boolean => {
  const targets = new Set(effectsOf(obligation).map(({ targetRef }) => targetRef));
  return obligation.affectedScopeRefs.every((scopeRef) => targets.has(scopeRef));
};

/**
 * Whether the effects close the WHOLE obligation and not only a part of it (#1790): an effect for every affected scope, or
 * one about the role holder as a whole. A holder effect among `heldRefs` was already there while the obligation was not
 * achieved, so it showed only a part.
 */
const closesEveryScope = (obligation: ExternalObligation, heldRefs: ReadonlySet<string> = new Set()): boolean =>
  effectsOf(obligation).some(
    ({ ref, targetRef }) => targetRef === obligation.roleHolder.holderRef && !heldRefs.has(ref),
  ) || evidencesEveryScope(obligation);

const PARTLY_EVIDENCED =
  'An achieved execution result requires execution effect evidence for every affected scope or a new one about the role holder as a whole';

const untypedEffectOf = (obligation: ExternalObligation): boolean =>
  obligation.evidence.some(
    ({ issuerRef, kind, observedAt, targetRef }) =>
      kind === 'EXECUTION_EFFECT' && (issuerRef === null || targetRef === null || observedAt === null),
  );

const sameEvidence = Schema.toEquivalence(ExternalObligationEvidenceSchema);

/** One entry per distinct piece of evidence. */
const distinctEvidence = (evidence: readonly ExternalObligationEvidence[]): readonly ExternalObligationEvidence[] =>
  evidence.filter((entry, index) => evidence.findIndex((other) => sameEvidence(entry, other)) === index);

const invariantIssueOf = (input: ExternalObligation): string | undefined => {
  if (input.affectedScopeRefs.length === 0) {
    return 'External obligation requires an affected scope';
  }
  if (input.provenanceRefs.length === 0) {
    return 'External obligation requires provenance';
  }
  if (input.roleHolder.holderKnown !== (input.roleHolder.holderRef !== null)) {
    return 'Role-holder identity must be explicit';
  }
  if (!input.roleHolder.holderKnown && input.roleHolder.unknownReason === null) {
    return 'Unknown role holder requires a reason';
  }
  if (input.roleHolder.holderKnown && input.roleHolder.unknownReason !== null) {
    return 'Known role holder cannot carry unknown reason';
  }
  if (untypedEffectOf(input)) {
    return 'Execution effect evidence requires its issuer, target and observation time';
  }
  if (statesAnEffect.has(input.executionStatus) && effectsOf(input).length === 0) {
    return 'An achieved or partial execution result requires execution effect evidence from the role holder or the responsible owner of its exact target';
  }
  return input.executionStatus === 'ACHIEVED' && !closesEveryScope(input) ? PARTLY_EVIDENCED : undefined;
};

/**
 * Builds the external obligation ledger from already proven processing
 * relationships. Provider transport and mapping stay with the owning adapter.
 */
export const createExternalObligation = (
  input: ExternalObligation,
): Effect.Effect<ExternalObligation, ExternalObligationInvariantError> => {
  const reason = invariantIssueOf(input);
  return reason === undefined
    ? Effect.succeed({
        ...input,
        affectedScopeRefs: [...new Set(input.affectedScopeRefs)],
        evidence: distinctEvidence(input.evidence),
        provenanceRefs: [...new Set(input.provenanceRefs)],
      })
    : Effect.fail(new ExternalObligationInvariantError({ reason }));
};

const roleHolderEquivalent = Schema.toEquivalence(ExternalRoleHolderSchema);

/** What an obligation IS, as opposed to how far it got: none of it changes across revisions. */
const IDENTITY_FIELDS = [
  'createdAt',
  'measureId',
  'obligationId',
  'processingRelationshipRef',
  'requiredResult',
  'responsibleOwnerRef',
  'sourceDecisionRef',
  'sourceDecisionRevision',
  'subjectRef',
  'tenantId',
] as const;

const sameScope = (left: readonly string[], right: readonly string[]): boolean => {
  const expected = new Set(left);
  const actual = new Set(right);
  return expected.size === actual.size && [...expected].every((ref) => actual.has(ref));
};

/** Whether `next` states an effect, or more of it, than `current` did. */
const statesMoreEffect = (current: ExternalObligationStatus, next: ExternalObligationStatus): boolean =>
  statesAnEffect.has(next) && current !== next && current !== 'ACHIEVED';

const revisionIssueOf = (current: ExternalObligation, next: ExternalObligation): string | undefined => {
  if (
    !IDENTITY_FIELDS.every((field) => current[field] === next[field]) ||
    !roleHolderEquivalent(current.roleHolder, next.roleHolder) ||
    !sameScope(current.affectedScopeRefs, next.affectedScopeRefs)
  ) {
    return 'A revision cannot change the identity of an External Obligation';
  }
  if (!current.evidence.every((entry) => next.evidence.some((kept) => sameEvidence(entry, kept)))) {
    return 'A revision keeps every earlier evidence reference';
  }
  // an acknowledgement or another scope's effect does not become an effect elsewhere by being declared again
  if (
    next.evidence.some(({ kind, ref, targetRef }) => {
      const earlier = current.evidence.filter((entry) => entry.ref === ref);
      return earlier.length > 0 && !earlier.some((entry) => entry.kind === kind && entry.targetRef === targetRef);
    })
  ) {
    return 'A reference already held cannot be declared again with another kind or target';
  }
  // what was already held may be the acknowledgement of the request, or may have proven only a part
  const held = new Set([...current.evidence.map(({ ref }) => ref), ...current.provenanceRefs]);
  if (!statesMoreEffect(current.executionStatus, next.executionStatus)) {
    return undefined;
  }
  if (effectsOf(next).every(({ ref }) => held.has(ref))) {
    // Partial results may already have evidenced every scope, each by its own effect: saying so needs no further reference.
    // An effect about the holder as a whole held while the obligation was not achieved showed only a part and never counts.
    // What the obligation already held must be what shows every scope: an entry that did not count before (a provenance
    // reference, an effect of a foreign issuer) does not start to count by being declared again.
    const heldEffects = effectsOf(current);
    return current.executionStatus === 'PARTIAL' &&
      next.executionStatus === 'ACHIEVED' &&
      evidencesEveryScope(current) &&
      effectsOf(next).every((effect) => heldEffects.some((kept) => sameEvidence(effect, kept)))
      ? undefined
      : 'A newly stated effect requires evidence the obligation did not already hold';
  }
  return next.executionStatus === 'ACHIEVED' && !closesEveryScope(next, held) ? PARTLY_EVIDENCED : undefined;
};

/**
 * A later revision of the SAME obligation (#1677): statuses, provenance and reason may move and evidence only grows; the
 * measure, subject, role holder, affected scope, processing relationship, source decision and revision and the required
 * result never change. A result for another measure, scope or revision is another obligation and completes nothing here.
 */
export const reviseExternalObligation = (
  current: ExternalObligation,
  next: ExternalObligation,
): Effect.Effect<ExternalObligation, ExternalObligationInvariantError> => {
  const reason = revisionIssueOf(current, next);
  return reason === undefined
    ? createExternalObligation(next)
    : Effect.fail(new ExternalObligationInvariantError({ reason }));
};

/** Notification/forwarding receipts never promote execution to a completed outcome. */
export const assessExternalObligations = (obligations: readonly ExternalObligation[]): ExternalObligationSet => {
  const unresolved: string[] = [];
  for (const obligation of obligations) {
    if (
      !obligation.roleHolder.holderKnown ||
      !terminalExecution.has(obligation.executionStatus) ||
      // a record stored before every scope had to be evidenced is not read as done
      (obligation.executionStatus === 'ACHIEVED' && !closesEveryScope(obligation)) ||
      !deliveryComplete(obligation.notificationStatus) ||
      !deliveryComplete(obligation.forwardingStatus)
    ) {
      unresolved.push(obligation.obligationId);
    }
  }
  return {
    complete: obligations.length > 0 && unresolved.length === 0,
    obligations: [...obligations],
    unresolvedObligationIds: unresolved,
  };
};

/** A route/provider change updates transport provenance, not business identity. */
export const updateExternalObligationDelivery = (
  obligation: ExternalObligation,
  update: Pick<ExternalObligation, 'notificationStatus' | 'forwardingStatus' | 'evidence' | 'reason' | 'updatedAt'>,
): ExternalObligation => ({
  ...obligation,
  ...update,
  evidence: distinctEvidence(update.evidence),
  revision: obligation.revision + 1,
});
