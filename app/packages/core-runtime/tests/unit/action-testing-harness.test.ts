import { makeActiveApplicationCompositionService } from '../../src/modules/active-application-composition.ts';
import type { AnyActionRegistration } from '../../src/actions/definition.ts';
import { defineOntosModuleManifest } from '../../src/modules/manifest.ts';
import { defineVerticalRuntimeRegistration } from '../../src/modules/runtime-registration.ts';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '../../src/testing/module-contract.ts';
import { Effect, Schema, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { defineAction } from '../../src/actions/definition.ts';
import { defineGlobalPolicy, denyPolicy } from '../../src/actions/policy.ts';
import { ACTION_RUNTIME_STAGES } from '../../src/actions/runtime.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { bindActionTestServices, makeActionTestHarness } from '../../src/testing/actions.ts';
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
  'pins a legal-entity-scoped resolution to the selected Legal Entity, like the repository',
  Effect.fn(function* pinnedResolution() {
    const harness = yield* makeActionTestHarness({
      actionPermission: 'allowed',
      ownerRegistration: fixtureOwner(lifecycleAction),
      tenantPermission: 'allowed',
    });
    const selected = { ...principal, legalEntityId: '40000000-0000-4000-8000-000000000001' };
    const other = { ...principal, legalEntityId: '40000000-0000-4000-8000-000000000002' };
    yield* harness.runtime.runAction({ ...request, principal: selected });
    const invocationId = harness.snapshot().invocations[0]?.actionInvocationId;
    const resolve = (who: typeof principal, scope: { readonly legalEntityScope?: 'required' } = {}) =>
      harness.runtime.resolveActionCommit({ ...scope, invocationId, principal: who }).pipe(Effect.flip);
    const pinned = { legalEntityScope: 'required' } as const;

    expect(Predicate.isTagged(yield* resolve(selected, pinned), 'ActionAlreadyCommitted')).toBe(true);
    expect(Predicate.isTagged(yield* resolve(other, pinned), 'ActionInvocationNotFound')).toBe(true);
    expect(Predicate.isTagged(yield* resolve(principal, pinned), 'ActionInvocationNotFound')).toBe(true);
    // Without the pin the resolver keeps its earlier Principal and Tenant binding.
    expect(Predicate.isTagged(yield* resolve(other), 'ActionAlreadyCommitted')).toBe(true);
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
  'substitutes typed owner services without replacing the private handler',
  Effect.fn(function* testProgram3() {
    interface CounterServices {
      readonly increment: (amount: number) => Effect.Effect<number>;
    }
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
    expect(calls).toBe(1);
    expect(harness.snapshot().committed.length).toBe(1);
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
