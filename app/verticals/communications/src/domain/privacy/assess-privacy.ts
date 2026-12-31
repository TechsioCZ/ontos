import { trustedNow } from '@app/core-runtime';
import { Data, Effect, Exit, identity, Option } from 'effect';
import type { DateTime } from 'effect';

import { PRIVACY_STOP_OF_FACT } from '../catalog/vocabulary.ts';
import type { PrivacyFact, PrivacyStopReason } from '../catalog/vocabulary.ts';
import { ProcessingEligibilityGate, ProcessingEligibilityVerdict } from './eligibility-gate.ts';
import type {
  EligibilityEvidence,
  IndeterminateCause,
  NotAllowedBasis,
  ProcessingEligibilityQuery,
  ProcessingEligibilityVerdictCase,
  UnavailableReason,
} from './eligibility-gate.ts';
import { safeCauseSummaryOf } from '../intake/safe-cause.ts';
import { processingScopeKey, subjectLocatorKey } from './processing-scope.ts';
import type { ProcessingScope } from './processing-scope.ts';

/**
 * What Communications concludes from one Privacy answer for ONE exact scope (#1396, BR-01, BR-03, BR-04). Four
 * outcomes, none of them convertible into another:
 * - `Allowed`: the owner evidenced a Current ALLOWED for exactly the question asked, which it ECHOED (intended use and
 *   dynamic facts). It permits only to CONTINUE into the independent recipient, source and channel checks; it is not
 *   Permission, not a send and not a delivery.
 * - `NotAllowed`: the owner PROVED a prohibition of this scope, with its own evidence.
 * - `Indeterminate`: the owner answered but could not evidence a decision; no prohibition is proven.
 * - `Unavailable`: no decision was reached (denied access, owner outage, ambiguous context). It is not an owner decision.
 * `Allowed` carries the key of the scope it answered, so it can never be applied to another purpose, controller, subject
 * or channel, and nothing here expires or renews: a later handoff asks Privacy again.
 */
export type PrivacyAssessmentCase = Data.TaggedEnum<{
  Allowed: { readonly assessedAt: DateTime.Utc; readonly evidence: EligibilityEvidence; readonly scopeKey: string };
  Indeterminate: {
    readonly assessedAt: DateTime.Utc;
    readonly cause: IndeterminateCause;
    readonly evidence?: EligibilityEvidence;
    readonly scopeKey: string;
  };
  NotAllowed: {
    readonly assessedAt: DateTime.Utc;
    readonly basis: NotAllowedBasis;
    readonly evidence?: EligibilityEvidence;
    readonly scopeKey: string;
  };
  Unavailable: { readonly assessedAt: DateTime.Utc; readonly reason: UnavailableReason; readonly scopeKey: string };
}>;
export const PrivacyAssessment = Data.taggedEnum<PrivacyAssessmentCase>();

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === a.length && right.size === b.length && left.size === right.size && a.every((x) => right.has(x));
};

const sameRecipient = (left: ProcessingScope['recipient'], right: ProcessingScope['recipient']) =>
  left.moduleId === right.moduleId && left.resourceType === right.resourceType && left.resourceId === right.resourceId;

/**
 * The decision is for exactly the question that was asked (#1752):
 * - for a subject Privacy bound, Privacy ECHOES the intended-use reference and version and the dynamic facts it evaluated
 *   (binding, original recipient, channel, purpose, data categories), its evidence cites that very policy revision, and
 *   the subject it RESOLVED is the binding that was asked about;
 * - for a source record or a Party target (AD-1), Privacy echoes nothing: the adapter's own declaration for THIS answer
 *   must be exactly the scope (locator with its activity, intended use, recipient, channel, catalog purpose), and the
 *   activity Privacy resolved must be the one declared;
 * - every declared data category is in the scope Privacy resolved.
 * The rest of the resolved scope (controller, purpose version, recipients) is Privacy's own: the source never declares it.
 * A decision for another question is never applied, in either direction.
 */
type Echo = EligibilityEvidence['echo'];
type DeclaredEcho = Extract<Echo, { readonly basis: 'DECLARED_NOT_ECHOED' }>;

