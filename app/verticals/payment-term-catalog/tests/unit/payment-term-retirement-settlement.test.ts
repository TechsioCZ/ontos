import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import type { OperationalScope } from '@app/core-runtime';
import { expect, it } from 'effect-rstest';
import { Effect, Layer, Option, Redacted, Ref, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { CustomerContextGatewayCredentialService } from '../../shared/domain/customer-context-gateway-credential.ts';
import type { PaymentTermRetirementAuthority } from '../../src/actions/retire-payment-term.action.ts';
import { PaymentTermRetirementReservationRejected } from '../../shared/domain/payment-term-errors.ts';
import { PaymentTermCatalogPersistenceUnavailable } from '../../src/persistence/persistence-unavailable.ts';
import type { PaymentTermCatalogPersistence } from '../../src/persistence/payment-term-catalog-persistence.ts';
import type { PaymentTermDefinition } from '../../shared/domain/payment-term.ts';
import {
  PaymentTermRetirementAttempts,
  reserveFencedRetirement,
  settlePaymentTermRetirementAttempt,
} from '../../src/integrations/customer-payment-term-retirement-settlement.ts';
import type { PaymentTermRetirementAttempt } from '../../src/integrations/customer-payment-term-retirement-settlement.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const termId = '22222222-2222-4222-8222-222222222222';
const reservationRef = '33333333-3333-4333-8333-333333333333';
const effectiveAt = '2026-10-07T10:00:00.000Z';
const scope: OperationalScope = {
  authMethod: 'session',
  correlationId: 'correlation',
  legalEntityId: '88888888-8888-4888-8888-888888888888',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId,
};
const paymentTermRef = {
  moduleId: 'payment.term-catalog',
  resourceId: termId,
  resourceType: 'payment.term-catalog.payment-term',
  tenantId,
} as const;
const request = {
  actionInvocationId: 'invocation-1',
  effectiveAt,
  equivalentPaymentTermRefs: [paymentTermRef],
  paymentTermRef,
  reason: 'Retired by the Catalog',
};
const attemptOf = (
  parts: Partial<Pick<PaymentTermRetirementAttempt, 'reservation' | 'unanswered'>>,
): PaymentTermRetirementAttempt => ({
  claimKey: 'invocation-1:claim',
  failure: Option.none(),
  governance: Option.none(),
  request,
  reservation: Option.none(),
  unanswered: Option.none(),
  ...parts,
});
const heldByAttempt = attemptOf({
  reservation: Option.some({ owned: true, paymentTermResourceIds: [termId], reservationRef }),
});

/** The Customer Context owner reduced to its wire: every call is recorded and LOOKUP answers `live`. */
const makeOwner = (live: string) => {
  const calls: string[] = [];
  const transport: typeof globalThis.fetch = (input, init) =>
    new Request(input, init).json().then((body: { readonly operation: string }) => {
      calls.push(body.operation);
      return Response.json({
        creationKey: 'invocation-1:claim:0',
        effectiveAt,
        lifecycle: body.operation === 'LOOKUP' ? live : 'RESERVED',
        paymentTermResourceIds: [termId],
        reservationRef,
      });
    });
  return { calls, transport };
};

const gateway = Layer.succeed(CustomerContextGatewayCredentialService, {
  issue: () =>
    Effect.succeed({
      baseUrl: new URL('http://owner.test/commerce-customer-context-api'),
      compositionRevision: 'b'.repeat(64),
      credential: Redacted.make('Bearer test'),
    }),
});

const unused = () => Effect.die('unused test service');

/** The Catalog as the hook sees it: the claim fails or succeeds, and the term reads as `state`. */
const makeCatalog = (claim: 'FAILS' | 'HOLDS', state: 'ACTIVE' | 'RETIRED') =>
  Effect.gen(function* catalog() {
    const claims = yield* Ref.make<readonly string[]>([]);
    const unavailable = new PaymentTermCatalogPersistenceUnavailable({
      code: 'payment_term_catalog_persistence_unavailable',
      reason: 'The claim could not be recorded',
    });
    const provenance = {
      actionInvocationId: '33333333-3333-4333-8333-333333333333',
      actorPrincipalId: '44444444-4444-4444-8444-444444444444',
      at: effectiveAt,
      reason: 'Catalog governance',
    } as const;
    const definition: PaymentTermDefinition = {
      code: 'NET_30',
      compatibilityId: 'net_days.invoice_issue_date.calendar_days.v2',
      created: provenance,
      definitionRevisionId: '55555555-5555-4555-8555-555555555555',
      description: 'Due thirty days after invoice issue.',
      lifecycle: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null, state },
      metadataRevision: 1,
      name: 'Net 30',
      paymentTermRef,
      retired: null,
      semanticFingerprint: 'a'.repeat(64),
      semanticRevisionId: '66666666-6666-4666-8666-666666666666',
      semantics: {
        calculationRuleVersion: 2,
        calendarRule: 'CALENDAR_DAYS',
        days: 30,
        dueDateAnchor: 'INVOICE_ISSUE_DATE',
        kind: 'NET_DAYS',
      },
      updated: provenance,
    };
    const persistence: PaymentTermCatalogPersistence = {
      claimForRetirement: (_ids, claimKey) =>
        claim === 'FAILS' ? Effect.fail(unavailable) : Ref.update(claims, (current) => [...current, claimKey]),
      correct: unused,
      create: unused,
      getCurrent: () => Effect.succeed(Option.some(definition)),
      getHistory: unused,
      listCurrent: unused,
      lockForRetirement: unused,
      markRetirementSettled: () => Effect.void,
      reconcile: unused,
      resolveReference: unused,
      retire: unused,
    };
    const attempts = (own: Option.Option<PaymentTermRetirementAttempt>) =>
      Layer.succeed(PaymentTermRetirementAttempts, {
        get: () => Effect.succeed(own),
        // The hook only reaches the Catalog through this seam; the stub answers what it reads and claims.
        inCatalog: (_scope, run) => run(persistence),
        put: () => Effect.void,
        remove: () => Effect.void,
      });
    return { attempts, claims };
  });

