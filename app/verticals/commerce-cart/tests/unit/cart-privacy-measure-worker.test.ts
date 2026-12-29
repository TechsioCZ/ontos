import type { CartProtectedScope } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { CART_RECORD_CONTENT_SCOPE_REF_BY_NAME } from '@app/privacy-contracts/domain/cart-record-content-scopes';
import type { OutboxPayload } from '@app/privacy-contracts/outbox/privacy-measure-dispatched';
import { Effect, Exit, Layer, Ref, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CartPrivacyMeasureGateway,
  unavailableCartPrivacyMeasureGateway,
} from '../../src/workers/cart-privacy-measure-gateway.ts';
import { CartProtectedScopesUnavailable } from '../../src/workers/cart-protected-scopes-unavailable.ts';
import type { CartPrivacyMeasureGatewayService } from '../../src/workers/cart-privacy-measure-gateway.ts';
import { handleExecutePrivacyMeasure } from '../../src/workers/execute-privacy-measure.worker.ts';
import { ExecutePrivacyMeasureWorkerRejected } from '../../src/workers/execute-privacy-measure-rejected.ts';

/*
 * One Privacy measure delivered to the Cart worker (#1978 rule 7): every branch of the handler, against a recording
 * gateway. The handler never ends as done for a measure that was not both executed and reported.
 */

const TENANT = '10000000-0000-4000-8000-000000000001';
const LEGAL_ENTITY = '30000000-0000-4000-8000-000000000001';
const CART = '40000000-0000-4000-8000-000000000001';
const OTHER_CART = '40000000-0000-4000-8000-000000000002';
const cartResource = (cartId: string, legalEntityId = LEGAL_ENTITY) =>
  `commerce.cart|commerce.cart.cart|${legalEntityId}|${cartId}`;
const ENCODED = CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.ENCODED_CART;
const HISTORY = CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.SELECTION_HISTORY;

const handoffOf = (overrides: Partial<OutboxPayload['handoff']> = {}): OutboxPayload => ({
  handoff: {
    contentScopeRefs: [ENCODED],
    controllerObligationRef: null,
    dispositionDecision: 'DELETE',
    expectedEvidenceRefs: [],
    idempotencyKey: 'idempotency-1',
    kind: 'DELETE',
    measureId: 'measure-1',
    owningCapability: 'commerce.cart',
    preconditionRefs: [],
    requestedAt: '2026-12-22T09:00:00.000Z',
    requestedResult: 'Erase the closed Cart content',
    resourceRefs: [cartResource(CART)],
    right: null,
    sourceDecisionRef: 'decision-1',
    sourceDecisionRevision: 1,
    subjectRef: 'subject-1',
    taskId: 'task-1',
    tenantId: TENANT,
    ...overrides,
  },
});

const contextOf = (overrides: Partial<OutboxWorkerHandlerContext> = {}): OutboxWorkerHandlerContext => ({
  attemptNumber: 1,
  claimId: 'claim-1',
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: 'commerce.cart',
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  legalEntityScope: 'required',
  messageId: 'message-1',
  producerModuleKey: 'privacy.core',
  tenantId: TENANT,
  tenantSequenceNo: 1n,
  topic: 'privacy.measure.dispatched',
  workerKey: 'commerce.cart.execute-privacy-measure',
  ...overrides,
});

interface Calls {
  readonly executed: Ref.Ref<readonly string[]>;
  readonly reported: Ref.Ref<readonly string[]>;
}

interface Wiring {
  readonly execute?: 'EXECUTED' | 'FAILED' | 'UNAVAILABLE';
  readonly protectedScopes?: readonly CartProtectedScope[] | 'UNAVAILABLE';
  readonly report?: 'RECORDED' | 'UNAVAILABLE';
}

