import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { expect, it } from 'effect-rstest';
import { Layer, Effect, Match, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import {
  getActionOwnerFactsResolver,
  getActionHandler,
} from '../../../../packages/core-runtime/src/actions/definition.ts';
import { changeRetailPaymentTermPreferenceAction } from '../../src/actions/change-retail-payment-term-preference.action.ts';
import type { RetailPaymentTermPreferenceActionServices } from '../../src/actions/change-retail-payment-term-preference.action.ts';
import { ChangeRetailPaymentTermPreferencePayloadSchema } from '../../shared/actions/change-retail-payment-term-preference.ts';
import type { CustomerPaymentTermsState } from '../../shared/domain/payment-term-contracts.ts';
import { settlePreferenceChange } from '../../shared/domain/payment-terms.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const profileRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
};
const paymentTermRef = {
  moduleId: 'payment.term-catalog' as const,
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'payment.term-catalog.payment-term' as const,
  tenantId,
};
const entitlementRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'commerce.customer-context.customer-payment-term-entitlement' as const,
  tenantId,
};
const payload = {
  change: {
    _tag: 'SET_PREFERENCE' as const,
    effectiveFrom: '2026-09-09T12:00:00.000Z',
    paymentTermRef,
  },
  expectedRevision: 4,
  profileRef,
};
const scope = {
  authMethod: 'system' as const,
  correlationId: 'retail-preference-change',
  legalEntityId: '55555555-5555-4555-8555-555555555555',
  principalId: '66666666-6666-4666-8666-666666666666',
  tenantId,
};

const state: CustomerPaymentTermsState = {
  entitlements: [
    {
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      entitlementRef,
      paymentTermRef,
      semanticRevisionId: 'immediate-v1',
      status: 'ACTIVE',
    },
  ],
  preferences: [
    {
      effectiveFrom: payload.change.effectiveFrom,
      paymentTermRef,
    },
  ],
  profileRef,
  revision: 5,
};

it('accepts preference changes only and declares the exact retail profile permission', () => {
  expect(Schema.is(ChangeRetailPaymentTermPreferencePayloadSchema)(payload)).toBe(true);
  expect(
    Schema.is(ChangeRetailPaymentTermPreferencePayloadSchema)({
      ...payload,
      change: {
        _tag: 'CLEAR_PREFERENCE',
        effectiveAt: payload.change.effectiveFrom,
      },
    }),
  ).toBe(true);
  expect(
    Schema.is(ChangeRetailPaymentTermPreferencePayloadSchema)({
      ...payload,
      change: {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: payload.change.effectiveFrom,
        entitlementRef,
        paymentTermRef,
        semanticRevisionId: 'immediate-v1',
      },
    }),
  ).toBe(false);

  // The v2 declaration gates the capability; the owner facts name the Retail profile and the retail
  // capability whose own durable state the overlay checks (O67-Q1, O70).
  const resolveOwnerFacts = getActionOwnerFactsResolver(changeRetailPaymentTermPreferenceAction);
  expect(
    resolveOwnerFacts?.(payload, {
      ...scope,
      correlationId: 'retail-preference-permission',
    }),
  ).toEqual({
    retailPermission: 'retail.settings.payment_term_preference.manage',
    retailProfileId: profileRef.resourceId,
  });
});

