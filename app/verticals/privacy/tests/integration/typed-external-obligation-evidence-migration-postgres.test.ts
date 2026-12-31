import { readMigrationStatements } from '../../../../scripts/migration-reader.mts';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { makeCoreDatabase, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { ExternalObligationSchema } from '../../shared/domain/external-obligations.ts';
import { externalObligations, privacyMeasureDispatches } from '../../src/database/schema.ts';
import { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import {
  freshPrivacyLedgerScope,
  inPrivacyLedger,
  privacyLedgerDatabaseLive,
} from '../support/privacy-ledger-scope.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [AD-6 / review #8a] `20261208203228_typed-external-obligation-evidence` against rows the earlier release wrote. This vertical
 * has no harness that migrates a database only up to an earlier migration, so each row is put back into its pre-migration
 * shape on the migrated test database: in ONE owner transaction its record gets untyped `evidenceRefs` and loses the typed
 * `evidence` and `responsibleOwnerRef`, then the statements of the migration run exactly as shipped. Both rows must then decode
 * with today's `ExternalObligationSchema`. The table's row-level security is forced again in the same transaction, so the
 * shared database keeps its settings. It does not prove the drizzle journal order. Every value is FICTIONAL.
 */
const layer = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, privacyLedgerDatabaseLive);

const MIGRATION = '20261208203228_typed-external-obligation-evidence';
const OBLIGATIONS = sql`"privacy"."external_obligations"`;
const at = '2026-11-01T10:05:00.000Z';

const statementsOf = (folder: string) =>
  Effect.sync(() =>
    readMigrationStatements(new URL('../../drizzle/', import.meta.url), folder).map((statement) => statement.trim()),
  );

/** One transaction as the database owner, which the migrations run as. */
const asOwner = (statements: readonly ReturnType<typeof sql>[]) =>
  Effect.gen(function* ownerTransaction() {
    const { admin } = yield* loadDatabaseConnectionPair();
    const { executor } = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
    yield* executor.transaction((transaction) =>
      Effect.forEach(statements, (statement) => transaction.execute(statement), { discard: true }),
    );
  }).pipe(Effect.scoped);

/** One recorded obligation of a fresh scope, written as today's protected Action writes it. */
const recorded = Effect.fn('TypedEvidenceMigrationTest.recorded')(function* record(
  executionStatus: 'ACHIEVED' | 'PENDING',
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const scope = yield* freshPrivacyLedgerScope();
  const obligationId = `fictional-obligation-${yield* crypto.uuidV4()}`;
  const measureId = `fictional-measure:${obligationId}`;
  const legalEntityId = scope.legalEntityId ?? '';
  const obligation = yield* Schema.decodeUnknownEffect(ExternalObligationSchema)({
    affectedScopeRefs: ['fictional-scope-a'],
    createdAt: '2026-11-01T10:00:00.000Z',
    evidence:
      executionStatus === 'ACHIEVED'
        ? [
            {
              issuerRef: 'fictional-processor',
              kind: 'EXECUTION_EFFECT',
              observedAt: at,
              ref: 'fictional-effect',
              targetRef: 'fictional-processor',
            },
          ]
        : [],
    executionStatus,
    forwardingStatus: 'ACKNOWLEDGED',
    measureId,
    notificationStatus: 'ACKNOWLEDGED',
    obligationId,
    processingRelationshipRef: 'fictional-disclosure',
    provenanceRefs: ['fictional-activity'],
    reason: null,
    requiredResult: 'fictional downstream restriction',
    responsibleOwnerRef: null,
    revision: 1,
    roleHolder: { holderKnown: true, holderRef: 'fictional-processor', role: 'PROCESSOR', unknownReason: null },
    sourceDecisionRef: 'fictional-decision',
    sourceDecisionRevision: 1,
    subjectRef: 'fictional-subject',
    tenantId: scope.tenantId,
    updatedAt: '2026-11-01T10:00:00.000Z',
  });
  const invocationId = yield* crypto.uuidV4();
  yield* inPrivacyLedger(scope, (transaction) =>
    transaction
      .insert(privacyMeasureDispatches)
      .values({
        handoffRecord: {},
        idempotencyKey: measureId,
        legalEntityId,
        measureId,
        status: 'PENDING',
        tenantId: scope.tenantId,
      })
      .pipe(
        Effect.andThen(privacyOperationRepositoryForScope(transaction, scope)),
        Effect.flatMap((repository) =>
          repository.recordExternalObligation(scope.tenantId, legalEntityId, invocationId, obligation),
        ),
      ),
  );
  const stored = inPrivacyLedger(scope, (transaction) =>
    transaction
      .select({
        record: externalObligations.obligationRecord,
        revision: externalObligations.revision,
        status: externalObligations.status,
      })
      .from(externalObligations),
  );
  return { obligationId, stored };
});

it.layer(Layer.merge(layer, standInDatabaseClock), { excludeTestServices: true })(
  'typed External Obligation evidence migration (20261208203228)',
  (suite) => {
    suite.effect("turns a legacy ACHIEVED row and a legacy PENDING row into records today's schema decodes", () =>
      Effect.gen(function* migrated() {
        const achieved = yield* recorded('ACHIEVED');
        const pending = yield* recorded('PENDING');
        // the earlier release stored untyped references and no responsible owner
        const legacy = (obligationId: string, refs: readonly string[]) =>
          sql`UPDATE ${OBLIGATIONS}
            SET "obligation_record" = ("obligation_record" - 'evidence' - 'responsibleOwnerRef')
              || jsonb_build_object('evidenceRefs', ${JSON.stringify(refs)}::jsonb)
            WHERE "obligation_id" = ${obligationId}`;
        const migration = yield* statementsOf(MIGRATION);
        yield* asOwner([
          sql`ALTER TABLE ${OBLIGATIONS} NO FORCE ROW LEVEL SECURITY`,
          legacy(achieved.obligationId, ['fictional-provider-ack']),
          legacy(pending.obligationId, ['fictional-request-ack', 'fictional-second-ack']),
          sql`ALTER TABLE ${OBLIGATIONS} FORCE ROW LEVEL SECURITY`,
        ]);
        // the shipped statements run with row level security forced, as in production: they lift it themselves and restore it
        yield* asOwner(migration.map((statement) => sql.raw(statement)));

        const decode = Schema.decodeUnknownEffect(ExternalObligationSchema, { onExcessProperty: 'error' });
        const [achievedRow] = yield* achieved.stored;
        const [pendingRow] = yield* pending.stored;
        const achievedRecord = yield* decode(achievedRow?.record);
        const pendingRecord = yield* decode(pendingRow?.record);

        // an untyped reference proves no effect: the ACHIEVED row moves, as one visible revision, to INDETERMINATE
        expect(achievedRecord).toMatchObject({
          evidence: [
            {
              issuerRef: null,
              kind: 'ACKNOWLEDGEMENT',
              observedAt: null,
              ref: 'fictional-provider-ack',
              targetRef: null,
            },
          ],
          executionStatus: 'INDETERMINATE',
          responsibleOwnerRef: null,
          revision: 2,
        });
        expect(achievedRecord.reason).toContain('Was ACHIEVED');
        expect([achievedRow?.revision, achievedRow?.status]).toEqual([2, 'INDETERMINATE']);
        // a PENDING row keeps its status and revision, with its references typed as acknowledgements in their order
        expect(pendingRecord).toMatchObject({
          evidence: [
            { kind: 'ACKNOWLEDGEMENT', ref: 'fictional-request-ack' },
            { kind: 'ACKNOWLEDGEMENT', ref: 'fictional-second-ack' },
          ],
          executionStatus: 'PENDING',
          responsibleOwnerRef: null,
          revision: 1,
        });
        expect([pendingRow?.revision, pendingRow?.status]).toEqual([1, 'PENDING']);
        expect(achievedRow?.record).not.toHaveProperty('evidenceRefs');
        expect(pendingRow?.record).not.toHaveProperty('evidenceRefs');
      }),
    );
  },
);
