import { DATABASE_POOLS, DatabaseConfig, DatabaseConfigLive } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { CoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { NodeCrypto } from '@effect/platform-node';
import { Cause, Effect, Exit, Fiber, Layer, Option, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import {
  assessExternalObligations,
  ExternalObligationInvariantError,
  ExternalObligationSchema,
  updateExternalObligationDelivery,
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
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * #1677 — External Obligations against their REAL table in PostgreSQL as the runtime role with row-level security,
 * through the repository the protected `record-external-obligation` Action runs. Every value is FICTIONAL. The access
 * gate is a different seam.
 */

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

/** One step that builds and closes its own connection pool, as a restarted process would. No process is killed here. */
const freshPool = DatabaseConfig.pipe(
  Effect.flatMap((config) => makeCoreDatabase(config, DATABASE_POOLS.ownerRequest)),
);
const afterRestart = Effect.provideServiceEffect(CoreDatabase, freshPool);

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

const storedIn = (readScope: PrivacyLedgerScope) =>
  inPrivacyLedger(readScope, (transaction) =>
    transaction
      .select({
        record: externalObligations.obligationRecord,
        revision: externalObligations.revision,
        status: externalObligations.status,
      })
      .from(externalObligations),
  ).pipe(
    Effect.map((rows) =>
      rows.map(({ record: row, revision, status }) => ({
        record: Schema.decodeUnknownSync(ExternalObligationSchema)(row),
        revision,
        status,
      })),
    ),
  );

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
  return { obligation, publishedRefusal, record, scope, stored: storedIn(scope) };
});

it.layer(
  Layer.merge(Layer.mergeAll(NodeCrypto.layer, DatabaseConfigLive, privacyLedgerDatabaseLive), standInDatabaseClock),
  {
    excludeTestServices: true,
  },
)('#1677 an External Obligation keeps its identity and needs evidence for an effect (native PostgreSQL)', (suite) => {
  suite.effect('stores an acknowledged request as pending, and refuses to call it achieved without evidence', () =>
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
    }),
  );

  suite.effect('refuses a first record that claims an effect without evidence', () =>
    Effect.gen(function* claimed() {
      const w = yield* world();
      for (const evidence of [[], [ack('fictional-provider-ack')]]) {
        const refused = yield* Effect.flip(w.record(w.obligation(1, { evidence, executionStatus: 'ACHIEVED' })));
        expect(Schema.is(ExternalObligationInvariantError)(refused)).toBe(true);
      }
      expect(yield* w.stored).toEqual([]);
    }),
  );

  suite.effect(
    'keeps partial and indeterminate results, and never lets a revision move to another measure or scope',
    () =>
      Effect.gen(function* revisions() {
        const w = yield* world();
        yield* w.record(w.obligation(1));
        yield* w.record(
          w.obligation(2, { evidence: [effect('fictional-partial-effect')], executionStatus: 'PARTIAL' }),
        );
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
            w.record(
              w.obligation(3, {
                ...change,
                evidence: [effect('fictional-partial-effect'), effect('fictional-effect')],
                executionStatus: 'ACHIEVED',
              }),
            ),
          );
          expect(Schema.is(ExternalObligationInvariantError)(refused)).toBe(true);
          expect(refused).toMatchObject({ reason: expect.stringContaining('identity') });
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
      }),
  );

  suite.effect(
    'keeps A partial across fresh pools and a receipt for B until both have effect entries (#1790, #2382)',
    () =>
      Effect.gen(function* partialScopes() {
        const w = yield* world().pipe(afterRestart, Effect.scoped);
        const affectedScopeRefs = ['fictional-scope-a', 'fictional-scope-b'];
        const onA = { ...effect('fictional-effect-a'), targetRef: 'fictional-scope-a' };
        const onB = { ...effect('fictional-effect-b'), targetRef: 'fictional-scope-b' };
        const receipt = {
          ...ack('fictional-receipt-b'),
          issuerRef: 'fictional-replacement',
          targetRef: onB.targetRef,
        };
        const pending = w.obligation(1, {
          affectedScopeRefs,
          forwardingStatus: 'PENDING',
          notificationStatus: 'PENDING',
          provenanceRefs: ['fictional-activity', 'resend:account-x:production'],
          responsibleOwnerRef: 'communications.core',
        });
        const partial = { ...pending, evidence: [onA], executionStatus: 'PARTIAL', revision: 2 } as const;
        yield* w.record(pending).pipe(afterRestart, Effect.scoped);
        yield* w.record(partial).pipe(afterRestart, Effect.scoped);
        const reload = w.stored.pipe(afterRestart, Effect.scoped);
        const rows = yield* reload;
        expect(rows).toEqual([{ record: partial, revision: 2, status: 'PARTIAL' }]);
        const { record } = Option.getOrThrow(Option.fromUndefinedOr(rows[0]));

        // A receipt for B changes delivery only. The caller must pass the evidence already on the ledger.
        const update = updateExternalObligationDelivery(record, {
          evidence: [...record.evidence, receipt],
          forwardingStatus: 'ACKNOWLEDGED',
          notificationStatus: 'ACKNOWLEDGED',
          reason: null,
          updatedAt: at,
        });
        const replacementA = { ...onA, ref: 'fictional-effect-a2' };
        expect(
          yield* w.publishedRefusal({ ...update, evidence: [replacementA, receipt] }).pipe(afterRestart, Effect.scoped),
        ).toMatchObject({
          status: 422,
        });
        expect(yield* reload).toEqual(rows);
        yield* w.record(update).pipe(afterRestart, Effect.scoped);
        const after = yield* reload;
        expect(after).toEqual([
          {
            record: {
              ...partial,
              evidence: [onA, receipt],
              forwardingStatus: 'ACKNOWLEDGED',
              notificationStatus: 'ACKNOWLEDGED',
              revision: 3,
              updatedAt: at,
            },
            revision: 3,
            status: 'PARTIAL',
          },
        ]);
        const { record: current } = Option.getOrThrow(Option.fromUndefinedOr(after[0]));
        expect(assessExternalObligations([current])).toMatchObject({
          complete: false,
          unresolvedObligationIds: [pending.obligationId],
        });

        // Give each identity check a complete, otherwise admissible candidate retaining all earlier evidence.
        const closing = {
          ...current,
          evidence: [...current.evidence, onB],
          executionStatus: 'ACHIEVED',
          revision: 4,
        } as const;
        for (const invalid of [
          { ...closing, evidence: current.evidence },
          { ...closing, evidence: [...current.evidence, replacementA] },
          { ...closing, evidence: [...current.evidence, { ...onB, issuerRef: receipt.issuerRef }] },
          { ...closing, processingRelationshipRef: 'fictional-replacement-relationship' },
          { ...closing, sourceDecisionRevision: 2 },
        ]) {
          expect(yield* w.publishedRefusal(invalid).pipe(afterRestart, Effect.scoped)).toMatchObject({
            code: 'privacy_action_rejected',
            status: 422,
          });
          expect(yield* reload).toEqual(after);
        }
        // Structural control only. The Action has no independent confirmation from the declared processor.
        yield* w.record(closing).pipe(afterRestart, Effect.scoped);
        const final = yield* reload;
        expect(final).toEqual([{ record: closing, revision: 4, status: 'ACHIEVED' }]);
        expect(assessExternalObligations(final.map((row) => row.record)).complete).toBe(true);
      }),
  );

  suite.effect('only one concurrent successor persists, visible only in its original tenant and entity (#2382)', () =>
    Effect.gen(function* concurrent() {
      const w = yield* world();
      const other = yield* freshPrivacyLedgerScope();
      yield* w.record(w.obligation(1));
      const changes = ['first', 'second'].map((reason) => w.obligation(2, { reason }));
      const outcomes = yield* Effect.forEach(changes, (next) => Effect.result(w.record(next)), { concurrency: 2 });
      const winners = outcomes.filter(Result.isSuccess).map((result) => result.success);
      expect(winners).toHaveLength(1);
      expect(outcomes.filter(Result.isFailure).map((result) => result.failure)).toMatchObject([
        { code: 'privacy_operation_conflict' },
      ]);
      expect(yield* storedIn({ ...w.scope, tenantId: other.tenantId })).toEqual([]);
      expect(
        yield* storedIn({
          ...w.scope,
          legalEntityId: Option.getOrThrow(Option.fromUndefinedOr(other.legalEntityId)),
        }),
      ).toEqual([]);
      // Closing the pool interrupts a reader. An unavailable ledger cannot yield an empty scope.
      const closed = yield* Effect.scoped(freshPool);
      const unavailable = yield* w.stored.pipe(
        Effect.provideService(CoreDatabase, closed),
        Effect.forkChild,
        Effect.flatMap(Fiber.await),
      );
      expect(Exit.isFailure(unavailable) && Cause.hasInterruptsOnly(unavailable.cause)).toBe(true);
      expect(yield* w.stored).toEqual([{ record: winners[0], revision: 2, status: 'PENDING' }]);
    }),
  );

  suite.effect('publishes a changed identity as a final refusal, and only a stale revision as retryable', () =>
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
    }),
  );

  suite.effect('never turns a held acknowledgement or the approval record into effect evidence', () =>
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
        w.obligation(2, {
          evidence: [ack('fictional-ack'), effect('fictional-effect')],
          executionStatus: 'ACHIEVED',
        }),
      );
      expect((yield* w.stored).map(({ status }) => status)).toEqual(['ACHIEVED']);
    }),
  );
});
