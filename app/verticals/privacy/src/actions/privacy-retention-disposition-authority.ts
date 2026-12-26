import { isCartRecordContentScopeRef } from '@app/privacy-contracts/domain/cart-record-content-scopes';
import { Context, Effect, Layer, Schema } from 'effect';

import { PrivacyDispositionDecisionAuthorityResultSchema } from '../../shared/domain/privacy-retention-disposition.ts';
import type {
  PrivacyDispositionDecisionAuthorityResult,
  PrivacyDispositionDecisionRequest,
  RetentionEvaluation,
} from '../../shared/domain/privacy-retention-disposition.ts';
import type { PrivacyActionRejected } from './privacy-action-rejected.ts';
import { PrivacyOperationPersistenceError } from '../persistence/privacy-operation-repository.ts';

interface RetentionDispositionAuthorityContext {
  readonly actionInvocationId: string;
  readonly asOf: string;
  readonly evaluation: RetentionEvaluation;
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly tenantId: string;
}

/** Private governance seam for disposition authority, reasons, and outcomes. */
export interface RetentionDispositionAuthorityService {
  readonly resolve: (
    request: PrivacyDispositionDecisionRequest,
    context: RetentionDispositionAuthorityContext,
  ) => Effect.Effect<
    PrivacyDispositionDecisionAuthorityResult,
    PrivacyActionRejected | PrivacyOperationPersistenceError
  >;
}

export class RetentionDispositionAuthority extends Context.Service<
  RetentionDispositionAuthority,
  RetentionDispositionAuthorityService
>()('@app/privacy/actions/privacy-retention-disposition-authority/RetentionDispositionAuthority') {}

const isCartScopeEvaluation = ({ contentScopeRefs }: RetentionEvaluation) =>
  contentScopeRefs.every(isCartRecordContentScopeRef);

const retentionDispositionAuthorityUnavailable = Object.freeze({
  resolve: () =>
    Effect.fail(
      new PrivacyOperationPersistenceError({
        code: 'privacy_operation_persistence_unavailable',
        reason: 'Retention Disposition governance authority is not configured',
      }),
    ),
}) satisfies RetentionDispositionAuthorityService;

export const RetentionDispositionAuthorityUnavailableLive = Layer.succeed(
  RetentionDispositionAuthority,
  retentionDispositionAuthorityUnavailable,
);

/** The governed authority of the Commerce Cart's Record Content Scopes (E29 #1978, #1781 part B). */
export const CART_RETENTION_DISPOSITION_AUTHORITY_REF = 'privacy.core:retention-disposition-authority:commerce.cart@1';

const decodeAuthorityResult = Schema.decodeUnknownEffect(PrivacyDispositionDecisionAuthorityResultSchema);

const cartScopeUnavailable = (reason: string, cause?: unknown) => {
  const failure = new PrivacyOperationPersistenceError({
    code: 'privacy_operation_persistence_unavailable',
    reason,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/**
 * What the evaluation entitles the Cart to do. The governed Retention Rule, its currentness and every active Legal Hold
 * or Retention Exception were resolved with the evaluation itself. Only a READY evaluation names a measure. A BLOCKED
 * one is never decided, whatever its outcome says: a destructive outcome over content a blocker still protects is a
 * conflict, and a RETAIN that rests on a blocker is no decision of the rule but of the hold, so it needs a new
 * evaluation once the blocker is gone (`STALE`). A finished one is stale as well, and no other status can name a measure.
 */
const verdictOf = ({ blockerRefs, outcome, status }: RetentionEvaluation) => {
  if (status === 'READY') {
    return 'CURRENT' as const;
  }
  if (status === 'BLOCKED') {
    return outcome === 'RETAIN' ? ('STALE' as const) : ('CONFLICT' as const);
  }
  return blockerRefs.length === 0 ? ('STALE' as const) : ('CONFLICT' as const);
};

/**
 * Disposition authority for the Commerce Cart's Record Content Scopes. It decides nothing by itself: the outcome is the
 * one the governed Retention Rule gave the exact evaluation, with its reasons, blockers and evidence carried over. It
 * invents no legal value; a scope with no current rule has no evaluation to decide, and any scope that is not the Cart's
 * stays unavailable here. The Cart executes the measure and records its real result (#1978 rule 7); a decision is never
 * an execution.
 */
export const makeCartRetentionDispositionAuthority = (): RetentionDispositionAuthorityService => ({
  resolve: Effect.fn('CartRetentionDispositionAuthority.resolve')(function* resolve(request, context) {
    const { evaluation } = context;
    if (!evaluation.contentScopeRefs.every(isCartRecordContentScopeRef)) {
      return yield* cartScopeUnavailable('Retention Disposition governance has no authority for this content scope');
    }
    return yield* decodeAuthorityResult({
      asOf: context.asOf,
      decision: {
        actorPrincipalRef: context.principalId,
        authorityRef: CART_RETENTION_DISPOSITION_AUTHORITY_REF,
        blockerRefs: evaluation.blockerRefs,
        contentScopeRefs: evaluation.contentScopeRefs,
        controllerRef: evaluation.controllerRef,
        decidedAt: context.asOf,
        decisionRef: request.decisionRef,
        evaluationRef: request.evaluationRef,
        evidenceRefs: evaluation.evidenceRefs,
        outcome: evaluation.outcome,
        ownerExecutionOutcomeRef: null,
        policyRef: evaluation.policyRef,
        policyVersion: evaluation.policyVersion,
        provenanceRef: evaluation.provenanceRef,
        reasonRefs: [`retention-rule:${evaluation.ruleRef}@${evaluation.ruleVersion}:${evaluation.outcome}`],
        ruleRef: evaluation.ruleRef,
        ruleVersion: evaluation.ruleVersion,
        ruleVersionId: evaluation.ruleVersionId,
      },
      evaluation,
      legalEntityId: context.legalEntityId,
      status: verdictOf(evaluation),
      tenantId: context.tenantId,
    }).pipe(
      Effect.mapError((cause) =>
        cartScopeUnavailable('Retention Disposition governance could not state the decision', cause),
      ),
    );
  }),
});

/**
 * Production wiring: the Cart's scopes are governed; every other scope keeps failing as unavailable until its own owner
 * brings its authority. No retention value is defaulted anywhere on this path.
 */
const cartAuthority = makeCartRetentionDispositionAuthority();

export const RetentionDispositionAuthorityGovernedLive = Layer.succeed(RetentionDispositionAuthority, {
  resolve: (request, context) =>
    isCartScopeEvaluation(context.evaluation)
      ? cartAuthority.resolve(request, context)
      : retentionDispositionAuthorityUnavailable.resolve(),
});