const run = (payload: OutboxPayload, context: OutboxWorkerHandlerContext, wiring: Wiring = {}) =>
  Effect.gen(function* handled() {
    const calls: Calls = {
      executed: yield* Ref.make<readonly string[]>([]),
      reported: yield* Ref.make<readonly string[]>([]),
    };
    const { execute = 'EXECUTED', protectedScopes = [], report = 'RECORDED' } = wiring;
    const gateway: CartPrivacyMeasureGatewayService = {
      measures: {
        execute: ({ cartRef, measure, scope }) =>
          Ref.update(calls.executed, (all) => [...all, `${measure}:${scope}:${cartRef.resourceId}`]).pipe(
            Effect.as({ status: execute } as const),
          ),
      },
      privacy: {
        recordOutcome: ({ cartRef, measure, measureId, scope, taskId }) =>
          Ref.update(calls.reported, (all) => [
            ...all,
            `${measureId}:${taskId}:${measure}:${scope}:${cartRef.resourceId}`,
          ]).pipe(Effect.as({ status: report } as const)),
      },
      protectedScopesOf: () =>
        protectedScopes === 'UNAVAILABLE'
          ? Effect.fail(new CartProtectedScopesUnavailable({ reason: 'test' }))
          : Effect.succeed(protectedScopes),
    };
    const exit = yield* handleExecutePrivacyMeasure(payload, context).pipe(
      Effect.provide(Layer.succeed(CartPrivacyMeasureGateway, gateway)),
      Effect.exit,
    );
    return { executed: yield* Ref.get(calls.executed), exit, reported: yield* Ref.get(calls.reported) };
  });

const isRejection = Schema.is(ExecutePrivacyMeasureWorkerRejected);