it.effect('delegates entitlement validation atomically and records a changed preference', () =>
  Effect.flatMap(Layer.build(nodeCryptoLayer), (cryptoServices) =>
    Effect.gen(function* changePreference() {
      const collector = createActionCollector(
        changeRetailPaymentTermPreferenceAction.descriptor.domainEvents,
        'commerce.customer-context',
        changeRetailPaymentTermPreferenceAction.descriptor.accessEvidencePolicy,
        changeRetailPaymentTermPreferenceAction.descriptor.auditEvidenceSchema,
      );
      let delegatedPayload: unknown;
      yield* TestClock.setTime(Date.parse('2026-09-10T08:00:00.000Z'));
      const result = yield* getActionHandler(changeRetailPaymentTermPreferenceAction)(payload, {
        actionInvocationId: '77777777-7777-4777-8777-777777777777',
        addDomainEvent: collector.addDomainEvent,
        addOutboxMessage: collector.addOutboxMessage,
        compositionRevision: 'a'.repeat(64),
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        scope,
        services: {
          changePreference: (received, attribution) => {
            delegatedPayload = received;
            expect(attribution.committedAt).toBe('2026-09-10T08:00:00.000Z');
            return Effect.succeed({ changed: true, state });
          },
        },
      });

      // An instant the caller stated is the change's, not the commit's.
      expect(delegatedPayload).toEqual(payload);
      expect(result).toEqual({ changed: true, state });
      const evidence = collector.snapshot();
      expect(evidence.auditEvidence).toEqual({
        changed: true,
        changeType: 'SET_PREFERENCE',
        effectiveAt: payload.change.effectiveFrom,
        expectedRevision: 4,
        paymentTermId: paymentTermRef.resourceId,
        profileId: profileRef.resourceId,
        resultRevision: 5,
      });
      expect(evidence.dataAccessEvents).toHaveLength(2);
      expect(evidence.dataAccessEvents[1]).toMatchObject({
        targetModuleKey: paymentTermRef.moduleId,
        targetResourceId: paymentTermRef.resourceId,
        targetResourceType: paymentTermRef.resourceType,
      });
      expect(evidence.domainEvents).toHaveLength(1);
      expect(evidence.outboxMessages).toHaveLength(1);
      expect(evidence.outboxMessages[0]?.domainEventIndex).toBe(0);
      expect(evidence.outboxMessages[0]?.message.topic).toBe(
        'commerce.customer-context.retail-payment-term-preference-changed.v1',
      );
      expect(evidence.domainEvents[0]?.eventType).toBe(
        'commerce.customer-context.retail-payment-term-preference-changed.v1',
      );
      expect(evidence.domainEvents[0]?.payloadJson).toEqual({
        action: 'SET_PREFERENCE',
        effectiveAt: payload.change.effectiveFrom,
        paymentTermRef,
        profileRef,
        revision: 5,
      });
      // The handler shares its Requirements with the service factory, which acquires the catalog port with Crypto.
    }).pipe(Effect.provideContext(cryptoServices)),
  ).pipe(withStandInDatabaseClock),
);

const collectorOf = () =>
  createActionCollector(
    changeRetailPaymentTermPreferenceAction.descriptor.domainEvents,
    'commerce.customer-context',
    changeRetailPaymentTermPreferenceAction.descriptor.accessEvidencePolicy,
    changeRetailPaymentTermPreferenceAction.descriptor.auditEvidenceSchema,
  );

const handlerContext = (
  collector: ReturnType<typeof collectorOf>,
  changePreference: RetailPaymentTermPreferenceActionServices['changePreference'],
) => ({
  actionInvocationId: '77777777-7777-4777-8777-777777777777',
  addDomainEvent: collector.addDomainEvent,
  addOutboxMessage: collector.addOutboxMessage,
  compositionRevision: 'a'.repeat(64),
  recordAuditEvidence: collector.recordAuditEvidence,
  recordDataAccess: collector.recordDataAccess,
  scope,
  services: { changePreference },
});

/** The instant a settled change takes effect at, and the term a set names. */
const settledAt = (change: ReturnType<typeof settlePreferenceChange>) =>
  Match.value(change).pipe(
    Match.tag('SET_PREFERENCE', ({ effectiveFrom, paymentTermRef: term }) => ({ at: effectiveFrom, term })),
    Match.tag('CLEAR_PREFERENCE', ({ effectiveAt }) => ({ at: effectiveAt, term: null })),
    Match.exhaustive,
  );

it('accepts a set and a clear that leave their instant to the owner', () => {
  const { effectiveFrom: _stated, ...setFromCommit } = payload.change;
  expect(Schema.is(ChangeRetailPaymentTermPreferencePayloadSchema)({ ...payload, change: setFromCommit })).toBe(true);
  expect(
    Schema.is(ChangeRetailPaymentTermPreferencePayloadSchema)({ ...payload, change: { _tag: 'CLEAR_PREFERENCE' } }),
  ).toBe(true);
});

