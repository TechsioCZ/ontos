import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';

import { ExternalObligationSchema } from '../../shared/domain/external-obligations.ts';
import type { ExternalObligation } from '../../shared/domain/external-obligations.ts';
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

const world = Effect.fn('PrivacyTests.externalObligationWorld')(function* makeWorld() {
  const crypto = yield* SecureRandom.SecureRandom;
  const scope = yield* freshPrivacyLedgerScope();
  const obligationId = `fictional-obligation-${yield* crypto.uuidV4()}`;
  const obligation = (revision: number, change: Partial<typeof ExternalObligationSchema.Encoded> = {}) =>
    Schema.decodeUnknownSync(ExternalObligationSchema)({
      affectedScopeRefs: ['fictional-scope-a'],
      createdAt: '2026-11-01T10:00:00.000Z',
      evidenceRefs: [],
      executionStatus: 'PENDING',
      forwardingStatus: 'ACKNOWLEDGED',
      measureId: `fictional-measure:${obligationId}`,
      notificationStatus: 'ACKNOWLEDGED',
      obligationId,
      processingRelationshipRef: 'fictional-disclosure',
      provenanceRefs: ['fictional-activity'],
      reason: null,
      requiredResult: 'fictional downstream restriction',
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
  return { obligation, record, stored };
});

describe('#1677 an External Obligation keeps its identity and needs evidence for an effect (native PostgreSQL)', () => {
  it.live('stores an acknowledged request as pending, and refuses to call it achieved without evidence', () =>
    Effect.gen(function* acknowledged() {
      const w = yield* world();
      yield* w.record(w.obligation(1));
      for (const executionStatus of ['ACHIEVED', 'PARTIAL'] as const) {
        const refused = yield* Effect.flip(w.record(w.obligation(2, { executionStatus })));
        expect(refused).toMatchObject({ code: 'privacy_operation_conflict' });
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
      const refused = yield* Effect.flip(w.record(w.obligation(1, { executionStatus: 'ACHIEVED' })));
      expect(refused).toMatchObject({ code: 'privacy_operation_conflict' });
      expect(yield* w.stored).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.live('keeps partial and indeterminate results, and never lets a revision move to another measure or scope', () =>
    Effect.gen(function* revisions() {
      const w = yield* world();
      yield* w.record(w.obligation(1));
      yield* w.record(w.obligation(2, { evidenceRefs: ['fictional-partial-effect'], executionStatus: 'PARTIAL' }));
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
          w.record(w.obligation(3, { ...change, evidenceRefs: ['fictional-effect'], executionStatus: 'ACHIEVED' })),
        );
        expect(refused).toMatchObject({ code: 'privacy_operation_conflict' });
      }
      // each read is a new transaction: what stays is what a restarted process finds
      const [row] = yield* w.stored;
      expect(Option.fromNullishOr(row).pipe(Option.map(({ record }) => record))).toEqual(
        Option.some(w.obligation(2, { evidenceRefs: ['fictional-partial-effect'], executionStatus: 'PARTIAL' })),
      );
      yield* w.record(
        w.obligation(3, { evidenceRefs: ['fictional-partial-effect'], executionStatus: 'INDETERMINATE' }),
      );
      expect((yield* w.stored).map(({ status }) => status)).toEqual(['INDETERMINATE']);
    }).pipe(Effect.provide(layer)),
  );
});
