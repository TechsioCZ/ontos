/**
 * The Cart's side of the retention sequence for one CLOSED Cart (E29 #1978, #1781): ask Privacy to evaluate the record
 * content scopes, take the Disposition Decision Privacy records, execute exactly the measure it allows on the Cart's own
 * records, and let Privacy know what was executed.
 *
 * Nothing here decides retention. A scope is touched only when Privacy recorded a decision for it that allows a
 * destructive measure, no legal hold applies and it is not a scope whose minimal content must stay; while Privacy has no
 * Retention Rule, or no answer, every scope is blocked and no record is touched (no default, no timer). Erasure is
 * claimed for a scope only after the Cart executed the measure AND Privacy accepted the report of it.
 */
import { CART_RECORD_CONTENT_SCOPE_REF_BY_NAME } from '@app/privacy-contracts/domain/cart-record-content-scopes';
import { CART_RECORD_CONTENT_SCOPES, planCartRetention } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import type {
  CartProtectedScope,
  CartRecordContentScope,
  CartRetentionAnswer,
  CartRetentionMeasure,
  CartScopeDisposition,
} from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import type { CartRef } from '@app/commerce-cart-contracts/resources/cart';
import { DateTime, Effect, Match, Schema } from 'effect';

import type { CartRetentionPort } from './cart-handoff-ports.ts';

const unavailable = Effect.succeed({ status: 'UNAVAILABLE' } as const);

/** What Privacy needs to evaluate the Cart's content: the closed Cart and the scopes by the references Privacy decides on. */
export interface CartRetentionRequest {
  readonly cartRef: CartRef;
  readonly closedAt: DateTime.Utc;
  readonly contentScopeRefs: readonly string[];
}

/** The Privacy operations the sequence uses; each answers `UNAVAILABLE` where Privacy gives no usable answer. */
export interface CartPrivacyRetentionPorts {
  /** `enqueue-retention-evaluation`: one evaluation of the closed Cart's scopes. */
  readonly enqueueEvaluation: (
    request: CartRetentionRequest,
  ) => Effect.Effect<
    { readonly evaluationRef: string; readonly status: 'ENQUEUED' } | { readonly status: 'UNAVAILABLE' }
  >;
  /**
   * `record-disposition-decision`: the decisions Privacy recorded for that evaluation. `NO_RULE` is Privacy's answer
   * that no Retention Rule governs the scopes: nothing is decided, and nothing is defaulted.
   */
  readonly recordDecision: (input: { readonly evaluationRef: string }) => Effect.Effect<
    | {
        readonly decisions: Extract<CartRetentionAnswer, { status: 'DECIDED' }>['decisions'];
        readonly status: 'DECIDED';
      }
    | { readonly status: 'NO_RULE' | 'UNAVAILABLE' }
  >;
  /**
   * `record-owner-execution-outcome`: the Cart's report of the measure it executed on one scope. Privacy accepts a report
   * only for a measure it dispatched, so it names that measure and its task (`OwnerExecutionOutcomeSchema`); an
   * evaluation reference answers nothing there.
   */
  readonly recordOutcome: (input: {
    readonly cartRef: CartRef;
    readonly measure: Exclude<CartRetentionMeasure, 'RETAIN'>;
    readonly measureId: string;
    readonly scope: CartRecordContentScope;
    readonly scopeRef: string;
    readonly taskId: string;
  }) => Effect.Effect<{ readonly status: 'RECORDED' | 'UNAVAILABLE' }>;
}

/** The Cart's own physical measure on its own records of one scope; it reports only what it did. */
export interface CartRecordMeasureExecutor {
  readonly execute: (input: {
    readonly cartRef: CartRef;
    readonly measure: Exclude<CartRetentionMeasure, 'RETAIN'>;
    readonly scope: CartRecordContentScope;
  }) => Effect.Effect<{ readonly status: 'EXECUTED' | 'FAILED' | 'UNAVAILABLE' }>;
}

/** Privacy's operations are not wired for the Cart until they are published and admitted: every answer fails closed. */
export const unavailableCartPrivacyRetentionPorts: CartPrivacyRetentionPorts = {
  enqueueEvaluation: () => unavailable,
  recordDecision: () => unavailable,
  recordOutcome: () => unavailable,
};
export const unavailableCartRecordMeasureExecutor: CartRecordMeasureExecutor = { execute: () => unavailable };

export const cartScopeRefs = CART_RECORD_CONTENT_SCOPES.map((scope) => CART_RECORD_CONTENT_SCOPE_REF_BY_NAME[scope]);

