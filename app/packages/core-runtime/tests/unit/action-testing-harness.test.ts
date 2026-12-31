import { makeActiveApplicationCompositionService } from '../../src/modules/active-application-composition.ts';
import type { AnyActionRegistration } from '../../src/actions/definition.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '../../src/testing/module-contract.ts';
import { DateTime, Effect, Exit, Schema, Predicate } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { defineAction } from '../../src/actions/definition.ts';
import { defineGlobalPolicy, denyPolicy } from '../../src/actions/policy.ts';
import { ACTION_RUNTIME_STAGES } from '../../src/actions/runtime.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { OperationContextUnavailable } from '../../src/operations/errors.ts';
import { trustedNow } from '../../src/operations/transaction-time.ts';
import {
  bindActionTestServices,
  bindActionTestServiceTransform,
  makeActionTestHarness,
} from '../../src/testing/actions.ts';
import { fixtureActionAccess } from '../support/access-declaration-fixtures.ts';

const principal = {
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:action-harness-test',
  authMethod: 'session',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '30000000-0000-4000-8000-000000000001',
} as const;

const lifecycleAction = defineAction(
  {
    accessDeclaration: fixtureActionAccess('test.counter'),
    accessEvidencePolicy: {
      captureMode: 'metadata_only',
      policyKey: 'test.counter.read.v1',
    },
    actionKey: 'test.counter.increment',
    auditProfile: 'standard',
    domainErrorSchema: Schema.Never,
    domainEvents: {
      'test.counter.incremented.v1': Schema.Struct({ amount: Schema.Finite }),
    },
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: {
        kind: 'action_execution',
        provisioning: 'tenant_membership_default',
      },
      entrypointKey: 'test.counter.increment',
      moduleKey: 'test.counter',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'test.counter',
    payloadSchema: Schema.Struct({ amount: Schema.Finite }),
    policies: [],
    resultSchema: Schema.Struct({ total: Schema.Finite }),
    schemaVersion: '1',
    tenantPermission: () => 'manage_party_identity',
  },
  Effect.fn(function* lifecycleHandler(payload, context) {
    const event = yield* context.addDomainEvent({
      eventType: 'test.counter.incremented.v1',
      payloadJson: { amount: payload.amount },
      producerModuleKey: 'test.counter',
      subjectModuleKey: 'test.counter',
      subjectResourceId: 'primary',
      subjectResourceType: 'counter',
    });
    yield* context.addOutboxMessage(event, {
      payloadJson: { amount: payload.amount },
      producerModuleKey: 'test.counter',
      topic: 'test.counter.incremented.v1',
    });
    return { total: payload.amount };
  }),
);

/** Synthetic test.* lifecycle definitions have genuine explicit historical owner metadata. */
const fixtureOwner = (action: AnyActionRegistration) => {
  const moduleId = action.descriptor.owningModuleKey;
  const base = makeModuleContractFixture({ appId: moduleId.replaceAll('.', '-'), moduleId }).manifest;
  const manifest = defineOntosModuleManifest({
    ...base,
    publicSurface: { ...base.publicSurface, actions: [action], api: {}, components: {} },
  });
  return defineVerticalRuntimeRegistration({ actions: [action], manifest, outboxWorkers: [] });
};

const request = {
  payload: { amount: 2 },
  principal,
  registration: lifecycleAction,
  transport: {
    correlationId: 'action-harness-test',
    idempotencyKey: 'increment-once',
  },
} as const;

it.effect(
  'runs the real Action lifecycle and preserves committed replay semantics',
  Effect.fn(function* testProgram1() {
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      ownerRegistration: fixtureOwner(lifecycleAction),
      tenantPermission: 'allowed',
    });

    expect(yield* harness.runtime.runAction(request)).toEqual({ total: 2 });
    const replay = yield* harness.runtime.runAction(request).pipe(Effect.flip);
    const snapshot = harness.snapshot();

    expect(Predicate.isTagged(replay, 'ActionAlreadyCommitted')).toBe(true);

    expect(snapshot.stages.slice(0, ACTION_RUNTIME_STAGES.length)).toEqual(ACTION_RUNTIME_STAGES);
    expect(snapshot.invocations.length).toBe(1);
    expect(snapshot.invocations[0]?.status).toBe('succeeded');
    expect(snapshot.transactionCount).toBe(1);
    expect(snapshot.committed.length).toBe(1);
    expect(snapshot.committed[0]?.evidence.domainEvents.length).toBe(1);
    expect(snapshot.committed[0]?.evidence.outboxMessages.length).toBe(1);
  }),
);

