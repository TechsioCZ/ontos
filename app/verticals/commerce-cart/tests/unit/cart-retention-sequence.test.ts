import { CART_RECORD_CONTENT_SCOPE_REF_BY_NAME } from '@app/privacy-contracts/domain/cart-record-content-scopes';
import { CART_RECORD_CONTENT_SCOPES } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import type { CartRecordContentScope, CartRetentionMeasure } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import { CartRefSchema } from '@app/commerce-cart-contracts/resources/cart';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  cartRetentionPortOver,
  cartScopeRefs,
  runCartRetentionSequence,
  unavailableCartPrivacyRetentionPorts,
  unavailableCartRecordMeasureExecutor,
} from '../../src/services/cart-retention-sequence.ts';
import type {
  CartPrivacyRetentionPorts,
  CartRecordMeasureExecutor,
} from '../../src/services/cart-retention-sequence.ts';
import { tenantId } from '../support/cart-owner-fixtures.ts';

/*
 * Privacy has NO Retention Rule values yet (the decision is pending with legal). Every "rule" below is a TEST-ONLY
 * decision a test hands to the scripted Privacy port; none of them is, or stands for, a proposed retention period.
 */

const cartRef = Schema.decodeUnknownSync(CartRefSchema)({
  moduleId: 'commerce.cart',
  resourceId: '99999999-9999-4999-8999-000000000009',
  resourceType: 'commerce.cart.cart',
  tenantId,
});
const closedAt = DateTime.makeUnsafe('2026-12-22T10:00:00.000Z');

interface Decision {
  readonly legalHold: boolean;
  readonly measure: CartRetentionMeasure;
  readonly reason?: string;
  readonly scope: CartRecordContentScope;
}

interface Calls {
  readonly enqueued: string[][];
  readonly executed: { measure: string; scope: CartRecordContentScope }[];
  readonly reported: {
    measure: string;
    measureId: string;
    scope: CartRecordContentScope;
    scopeRef: string;
    taskId: string;
  }[];
}

const scriptedPrivacy = (
  decisions: readonly Decision[] | 'NO_RULE' | 'UNAVAILABLE',
  calls: Calls,
  report: 'RECORDED' | 'UNAVAILABLE' = 'RECORDED',
): CartPrivacyRetentionPorts => ({
  enqueueEvaluation: ({ contentScopeRefs }) =>
    Effect.sync(() => {
      calls.enqueued.push([...contentScopeRefs]);
      return decisions === 'UNAVAILABLE'
        ? ({ status: 'UNAVAILABLE' } as const)
        : ({ evaluationRef: 'evaluation-1', status: 'ENQUEUED' } as const);
    }),
  recordDecision: () =>
    Effect.succeed(
      decisions === 'NO_RULE' || decisions === 'UNAVAILABLE'
        ? ({ status: decisions } as const)
        : ({ decisions: [...decisions], status: 'DECIDED' } as const),
    ),
  recordOutcome: ({ measure, measureId, scope, scopeRef, taskId }) =>
    Effect.sync(() => {
      calls.reported.push({ measure, measureId, scope, scopeRef, taskId });
      return { status: report } as const;
    }),
});

const recordingExecutor = (
  calls: Calls,
  status: 'EXECUTED' | 'FAILED' | 'UNAVAILABLE' = 'EXECUTED',
): CartRecordMeasureExecutor => ({
  execute: ({ measure, scope }) =>
    Effect.sync(() => {
      calls.executed.push({ measure, scope });
      return { status } as const;
    }),
});
const dispatched = { measureId: 'measure-1', taskId: 'task-1' } as const;
const newCalls = (): Calls => ({ enqueued: [], executed: [], reported: [] });

const allow = (scope: CartRecordContentScope, measure: CartRetentionMeasure): Decision =>
  measure === 'RETAIN'
    ? { legalHold: false, measure, reason: 'test-only retention reason', scope }
    : { legalHold: false, measure, scope };