const hookContext = (outcome: 'Indeterminate' | 'Interrupted') => ({
  actionInvocationId: 'invocation-1',
  compositionRevision: 'a'.repeat(64),
  outcome: { _tag: outcome },
  payload: {
    affectedUseAssessment: {
      currentCustomerEntitlementCount: 0,
      evidenceReference: 'commerce-payment-use:revision-7',
      observedAt: effectiveAt,
      openPurchaseCount: 0,
    },
    affectedUseDisposition: { kind: 'REJECT_IF_IN_USE' as const },
    effectiveAt,
    expectedMetadataRevision: 1,
    paymentTermRef,
    reason: 'Retired by the Catalog',
  },
  scope,
});

const settle = (
  outcome: 'Indeterminate' | 'Interrupted',
  options: {
    readonly catalog: Effect.Success<ReturnType<typeof makeCatalog>>;
    readonly own: Option.Option<PaymentTermRetirementAttempt>;
    readonly owner: ReturnType<typeof makeOwner>;
    readonly random: boolean;
  },
) =>
  settlePaymentTermRetirementAttempt(hookContext(outcome)).pipe(
    Effect.provide(options.catalog.attempts(options.own)),
    Effect.provide(gateway),
    Effect.provide(Layer.succeed(FetchHttpClient.Fetch, options.owner.transport)),
    Effect.provide(options.random ? nodeCryptoLayer : Layer.empty),
  );

const isSettled = Schema.is(Schema.TaggedStruct('Settled', {}));
const outcomes = ['Indeterminate', 'Interrupted'] as const;

for (const outcome of outcomes) {
  it.effect(`${outcome}: a claim that fails decides nothing, so the fence stays and the owner is not called`, () =>
    Effect.gen(function* claimFails() {
      const catalog = yield* makeCatalog('FAILS', 'ACTIVE');
      const owner = makeOwner('RESERVED');
      const result = yield* settle(outcome, { catalog, own: Option.some(heldByAttempt), owner, random: true });
      expect(isSettled(result)).toBe(true);
      expect(owner.calls).toStrictEqual([]);
    }),
  );

  it.effect(`${outcome}: a claim that holds on a retired term settles from the owner and releases nothing`, () =>
    Effect.gen(function* retired() {
      const catalog = yield* makeCatalog('HOLDS', 'RETIRED');
      const owner = makeOwner('RESERVED');
      const result = yield* settle(outcome, { catalog, own: Option.some(heldByAttempt), owner, random: true });
      expect(isSettled(result)).toBe(true);
      expect(owner.calls).toStrictEqual(['LOOKUP', 'COMMIT']);
      expect(yield* Ref.get(catalog.claims)).toHaveLength(1);
    }),
  );

  it.effect(`${outcome}: a claim that holds on an active term releases the reservation the attempt took`, () =>
    Effect.gen(function* active() {
      const catalog = yield* makeCatalog('HOLDS', 'ACTIVE');
      const owner = makeOwner('RESERVED');
      const result = yield* settle(outcome, { catalog, own: Option.some(heldByAttempt), owner, random: true });
      expect(isSettled(result)).toBe(true);
      expect(owner.calls).toStrictEqual(['RELEASE']);
    }),
  );

  it.effect(`${outcome}: a reserved reservation found by its key on an active term is released`, () =>
    Effect.gen(function* foundReserved() {
      const catalog = yield* makeCatalog('HOLDS', 'ACTIVE');
      const owner = makeOwner('RESERVED');
      const own = Option.some(attemptOf({ unanswered: Option.some('invocation-1:claim:0') }));
      yield* settle(outcome, { catalog, own, owner, random: true });
      expect(owner.calls).toStrictEqual(['LOOKUP', 'RELEASE']);
    }),
  );

  it.effect(`${outcome}: a committed reservation found by its key on an active term is never released`, () =>
    Effect.gen(function* foundCommitted() {
      const catalog = yield* makeCatalog('HOLDS', 'ACTIVE');
      const owner = makeOwner('COMMITTED');
      const own = Option.some(attemptOf({ unanswered: Option.some('invocation-1:claim:0') }));
      const result = yield* settle(outcome, { catalog, own, owner, random: true });
      expect(isSettled(result)).toBe(true);
      expect(owner.calls).toStrictEqual(['LOOKUP']);
    }),
  );

  it.effect(`${outcome}: no recorded attempt settles without a Catalog claim or an owner call`, () =>
    Effect.gen(function* noAttempt() {
      const catalog = yield* makeCatalog('HOLDS', 'RETIRED');
      const owner = makeOwner('RESERVED');
      const result = yield* settle(outcome, { catalog, own: Option.none(), owner, random: true });
      expect(isSettled(result)).toBe(true);
      expect(owner.calls).toStrictEqual([]);
      expect(yield* Ref.get(catalog.claims)).toStrictEqual([]);
    }),
  );

  it.effect(`${outcome}: without a random source it settles without a Catalog claim or an owner call`, () =>
    Effect.gen(function* noRandom() {
      const catalog = yield* makeCatalog('HOLDS', 'RETIRED');
      const owner = makeOwner('RESERVED');
      const result = yield* settle(outcome, { catalog, own: Option.some(heldByAttempt), owner, random: false });
      expect(isSettled(result)).toBe(true);
      expect(owner.calls).toStrictEqual([]);
      expect(yield* Ref.get(catalog.claims)).toStrictEqual([]);
    }),
  );
}