/** The evaluation the lifecycle asks for, over Privacy's operations: enqueue, then the decision recorded for it. */
export const cartRetentionPortOver = (ports: CartPrivacyRetentionPorts): CartRetentionPort => ({
  evaluate: Effect.fn('cartRetention.evaluate')(function* evaluateOverPrivacy({ cartRef, closedAt }) {
    const enqueued = yield* ports.enqueueEvaluation({
      cartRef,
      closedAt: DateTime.makeUnsafe(closedAt),
      contentScopeRefs: cartScopeRefs,
    });
    if (enqueued.status !== 'ENQUEUED') {
      return { status: 'UNAVAILABLE' } as const;
    }
    const decided = yield* ports.recordDecision({ evaluationRef: enqueued.evaluationRef });
    return Match.value(decided).pipe(
      Match.when({ status: 'DECIDED' }, ({ decisions }): CartRetentionAnswer => ({ decisions, status: 'DECIDED' })),
      // No rule decides nothing: every scope stays undecided, which the plan blocks.
      Match.when({ status: 'NO_RULE' }, (): CartRetentionAnswer => ({ decisions: [], status: 'DECIDED' })),
      Match.orElse((): CartRetentionAnswer => ({ status: 'UNAVAILABLE' })),
    );
  }),
});

export const CartScopeRetentionOutcomeSchema = Schema.Literals([
  'EXECUTED_AND_REPORTED',
  'EXECUTED_NOT_REPORTED',
  'EXECUTION_FAILED',
  'EXECUTION_UNAVAILABLE',
  'NOT_EXECUTED',
]);
export type CartScopeRetentionOutcome = typeof CartScopeRetentionOutcomeSchema.Type;

export interface CartScopeRetentionResult {
  readonly disposition: CartScopeDisposition;
  readonly outcome: CartScopeRetentionOutcome;
  readonly scope: CartRecordContentScope;
}

export interface CartRetentionSequenceResult {
  /** True for a scope only when the Cart executed its measure and Privacy accepted the report of it. */
  readonly erasureReported: readonly CartRecordContentScope[];
  readonly results: readonly CartScopeRetentionResult[];
}

/** The measure Privacy dispatched to the Cart: the only thing an executed scope can be reported against. */
export interface CartDispatchedMeasure {
  readonly measureId: string;
  readonly taskId: string;
}

/**
 * The whole sequence for one CLOSED Cart. A scope is executed only for a dispatched measure: without one there is nothing
 * Privacy would accept a report against, and an execution that cannot be reported is never started.
 */
export const runCartRetentionSequence = Effect.fn('cartRetention.run')(function* runSequence(input: {
  readonly cartRef: CartRef;
  readonly closedAt: DateTime.Utc;
  readonly dispatched?: CartDispatchedMeasure | undefined;
  readonly executor: CartRecordMeasureExecutor;
  readonly ports: CartPrivacyRetentionPorts;
  readonly protectedScopes: readonly CartProtectedScope[];
}) {
  const { cartRef, closedAt, dispatched, executor, ports } = input;
  const enqueued = yield* ports.enqueueEvaluation({ cartRef, closedAt, contentScopeRefs: cartScopeRefs });
  const decided =
    enqueued.status === 'ENQUEUED' ? yield* ports.recordDecision({ evaluationRef: enqueued.evaluationRef }) : undefined;
  // Without Privacy's decision, or with no rule, every scope is blocked and nothing destructive is allowed.
  const answer: CartRetentionAnswer =
    decided?.status === 'DECIDED' ? { decisions: decided.decisions, status: 'DECIDED' } : { status: 'UNAVAILABLE' };
  const plan = planCartRetention({ answer, protectedScopes: input.protectedScopes });
  const apply = Effect.fn('cartRetention.apply')(function* applyDisposition(disposition: CartScopeDisposition) {
    if (disposition.state !== 'MEASURE_ALLOWED' || dispatched === undefined) {
      return { disposition, outcome: 'NOT_EXECUTED', scope: disposition.scope } as const;
    }
    const { measure, scope } = disposition;
    const executed = yield* executor.execute({ cartRef, measure, scope });
    if (executed.status !== 'EXECUTED') {
      return {
        disposition,
        outcome: executed.status === 'FAILED' ? 'EXECUTION_FAILED' : 'EXECUTION_UNAVAILABLE',
        scope,
      } as const;
    }
    const reported = yield* ports.recordOutcome({
      cartRef,
      measure,
      measureId: dispatched.measureId,
      scope,
      scopeRef: CART_RECORD_CONTENT_SCOPE_REF_BY_NAME[scope],
      taskId: dispatched.taskId,
    });
    return {
      disposition,
      outcome: reported.status === 'RECORDED' ? 'EXECUTED_AND_REPORTED' : 'EXECUTED_NOT_REPORTED',
      scope,
    } as const;
  });
  const results = yield* Effect.forEach(plan.dispositions, apply, { concurrency: 1 });
  return {
    erasureReported: results.flatMap(({ outcome, scope }) => (outcome === 'EXECUTED_AND_REPORTED' ? [scope] : [])),
    results,
  } satisfies CartRetentionSequenceResult;
});
