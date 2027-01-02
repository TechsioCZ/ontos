import type { RequestEvidence } from '../http/request-evidence.ts';
import { attributedEvidence, CurrentRequestEvidence } from '../http/request-evidence.ts';
import { Array as Arr, Duration, Effect } from 'effect';

import { recoverSqlTransactionError } from '../actions/repository.ts';
import { dataAccessEvents } from '../db/schema.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identity-manifest.ts';
import type { CoreDatabaseExecutor, CoreDbExecutor } from '../db/types.ts';
import type { OperationalScope } from '../operations/context.ts';
import type { ReadAccessKind, ReadEvidenceCaptureMode } from './definition.ts';
import { ReadEvidencePersistenceError } from './errors.ts';

export interface PersistReadEvidenceInput {
  readonly accessKind: ReadAccessKind;
  readonly captureMode: ReadEvidenceCaptureMode;
  readonly outcome: 'allowed' | 'denied' | 'failed';
  readonly outcomeCode: string;
  readonly outcomeStage: 'authz' | 'evidence' | 'execution' | 'policy';
  readonly policyKey: string;
  readonly queryHash?: string;
  readonly readKey: string;
  readonly resultCount: number;
  readonly resultFingerprintHash?: string;
  readonly resultFingerprintSchema?: string;
  readonly scope: OperationalScope;
  readonly servingModuleKey: string;
  readonly targetModuleKey?: string;
  readonly targetResourceId?: string;
  readonly targetResourceType?: string;
}

/** The rows of one evidence write, in the order they were produced; never empty. */
export type ReadEvidenceRows = readonly [PersistReadEvidenceInput, ...PersistReadEvidenceInput[]];

const accessKind = (kind: ReadAccessKind): 'download' | 'export' | 'list' | 'read' | 'search' =>
  kind === 'detail' || kind === 'report' ? 'read' : kind;

const READ_EVIDENCE_PERSISTENCE_TIMEOUT = Duration.seconds(30);

const readEvidencePersistenceFailure = (cause: unknown): ReadEvidencePersistenceError => {
  const failure = new ReadEvidencePersistenceError({
    code: 'read_evidence_persistence_failed',
    reason: 'Required read evidence could not be persisted',
  });
  return Object.defineProperty(failure, 'cause', {
    configurable: true,
    value: cause,
  });
};

const eventRow = (input: PersistReadEvidenceInput, requestEvidence: RequestEvidence | null) => ({
  accessKind: accessKind(input.accessKind),
  authBindingId: input.scope.authBindingId,
  authContextRef: input.scope.authContextRef,
  authMethod: input.scope.authMethod,
  evidenceCaptureMode: input.captureMode,
  evidencePolicyKey: input.policyKey,
  impersonatedByPrincipalId: input.scope.impersonatedByPrincipalId,
  legalEntityId: input.scope.legalEntityId,
  outcome: input.outcome,
  outcomeCode: input.outcomeCode,
  outcomeStage: input.outcomeStage,
  principalId: input.scope.principalId,
  queryHash: input.queryHash,
  requestEvidence: attributedEvidence(requestEvidence, input.scope),
  resultCount: input.resultCount,
  resultFingerprintHash: input.resultFingerprintHash,
  resultFingerprintSchema: input.resultFingerprintSchema,
  servingModuleKey: input.servingModuleKey,
  targetModuleKey: input.targetModuleKey,
  targetResourceId: input.targetResourceId,
  targetResourceType: input.targetResourceType,
  tenantId: input.scope.tenantId,
});

/**
 * Rows per insert statement. One PostgreSQL statement accepts at most 65,535 bind parameters and
 * `eventRow` binds at most 22 values per row, including request evidence.
 */
export const READ_EVIDENCE_ROWS_PER_STATEMENT = Math.floor(65_535 / 22);

/**
 * Writes every row of one read's evidence in the order given, on the caller's executor and so inside the
 * caller's one transaction: one multi-row insert statement per chunk, one after another, all of them
 * or none. No row is ever dropped or capped to fit the bind-parameter limit; one timeout bounds the whole
 * write.
 */
export const persistReadEvidenceRows = (
  executor: CoreDbExecutor,
  rows: ReadEvidenceRows,
): Effect.Effect<void, ReadEvidencePersistenceError> =>
  Effect.service(CurrentRequestEvidence).pipe(
    Effect.flatMap((evidence) =>
      Effect.forEach(
        Arr.chunksOf(rows, READ_EVIDENCE_ROWS_PER_STATEMENT),
        (chunk) => executor.insert(dataAccessEvents).values(chunk.map((row) => eventRow(row, evidence))),
        { concurrency: 1, discard: true },
      ),
    ),
    Effect.mapError(readEvidencePersistenceFailure),
    Effect.timeoutOrElse({
      duration: READ_EVIDENCE_PERSISTENCE_TIMEOUT,
      orElse: () => Effect.fail(readEvidencePersistenceFailure('Read evidence persistence timed out')),
    }),
  );

export const persistReadEvidence = (
  executor: CoreDbExecutor,
  input: PersistReadEvidenceInput,
): Effect.Effect<void, ReadEvidencePersistenceError> =>
  input.captureMode === 'none' ? Effect.void : persistReadEvidenceRows(executor, [input]);

/**
 * Persists read evidence in its own short transaction, outside the governed read transaction. It
 * installs the read's trusted database scope first, so tenant-bound row-level security on
 * `core.data_access_events` admits only the request role's own tenant. The scope install verifies the
 * connected request role before the evidence row is written, so an unenrolled login never records it.
 */
export const persistScopedReadEvidence = (
  executor: Pick<CoreDatabaseExecutor, 'transaction'>,
  input: PersistReadEvidenceInput,
  enrollment: DatabaseIdentityEnrollment,
): Effect.Effect<void, ReadEvidencePersistenceError> =>
  input.captureMode === 'none'
    ? Effect.void
    : executor
        .transaction((transaction) =>
          installOperationalScope(transaction, input.scope, enrollment).pipe(
            Effect.andThen(() => persistReadEvidence(transaction, input)),
          ),
        )
        .pipe(
          recoverSqlTransactionError,
          Effect.catchTags({
            OperationContextUnavailable: (failure) => failure.pipe(readEvidencePersistenceFailure, Effect.fail),
            SqlError: (failure) => failure.pipe(readEvidencePersistenceFailure, Effect.fail),
          }),
        );
