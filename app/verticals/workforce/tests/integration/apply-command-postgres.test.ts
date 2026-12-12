import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import {
  OperationContextUnavailable,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { ActionServicePreparationContext, ActionTargetSetAdmission, OperationalScope } from '@app/core-runtime';
import { ModuleKeySchema, RecordKeySchema } from '@app/core-runtime/access/ids';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import {
  WorkforceCommandPayloadSchema,
  WorkforceReferenceUnavailable,
  WorkforceRevisionConflict,
} from '../../shared/actions/apply-command.ts';
import { prepareApplyCommandServices } from '../../src/actions/apply-command.action.ts';
import { workforceRelations } from '../../src/database/schema.ts';
import { loadCompanyWorkforceState } from '../../src/services/company-workforce-state.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';

const nativeWorkforceCommands = Effect.scoped(
  Effect.gen(function* nativeWorkforceCommands() {
    const crypto = yield* SecureRandom.SecureRandom;
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const reactivity = yield* Reactivity.make;
    const client = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
    const database = yield* makeWithDefaults({ relations: workforceRelations }).pipe(
      Effect.provideService(PgClient.PgClient, client),
    );
    const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: yield* crypto.uuidV4(),
      authContextRef: 'session:workforce-command-test',
      authMethod: 'session',
      legalEntityId: yield* crypto.uuidV4(),
      principalId: yield* crypto.uuidV4(),
      tenantId: yield* crypto.uuidV4(),
    });
    const scope: OperationalScope = { ...principal, correlationId: 'workforce-command-test' };
    const resourceId = yield* crypto.uuidV4();
    const context: ActionServicePreparationContext = {
      actionInvocationId: yield* crypto.uuidV4(),
      compositionRevision: 'workforce-command-composition',
      scope,
      transaction: () => Effect.die('Command permission checks need no SQL snapshot'),
    };
    const create = yield* Schema.decodeEffect(WorkforceCommandPayloadSchema)({
      command: {
        _tag: 'CreateEmployee',
        active: true,
        department: 'Provoz',
        email: 'regression@example.test',
        fullName: 'Regresní test',
        id: resourceId,
        role: 'SALES_REP',
      },
      expectedRevision: 0,
    });
    const update = yield* Schema.decodeEffect(WorkforceCommandPayloadSchema)({
      command: { _tag: 'UpdateEmployee', id: resourceId, patch: { department: 'Správa' } },
      expectedRevision: 1,
    });
    const createFactory = yield* prepareApplyCommandServices(create, context);
    const withoutAdmission = yield* prepareApplyCommandServices(update, context).pipe(Effect.flip);
    expect(Schema.is(OperationContextUnavailable)(withoutAdmission)).toBe(true);
    expect(withoutAdmission.reason).toBe('Workforce requires its complete invocation-local employee target set');
    // This owner-SQL test starts after Core admitted the exact employee update.
    const decision: ActionTargetSetAdmission['decision'] = {
      evidence: [],
      outcome: 'ALLOWED',
      reasons: [{ code: 'allow.granted' }],
      selectors: [],
    };
    const targetSetAdmission: ActionTargetSetAdmission = {
      actionInvocationId: context.actionInvocationId,
      actionKey: 'demo.workforce.update-employee',
      decision,
      fieldDecisions: [],
      mode: 'run',
      requestHash: 'workforce-command-test-request',
      targetDecisions: [decision],
      targetSet: {
        hash: 'workforce-command-test-target-set',
        targets: [{ moduleKey: ModuleKeySchema.make('demo.workforce'), recordKey: RecordKeySchema.make(resourceId) }],
      },
    };
    const updateFactory = yield* prepareApplyCommandServices(update, { ...context, targetSetAdmission });
    const changedUpdate = yield* Schema.decodeEffect(WorkforceCommandPayloadSchema)({
      command: { _tag: 'UpdateEmployee', id: resourceId, patch: { department: 'Unadmitted change' } },
      expectedRevision: 1,
    });

    const result = yield* database
      .transaction(
        Effect.fn('WorkforceCommandsTest.transaction')(function* nativeTransaction(tx) {
          const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
          const creator = yield* createFactory(scoped, scope, context.compositionRevision);
          const created = yield* creator.apply(create.command, 0);
          expect(created.revision).toBe(1);
          const updater = yield* updateFactory(scoped, scope, context.compositionRevision);
          expect(
            Schema.is(WorkforceReferenceUnavailable)(yield* updater.apply(changedUpdate.command, 1).pipe(Effect.flip)),
          ).toBe(true);
          const updated = yield* updater.apply(update.command, 1);
          expect(updated).toMatchObject({ employees: [{ department: 'Správa' }], revision: 2 });
          expect(
            Schema.is(WorkforceReferenceUnavailable)(yield* updater.apply(update.command, 2).pipe(Effect.flip)),
          ).toBe(true);
          const stale = yield* updater.apply(update.command, 1).pipe(Effect.flip);
          expect(Schema.is(WorkforceRevisionConflict)(stale)).toBe(true);
          const changed = yield* updater.apply(create.command, 1).pipe(Effect.flip);
          expect(Schema.is(WorkforceReferenceUnavailable)(changed)).toBe(true);
          const unprepared = yield* persistenceService(scoped, { scope });
          expect(
            Schema.is(WorkforceReferenceUnavailable)(yield* unprepared.apply(create.command, 0).pipe(Effect.flip)),
          ).toBe(true);
          for (const other of [
            { ...scope, principalId: scope.tenantId },
            { ...scope, tenantId: scope.principalId },
            { ...scope, legalEntityId: scope.principalId },
            { ...scope, correlationId: 'another-invocation' },
          ]) {
            expect(
              Schema.is(OperationContextUnavailable)(
                yield* updateFactory(scoped, other, context.compositionRevision).pipe(Effect.flip),
              ),
            ).toBe(true);
          }
          expect(
            Schema.is(OperationContextUnavailable)(
              yield* updateFactory(scoped, scope, 'another-composition').pipe(Effect.flip),
            ),
          ).toBe(true);

          return yield* Effect.fail('fixture-rollback' as const);
        }),
      )
      .pipe(Effect.flip);
    expect(result).toBe('fixture-rollback');
    // Verify native SQL rollback, not just the failed Effect: neither create nor update survives.
    const afterRollback = yield* database.transaction(
      Effect.fn('WorkforceCommandsTest.stateAfterRollback')(function* stateAfterRollback(tx) {
        const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
        return yield* loadCompanyWorkforceState(scoped);
      }),
    );
    expect(Option.isNone(afterRollback)).toBe(true);
  }),
).pipe(Effect.provide(UnrecordedStaffWritersLive));

it.layer(NodeCrypto.layer, { excludeTestServices: true })('native workforce commands', (suite) => {
  suite.effect(
    'keeps prepared commands bound to identity, payload and revision after Core admission',
    () => nativeWorkforceCommands,
  );
});