it.effect('states a set without an instant from the commit instant, which the result and the evidence carry', () =>
  Effect.flatMap(Layer.build(nodeCryptoLayer), (cryptoServices) =>
    Effect.gen(function* setFromCommit() {
      const committedAt = '2026-09-10T08:00:00.000Z';
      yield* TestClock.setTime(Date.parse(committedAt));
      const collector = collectorOf();
      const { effectiveFrom: _stated, ...change } = payload.change;
      let settled: ReturnType<typeof settledAt> | undefined;
      const result = yield* getActionHandler(changeRetailPaymentTermPreferenceAction)(
        { ...payload, change },
        handlerContext(collector, (received, attribution) => {
          // The owner's persistence settles the instant against the stored preferences at the same commit instant.
          settled = settledAt(settlePreferenceChange(received.change, attribution.committedAt, []));
          return Effect.succeed({
            changed: true,
            state: { ...state, preferences: [{ effectiveFrom: committedAt, paymentTermRef }] },
          });
        }),
      );
      expect(settled).toStrictEqual({ at: committedAt, term: paymentTermRef });
      expect(result).toMatchObject({ state: { preferences: [{ effectiveFrom: committedAt, paymentTermRef }] } });
      const evidence = collector.snapshot();
      expect(evidence.auditEvidence).toMatchObject({ effectiveAt: committedAt });
      expect(evidence.domainEvents[0]?.payloadJson).toMatchObject({
        action: 'SET_PREFERENCE',
        effectiveAt: committedAt,
      });
    }).pipe(Effect.provideContext(cryptoServices)),
  ).pipe(withStandInDatabaseClock),
);

it.effect('states a clear without an instant at the commit instant', () =>
  Effect.flatMap(Layer.build(nodeCryptoLayer), (cryptoServices) =>
    Effect.gen(function* clearAtCommit() {
      const committedAt = '2026-09-10T08:00:00.000Z';
      yield* TestClock.setTime(Date.parse(committedAt));
      const collector = collectorOf();
      yield* getActionHandler(changeRetailPaymentTermPreferenceAction)(
        { ...payload, change: { _tag: 'CLEAR_PREFERENCE' } },
        handlerContext(collector, () =>
          Effect.succeed({
            changed: true,
            state: {
              ...state,
              preferences: [{ effectiveFrom: '2026-09-09T12:00:00.000Z', effectiveTo: committedAt, paymentTermRef }],
            },
          }),
        ),
      );
      expect(collector.snapshot().auditEvidence).toMatchObject({
        changeType: 'CLEAR_PREFERENCE',
        effectiveAt: committedAt,
      });
    }).pipe(Effect.provideContext(cryptoServices)),
  ).pipe(withStandInDatabaseClock),
);

it('settles an instant left to the owner, keeping the open preference of the same term', () => {
  const at = '2026-09-10T08:00:00.000Z';
  const open = { effectiveFrom: '2026-09-09T12:00:00.000Z', paymentTermRef };
  const otherTerm = { ...paymentTermRef, resourceId: '88888888-8888-4888-8888-888888888888' };
  const { effectiveFrom: _stated, ...setFromCommit } = payload.change;
  const settle = (
    change: Parameters<typeof settlePreferenceChange>[0],
    stored: CustomerPaymentTermsState['preferences'],
  ) => settledAt(settlePreferenceChange(change, at, stored));
  expect(settle(setFromCommit, [open])).toStrictEqual({ at: open.effectiveFrom, term: paymentTermRef });
  expect(settle({ ...setFromCommit, paymentTermRef: otherTerm }, [open])).toStrictEqual({ at, term: otherTerm });
  // A preference that ends is not the open one: the set starts again at the commit instant.
  expect(settle(setFromCommit, [{ ...open, effectiveTo: '2026-12-31T00:00:00.000Z' }])).toStrictEqual({
    at,
    term: paymentTermRef,
  });
  expect(settle({ _tag: 'CLEAR_PREFERENCE' }, [open])).toStrictEqual({ at, term: null });
  expect(settle({ _tag: 'CLEAR_PREFERENCE', effectiveAt: open.effectiveFrom }, [])).toStrictEqual({
    at: open.effectiveFrom,
    term: null,
  });
  // A stated instant is kept as stated.
  expect(settle(payload.change, [open])).toStrictEqual({ at: payload.change.effectiveFrom, term: paymentTermRef });
});