it.effect(
  'defaults authorization closed and never starts a transaction for a denial',
  Effect.fn(function* testProgram2() {
    const harness = yield* makeActionTestHarness({ ownerRegistration: fixtureOwner(lifecycleAction) });
    const denied = yield* harness.runtime.runAction(request).pipe(Effect.flip);
    const snapshot = harness.snapshot();

    expect(Predicate.isTagged(denied, 'ActionPermissionDenied')).toBe(true);

    expect(snapshot.invocations.length).toBe(1);
    expect(snapshot.invocations[0]?.status).toBe('rejected');
    expect(snapshot.permissionDenials.length).toBe(1);
    expect(snapshot.policyDenials.length).toBe(0);
    expect(snapshot.invocations[0]?.completedAt?.getTime()).toBe(0);
    expect(snapshot.transactionCount).toBe(0);
    expect(snapshot.stages.includes('handler_executed')).toBe(false);
  }),
);

it.effect(
  'substitutes only transaction services after the real registered preparation',
  Effect.fn(function* testProgram3() {
    interface CounterServices {
      readonly increment: (amount: number) => Effect.Effect<number>;
    }
    let preparations = 0;
    const serviceAction = defineAction(
      {
        accessDeclaration: fixtureActionAccess('test.service'),
        accessEvidencePolicy: {
          captureMode: 'metadata_only',
          policyKey: 'test.service.read.v1',
        },
        actionKey: 'test.service.increment',
        auditProfile: 'minimal',
        domainErrorSchema: Schema.Never,
        domainEvents: {},
        entrypoint: defineTenantModuleEntrypoint({
          access: 'write',
          authorization: {
            kind: 'action_execution',
            provisioning: 'tenant_membership_default',
          },
          entrypointKey: 'test.service.increment',
          moduleKey: 'test.service',
          role: 'action',
        }),
        idempotency: 'required',
        legalEntityScope: 'optional',
        owningModuleKey: 'test.service',
        payloadSchema: Schema.Struct({ amount: Schema.Finite }),
        policies: [],
        resultSchema: Schema.Finite,
        schemaVersion: '1',
      },
      (payload, context) => context.services.increment(payload.amount),
      (): Effect.Effect<CounterServices> => Effect.die('production owner services must not run in this test'),
      {
        prepareServices: () =>
          Effect.sync(() => {
            preparations += 1;
            return () => Effect.die('The fixture replaces prepared transaction-service acquisition only');
          }),
      },
    );
    let calls = 0;
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      ownerRegistration: fixtureOwner(serviceAction),
      services: [
        bindActionTestServices(serviceAction, {
          increment: (amount) =>
            Effect.sync(() => {
              calls += 1;
              return amount + 1;
            }),
        } satisfies CounterServices),
      ],
    });

    const result = yield* harness.runtime.runAction({
      payload: { amount: 4 },
      principal,
      registration: serviceAction,
      transport: {
        correlationId: 'service-test',
        idempotencyKey: 'service-once',
      },
    });

    expect(result).toBe(5);
    expect(preparations).toBe(1);
    expect(calls).toBe(1);
    expect(harness.snapshot().committed.length).toBe(1);
  }),
);

it.effect('executes real preparation for registrations without an explicit test service binding', () =>
  Effect.gen(function* preserveUnboundPreparation() {
    let preparations = 0;
    const registration = defineAction(
      lifecycleAction.descriptor,
      (_payload, context) => Effect.succeed({ total: context.services.total }),
      (): Effect.Effect<{ readonly total: number }> =>
        Effect.die('The prepared factory must replace ordinary acquisition'),
      {
        prepareServices: (payload) =>
          Effect.sync(() => {
            preparations += 1;
            return () => Effect.succeed({ total: payload.amount + 1 });
          }),
      },
    );
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      ownerRegistration: fixtureOwner(registration),
      tenantPermission: 'allowed',
    });
    expect(yield* harness.runtime.runAction({ ...request, registration })).toEqual({ total: 3 });
    expect(preparations).toBe(1);
    expect(harness.snapshot().committed.length).toBe(1);
  }),
);

