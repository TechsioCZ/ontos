import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Array as EffectArray, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ReadEnrollmentAttemptInputSchema,
  RecordEnrollmentOutcomeInputSchema,
  StartEnrollmentAttemptInputSchema,
} from '../../shared/enrollment-contracts.ts';
import { commerceEnrollmentAttemptPersistenceForTransaction } from '../../src/enrollment/attempts/attempt-persistence.ts';
import type { EnrollmentAttemptScopedRoutineInvoker } from '../../src/enrollment/attempts/attempt-persistence.ts';
import { stableRevision } from '../../src/stable-revision.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const attemptId = '20000000-0000-4000-8000-000000000001';
const originatorId = '30000000-0000-4000-8000-000000000001';
const ownerInvocationId = '30000000-0000-4000-8000-000000000002';
const principalId = '40000000-0000-4000-8000-000000000001';
const operationId = '50000000-0000-4000-8000-000000000001';
const leaseToken = '60000000-0000-4000-8000-000000000001';
const at = '2026-09-17T10:00:00.000Z';
const compositionRevision = 'c'.repeat(64);
const intentDigest = 'a'.repeat(64);
const start = Schema.decodeUnknownSync(StartEnrollmentAttemptInputSchema)({
  actionInvocationId: originatorId,
  actorPrincipalId: principalId,
  compositionRevision,
  intentDigest,
  intentKey: 'originator-projection',
  journey: 'RETAIL_SELF_ENROLLMENT',
  tenantId,
});
const record = Schema.decodeUnknownSync(RecordEnrollmentOutcomeInputSchema)({
  actorPrincipalId: principalId,
  expectedRevision: 1,
  leaseToken,
  ownerInvocationId,
  ownerModuleKey: 'party.registry',
  portalEnrollmentAttemptId: attemptId,
  status: 'SUCCEEDED',
  tenantId,
  transitionKey: 'party.identity.create',
  workerId: 'originator-worker',
});

const fixture = (originator: string | null, operationIds?: readonly string[]) => {
  let revision = 1;
  const originatorReads: (readonly unknown[])[] = [];
  const registrationWrites: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
  const registration = scopedRoutineInvokerFromTransaction(
    (statement) =>
      Effect.sync(() => {
        registrationWrites.push(new PgDialect().sqlToQuery(statement));
        return [{ written: true }];
      }),
    { tenantId },
  );
  let created = false;
  let seller: string | null = null;
  const invoke: EnrollmentAttemptScopedRoutineInvoker['invoke'] = (routine, values) => {
    if (routine.name === 'write_retail_enrollment_registration') {
      return registration.invoke(routine, values);
    }
    return Effect.gen(function* invokeProgram() {
      if (routine.name === 'read_portal_enrollment_originator') {
        originatorReads.push(values);
        return yield* Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([
          { originator_action_invocation_id: originator },
        ]).pipe(Effect.orDie);
      }
      const existing = created && routine.name === 'create_portal_enrollment_attempt';
      if (!created && routine.name === 'create_portal_enrollment_attempt') {
        const selected = values.at(6);
        seller =
          selected === undefined || selected === null
            ? null
            : yield* Schema.decodeUnknownEffect(Schema.String)(selected).pipe(Effect.orDie);
        created = true;
      }
      const recorded = routine.name === 'record_portal_enrollment_outcome';
      if (recorded) {
        revision += 1;
      }
      const createdOutcome = existing ? 'EXISTING' : 'CREATED';
      const row = {
        attempt_outcome: recorded ? 'RECORDED' : createdOutcome,
        authentication_namespace_id: null,
        completed_at: null,
        composition_revision: compositionRevision,
        created_at: at,
        created_by_principal_id: principalId,
        failure_code: null,
        failure_reason: null,
        intent_digest: intentDigest,
        intent_key: start.intentKey,
        invitation_id: null,
        journey: start.journey,
        last_failure_code: null,
        last_failure_reason: null,
        last_owner_invocation_id: null,
        lease_expires_at: null,
        lease_owner: null,
        lease_token: null,
        operation_actor_principal_id: principalId,
        operation_id: operationId,
        operation_lease_expires_at: null,
        operation_lease_owner: null,
        operation_lease_token: null,
        operation_revision: 1,
        operation_status: 'SUCCEEDED',
        outcome_code: null,
        owner_invocation_id: ownerInvocationId,
        owner_module_key: record.ownerModuleKey,
        portal_enrollment_attempt_id: attemptId,
        provider_subject_id: null,
        reconciliation_ref: null,
        request_digest: 'b'.repeat(64),
        required: true,
        result_digest: null,
        result_reference: null,
        revision,
        state: 'IN_PROGRESS',
        subject_type: null,
        target_legal_entity_id: seller,
        target_resource_id: null,
        tenant_id: tenantId,
        terminated_at: null,
        transition_key: record.transitionKey,
        updated_at: at,
      };
      const rows =
        operationIds === undefined
          ? [row]
          : operationIds.map((id) => ({
              ...row,
              completed_at: at,
              operation_id: id,
              operation_status: id === operationId ? 'FAILED' : 'SUCCEEDED',
              owner_invocation_id: id,
              transition_key: `operation-${id}`,
            }));
      return yield* Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rows).pipe(Effect.orDie);
    });
  };
  return {
    originatorReads,
    persistence: commerceEnrollmentAttemptPersistenceForTransaction({ invoke }, { tenantId }),
    registrationWrites,
  };
};