const sameUse = (echo: Echo, scope: ProcessingScope) =>
  echo.intendedUse.ref === scope.intendedUse.ref && echo.intendedUse.version === scope.intendedUse.version;

/**
 * A source-processing answer applies only to the question asked. Privacy itself enforces the intended use and the Legal Entity
 * when it matches its context; the echo compared here is the adapter's own copy of the asked scope, so what Communications really
 * checks of Privacy's answer is the activity it evaluated (`evaluatedScope.operation`).
 */
const declarationCoversScope = (echo: DeclaredEcho, evidence: EligibilityEvidence, scope: ProcessingScope) =>
  scope.subject.kind !== 'PRIVACY_BINDING' &&
  subjectLocatorKey(echo.subject) === subjectLocatorKey(scope.subject) &&
  evidence.evaluatedScope.operation === scope.subject.operation &&
  sameUse(echo, scope) &&
  sameRecipient(echo.recipient, scope.recipient) &&
  echo.channel === scope.channel &&
  echo.catalogPurposeRef === scope.catalogPurposeRef;

const evidenceCoversScope = (evidence: EligibilityEvidence, scope: ProcessingScope) => {
  const { echo, evaluatedScope } = evidence;
  const declaredCategories = scope.dataCategoryRefs ?? [];
  const evaluatedCategories = new Set(evaluatedScope.dataCategoryRefs);
  const categoriesCovered = declaredCategories.every((category) => evaluatedCategories.has(category));
  if ('basis' in echo) {
    return declarationCoversScope(echo, evidence, scope) && categoriesCovered;
  }
  return (
    scope.subject.kind === 'PRIVACY_BINDING' &&
    echo.bindingRef === scope.subject.bindingRef &&
    evaluatedScope.privacySubjectRef === scope.subject.bindingRef &&
    sameUse(echo, scope) &&
    evidence.policyRevisions.some(
      ({ policyRef, revision }) => policyRef === scope.intendedUse.ref && revision === scope.intendedUse.version,
    ) &&
    sameRecipient(echo.recipient, scope.recipient) &&
    echo.channel === scope.channel &&
    echo.sourcePurposeRef === scope.catalogPurposeRef &&
    sameSet(echo.dataCategoryRefs ?? [], declaredCategories) &&
    categoriesCovered
  );
};

const assessmentOf = (
  verdict: ProcessingEligibilityVerdictCase,
  query: ProcessingEligibilityQuery,
  assessedAt: DateTime.Utc,
): PrivacyAssessmentCase => {
  const scopeKey = processingScopeKey(query.scope);
  const indeterminate = (cause: IndeterminateCause, evidence?: EligibilityEvidence) =>
    evidence === undefined
      ? PrivacyAssessment.Indeterminate({ assessedAt, cause, scopeKey })
      : PrivacyAssessment.Indeterminate({ assessedAt, cause, evidence, scopeKey });
  return ProcessingEligibilityVerdict.$match(verdict, {
    Allowed: ({ evidence }) =>
      evidenceCoversScope(evidence, query.scope)
        ? PrivacyAssessment.Allowed({ assessedAt, evidence, scopeKey })
        : indeterminate('EVIDENCE_SCOPE_MISMATCH', evidence),
    Indeterminate: ({ cause, evidence }) => indeterminate(cause, evidence),
    NotAllowed: ({ basis, evidence }) => {
      // A proven prohibition needs the owner's evidence for exactly this scope; without it nothing is proven.
      if (evidence === undefined) {
        return indeterminate('EVIDENCE_MISSING');
      }
      return evidenceCoversScope(evidence, query.scope)
        ? PrivacyAssessment.NotAllowed({ assessedAt, basis, evidence, scopeKey })
        : indeterminate('EVIDENCE_SCOPE_MISMATCH', evidence);
    },
  });
};

/**
 * Ask Privacy about one exact scope and conclude. Never fails and never allows by default: a gate that is
 * unavailable, throws, dies or does not answer within its deadline is `Unavailable` for THIS question only.
 */