/**
 * The owner refuses the first `refusals` RESERVE calls, and by the time it is asked again it holds no live
 * reservation: the attempt that made the blocking one released it in between.
 */
const reserveAgainstReleasedBlocker = (options: { readonly claimHeld: boolean; readonly refusals: number }) =>
  Effect.gen(function* reserveAfterRelease() {
    const reserveKeys = yield* Ref.make<readonly string[]>([]);
    const recorded = yield* Ref.make(Option.none<PaymentTermRetirementAttempt>());
    const authority: PaymentTermRetirementAuthority = {
      commitRetirement: unused,
      lookupRetirement: () => Effect.succeedNone,
      releaseRetirement: unused,
      reserveRetirement: ({ actionInvocationId }) =>
        Ref.updateAndGet(reserveKeys, (keys) => [...keys, actionInvocationId]).pipe(
          Effect.flatMap((keys) =>
            keys.length <= options.refusals
              ? Effect.fail(
                  new PaymentTermRetirementReservationRejected({
                    code: 'payment_term_retirement_reservation_rejected',
                    reason: 'A live reservation exists',
                  }),
                )
              : Effect.succeed({
                  creationKey: actionInvocationId,
                  effectiveAt,
                  lifecycle: 'RESERVED' as const,
                  paymentTermResourceIds: [termId],
                  reservationRef,
                }),
          ),
        ),
    };
    const outcome = yield* reserveFencedRetirement({
      attempts: {
        get: () => Ref.get(recorded),
        inCatalog: unused,
        put: (_scope, attempt) => Ref.set(recorded, Option.some(attempt)),
        remove: () => Effect.void,
      },
      authority,
      claimHeld: Effect.succeed(options.claimHeld),
      claimKey: 'invocation-1:attempt:second',
      nonce: Effect.succeed('nonce'),
      request,
      scope,
      termRetired: false,
    }).pipe(Effect.result);
    return {
      held: (yield* Ref.get(recorded)).pipe(Option.flatMap(({ reservation }) => reservation)),
      outcome,
      reserveKeys: yield* Ref.get(reserveKeys),
    };
  });

it.effect('a reservation released between the refusal and the lookup is reserved again, under a new key', () =>
  Effect.gen(function* releasedInBetween() {
    const { held, outcome, reserveKeys } = yield* reserveAgainstReleasedBlocker({ claimHeld: true, refusals: 1 });
    expect(Result.isSuccess(outcome)).toBe(true);
    expect(held).toStrictEqual(Option.some({ owned: true, paymentTermResourceIds: [termId], reservationRef }));
    expect(new Set(reserveKeys).size).toBe(2);
  }),
);

it.effect('an attempt that lost the claim does not reserve again', () =>
  Effect.gen(function* claimLost() {
    const { held, outcome, reserveKeys } = yield* reserveAgainstReleasedBlocker({ claimHeld: false, refusals: 1 });
    expect(Result.isFailure(outcome)).toBe(true);
    expect(held).toStrictEqual(Option.none());
    expect(reserveKeys).toHaveLength(1);
  }),
);

it.effect('an owner that keeps refusing without a live reservation is asked a bounded number of times', () =>
  Effect.gen(function* keepsRefusing() {
    const { outcome, reserveKeys } = yield* reserveAgainstReleasedBlocker({ claimHeld: true, refusals: 100 });
    expect(Result.isFailure(outcome)).toBe(true);
    expect(reserveKeys).toHaveLength(4);
  }),
);
