import { Context, Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { recoverSqlTransactionError } from '../../actions/repository.ts';
import { CoreDatabase } from '../../db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../../db/database-identities.ts';
import { installOperationalScope } from '../../db/scoped-transaction.ts';
import { accessDecisionLogs } from '../../db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../../db/types.ts';
import type { OperationalScope } from '../../operations/context.ts';
import type { AccessDecision, DecisionCapabilityPolicy } from '../decision/contract.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';
import type { AccessDecisionUnavailable } from '../decision/errors.ts';
import type { AccessScopeId, PrincipalId, RecordKey } from '../ids.ts';
import type { AccessMode, ActorContext, DecisionOutcome, DecisionReason } from '../model.ts';

/**
 * "Proč?" evidence: the decisions that have to be explainable afterwards. The row is append-only and
 * names the exact scope it was taken in, so a later question is answered without re-deciding
 * anything (CUTOVER-PLAN §3.1 step 9). The request correlation id comes from the scope itself.
 */
/**
 * The calling module of a delegated request (D6): the app that made the call and the service principal
 * its module key is bound to. Recorded beside the subject, so one row names both identities.
 */
export interface AccessDecisionDelegation {
  readonly appId: string;
  readonly principalId: string;
}

export interface AccessDecisionLogEntry {
  readonly actor: ActorContext;
  readonly admissionDeadline?: Date;
  readonly capability: DecisionCapabilityPolicy;
  readonly decidedAt: Date;
  /** The calling module, when the subject in `actor` was reached through a delegated call. */
  readonly delegation?: AccessDecisionDelegation;
  readonly mode: AccessMode;
  /**
   * The person who asked about `actor` when the two differ (O86): an administrator explaining
   * somebody else's decision is recorded as the asker, never as the subject that was evaluated.
   */
  readonly onBehalfOfPrincipalId?: PrincipalId;
  readonly outcome: DecisionOutcome;
  readonly reasons: readonly DecisionReason[];
  readonly scope: OperationalScope;
  readonly scopeId: AccessScopeId;
  readonly target?: RecordKey;
}

export interface AccessDecisionLogWriter {
  /**
   * `transaction` is a transaction the caller already owns (O75): a decision taken inside an owner
   * Action's transaction must write its evidence in that transaction, so a rollback leaves no row for
   * an act that never happened. A caller with no transaction leaves it out and the row opens its own.
   */
  readonly record: (
    entry: AccessDecisionLogEntry,
    transaction?: CoreTransaction,
  ) => Effect.Effect<void, AccessDecisionUnavailable>;
  /**
   * Every row of one batch, each exactly as `record` writes it, written together: one scope installation and
   * multi-row inserts, in `transaction` when the caller owns one, otherwise in one transaction of their own. Every
   * entry names the same request scope object; either every row is kept or none is.
   */
  readonly recordAll: (
    entries: readonly AccessDecisionLogEntry[],
    transaction?: CoreTransaction,
  ) => Effect.Effect<void, AccessDecisionUnavailable>;
}

/** The runtime binds the evidence writer through this service tag. */
export class AccessDecisionLog extends Context.Service<AccessDecisionLog, AccessDecisionLogWriter>()(
  '@app/core-runtime/access/enforcement/decision-log/AccessDecisionLog',
) {}

/**
 * Which decisions are recorded: every denial and every approval request, and the allowed work that
 * is sensitive or critical. A routine allow writes nothing, and an unavailable engine is not
 * evidence of anything a person did — it is a retryable failure, not a decision.
 */
export const shouldRecordDecision = (
  decision: AccessDecision,
  capability: Pick<DecisionCapabilityPolicy, 'risk'>,
): boolean =>
  decision.outcome !== 'UNAVAILABLE' &&
  // A member admitted to the Shell frame without a Role granting it is evidence, routine read or not.
  (decision.outcome !== 'ALLOWED' ||
    capability.risk !== 'routine' ||
    decision.structuralEvidence?.basis === 'member_baseline');

/**
 * A delegated request always leaves its evidence row (D6), routine allows included, because the row is
 * the only record that a module acted for the subject. An unavailable answer is still not evidence.
 */
export const shouldRecordDelegatedDecision = (decision: AccessDecision): boolean => decision.outcome !== 'UNAVAILABLE';

/** The Core executor the writer is built over; the caller owns the pool and its deadlines. */
export interface AccessDecisionLogDatabase {
  /** The enrolled database identities whose scope authority the installed scope is verified against. */
  readonly enrollment: DatabaseIdentityEnrollment;
  readonly executor: CoreDatabaseExecutor;
}

export const logUnavailable = (cause: unknown) =>
  accessDecisionUnavailable('The decision could not be recorded as evidence', cause);

/** The stored row of one entry under the id minted for it. */
const decisionLogRowOf = (entry: AccessDecisionLogEntry, decisionLogId: string) => ({
  actorJson: entry.actor,
  actorPrincipalId: entry.actor.principalId,
  admissionDeadline: entry.admissionDeadline ?? null,
  capabilityKey: entry.capability.capabilityKey,
  correlationId: entry.scope.correlationId,
  decidedAt: entry.decidedAt,
  decisionLogId,
  delegateAppId: entry.delegation?.appId ?? null,
  delegatePrincipalId: entry.delegation?.principalId ?? null,
  mode: entry.mode,
  onBehalfOfPrincipalId: entry.onBehalfOfPrincipalId ?? null,
  outcome: entry.outcome,
  reasonsJson: entry.reasons,
  scopeId: entry.scopeId,
  scopeTarget: entry.target ?? null,
  tenantId: entry.scope.tenantId,
});

/** Rows per INSERT: 16 columns each keeps one statement far below PostgreSQL's 65 535 bind parameters. */
const DECISION_LOG_ROWS_PER_INSERT = 500;

/** Every row of one batch under the one scope all of them were decided in; the ids are minted here. */
const recordAllEffect = Effect.fn('AccessDecisionLog.recordAll')(function* recordAllDecisionLogs(
  database: AccessDecisionLogDatabase,
  crypto: SecureRandom.SecureRandom['Service'],
  entries: readonly AccessDecisionLogEntry[],
  transaction?: CoreTransaction,
) {
  const [first] = entries;
  if (first === undefined) {
    return yield* Effect.void;
  }
  if (entries.some((entry) => entry.scope !== first.scope)) {
    return yield* accessDecisionUnavailable('A decision record batch must name exactly one request scope');
  }
  const rows = yield* Effect.forEach(
    entries,
    (entry) => crypto.uuidV4().pipe(Effect.map((decisionLogId) => decisionLogRowOf(entry, decisionLogId))),
    { concurrency: 1 },
  );
  const chunks = Array.from({ length: Math.ceil(rows.length / DECISION_LOG_ROWS_PER_INSERT) }, (_, index) =>
    rows.slice(index * DECISION_LOG_ROWS_PER_INSERT, (index + 1) * DECISION_LOG_ROWS_PER_INSERT),
  );
  // One connection holds the transaction, so its inserts run one after another.
  const insert = (opened: CoreTransaction) =>
    installOperationalScope(opened, first.scope, database.enrollment).pipe(
      Effect.andThen(() =>
        Effect.forEach(chunks, (chunk) => opened.insert(accessDecisionLogs).values(chunk), {
          concurrency: 1,
          discard: true,
        }),
      ),
    );
  return yield* transaction === undefined ? database.executor.transaction(insert) : insert(transaction);
});

export const makeDrizzleAccessDecisionLog = (
  database: AccessDecisionLogDatabase,
  crypto: SecureRandom.SecureRandom['Service'],
): AccessDecisionLogWriter => {
  const recordAll: AccessDecisionLogWriter['recordAll'] = (entries, transaction) =>
    recordAllEffect(database, crypto, entries, transaction).pipe(
      recoverSqlTransactionError,
      Effect.mapError(logUnavailable),
      Effect.asVoid,
    );
  return { record: (entry, transaction) => recordAll([entry], transaction), recordAll };
};

export const AccessDecisionLogLive: Layer.Layer<
  AccessDecisionLog,
  never,
  CoreDatabase | SecureRandom.SecureRandom | DatabaseIdentityEnrollmentContext
> = Layer.effect(
  AccessDecisionLog,
  Effect.gen(function* accessDecisionLogLive() {
    const database = yield* CoreDatabase;
    const enrollment = yield* DatabaseIdentityEnrollmentContext;
    return makeDrizzleAccessDecisionLog({ enrollment, executor: database.executor }, yield* SecureRandom.SecureRandom);
  }),
);
