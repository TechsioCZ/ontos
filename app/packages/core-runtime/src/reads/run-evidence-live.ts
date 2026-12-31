/**
 * Evidence of a `{ run }` read: the read's own row plus one row per call, in call order and including
 * every failed, refused and interrupted call, written after the module's code in ONE fenced, scoped write
 * transaction of its own, all of them or none, in call order (see `run-evidence.ts`). The transaction
 * opens through the governed opener, so the fence, the post-lock authority snapshot, the scope install and
 * its read-back are the same four statements every governed transaction pays. The rows follow as one
 * insert statement for a run of up to `READ_EVIDENCE_ROWS_PER_STATEMENT` rows (every run inside the
 * kernel's call budget) and as further statements of the same transaction beyond that, because no row is
 * dropped to fit PostgreSQL's bind-parameter limit.
 */
import { Array as Arr, Effect, Layer, Schema } from 'effect';
import { SqlClient } from 'effect/sql';
import { isSqlError } from 'effect/sql/SqlError';

import { recoverSqlTransactionError } from '../actions/repository.ts';
import { CoreDatabase } from '../db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identity-manifest.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import type { CallRecord } from '../execution/contract.ts';
import {
  ApplicationCompositionAuthorityError,
  openGovernedTransaction,
} from '../modules/application-composition-authority.ts';
import { TransactionAborted } from '../sdk/index.ts';
import { ReadEvidencePersistenceError } from './errors.ts';
import { persistReadEvidenceRows } from './repository.ts';
import type { PersistReadEvidenceInput, ReadEvidenceRows } from './repository.ts';
import { ReadRunEvidence } from './run-evidence.ts';
import type { CallEvidenceRows, ReadRunEvidenceService } from './run-evidence.ts';

const snakeCase = (tag: string) =>
  tag.replaceAll(/(?<lower>[a-z0-9])(?<upper>[A-Z])/gu, '$<lower>_$<upper>').toLowerCase();

const callOutcome = (outcome: CallRecord['outcome']): PersistReadEvidenceInput['outcome'] => {
  if (outcome === 'Ok') {
    return 'allowed';
  }
  return outcome === 'Forbidden' ? 'denied' : 'failed';
};

export const callEvidenceRows: CallEvidenceRows = (calls, base) =>
  Object.freeze(
    calls.map((record): PersistReadEvidenceInput =>
      Object.freeze({
        accessKind: base.accessKind,
        captureMode: base.captureMode,
        outcome: callOutcome(record.outcome),
        outcomeCode: `call_${snakeCase(record.outcome)}`,
        outcomeStage: 'execution',
        policyKey: base.policyKey,
        readKey: base.readKey,
        resultCount: record.outcome === 'Ok' ? 1 : 0,
        scope: base.scope,
        servingModuleKey: base.servingModuleKey,
        targetModuleKey: record.provider.moduleId,
        targetResourceType: record.provider.entrypointKey,
      }),
    ),
  );

const persistenceFailure = (cause: unknown): ReadEvidencePersistenceError => {
  const failure = new ReadEvidencePersistenceError({
    code: 'read_evidence_persistence_failed',
    reason: 'Required read evidence could not be persisted',
  });
  return Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
};

type SettleInput = Parameters<ReadRunEvidenceService['settle']>[0];

/**
 * The evidence transaction's body: the governed opener (fenced to the admitted revision when there is
 * one, otherwise scoped only), then every row in call order: one insert statement for up to
 * `READ_EVIDENCE_ROWS_PER_STATEMENT` rows, further statements of this same transaction beyond that, all
 * rows or none. A composition the post-lock snapshot no longer admits is `composition_changed`; nothing is
 * written then.
 */
const writeRows = Effect.fn('ReadRunEvidence.writeRows')(function* writeRows(
  transaction: CoreTransaction,
  input: SettleInput,
  databaseIdentities: DatabaseIdentityEnrollment,
  rows: ReadEvidenceRows,
) {
  yield* openGovernedTransaction(
    transaction,
    input.scope,
    databaseIdentities,
    input.admittedRevision === undefined ? undefined : { expectedRevision: input.admittedRevision, kind: 'read' },
  ).pipe(
    Effect.mapError((failure) =>
      Schema.is(ApplicationCompositionAuthorityError)(failure)
        ? new TransactionAborted({ reason: 'composition_changed' })
        : persistenceFailure(failure),
    ),
  );
  yield* persistReadEvidenceRows(transaction, rows);
});

/** The Core database the evidence is written to; the caller owns the pool and its deadlines. */
interface EvidenceDatabase {
  /** The database-identity enrollment the evidence transaction's scope install verifies against. */
  readonly databaseIdentities: DatabaseIdentityEnrollment;
  readonly executor: CoreDatabaseExecutor;
}

const settle = Effect.fn('ReadRunEvidence.settle')(function* settle(database: EvidenceDatabase, input: SettleInput) {
  // A read declared without evidence (`captureMode: 'none'`) opens no evidence transaction at all.
  const rows = input.rows.filter(({ captureMode }) => captureMode !== 'none');
  if (!Arr.isReadonlyArrayNonEmpty(rows)) {
    return;
  }
  yield* database.executor
    .transaction((transaction) => writeRows(transaction, input, database.databaseIdentities, rows))
    .pipe(
      // `BEGIN` carries the mode and the level; a `SET TRANSACTION` would be a round trip of its own.
      Effect.updateService(SqlClient.BeginTransaction, () => 'BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE'),
      recoverSqlTransactionError,
      Effect.catchIf(isSqlError, (failure) => failure.pipe(persistenceFailure, Effect.fail)),
    );
});

export const ReadRunEvidenceLive: Layer.Layer<
  ReadRunEvidence,
  never,
  CoreDatabase | DatabaseIdentityEnrollmentContext
> = Layer.effect(
  ReadRunEvidence,
  Effect.gen(function* makeReadRunEvidence() {
    const database: EvidenceDatabase = {
      databaseIdentities: yield* DatabaseIdentityEnrollmentContext,
      executor: (yield* CoreDatabase).executor,
    };
    return ReadRunEvidence.of({
      settle: (input) => settle(database, input),
    });
  }),
);