it.effect('asks Privacy about every Cart scope by the one published reference mapping', () =>
  Effect.sync(() => {
    expect(cartScopeRefs).toEqual(
      CART_RECORD_CONTENT_SCOPES.map((scope) => CART_RECORD_CONTENT_SCOPE_REF_BY_NAME[scope]),
    );
  }),
);

it.effect('touches nothing while Privacy has no Retention Rule, no answer, or the closed Cart cannot be enqueued', () =>
  Effect.gen(function* failClosed() {
    for (const decisions of ['NO_RULE', 'UNAVAILABLE'] as const) {
      const calls = newCalls();
      const outcome = yield* runCartRetentionSequence({
        cartRef,
        closedAt,
        executor: recordingExecutor(calls),
        ports: scriptedPrivacy(decisions, calls),
        protectedScopes: [],
      });
      expect(calls.executed).toEqual([]);
      expect(calls.reported).toEqual([]);
      expect(outcome.erasureReported).toEqual([]);
      expect(outcome.results.every(({ outcome: result }) => result === 'NOT_EXECUTED')).toBe(true);
      expect(outcome.results.every(({ disposition }) => disposition.state === 'BLOCKED_UNRESOLVED')).toBe(true);
    }
    // The production defaults: nothing is wired, so nothing is decided, executed or claimed.
    const none = yield* runCartRetentionSequence({
      cartRef,
      closedAt,
      executor: unavailableCartRecordMeasureExecutor,
      ports: unavailableCartPrivacyRetentionPorts,
      protectedScopes: [],
    });
    expect(none.erasureReported).toEqual([]);
    // The lifecycle's port over Privacy's operations is unavailable under the same defaults.
    expect(
      yield* cartRetentionPortOver(unavailableCartPrivacyRetentionPorts).evaluate({
        cartRef,
        closedAt: DateTime.formatIso(closedAt),
      }),
    ).toEqual({
      status: 'UNAVAILABLE',
    });
  }),
);

it.effect(
  'executes exactly the measure Privacy decided on each allowed scope and reports it, and claims erasure only then',
  () =>
    Effect.gen(function* executesDecided() {
      const calls = newCalls();
      // TEST-ONLY decisions, one per kind of outcome a scope can have.
      const decisions: readonly Decision[] = [
        allow('ENCODED_CART', 'DELETE'),
        allow('SELECTION_HISTORY', 'ANONYMIZE'),
        allow('DIAGNOSTICS', 'RETAIN'),
        { ...allow('PRICE_CONFIRMATIONS', 'DELETE'), legalHold: true },
        allow('REPEAT_RESULTS', 'RESTRICT'),
      ];
      const outcome = yield* runCartRetentionSequence({
        cartRef,
        closedAt,
        dispatched,
        executor: recordingExecutor(calls),
        ports: scriptedPrivacy(decisions, calls),
        protectedScopes: [{ because: 'FINAL_CANDIDATE_RECOVERY', scope: 'REPEAT_RESULTS' }],
      });
      expect(calls.enqueued).toEqual([cartScopeRefs]);
      expect(calls.executed).toEqual([
        { measure: 'DELETE', scope: 'ENCODED_CART' },
        { measure: 'ANONYMIZE', scope: 'SELECTION_HISTORY' },
      ]);
      expect(calls.reported).toEqual([
        {
          ...dispatched,
          measure: 'DELETE',
          scope: 'ENCODED_CART',
          scopeRef: CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.ENCODED_CART,
        },
        {
          ...dispatched,
          measure: 'ANONYMIZE',
          scope: 'SELECTION_HISTORY',
          scopeRef: CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.SELECTION_HISTORY,
        },
      ]);
      expect(outcome.erasureReported).toEqual(['ENCODED_CART', 'SELECTION_HISTORY']);
      const stateOf = (scope: CartRecordContentScope) => outcome.results.find((result) => result.scope === scope);
      // retained with a reason, held by a legal hold, protected evidence, and scopes Privacy did not decide: never touched
      expect(stateOf('DIAGNOSTICS')?.disposition.state).toBe('RETAINED');
      expect(stateOf('PRICE_CONFIRMATIONS')?.disposition.state).toBe('HELD_BY_LEGAL_HOLD');
      expect(stateOf('REPEAT_RESULTS')?.disposition.state).toBe('MINIMAL_EVIDENCE_PROTECTED');
      expect(stateOf('QUANTITY_PREPARATIONS')?.disposition).toMatchObject({
        state: 'BLOCKED_UNRESOLVED',
        why: 'NOT_DECIDED',
      });
      const untouched: readonly CartRecordContentScope[] = [
        'DIAGNOSTICS',
        'PRICE_CONFIRMATIONS',
        'REPEAT_RESULTS',
        'QUANTITY_PREPARATIONS',
      ];
      expect(untouched.map((scope) => stateOf(scope)?.outcome)).toEqual([
        'NOT_EXECUTED',
        'NOT_EXECUTED',
        'NOT_EXECUTED',
        'NOT_EXECUTED',
      ]);
      // the lifecycle's evaluation over the same Privacy operations is the same decision
      expect(
        yield* cartRetentionPortOver(scriptedPrivacy(decisions, newCalls())).evaluate({
          cartRef,
          closedAt: DateTime.formatIso(closedAt),
        }),
      ).toMatchObject({
        status: 'DECIDED',
      });
    }),
);