export const assessPrivacyEligibility = Effect.fn('Communications.assessPrivacyEligibility')(function* assess(
  query: ProcessingEligibilityQuery,
) {
  const gate = yield* Effect.service(ProcessingEligibilityGate);
  const assessedAt = yield* trustedNow.pipe(Effect.orDie);
  const scopeKey = processingScopeKey(query.scope);
  const unavailable = (reason: UnavailableReason) => PrivacyAssessment.Unavailable({ assessedAt, reason, scopeKey });
  return yield* Effect.suspend(() => gate.check(query)).pipe(
    Effect.map((verdict) => assessmentOf(verdict, query, assessedAt)),
    Effect.catchTag('ProcessingEligibilityUnavailable', ({ reason }) => Effect.succeed(unavailable(reason))),
    Effect.timeoutOption(gate.checkTimeout),
    Effect.map(Option.getOrElse(() => unavailable('OWNER_UNAVAILABLE'))),
    // A defective adapter is logged by its safe kind only (never its raw cause), kept out of this result and treated as an unavailable owner.
    Effect.tapCause((cause) =>
      Effect.logError('Privacy eligibility check failed unexpectedly; failing closed', safeCauseSummaryOf(cause)),
    ),
    Effect.exit,
    Effect.map(Exit.match({ onFailure: () => unavailable('OWNER_UNAVAILABLE'), onSuccess: identity })),
  );
});

/** Which Privacy fact an answer that could not evidence a decision is: only a real uncertainty stays `INDETERMINATE`. */
const INDETERMINATE_FACT = {
  CONTEXT_AMBIGUOUS: 'CONTEXT_AMBIGUOUS',
  CONTEXT_NOT_SUPPORTED: 'INDETERMINATE',
  EVIDENCE_INCONSISTENT: 'INDETERMINATE',
  EVIDENCE_MISSING: 'INDETERMINATE',
  EVIDENCE_SCOPE_MISMATCH: 'INDETERMINATE',
  INPUTS_NOT_EVIDENCED: 'INDETERMINATE',
  PROTECTED_MATERIAL: 'SOURCE_PROTECTED',
  PURPOSE_NOT_CURRENT: 'INDETERMINATE',
} as const satisfies Record<IndeterminateCause, Exclude<PrivacyFact, 'ALLOWED'>>;

/** Which Privacy fact a failure to reach any decision is: its own fact, never Privacy uncertainty. */
const UNAVAILABLE_FACT = {
  AUTHORIZATION_DENIED: 'ACCESS_DENIED',
  CONTEXT_AMBIGUOUS: 'CONTEXT_AMBIGUOUS',
  OWNER_UNAVAILABLE: 'AUTHORITY_UNAVAILABLE',
} as const satisfies Record<UnavailableReason, Exclude<PrivacyFact, 'ALLOWED'>>;

/**
 * The Privacy fact the Communication Decision (d21-02) takes and the ONE vocabulary of a Privacy stop (#1396 BR-14). Only an
 * evidenced ALLOWED is `ALLOWED`; a proven prohibition is `NOT_ALLOWED`; an answer without evidence is `INDETERMINATE`, except
 * an ambiguous context and a protected source, which are their own facts; a failure to reach any decision (access denied,
 * owner unavailable, ambiguous context) is its own fact too. Nothing but evidence of a prohibition is ever `NOT_ALLOWED`.
 */
export const privacyEvidenceOf = (assessment: PrivacyAssessmentCase): PrivacyFact =>
  PrivacyAssessment.$match(assessment, {
    Allowed: (): PrivacyFact => 'ALLOWED',
    Indeterminate: ({ cause }): PrivacyFact => INDETERMINATE_FACT[cause],
    NotAllowed: (): PrivacyFact => 'NOT_ALLOWED',
    Unavailable: ({ reason }): PrivacyFact => UNAVAILABLE_FACT[reason],
  });

/** The closed reason a Privacy answer stops a message under, at decision time and at handoff time alike; none for ALLOWED. */
export const privacyStopOf = (assessment: PrivacyAssessmentCase): PrivacyStopReason | undefined => {
  const fact = privacyEvidenceOf(assessment);
  return fact === 'ALLOWED' ? undefined : PRIVACY_STOP_OF_FACT[fact];
};