/** The typed rejections the exit failed with. */
const rejection = (exit: Exit.Exit<void, unknown>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.flatMap((reason) => ('error' in reason && isRejection(reason.error) ? [reason.error] : []))
    : [];

it.effect('acknowledges a measure of another owner without touching anything, whatever else it says', () =>
  Effect.gen(function* otherOwner() {
    const { executed, exit, reported } = yield* run(
      handoffOf({ owningCapability: 'party.registry', resourceRefs: ['party.registry|party|x|y'] }),
      contextOf({ workerKey: 'something-else' }),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect([...executed, ...reported]).toEqual([]);
  }),
);

it.effect('rejects for good a delivery whose Core evidence is not this worker, topic, producer and Tenant', () =>
  Effect.gen(function* badContext() {
    for (const context of [
      contextOf({ workerKey: 'commerce.cart.other' }),
      contextOf({ topic: 'privacy.other' }),
      contextOf({ producerModuleKey: 'party.registry' }),
      contextOf({ tenantId: '10000000-0000-4000-8000-0000000000ff' }),
    ]) {
      const { executed, exit } = yield* run(handoffOf(), context);
      expect(rejection(exit)[0]).toMatchObject({ code: 'WORKER_CONTEXT_INVALID', retryable: false });
      expect(executed).toEqual([]);
    }
  }),
);

it.effect('rejects for good a resource that is not a Cart of this owner in one Legal Entity', () =>
  Effect.gen(function* foreignResource() {
    for (const resourceRefs of [
      [`party.registry|commerce.cart.cart|${LEGAL_ENTITY}|${CART}`],
      [`commerce.cart|commerce.cart.final-candidate|${LEGAL_ENTITY}|${CART}`],
      [`commerce.cart|commerce.cart.cart|not-a-legal-entity|${CART}`],
      [`commerce.cart|commerce.cart.cart|${LEGAL_ENTITY}|not-a-cart`],
      [cartResource(CART), cartResource(OTHER_CART, '30000000-0000-4000-8000-000000000009')],
    ]) {
      const { executed, exit } = yield* run(handoffOf({ resourceRefs }), contextOf());
      expect(rejection(exit)[0]).toMatchObject({ code: 'MEASURE_RESOURCE_FOREIGN', retryable: false });
      expect(executed).toEqual([]);
    }
  }),
);

it.effect('rejects for good a content scope that is not one of the Cart scopes, and accepts the qualified form', () =>
  Effect.gen(function* unknownScope() {
    const unknown = yield* run(handoffOf({ contentScopeRefs: [ENCODED, 'party.registry.contact'] }), contextOf());
    expect(rejection(unknown.exit)[0]).toMatchObject({ code: 'MEASURE_SCOPE_UNKNOWN', retryable: false });
    expect(unknown.executed).toEqual([]);
    const unqualifiedForeign = yield* run(
      handoffOf({ contentScopeRefs: [`${cartResource(OTHER_CART)}#${ENCODED}`] }),
      contextOf(),
    );
    expect(rejection(unqualifiedForeign.exit)[0]).toMatchObject({ code: 'MEASURE_SCOPE_UNKNOWN' });
    const qualified = yield* run(handoffOf({ contentScopeRefs: [`${cartResource(CART)}#${ENCODED}`] }), contextOf());
    expect(Exit.isSuccess(qualified.exit)).toBe(true);
    expect(qualified.executed).toEqual([`DELETE:ENCODED_CART:${CART}`]);
  }),
);

it.effect(
  'touches nothing for a measure that is not destructive or whose Disposition Decision is another measure',
  () =>
    Effect.gen(function* nonDestructive() {
      const handoffs = [
        handoffOf({ dispositionDecision: null, kind: 'EXPORT' }),
        handoffOf({ dispositionDecision: null, kind: 'RECTIFY' }),
        handoffOf({ dispositionDecision: 'RETAIN', kind: 'DELETE' }),
        handoffOf({ dispositionDecision: null, kind: 'DELETE' }),
        handoffOf({ dispositionDecision: 'ANONYMIZE', kind: 'DELETE' }),
      ];
      for (const payload of handoffs) {
        const { executed, exit, reported } = yield* run(payload, contextOf());
        expect(Exit.isSuccess(exit)).toBe(true);
        expect([...executed, ...reported]).toEqual([]);
      }
    }),
);

it.effect('executes each allowed scope of each Cart and reports it, and ends as done only then', () =>
  Effect.gen(function* executesAndReports() {
    for (const kind of ['RESTRICT', 'ANONYMIZE', 'DELETE'] as const) {
      const { executed, exit, reported } = yield* run(
        handoffOf({
          contentScopeRefs: [ENCODED, HISTORY],
          dispositionDecision: kind,
          kind,
          resourceRefs: [cartResource(CART), cartResource(OTHER_CART)],
        }),
        contextOf(),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(executed).toEqual([
        `${kind}:ENCODED_CART:${CART}`,
        `${kind}:SELECTION_HISTORY:${CART}`,
        `${kind}:ENCODED_CART:${OTHER_CART}`,
        `${kind}:SELECTION_HISTORY:${OTHER_CART}`,
      ]);
      // Privacy accepts a report only for the measure and task it dispatched.
      expect(reported).toHaveLength(4);
      expect(reported.every((line) => line.startsWith(`measure-1:task-1:${kind}:`))).toBe(true);
    }
  }),
);

it.effect('fails retryably, and claims nothing, when the executor is unavailable or fails', () =>
  Effect.gen(function* executorDown() {
    for (const execute of ['UNAVAILABLE', 'FAILED'] as const) {
      const { exit, reported } = yield* run(handoffOf(), contextOf(), { execute });
      expect(rejection(exit)[0]).toMatchObject({ code: 'MEASURE_NOT_EXECUTED', retryable: true });
      expect(reported).toEqual([]);
    }
    // The production defaults: nothing is wired, so the measure is never executed, reported or marked done.
    const exit = yield* handleExecutePrivacyMeasure(handoffOf(), contextOf()).pipe(
      Effect.provide(
        Layer.succeed(CartPrivacyMeasureGateway, {
          ...unavailableCartPrivacyMeasureGateway,
          protectedScopesOf: () => Effect.succeed([]),
        }),
      ),
      Effect.exit,
    );
    expect(rejection(exit)[0]).toMatchObject({ code: 'MEASURE_NOT_EXECUTED', retryable: true });
  }),
);

it.effect('fails retryably when Privacy does not accept the report of an executed scope', () =>
  Effect.gen(function* reportDown() {
    const { executed, exit, reported } = yield* run(handoffOf(), contextOf(), { report: 'UNAVAILABLE' });
    expect(executed).toHaveLength(1);
    expect(reported).toHaveLength(1);
    expect(rejection(exit)[0]).toMatchObject({ code: 'MEASURE_NOT_EXECUTED', retryable: true });
  }),
);

it.effect('leaves a scope kept as minimal evidence unexecuted and the measure unresolved, never done', () =>
  Effect.gen(function* protectedScope() {
    const { executed, exit, reported } = yield* run(
      handoffOf({ contentScopeRefs: [ENCODED, CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.DIAGNOSTICS] }),
      contextOf(),
      { protectedScopes: [{ because: 'FINAL_CANDIDATE_RECOVERY', scope: 'ENCODED_CART' }] },
    );
    expect(executed).toEqual([`DELETE:DIAGNOSTICS:${CART}`]);
    expect(reported).toHaveLength(1);
    expect(rejection(exit)[0]).toMatchObject({ code: 'MEASURE_UNRESOLVED', retryable: true });
  }),
);

it.effect('touches nothing of a Cart whose protected scopes cannot be read', () =>
  Effect.gen(function* storageDown() {
    const { executed, exit } = yield* run(handoffOf(), contextOf(), { protectedScopes: 'UNAVAILABLE' });
    expect(executed).toEqual([]);
    expect(rejection(exit)[0]).toMatchObject({ code: 'MEASURE_NOT_EXECUTED', retryable: true });
  }),
);
