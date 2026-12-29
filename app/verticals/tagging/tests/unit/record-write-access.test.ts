import type { ActionRegistration } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import type { TaggingErrorSchema } from '../../shared/actions/apply-command.ts';
import { TaggingCommandPayloadSchema, ApplyCommandResultSchema } from '../../shared/actions/apply-command.ts';
import { applyCommandAction } from '../../src/actions/apply-command.action.ts';
import { taggingRegistration } from '../../vertical.registration.ts';
import { updateTagAction } from '../../src/actions/update-tag.action.ts';
import { deleteTagAction } from '../../src/actions/delete-tag.action.ts';
import { assignTagAction } from '../../src/actions/assign-tag.action.ts';
import { unassignTagAction } from '../../src/actions/unassign-tag.action.ts';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { unrecordedStaffContext } from '@app/core-runtime/testing/staff-writers';

/** One scoped owner run; its tag saves write staff entries nowhere (this suite proves access, not search). */
const scopedOwnerRun = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.scoped(effect).pipe(Effect.provideContext(unrecordedStaffContext));

const tenantId = '10000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-000000000001';
const allowedId = '50000000-0000-4000-8000-000000000001';
const otherId = '50000000-0000-4000-8000-000000000002';
const principal = {
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:record-write',
  authMethod: 'session' as const,
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  principalId,
  tenantId,
};
const result = Schema.decodeSync(ApplyCommandResultSchema)({ affectedAssignments: 0, revision: 2, tagId: allowedId });
const recordWriteTests = <Payload extends Schema.ConstraintDecoder<unknown>, Owner extends string>(
  registration: ActionRegistration<
    Payload,
    typeof ApplyCommandResultSchema,
    typeof TaggingErrorSchema,
    typeof updateTagAction.descriptor.domainEvents,
    Owner,
    NonNullable<typeof updateTagAction._services>,
    CoreSearchStaffWriters
  >,
  command: (typeof TaggingCommandPayloadSchema.Encoded)['command'],
) => {
  it.effect(`${registration.descriptor.actionKey} authorizes exactly its command record in the trusted scope`, () =>
    scopedOwnerRun(
      Effect.gen(function* test() {
        const payload = yield* Schema.decodeEffect(TaggingCommandPayloadSchema)({ command, expectedRevision: 1 });
        const granted = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
        const denied = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'DENIED' } });
        const accessDecision: typeof granted.bound = {
          ...granted.bound,
          decide: (input, transaction) => {
            expect(input.carrier.accessDeclaration).toEqual(registration.descriptor.accessDeclaration);
            expect(input.target?.moduleKey).toBe(registration.descriptor.owningModuleKey);
            expect(input.scope.tenantId).toBe(tenantId);
            expect(input.scope.legalEntityId).toBe(principal.legalEntityId);
            return (input.target?.recordKey === allowedId ? granted : denied).bound.decide(input, transaction);
          },
        };
        let writes = 0;
        const harness = yield* makeActionTestHarness({
          accessDecision,
          ownerRegistration: taggingRegistration,
          services: [
            bindActionTestServices(registration, {
              apply: () =>
                Effect.sync(() => {
                  writes += 1;
                  return result;
                }),
              loadRecords: () => Effect.die('A write must not call the records read'),
            }),
          ],
        });
        const request = {
          payload: yield* Schema.encodeEffect(TaggingCommandPayloadSchema)(payload),
          principal,
          registration,
          transport: { correlationId: 'record-write', idempotencyKey: registration.descriptor.actionKey },
        };
        const success = yield* harness.runtime.runAction(request);
        expect(success.revision).toBe(2);
        expect(writes).toBe(1);
        expect(harness.snapshot().committed).toHaveLength(1);
        const encoded = yield* Schema.encodeEffect(TaggingCommandPayloadSchema)(payload);
        const other = {
          ...encoded,
          command:
            Predicate.isTagged(command, 'AssignTag') || Predicate.isTagged(command, 'UnassignTag')
              ? { ...command, tagId: otherId }
              : { ...command, id: otherId },
        };
        const failure = yield* harness.runtime
          .runAction({
            ...request,
            payload: other,
            transport: { correlationId: 'record-denied', idempotencyKey: `${registration.descriptor.actionKey}-other` },
          })
          .pipe(Effect.flip);
        expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
        expect(writes).toBe(1);
        expect(harness.snapshot().committed).toHaveLength(1);
      }),
    ),
  );
  it.effect(`${registration.descriptor.actionKey} never treats approval-only authority as a write`, () =>
    scopedOwnerRun(
      Effect.gen(function* test() {
        const harness = yield* makeActionTestHarness({
          access: 'needs_approval',
          ownerRegistration: taggingRegistration,
        });
        const failure = yield* harness.runtime
          .runAction({
            payload: { command, expectedRevision: 1 },
            principal,
            registration,
            transport: { correlationId: 'approval-only', idempotencyKey: registration.descriptor.actionKey },
          })
          .pipe(Effect.flip);
        expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
        expect('code' in failure && failure.code).toBe('action_approval_required');
        expect(harness.snapshot().transactionCount).toBe(0);
        expect(harness.snapshot().committed).toEqual([]);
      }),
    ),
  );
  it.effect(`the former scope-wide dispatcher cannot bypass ${registration.descriptor.actionKey}`, () =>
    scopedOwnerRun(
      Effect.gen(function* test() {
        const harness = yield* makeActionTestHarness({ access: 'allowed', ownerRegistration: taggingRegistration });
        const failure = yield* harness.runtime
          .runAction({
            payload: { command, expectedRevision: 1 },
            principal,
            registration: applyCommandAction,
            transport: { correlationId: 'no-dispatch-bypass', idempotencyKey: registration.descriptor.actionKey },
          })
          .pipe(Effect.flip);
        expect(Predicate.isTagged(failure, 'ActionPayloadValidationError')).toBe(true);
        expect(harness.snapshot().transactionCount).toBe(0);
        expect(harness.snapshot().committed).toEqual([]);
      }),
    ),
  );
};

recordWriteTests(updateTagAction, { _tag: 'UpdateTag', id: allowedId, patch: { name: 'Updated' } });
recordWriteTests(deleteTagAction, { _tag: 'DeleteTag', id: allowedId });
recordWriteTests(assignTagAction, {
  _tag: 'AssignTag',
  subjects: [{ id: 'employee', kind: 'employee' }],
  tagId: allowedId,
});
recordWriteTests(unassignTagAction, {
  _tag: 'UnassignTag',
  subjects: [{ id: 'employee', kind: 'employee' }],
  tagId: allowedId,
});
