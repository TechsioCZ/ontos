import { Cause, Effect, Exit, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { enrollmentUnavailable } from '../../src/access/workloads/system-workload-enrollment.ts';
import type { systemWorkloadEnrollmentRepositoryFromTransaction } from '../../src/access/workloads/system-workload-enrollment.ts';
import { ActionCollectorError, ActionPermissionCheckError, ActionPermissionDenied } from '../../src/actions/errors.ts';
import { IdentityPersistenceUnavailableError } from '../../src/auth/identity-persistence-unavailable-error.ts';
import { changeSystemWorkloadEnrollmentAction } from '../../src/modules/actions/change-system-workload-enrollment.action.ts';
import { InstalledModuleCatalogService } from '../../src/modules/catalog.ts';
import type { InstalledModuleCatalogServiceContract } from '../../src/modules/catalog.ts';
import { TenantModuleStateValidationUnavailableError } from '../../src/modules/tenant-module-state-errors.ts';
import { bindActionTestServices, makeActionTestHarness } from '../../src/testing/actions.ts';
import type { ActionTestHarnessOptions } from '../../src/testing/actions.ts';
import {
  enrollmentCatalog,
  enrollmentJob,
  enrollmentWorkerModule,
} from '../support/system-workload-enrollment-contracts.ts';

const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
const holder = { bindingId: uid(1), bindingIncarnation: uid(2), principalId: uid(3) };
const held = [{ incarnation: holder.bindingIncarnation, workloadKey: enrollmentJob }];
const payload = {
  _tag: 'END',
  moduleKey: enrollmentWorkerModule,
  reason: 'Stop this Tenant worker',
  workloadKey: enrollmentJob,
} as const;
const principal = {
  authBindingId: uid(4),
  authContextRef: 'better-auth-session:enrollment-end-test',
  authMethod: 'session',
  principalId: uid(5),
  tenantId: uid(6),
} as const;
const catalogUnavailable: InstalledModuleCatalogServiceContract = {
  loadForRevision: () =>
    Effect.fail(
      new TenantModuleStateValidationUnavailableError({
        code: 'tenant_module_state_validation_unavailable',
        reason: 'The catalog is unavailable',
      }),
    ),
};
type Repository = ReturnType<typeof systemWorkloadEnrollmentRepositoryFromTransaction>;
const FailingStepSchema = Schema.Literals([
  'lockActiveTenant',
  'requireActiveModule',
  'readHolders',
  'revokePrincipalBindings',
  'archivePrincipal',
]);
type FailingStep = typeof FailingStepSchema.Type;
const unused = () => Effect.die('END must not use ENROLL services');
const { 2: EndedSchema } = changeSystemWorkloadEnrollmentAction.descriptor.resultSchema.members;

/** Typed owner services, with the real handler, collector and Action transaction lifecycle left in place. */
const fixture = Effect.fn('SystemWorkloadEnrollmentEndTest.fixture')(function* fixture(
  options: {
    readonly bindings?: typeof held;
    readonly fail?: FailingStep;
    readonly runtime?: ActionTestHarnessOptions;
  } = {},
) {
  const calls: string[] = [];
  const step = <A>(name: FailingStep, result: Effect.Effect<A>) =>
    Effect.suspend(() => {
      calls.push(name);
      return options.fail === name ? Effect.fail(enrollmentUnavailable()) : result;
    });
  const repository: Repository = {
    archivePrincipal: () => step('archivePrincipal', Effect.void),
    bindWorkloadKey: unused,
    insertPrincipal: unused,
    lockActiveTenant: () => step('lockActiveTenant', Effect.void),
    readHolders: () => step('readHolders', Effect.succeed([holder])),
    reclaimWorkloadKey: unused,
    requireActiveModule: () => step('requireActiveModule', Effect.void),
    revokePrincipalBindings: () => step('revokePrincipalBindings', Effect.succeed(options.bindings ?? held)),
  };
  const harness = yield* makeActionTestHarness({
    access: 'allowed',
    ...options.runtime,
    services: [bindActionTestServices(changeSystemWorkloadEnrollmentAction, { repository })],
  });
  const run = (catalog: InstalledModuleCatalogServiceContract = catalogUnavailable, change: 'END' | 'ENROLL' = 'END') =>
    harness.runtime
      .runAction({
        payload: { ...payload, _tag: change },
        principal,
        registration: changeSystemWorkloadEnrollmentAction,
        transport: { correlationId: 'enrollment-end-test', idempotencyKey: 'enrollment-change' },
      })
      .pipe(Effect.provideService(InstalledModuleCatalogService, catalog));
  return { calls, harness, run };
});

it.layer(SecureRandom.layerWebCrypto)('system workload enrollment END', (suite) => {
  suite.effect('END commits revocation, archive and audit when optional non-Core catalog metadata is unavailable', () =>
    Effect.gen(function* endWithoutCatalog() {
      const { calls, harness, run } = yield* fixture();
      const ended = yield* run();
      expect(Schema.is(EndedSchema)(ended)).toBe(true);
      expect(ended).toMatchObject({ principalId: holder.principalId });
      expect(Object.hasOwn(ended, 'stoppedCalls')).toBe(false);
      expect(calls).toEqual([
        'lockActiveTenant',
        'requireActiveModule',
        'readHolders',
        'revokePrincipalBindings',
        'archivePrincipal',
      ]);
      const snapshot = harness.snapshot();
      expect(snapshot.invocations[0]?.status).toBe('succeeded');
      expect(snapshot.committed).toHaveLength(1);
      expect(snapshot.committed[0]?.evidence.auditEvidence).toMatchObject({
        bindingIncarnation: holder.bindingIncarnation,
        change: 'ENDED',
        reason: payload.reason,
        systemPrincipalId: holder.principalId,
        workloads: [enrollmentJob],
      });
      expect(snapshot.committed[0]?.evidence.dataAccessEvents).toHaveLength(1);
    }),
  );

  suite.effect('END still reports the stopped calls when the catalog is readable', () =>
    Effect.gen(function* endWithCatalog() {
      const { run } = yield* fixture();
      const ended = yield* run({ loadForRevision: () => Effect.succeed(enrollmentCatalog()) });
      expect(ended).toMatchObject({ principalId: holder.principalId });
      expect(Schema.is(EndedSchema)(ended)).toBe(true);
      if (Schema.is(EndedSchema)(ended)) {
        expect(ended.stoppedCalls?.length).toBeGreaterThan(0);
      }
    }),
  );

  suite.effect('ENROLL still fails closed when its required catalog cannot be read', () =>
    Effect.gen(function* enrollNeedsCatalog() {
      const { calls, harness, run } = yield* fixture();
      const failure = yield* Effect.flip(run(catalogUnavailable, 'ENROLL'));
      expect(Schema.is(IdentityPersistenceUnavailableError)(failure)).toBe(true);
      // ENROLL reads its contract before it takes the Tenant lock.
      expect(calls).toEqual([]);
      expect(harness.snapshot().committed).toEqual([]);
    }),
  );

  for (const fail of FailingStepSchema.literals) {
    suite.effect(`END still fails the transaction on required ${fail} failure`, () =>
      Effect.gen(function* requiredPersistence() {
        const { calls, harness, run } = yield* fixture({ fail });
        const failure = yield* Effect.flip(run());
        expect(Schema.is(IdentityPersistenceUnavailableError)(failure)).toBe(true);
        expect(calls.at(-1)).toBe(fail);
        expect(harness.snapshot().committed).toEqual([]);
        expect(harness.snapshot().invocations[0]?.status).not.toBe('succeeded');
      }),
    );
  }

  suite.effect('END does not swallow required audit collection failure even with an unavailable catalog', () =>
    Effect.gen(function* auditStillRequired() {
      // A large real revoked workload set exceeds the collector's 4 KiB audit limit.
      const bindings = Array.from({ length: 100 }, (_, index) => ({
        incarnation: uid(index + 100),
        workloadKey: `enrollment.worker.a-long-owner-workload-name-${String(index)}`,
      }));
      const { calls, harness, run } = yield* fixture({ bindings });
      const failure = yield* Effect.flip(run());
      expect(Schema.is(ActionCollectorError)(failure)).toBe(true);
      expect(calls).toContain('archivePrincipal');
      expect(harness.snapshot().committed).toEqual([]);
      expect(harness.snapshot().invocations[0]?.status).not.toBe('succeeded');
    }),
  );

  suite.effect('END does not swallow catalog defects as optional unavailability', () =>
    Effect.gen(function* catalogDefectsStillFail() {
      const { harness, run } = yield* fixture();
      const exit = yield* Effect.exit(run({ loadForRevision: () => Effect.die('broken catalog implementation') }));
      expect(Exit.isFailure(exit)).toBe(true);
      // The runtime sanitizes handler defects, rather than committing a successful END.
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons.some((reason) => Cause.isFailReason(reason) || Cause.isDieReason(reason))).toBe(true);
      }
      expect(harness.snapshot().committed).toEqual([]);
    }),
  );

  suite.effect('END still requires its normal permission and transaction fence before revoking anything', () =>
    Effect.gen(function* gatesStillRequired() {
      for (const runtime of [
        { access: 'denied' as const },
        {
          lockAccessExecutionFence: () =>
            Effect.fail(
              new ActionPermissionCheckError({
                code: 'action_permission_check_failed',
                reason: 'The access fence is unavailable',
              }),
            ),
        },
      ]) {
        const { calls, harness, run } = yield* fixture({ runtime });
        const failure = yield* Effect.flip(run());
        expect(
          runtime.access === 'denied'
            ? Schema.is(ActionPermissionDenied)(failure)
            : Schema.is(ActionPermissionCheckError)(failure),
        ).toBe(true);
        expect(calls).toEqual([]);
        expect(harness.snapshot().committed).toEqual([]);
      }
    }),
  );
});
