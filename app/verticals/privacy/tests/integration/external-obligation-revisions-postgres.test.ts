import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';

import {
  ExternalObligationInvariantError,
  ExternalObligationSchema,
} from '../../shared/domain/external-obligations.ts';
import type { ExternalObligation } from '../../shared/domain/external-obligations.ts';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { mapRecordExternalObligationActionProblem } from '../../api/record-external-obligation-action-problems.ts';
import {
  handleRecordExternalObligation,
  recordExternalObligationAction,
} from '../../src/actions/record-external-obligation.action.ts';
import { externalObligations, privacyMeasureDispatches } from '../../src/database/schema.ts';
import { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import {
  freshPrivacyLedgerScope,
  inPrivacyLedger,
  privacyLedgerDatabaseLive,
} from '../support/privacy-ledger-scope.ts';
import type { PrivacyLedgerScope } from '../support/privacy-ledger-scope.ts';

/**
 * #1677 — External Obligations against their REAL table in PostgreSQL as the runtime role with row-level security,
 * through the repository the protected `record-external-obligation` Action runs. Every value is FICTIONAL. The access
 * gate is a different seam.
 */
const layer = Layer.mergeAll(NodeCrypto.layer, privacyLedgerDatabaseLive);

/** One write as the protected Action makes it, in its own transaction under the exact scope. */
const recordIn = (scope: PrivacyLedgerScope, invocationId: string, value: ExternalObligation) =>
  inPrivacyLedger(scope, (transaction) =>
    privacyOperationRepositoryForScope(transaction, scope).pipe(
      Effect.flatMap((repository) =>
        repository.recordExternalObligation(scope.tenantId, scope.legalEntityId ?? '', invocationId, value),
      ),
    ),
  );

/**
 * The same write through the Action's own handler and the real repository, answered as its HTTP surface publishes a
 * refusal. Core's runtime (admission, idempotency) is not part of this seam.
 */
const publishedRefusalIn = (scope: PrivacyLedgerScope, invocationId: string, obligation: ExternalObligation) => {
  const collector = createActionCollector(
    recordExternalObligationAction.descriptor.domainEvents,
    'privacy.core',
    recordExternalObligationAction.descriptor.accessEvidencePolicy,
    recordExternalObligationAction.descriptor.auditEvidenceSchema,
    'a'.repeat(64),
  );
  return inPrivacyLedger(scope, (transaction) =>
    privacyOperationRepositoryForScope(transaction, scope).pipe(
      Effect.flatMap((services) =>
        handleRecordExternalObligation(
          { obligation },
          {
            actionInvocationId: invocationId,
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision: 'a'.repeat(64),
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope,
            services,
          },
        ),
      ),
    ),
  ).pipe(
    Effect.flip,
    Effect.map((failure) =>
      mapRecordExternalObligationActionProblem(
        Schema.decodeUnknownSync(recordExternalObligationAction.descriptor.domainErrorSchema)(failure),
      ),
    ),
  );
};

const at = '2026-11-01T10:05:00.000Z';
const effect = (ref: string) =>
  ({
    issuerRef: 'fictional-processor',
    kind: 'EXECUTION_EFFECT',
    observedAt: at,
    ref,
    targetRef: 'fictional-processor',
  }) as const;
const ack = (ref: string) => ({ ...effect(ref), kind: 'ACKNOWLEDGEMENT' }) as const;

const world = Effect.fn('PrivacyTests.externalObligationWorld')(function* makeWorld() {
  const crypto = yield* SecureRandom.SecureRandom;
  const scope = yield* freshPrivacyLedgerScope();
  const obligationId = `fictional-obligation-${yield* crypto.uuidV4()}`;
  const obligation = (revision: number, change: Partial<typeof ExternalObligationSchema.Encoded> = {}) =>
    Schema.decodeUnknownSync(ExternalObligationSchema)({
      affectedScopeRefs: ['fictional-scope-a'],
      createdAt: '2026-11-01T10:00:00.000Z',
      evidence: [],
      executionStatus: 'PENDING',
      forwardingStatus: 'ACKNOWLEDGED',
      measureId: `fictional-measure:${obligationId}`,
      notificationStatus: 'ACKNOWLEDGED',
      obligationId,
      processingRelationshipRef: 'fictional-disclosure',
      provenanceRefs: ['fictional-activity'],
      reason: null,
      requiredResult: 'fictional downstream restriction',
      responsibleOwnerRef: null,
      revision,
      roleHolder: { holderKnown: true, holderRef: 'fictional-processor', role: 'PROCESSOR', unknownReason: null },
      sourceDecisionRef: 'fictional-decision',
      sourceDecisionRevision: 1,
      subjectRef: 'fictional-subject',
      tenantId: scope.tenantId,
      updatedAt: '2026-11-01T10:00:00.000Z',
      ...change,
    });
  const record = (value: ExternalObligation) =>
    crypto.uuidV4().pipe(Effect.flatMap((invocationId) => recordIn(scope, invocationId, value)));
  const publishedRefusal = (value: ExternalObligation) =>
    crypto.uuidV4().pipe(Effect.flatMap((invocationId) => publishedRefusalIn(scope, invocationId, value)));
  // the obligation names a recorded Privacy Measure of this scope (a foreign key); its content is not read here
  yield* inPrivacyLedger(scope, (transaction) =>
    transaction.insert(privacyMeasureDispatches).values({
      handoffRecord: {},
      idempotencyKey: `fictional-measure:${obligationId}`,
      legalEntityId: scope.legalEntityId ?? '',
      measureId: `fictional-measure:${obligationId}`,
      status: 'PENDING',
      tenantId: scope.tenantId,
    }),
  );
  const stored = inPrivacyLedger(scope, (transaction) =>
    transaction
      .select({ record: externalObligations.obligationRecord, status: externalObligations.status })
      .from(externalObligations),
  ).pipe(
    Effect.map((rows) =>
      rows.map(({ record: row, status }) => ({
        record: Schema.decodeUnknownSync(ExternalObligationSchema)(row),
        status,
      })),
    ),
  );
  return { obligation, publishedRefusal, record, stored };
});

describe('#1677 an External Obligation keeps its identity and needs evidence for an effect (native PostgreSQL)', () => {
  it.live('stores an acknowledged request as pending, and refuses to call it achieved without evidence', () =>
    Effect.gen(function* acknowledged() {
      const w = yield* world();
      yield* w.record(w.obligation(1));
      for (const executionStatus of ['ACHIEVED', 'PARTIAL'] as const) {
        const refused = yield* Effect.flip(w.record(w.obligation(2, { executionStatus })));
        expect(Schema.is(ExternalObligationInvariantError)(refused)).toBe(true);
      }
      const rows = yield* w.stored;
      expect(rows.map(({ record, status }) => [record.revision, record.executionStatus, status])).toEqual([
        [1, 'PENDING', 'PENDING'],
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.live('refuses a first record that claims an effect without evidence', () =>
    Effect.gen(function* claimed() {
      const w = yield* world();
      for (const evidence of [[], [ack('fictional-provider-ack')]]) {
        const refused = yield* Effect.flip(w.record(w.obligation(1, { evidence, executionStatus: 'ACHIEVED' })));
        expect(Schema.is(ExternalObligationInvariantError)(refused)).toBe(true);
      }
      expect(yield* w.stored).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.live('keeps partial and indeterminate results, and never lets a revision move to another measure or scope', () =>
    Effect.gen(function* revisions() {
      const w = yield* world();
      yield* w.record(w.obligation(1));
      yield* w.record(w.obligation(2, { evidence: [effect('fictional-partial-effect')], executionStatus: 'PARTIAL' }));
      for (const change of [
        { measureId: 'fictional-measure-2' },
        { affectedScopeRefs: ['fictional-scope-a', 'fictional-scope-b'] },
        { processingRelationshipRef: 'fictional-disclosure-2' },
        { sourceDecisionRevision: 2 },
        { requiredResult: 'fictional notification' },
        {
          roleHolder: {
            holderKnown: true,
            holderRef: 'fictional-subprocessor',
            role: 'PROCESSOR',
            unknownReason: null,
          },
        },
      ] as const) {
        const refused = yield* Effect.flip(
          w.record(w.obligation(3, { ...change, evidence: [effect('fictional-effect')], executionStatus: 'ACHIEVED' })),
        );
        expect(Schema.is(ExternalObligationInvariantError)(refused)).toBe(true);
      }
      // each read is a new transaction: what stays is what a restarted process finds
      const [row] = yield* w.stored;
      expect(Option.fromNullishOr(row).pipe(Option.map(({ record }) => record))).toEqual(
        Option.some(w.obligation(2, { evidence: [effect('fictional-partial-effect')], executionStatus: 'PARTIAL' })),
      );
      yield* w.record(
        w.obligation(3, { evidence: [effect('fictional-partial-effect')], executionStatus: 'INDETERMINATE' }),
      );
      expect((yield* w.stored).map(({ status }) => status)).toEqual(['INDETERMINATE']);
    }).pipe(Effect.provide(layer)),
  );

  it.live('closes only the evidenced scope, and the obligation only once every scope is (#1790)', () =>
    Effect.gen(function* partialScopes() {
      const w = yield* world();
      const affectedScopeRefs = ['fictional-scope-a', 'fictional-scope-b'];
      const onA = { ...effect('fictional-effect-a'), targetRef: 'fictional-scope-a' };
      const onB = { ...effect('fictional-effect-b'), targetRef: 'fictional-scope-b' };
      yield* w.record(w.obligation(1, { affectedScopeRefs }));
      yield* w.record(w.obligation(2, { affectedScopeRefs, evidence: [onA], executionStatus: 'PARTIAL' }));
      const closing = w.obligation(3, {
        affectedScopeRefs,
        evidence: [onA, { ...onA, ref: 'fictional-effect-a2' }],
        executionStatus: 'ACHIEVED',
      });
      expect(yield* w.publishedRefusal(closing)).toMatchObject({ code: 'privacy_action_rejected', status: 422 });
      expect((yield* w.stored).map(({ record, status }) => [record.revision, status])).toEqual([[2, 'PARTIAL']]);
      yield* w.record(w.obligation(3, { affectedScopeRefs, evidence: [onA, onB], executionStatus: 'ACHIEVED' }));
      expect((yield* w.stored).map(({ status }) => status)).toEqual(['ACHIEVED']);
    }).pipe(Effect.provide(layer)),
  );

  it.live('publishes a changed identity as a final refusal, and only a stale revision as retryable', () =>
    Effect.gen(function* published() {
      const w = yield* world();
      yield* w.record(w.obligation(1));
      // whatever revision it names: no repetition of the same write can ever succeed
      for (const revision of [2, 1, 7]) {
        const refused = yield* w.publishedRefusal(w.obligation(revision, { measureId: 'fictional-measure-2' }));
        expect(refused).toMatchObject({ code: 'privacy_action_rejected', status: 422 });
        expect(refused).not.toHaveProperty('retryable');
      }
      expect(yield* w.publishedRefusal(w.obligation(7))).toMatchObject({
        code: 'privacy_operation_conflict',
        retryable: true,
        status: 503,
      });
      expect((yield* w.stored).map(({ record }) => record.revision)).toEqual([1]);
    }).pipe(Effect.provide(layer)),
  );

  it.live('never turns a held acknowledgement or the approval record into effect evidence', () =>
    Effect.gen(function* acknowledgementReference() {
      const w = yield* world();
      yield* w.record(w.obligation(1, { evidence: [ack('fictional-ack')] }));
      for (const evidence of [
        [ack('fictional-ack')],
        [ack('fictional-ack'), effect('fictional-decision')],
        [ack('fictional-ack'), ack('fictional-new-ack')],
      ]) {
        const refused = yield* w.publishedRefusal(w.obligation(2, { evidence, executionStatus: 'ACHIEVED' }));
        expect(refused).toMatchObject({ code: 'privacy_action_rejected', status: 422 });
      }
      // dropping the acknowledgement first would let the next revision present it as new
      expect(yield* w.publishedRefusal(w.obligation(2))).toMatchObject({ status: 422 });
      expect((yield* w.stored).map(({ record, status }) => [record.revision, status])).toEqual([[1, 'PENDING']]);
      yield* w.record(
        w.obligation(2, { evidence: [ack('fictional-ack'), effect('fictional-effect')], executionStatus: 'ACHIEVED' }),
      );
      expect((yield* w.stored).map(({ status }) => status)).toEqual(['ACHIEVED']);
    }).pipe(Effect.provide(layer)),
  );
});