it.effect('binds registration to the creating seller, actor and invocation, never a converging caller', () =>
  Effect.gen(function* registrationOriginator() {
    const { persistence, registrationWrites } = fixture(originatorId);
    const input = yield* Schema.decodeUnknownEffect(StartEnrollmentAttemptInputSchema)({
      ...start,
      retailRegistration: { displayName: 'Retail Customer', email: 'retail@example.test' },
      targetLegalEntityId: '70000000-0000-4000-8000-000000000001',
    });
    expect((yield* persistence.create(input)).outcome).toBe('CREATED');
    const converged = yield* persistence.create(
      yield* Schema.decodeUnknownEffect(StartEnrollmentAttemptInputSchema)({
        ...input,
        actionInvocationId: ownerInvocationId,
        actorPrincipalId: '40000000-0000-4000-8000-000000000002',
      }),
    );
    expect(converged.outcome).toBe('EXISTING');
    expect(converged.attempt.createdByPrincipalId).toBe(principalId);
    expect(registrationWrites).toMatchObject([
      {
        params: [
          tenantId,
          attemptId,
          input.targetLegalEntityId,
          principalId,
          originatorId,
          JSON.stringify(input.retailRegistration),
        ],
        sql: 'select * from "commerce_customer_context"."write_retail_enrollment_registration"($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::text)',
      },
    ]);
  }),
);

it.effect('refuses a registration without a seller before calling its writer', () =>
  Effect.gen(function* missingSeller() {
    const { persistence, registrationWrites } = fixture(originatorId);
    const input = yield* Schema.decodeUnknownEffect(StartEnrollmentAttemptInputSchema)({
      ...start,
      retailRegistration: { displayName: 'Retail Customer', email: 'retail@example.test' },
    });
    expect((yield* Effect.flip(persistence.create(input))).code).toBe('attempt_invalid');
    expect(registrationWrites).toEqual([]);
  }),
);

it.effect('returns the persisted originator on creation and outcome recording exactly as a reread does', () =>
  Effect.gen(function* immutableOriginatorProjection() {
    const { originatorReads, persistence } = fixture(originatorId);
    const created = yield* persistence.create(start);
    expect(created.attempt.originatorActionInvocationId).toBe(originatorId);
    const read = { portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId, tenantId: start.tenantId };
    expect(yield* persistence.read(read)).toEqual(created.attempt);
    const recorded = yield* persistence.record(record, 'IN_PROGRESS');
    expect(recorded.attempt.originatorActionInvocationId).toBe(originatorId);
    expect(recorded.attempt.originatorActionInvocationId).not.toBe(ownerInvocationId);
    expect(yield* persistence.read(read)).toEqual(recorded.attempt);
    expect(originatorReads).toEqual([[attemptId], [attemptId], [attemptId], [attemptId]]);
  }),
);

it.effect('never substitutes an owner invocation when the persisted originator is absent', () =>
  Effect.gen(function* absentOriginatorProjection() {
    const { persistence } = fixture(null);
    const created = yield* persistence.create(start);
    expect(created.attempt).not.toHaveProperty('originatorActionInvocationId');
    const recorded = yield* persistence.record(record, 'IN_PROGRESS');
    expect(recorded.attempt).not.toHaveProperty('originatorActionInvocationId');
    expect(
      yield* persistence.read({
        portalEnrollmentAttemptId: created.attempt.portalEnrollmentAttemptId,
        tenantId: start.tenantId,
      }),
    ).toEqual(recorded.attempt);
  }),
);

it.effect('returns the same complete operation journal when equal-timestamp rows arrive in opposite orders', () =>
  Effect.gen(function* stableOperationJournal() {
    const secondOperationId = '50000000-0000-4000-8000-000000000002';
    const ascending = fixture(originatorId, [operationId, secondOperationId]).persistence;
    const descending = fixture(originatorId, [secondOperationId, operationId]).persistence;
    const input = yield* Schema.decodeUnknownEffect(ReadEnrollmentAttemptInputSchema)({
      portalEnrollmentAttemptId: attemptId,
      tenantId,
    });
    const first = yield* ascending.readOperations(input);
    const second = yield* descending.readOperations(input);
    expect(first.map((operation) => operation.portalEnrollmentOwnerOperationId)).toEqual([
      operationId,
      secondOperationId,
    ]);
    expect(second).toEqual(first);
    expect(stableRevision({ operations: second })).toBe(stableRevision({ operations: first }));
    expect(stableRevision({ operations: EffectArray.reverse(first) })).not.toBe(stableRevision({ operations: first }));
    expect(first.map((operation) => DateTime.formatIso(operation.createdAt))).toEqual([at, at]);
    expect(first.map((operation) => operation.status)).toEqual(['FAILED', 'SUCCEEDED']);
  }),
);
