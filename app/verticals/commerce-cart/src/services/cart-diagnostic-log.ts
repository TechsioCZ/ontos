/**
 * The one place a Cart diagnostic record becomes a log line (E29 #1980). The record carries only closed vocabularies,
 * identities and revisions, so nothing here can leak a token, session, voucher code, price, selection or free text; the
 * log line adds no field of its own and never copies a request or a response.
 */
import type { OperationalScope } from '@app/core-runtime';
import { diagnosticOfAcceptance, diagnosticOfFailure } from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import type { CartDiagnosticBase, CartDiagnosticRecord } from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import type { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartRetentionPlan } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import { DateTime, Effect } from 'effect';

export type CartDiagnosticSink = (record: CartDiagnosticRecord) => Effect.Effect<void>;

export const logCartDiagnostic: CartDiagnosticSink = (record) =>
  Effect.logInfo('commerce.cart.diagnostic').pipe(
    Effect.annotateLogs({
      actorKind: record.actorKind,
      cartId: record.cartRef?.resourceId,
      classification: record.classification,
      effectIdentity: record.effectIdentity,
      expectedRevision: record.expectedRevision,
      observedAt: DateTime.formatIso(record.observedAt),
      operation: record.operation,
      owner: record.owner,
      reason: record.reason,
      requestRef: record.requestRef,
      resultingRevision: record.resultingRevision,
    }),
  );

/**
 * The evaluated retention state of a CLOSED Cart as one line: which record content scopes stay blocked and why, and that
 * no erasure is claimed. The evaluation is not stored anywhere; this line is its only record.
 */
const blockedScopesOf = (plan: CartRetentionPlan) => {
  const blocked: string[] = [];
  for (const disposition of plan.dispositions) {
    if (disposition.state === 'BLOCKED_UNRESOLVED') {
      blocked.push(disposition.scope);
    }
  }
  return blocked;
};

export const logCartRetentionPlan = (cartId: string, plan: CartRetentionPlan) =>
  Effect.logInfo('commerce.cart.retention').pipe(
    Effect.annotateLogs({
      blocked: blockedScopesOf(plan),
      cartId,
      erasureClaimed: plan.erasureClaimed,
      protectedScopes: plan.dispositions.filter(({ state }) => state === 'MINIMAL_EVIDENCE_PROTECTED').length,
    }),
  );

export const actorKindOf = (holder: CartScope['holder']): CartDiagnosticBase['actorKind'] => {
  if (holder.kind === 'GUEST') {
    return 'GUEST';
  }
  return holder.purchasingSubject.kind === 'COUNTERPARTY' ? 'BUYER' : 'RETAIL';
};

/** One optional fact of a diagnostic: present only when it is known, absent otherwise. */
const withOptional = <Key extends 'cartRef' | 'effectIdentity' | 'expectedRevision'>(
  base: CartDiagnosticBase,
  key: Key,
  value: CartDiagnosticBase[Key] | undefined,
): CartDiagnosticBase => (value === undefined ? base : { ...base, [key]: value });

/** What every diagnostic of one operation states before its outcome is known. */
export const diagnosticBaseOf = (input: {
  readonly actorKind: CartDiagnosticBase['actorKind'];
  readonly cartRef?: CartDiagnosticBase['cartRef'];
  readonly effectIdentity?: string | undefined;
  readonly expectedRevision?: number | undefined;
  readonly operation: CartDiagnosticBase['operation'];
  readonly scope: OperationalScope;
}) =>
  DateTime.now.pipe(
    Effect.map((observedAt): CartDiagnosticBase => {
      const reference = /^[A-Za-z0-9._:-]{1,200}$/u.test(input.scope.correlationId)
        ? input.scope.correlationId
        : 'unsafe-reference';
      const known = {
        actorKind: input.actorKind,
        observedAt,
        operation: input.operation,
        requestRef: reference,
        tenantId: input.scope.tenantId,
      } as const;
      return withOptional(
        withOptional(withOptional(known, 'cartRef', input.cartRef), 'effectIdentity', input.effectIdentity),
        'expectedRevision',
        input.expectedRevision,
      );
    }),
  );

/**
 * Observes one operation: a refusal is recorded with its closed reason, and an effect that produced a revision with that
 * revision. An outcome that wrote nothing (`undefined` from `accepted`) records no acceptance. The acceptance is recorded
 * when the operation's own effect completed inside its transaction: Core publishes no after-commit hook to an owner.
 */
export const observeCartOperation = <A, E extends Pick<CartChangeRejected, 'code' | 'verdicts'>, R>(
  record: CartDiagnosticSink,
  base: CartDiagnosticBase,
  effect: Effect.Effect<A, E, R>,
  accepted: (
    result: A,
  ) =>
    | { readonly cartRef?: CartDiagnosticRecord['cartRef']; readonly replayed: boolean; readonly revision: number }
    | undefined,
) =>
  effect.pipe(
    Effect.tap((result) => {
      const outcome = accepted(result);
      return outcome === undefined ? Effect.void : record(diagnosticOfAcceptance(base, outcome));
    }),
    Effect.tapError((failed) => record(diagnosticOfFailure(base, failed))),
  );
