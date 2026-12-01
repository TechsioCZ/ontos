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
  holderRef: Schema.toEncoded(Schema.OptionFromNullOr(Ref)),
  unknownReason: Schema.toEncoded(Schema.OptionFromNullOr(Ref)),
});
export type ExternalRoleHolder = typeof ExternalRoleHolderSchema.Type;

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
  evidenceRefs: Schema.Array(Ref).check(Schema.isMaxLength(128)),
  executionStatus: ExternalObligationStatusSchema,
  forwardingStatus: ExternalDeliveryStatusSchema,
  notificationStatus: ExternalDeliveryStatusSchema,
  processingRelationshipRef: Ref,
  provenanceRefs: Schema.Array(Ref).check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  reason: Schema.toEncoded(Schema.OptionFromNullOr(Ref)),
  requiredResult: Ref,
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
 * The evidence references that can be about an effect. Those an obligation names itself by (its approval, subject,
 * scope, holder and provenance) existed before any effect, so they may be carried but never count.
 */
const effectRefsOf = (obligation: ExternalObligation): readonly string[] => {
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
  return obligation.evidenceRefs.filter((ref) => !ownRefs.has(ref));
};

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
  return statesAnEffect.has(input.executionStatus) && effectRefsOf(input).length === 0
    ? 'An achieved or partial execution result requires evidence of the effect'
    : undefined;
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
        evidenceRefs: [...new Set(input.evidenceRefs)],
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
  const nextEvidence = new Set(next.evidenceRefs);
  if (!current.evidenceRefs.every((ref) => nextEvidence.has(ref))) {
    return 'A revision keeps every earlier evidence reference';
  }
  // what was already held may be the acknowledgement of the request, or may have proven only a part
  const held = new Set([...current.evidenceRefs, ...current.provenanceRefs]);
  return statesMoreEffect(current.executionStatus, next.executionStatus) &&
    effectRefsOf(next).every((ref) => held.has(ref))
    ? 'A newly stated effect requires evidence the obligation did not already hold'
    : undefined;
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
  update: Pick<ExternalObligation, 'notificationStatus' | 'forwardingStatus' | 'evidenceRefs' | 'reason' | 'updatedAt'>,
): ExternalObligation => ({
  ...obligation,
  ...update,
  evidenceRefs: [...new Set(update.evidenceRefs)],
  revision: obligation.revision + 1,
});