it.effect(
  'never claims erasure for a measure that failed, was not possible, or that Privacy did not accept a report of',
  () =>
    Effect.gen(function* noClaimWithoutProof() {
      const decisions = [allow('ENCODED_CART', 'DELETE')] as const;
      const failed = newCalls();
      const afterFailure = yield* runCartRetentionSequence({
        cartRef,
        closedAt,
        dispatched,
        executor: recordingExecutor(failed, 'FAILED'),
        ports: scriptedPrivacy(decisions, failed),
        protectedScopes: [],
      });
      expect(afterFailure.erasureReported).toEqual([]);
      expect(failed.reported).toEqual([]);
      expect(afterFailure.results.find(({ scope }) => scope === 'ENCODED_CART')?.outcome).toBe('EXECUTION_FAILED');
      const unavailable = newCalls();
      const afterUnavailable = yield* runCartRetentionSequence({
        cartRef,
        closedAt,
        dispatched,
        executor: recordingExecutor(unavailable, 'UNAVAILABLE'),
        ports: scriptedPrivacy(decisions, unavailable),
        protectedScopes: [],
      });
      expect(afterUnavailable.results.find(({ scope }) => scope === 'ENCODED_CART')?.outcome).toBe(
        'EXECUTION_UNAVAILABLE',
      );
      expect(afterUnavailable.erasureReported).toEqual([]);
      const unreported = newCalls();
      const afterUnreported = yield* runCartRetentionSequence({
        cartRef,
        closedAt,
        dispatched,
        executor: recordingExecutor(unreported),
        ports: scriptedPrivacy(decisions, unreported, 'UNAVAILABLE'),
        protectedScopes: [],
      });
      expect(unreported.executed).toEqual([{ measure: 'DELETE', scope: 'ENCODED_CART' }]);
      expect(afterUnreported.results.find(({ scope }) => scope === 'ENCODED_CART')?.outcome).toBe(
        'EXECUTED_NOT_REPORTED',
      );
      expect(afterUnreported.erasureReported).toEqual([]);
    }),
);

it.effect('executes nothing for a decided scope when no dispatched measure names what a report would answer', () =>
  Effect.gen(function* noExecutionWithoutDispatch() {
    const calls = newCalls();
    const outcome = yield* runCartRetentionSequence({
      cartRef,
      closedAt,
      executor: recordingExecutor(calls),
      ports: scriptedPrivacy([allow('ENCODED_CART', 'DELETE')], calls),
      protectedScopes: [],
    });
    // Privacy accepts an outcome only for a measure and task it dispatched; an unreportable execution never starts.
    expect(calls.executed).toEqual([]);
    expect(calls.reported).toEqual([]);
    expect(outcome.erasureReported).toEqual([]);
    expect(outcome.results.find(({ scope }) => scope === 'ENCODED_CART')).toMatchObject({
      disposition: { state: 'MEASURE_ALLOWED' },
      outcome: 'NOT_EXECUTED',
    });
  }),
);