it.effect.each([-300_000, -5000, -20, 20, 5000, 300_000])(
  'gives preparation and handler the database clock with the application clock %i ms off it',
  (offset) =>
    Effect.gen(function* applicationClockOff() {
      // The composition lease of the fixture starts at the epoch.
      const stored = DateTime.makeUnsafe(600_000);
      const named: string[] = [];
      const nameNow = trustedNow.pipe(
        Effect.orDie,
        Effect.tap((at) => Effect.sync(() => named.push(DateTime.formatIso(at)))),
      );
      const registration = defineAction(
        lifecycleAction.descriptor,
        (payload) => nameNow.pipe(Effect.as({ total: payload.amount })),
        () => Effect.succeed({}),
        { prepareServices: () => nameNow.pipe(Effect.as(() => Effect.succeed({}))) },
      );
      const harness = yield* makeActionTestHarness({
        actionPermission: 'allowed',
        ownerRegistration: fixtureOwner(registration),
        tenantPermission: 'allowed',
        transactionTime: () => DateTime.toDateUtc(stored),
      });
      yield* TestClock.setTime(DateTime.toEpochMillis(stored) + offset);
      expect(yield* harness.runtime.runAction({ ...request, registration })).toEqual({ total: 2 });
      expect(named).toEqual([DateTime.formatIso(stored), DateTime.formatIso(stored)]);
    }),
);

it.effect('answers a clock the owner cannot read as an outage, not as a defect', () =>
  Effect.gen(function* lostClock() {
    const lost = new OperationContextUnavailable({ code: 'operation_context_unavailable', reason: 'no clock' });
    const registration = defineAction(
      lifecycleAction.descriptor,
      () => Effect.die(lost),
      () => Effect.succeed({}),
    );
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      ownerRegistration: fixtureOwner(registration),
      tenantPermission: 'allowed',
    });
    expect(yield* Effect.flip(harness.runtime.runAction({ ...request, registration }))).toBe(lost);
  }),
);

it.effect(
  'rejects missing idempotency before creating an invocation',
  Effect.fn(function* testProgram4() {
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      ownerRegistration: fixtureOwner(lifecycleAction),
      tenantPermission: 'allowed',
    });
    const failure = yield* harness.runtime
      .runAction({
        payload: { amount: 2 },
        principal,
        registration: lifecycleAction,
        transport: { correlationId: 'missing-idempotency' },
      })
      .pipe(Effect.flip);

    expect(Predicate.isTagged(failure, 'ActionIdempotencyKeyRequired')).toBe(true);

    expect(harness.snapshot().invocations.length).toBe(0);
  }),
);

it.effect('persists policy denials separately from permission denials before handler execution', () =>
  Effect.gen(function* policyDenialSnapshot() {
    const registration = defineAction(
      {
        ...lifecycleAction.descriptor,
        policies: [
          defineGlobalPolicy({
            evaluate: () => Effect.fail(denyPolicy('counter_locked', 'Counter is locked')),
            policyKey: 'global.counter-locked.v1',
          }),
        ],
      },
      () => Effect.die('A denied policy must not execute the handler'),
    );
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      ownerRegistration: fixtureOwner(registration),
      tenantPermission: 'allowed',
    });
    yield* harness.runtime.runAction({ ...request, registration }).pipe(Effect.flip);
    const snapshot = harness.snapshot();
    expect(snapshot.policyDenials.length).toBe(1);
    expect(snapshot.permissionDenials.length).toBe(0);
    expect(snapshot.invocations[0]?.status).toBe('rejected');
    expect(snapshot.invocations[0]?.completedAt?.getTime()).toBe(0);
    expect(snapshot.policyDenials[0]?.actionInvocationId).toBe(snapshot.invocations[0]?.actionInvocationId);
    expect(snapshot.transactionCount).toBe(0);
    expect(snapshot.committed.length).toBe(0);
    expect(snapshot.stages.includes('handler_executed')).toBe(false);
  }),
);

it.effect('uses the genuine approved owner/build revision instead of the historical synthetic revision', () =>
  Effect.gen(function* boundOwnerRevision() {
    const appId = 'test-counter';
    const moduleId = 'test.counter.module';
    const buildMarker = 'actual-test-counter-build';
    const action = defineAction(
      {
        ...lifecycleAction.descriptor,
        accessDeclaration: fixtureActionAccess(moduleId),
        actionKey: `${moduleId}.bound`,
        entrypoint: defineTenantModuleEntrypoint({
          access: 'write',
          authorization: { kind: 'action_execution', provisioning: 'tenant_membership_default' },
          entrypointKey: `${moduleId}.bound`,
          moduleKey: moduleId,
          role: 'action',
        }),
        owningModuleKey: moduleId,
        resultSchema: Schema.Struct({ revision: Schema.String }),
      },
      (_payload, context) => Effect.succeed({ revision: context.compositionRevision }),
    );
    const snapshot = yield* makeApplicationCompositionSnapshotFixture([appId], buildMarker);
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      expectedDeployment: { appId, buildMarker },
      ownerRegistration: fixtureOwner(action),
      tenantPermission: 'allowed',
    });
    const result = yield* harness.runtime.runAction({ ...request, registration: action });
    expect(result.revision).toBe(snapshot.composition.revision);
    expect(result.revision).not.toBe('a'.repeat(64));
    expect(harness.snapshot().committed).toHaveLength(1);
  }),
);

for (const prepared of [false, true]) {
  it.effect(`preserves directly bound callable services with preparation ${prepared}`, () =>
    Effect.gen(function* directlyBoundCallableServices() {
      let calls = 0;
      const received: (() => number)[] = [];
      const stub = () => {
        calls += 1;
        return 42;
      };
      const factory = (): Effect.Effect<() => number> => Effect.succeed(() => received.length);
      const handler = (
        _payload: typeof lifecycleAction.descriptor.payloadSchema.Type,
        context: { readonly services: () => number },
      ) =>
        Effect.sync(() => {
          received.push(context.services);
          return { total: 42 };
        });
      const registration = prepared
        ? defineAction(lifecycleAction.descriptor, handler, factory, {
            prepareServices: () => Effect.succeed(factory),
          })
        : defineAction(lifecycleAction.descriptor, handler, factory);
      const harness = yield* makeActionTestHarness({
        actionPermission: 'allowed',
        ownerRegistration: fixtureOwner(registration),
        services: [bindActionTestServices(registration, stub)],
        tenantPermission: 'allowed',
      });
      expect(yield* harness.runtime.runAction({ ...request, registration })).toEqual({ total: 42 });
      expect(received).toEqual([stub]);
      expect(calls).toBe(0);
      expect(harness.snapshot().committed).toHaveLength(1);
    }),
  );
}

it.effect('transforms the genuine prepared services rather than replacing preparation or its factory', () =>
  Effect.gen(function* transformedPreparedValue() {
    const phases: string[] = [];
    const acquire = (amount: number) =>
      Effect.sync(() => {
        phases.push('factory');
        return { total: amount + 1 };
      });
    const registration = defineAction(
      lifecycleAction.descriptor,
      (_payload, context) =>
        Effect.sync(() => {
          phases.push('handler');
          return { total: context.services.total };
        }),
      (): Effect.Effect<{ readonly total: number }> => Effect.die('Ordinary acquisition is not preparation'),
      {
        prepareServices: (payload) =>
          Effect.sync(() => {
            phases.push('preparation');
            return () => acquire(payload.amount);
          }),
      },
    );
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      ownerRegistration: fixtureOwner(registration),
      services: [
        bindActionTestServiceTransform(registration, (prepared) => {
          phases.push('transform');
          return { total: prepared.total + 10 };
        }),
      ],
      tenantPermission: 'allowed',
    });
    expect(yield* harness.runtime.runAction({ ...request, registration })).toEqual({ total: 13 });
    expect(phases).toEqual(['preparation', 'factory', 'transform', 'handler']);
    expect(harness.snapshot().committed).toHaveLength(1);
  }),
);

for (const phase of ['preparation', 'factory'] as const) {
  it.effect(`a service transform cannot hide a failing genuine ${phase}`, () =>
    Effect.gen(function* failedPreparedService() {
      let transforms = 0;
      let handlers = 0;
      const registration = defineAction(
        lifecycleAction.descriptor,
        (_payload, context) => {
          handlers += 1;
          return Effect.succeed({ total: context.services.total });
        },
        (): Effect.Effect<{ readonly total: number }> => Effect.die('Ordinary acquisition must not run'),
        {
          prepareServices: () =>
            phase === 'preparation'
              ? Effect.die('Genuine preparation failed')
              : Effect.succeed((): Effect.Effect<{ readonly total: number }> => Effect.die('Genuine factory failed')),
        },
      );
      const harness = yield* makeActionTestHarness({
        actionPermission: 'allowed',
        ownerRegistration: fixtureOwner(registration),
        services: [
          bindActionTestServiceTransform(registration, () => {
            transforms += 1;
            return { total: 999 };
          }),
        ],
        tenantPermission: 'allowed',
      });
      expect(Exit.isFailure(yield* Effect.exit(harness.runtime.runAction({ ...request, registration })))).toBe(true);
      expect(transforms).toBe(0);
      expect(handlers).toBe(0);
      expect(harness.snapshot().committed).toEqual([]);
    }),
  );
}
