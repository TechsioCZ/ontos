import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import { SqlClient } from 'effect/sql';
import { isSqlError } from 'effect/sql/SqlError';

import { recoverSqlTransactionError } from '../../actions/repository.ts';
import type { DatabaseIdentityEnrollment } from '../../db/database-identity-manifest.ts';
import { installOperationalScope } from '../../db/scoped-transaction.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../../db/types.ts';
import { openGovernedTransaction } from '../../modules/application-composition-authority.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { ReadEvidencePersistenceError } from '../../reads/errors.ts';
import { persistReadEvidence } from '../../reads/repository.ts';
import type { PersistReadEvidenceInput } from '../../reads/repository.ts';

/*
 * The staff access fence (staff search fast path, issue #1599): one statement that observes everything a caller's
 * memoized staff search admission was decided from, so a process may serve the next search of the same caller from
 * that admission instead of asking the access engine again, with no revocation lag.
 *
 * It reads, for the scope's tenant and principal: the tenant's access intent generation (advanced by every write of
 * its access intent in the writer's own transaction), the revision and state of every access scope fence, the
 * tenant's module states and legal entities, the principal with its auth bindings, and global release history with its
 * recorded paths. Their digest is equal exactly while none of them changed; a fence that is not Ready means a projection to the decision engine is in progress, and
 * no admission is memoized or served across it. It also answers the next instant at which a time-bounded access fact
 * of the tenant starts or ends: a memo serves only before it.
 */

/** The observation of one fence statement. */
export interface StaffAccessFence {
  /** Digest of every observed fact; equal exactly while none of them changed. */
  readonly digest: string;
  /** The next instant a time-bounded access fact of the tenant starts or ends, if any. */
  readonly nextEdge: Option.Option<DateTime.Utc>;
  /** The statement's own trusted time. */
  readonly observedAt: DateTime.Utc;
  /** Every access scope fence of the tenant is Ready: no projection to the decision engine is in progress. */
  readonly ready: boolean;
}

const edgesOf = (table: string, from: string, until: string, tenantId: string, now: SQL): SQL =>
  sql`select ${sql.identifier(from)} as edge from core.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid and ${sql.identifier(from)} > ${now} union all select ${sql.identifier(until)} from core.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid and ${sql.identifier(until)} > ${now}`;

/** The tenant's scope-fence digest and Ready state, aggregated in one scan of one statement snapshot. */
const tenantScopeFences = (tenantId: string): SQL =>
  sql`(select
      coalesce(string_agg(f.scope_id::text || ':' || f.revision::text || ':' || f.state, ',' order by f.scope_id), '') as digest,
      coalesce(bool_and(f.state = 'Ready'), true) as ready
    from core.access_scope_fences f
    where f.tenant_id = ${tenantId}::uuid) as fences`;

// Publication precedes tenant adoption. Snapshots and registered paths are append-only (including
// against TRUNCATE), so their counts change on every publication or historical path registration.
/** The fence digest and Ready columns over the `fences` row of `tenantScopeFences`. */
const fenceDigestAndReady = (tenantId: string, principalId: string): SQL =>
  sql`md5(concat_ws('|',
      coalesce((select g.generation::text from core.access_intent_generations g where g.tenant_id = ${tenantId}::uuid), '0'),
      fences.digest,
      (select count(*) from core.access_catalog_snapshots),
      (select count(*) from core.access_catalog_field_paths),
      coalesce((select string_agg(m.module_key || ':' || m.state, ',' order by m.module_key) from core.tenant_module_states m where m.tenant_id = ${tenantId}::uuid), ''),
      coalesce((select string_agg(l.legal_entity_id::text || ':' || l.status, ',' order by l.legal_entity_id) from core.legal_entities l where l.tenant_id = ${tenantId}::uuid), ''),
      coalesce((select p.status from core.principals p where p.tenant_id = ${tenantId}::uuid and p.principal_id = ${principalId}::uuid), '-'),
      coalesce((select string_agg(b.principal_auth_binding_id::text || ':' || b.status || ':' || b.binding_revision::text, ',' order by b.principal_auth_binding_id) from core.principal_auth_bindings b where b.tenant_id = ${tenantId}::uuid and b.principal_id = ${principalId}::uuid), '')
    )) as digest,
    fences.ready as ready`;

/** The one fence statement of a tenant and a principal. Columns: `digest`, `ready`, `next_edge`, `observed_at`. */
export const staffAccessFenceStatement = (tenantId: string, principalId: string): SQL => {
  const now = sql`statement_timestamp()`;
  const edges = [
    edgesOf('access_assignments', 'valid_from', 'valid_until', tenantId, now),
    edgesOf('access_memberships', 'valid_from', 'valid_until', tenantId, now),
    edgesOf('access_delegations', 'valid_from', 'until', tenantId, now),
    edgesOf('access_agent_connections', 'valid_from', 'valid_until', tenantId, now),
  ];
  return sql`select ${fenceDigestAndReady(tenantId, principalId)},
    (select min(e.edge) from (${sql.join(edges, sql` union all `)}) e) as next_edge,
    ${now} as observed_at
  from ${tenantScopeFences(tenantId)}`;
};

/**
 * The fence observation of one warm evidence settlement. The settlement checks the digest, every scope fence Ready
 * and the memo's own end (`endsAt`), so the tenant's next time-bounded edge (eight scans of four access tables) is
 * not observed here. Columns: `digest`, `ready`, `observed_at`.
 */
const staffAccessSettlementStatement = (tenantId: string, principalId: string): SQL =>
  sql`select ${fenceDigestAndReady(tenantId, principalId)},
    statement_timestamp() as observed_at
  from ${tenantScopeFences(tenantId)}`;

const FenceRowSchema = Schema.Struct({
  digest: Schema.String,
  next_edge: Schema.OptionFromNullOr(Schema.Union([Schema.Date, Schema.String])),
  observed_at: Schema.Union([Schema.Date, Schema.String]),
  ready: Schema.Boolean,
});

const SettlementFenceRowSchema = Schema.Struct({
  digest: Schema.String,
  observed_at: Schema.Union([Schema.Date, Schema.String]),
  ready: Schema.Boolean,
});

const utcOf = (value: Date | string): Option.Option<DateTime.Utc> =>
  DateTime.make(value).pipe(Option.map(DateTime.toUtc));

/**
 * The memo cannot serve: the fence could not be observed (`unavailable`), the governed opening refused the admitted
 * composition (`opening`), the fence digest moved (`moved`), a scope fence is not Ready (`notReady`) or the memo
 * ended (`ended`). Nothing was written; the caller asks the access engine again, as without a memo.
 */
export class StaffAccessFenceRefused extends Schema.TaggedError<StaffAccessFenceRefused>()('StaffAccessFenceRefused', {
  cause: Schema.optionalKey(Schema.Defect()),
  reason: Schema.Literals(['ended', 'moved', 'notReady', 'opening', 'unavailable']),
}) {}

const fenceUnavailable = (cause: unknown) => new StaffAccessFenceRefused({ cause, reason: 'unavailable' });

/**
 * Starts the one top-level transaction of `effect` with its isolation and access mode in BEGIN itself, instead of a
 * BEGIN followed by a SET TRANSACTION round trip. Only constant statements are passed.
 */
const beginWith =
  (statement: 'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY' | 'BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE') =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.updateService(effect, SqlClient.BeginTransaction, () => statement);

/** The fence observation in `transaction`, whose scope is the caller's tenant. */
export const observeStaffAccessFence = Effect.fn('StaffAccessFence.observe')(function* observeStaffAccessFence(
  transaction: Pick<CoreTransaction, 'execute'>,
  scope: Pick<OperationalScope, 'principalId' | 'tenantId'>,
) {
  const rows = yield* transaction
    .execute(staffAccessFenceStatement(scope.tenantId, scope.principalId), 'objects')
    .pipe(Effect.mapError(fenceUnavailable));
  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(FenceRowSchema))(rows).pipe(
    Effect.mapError(fenceUnavailable),
  );
  const observedAt = row === undefined ? Option.none() : utcOf(row.observed_at);
  if (row === undefined || Option.isNone(observedAt)) {
    return yield* new StaffAccessFenceRefused({ reason: 'unavailable' });
  }
  const fence: StaffAccessFence = {
    digest: row.digest,
    nextEdge: row.next_edge.pipe(Option.flatMap(utcOf)),
    observedAt: observedAt.value,
    ready: row.ready,
  };
  return fence;
});

/** The settlement's fence observation in `transaction`, whose scope is the caller's tenant. */
const observeStaffAccessSettlementFence = Effect.fn('StaffAccessFence.observeSettlement')(
  function* observeStaffAccessSettlementFenceEffect(
    transaction: Pick<CoreTransaction, 'execute'>,
    scope: Pick<OperationalScope, 'principalId' | 'tenantId'>,
  ) {
    const rows = yield* transaction
      .execute(staffAccessSettlementStatement(scope.tenantId, scope.principalId), 'objects')
      .pipe(Effect.mapError(fenceUnavailable));
    const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(SettlementFenceRowSchema))(rows).pipe(
      Effect.mapError(fenceUnavailable),
    );
    const observedAt = row === undefined ? Option.none() : utcOf(row.observed_at);
    if (row === undefined || Option.isNone(observedAt)) {
      return yield* new StaffAccessFenceRefused({ reason: 'unavailable' });
    }
    return { digest: row.digest, observedAt: observedAt.value, ready: row.ready };
  },
);

/**
 * The fence of the caller as one read-only transaction of its own, taken BEFORE an admission is decided: a write
 * that commits after it moves the digest, so an admission memoized under this observation can only be older-safe.
 */
export const readStaffAccessFence = (
  database: Pick<CoreDatabaseExecutor, 'transaction'>,
  enrollment: DatabaseIdentityEnrollment,
  scope: OperationalScope,
) =>
  database
    .transaction((transaction) =>
      installOperationalScope(transaction, scope, enrollment).pipe(
        Effect.mapError(fenceUnavailable),
        Effect.andThen(observeStaffAccessFence(transaction, scope)),
      ),
    )
    .pipe(
      beginWith('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY'),
      recoverSqlTransactionError,
      Effect.catchIf(isSqlError, (cause) => cause.pipe(fenceUnavailable, Effect.fail)),
    );

/** What a memoized admission is current under: the fence digest it was decided at and the instant it ends. */
export interface StaffAccessMemoBasis {
  readonly digest: string;
  readonly endsAt: DateTime.Utc;
}

/**
 * The evidence of one search answered from a memoized admission, in ONE fenced, scoped write transaction: the
 * governed opener (composition fence, post-lock authority, scope install and the read-back with its trusted time),
 * the fence statement, then the read's one evidence row. The row commits only when the fence digest is the memo's,
 * every scope fence is Ready and the trusted time is before the memo's end; otherwise the transaction writes nothing
 * and fails `StaffAccessFenceRefused` with the reason, and the answer is not released.
 */
type SettleArguments = readonly [
  database: Pick<CoreDatabaseExecutor, 'transaction'>,
  input: {
    readonly admittedRevision: string;
    readonly basis: StaffAccessMemoBasis;
    readonly enrollment: DatabaseIdentityEnrollment;
    readonly row: PersistReadEvidenceInput;
  },
];

/** The governed opening and the fence observation of the evidence transaction, in that order. */
const openAndObserve = (transaction: CoreTransaction, input: SettleArguments[1]) =>
  openGovernedTransaction(transaction, input.row.scope, input.enrollment, {
    expectedRevision: input.admittedRevision,
    kind: 'read',
  }).pipe(
    Effect.mapError((cause) => new StaffAccessFenceRefused({ cause, reason: 'opening' })),
    Effect.flatMap((opening) =>
      observeStaffAccessSettlementFence(transaction, input.row.scope).pipe(
        Effect.map((fence) => ({ fence, operationAt: opening.operationAt })),
      ),
    ),
  );

/** Why the observed fence does not serve the memo, or `undefined` when it does. */
const refusalOf = (
  fence: { readonly digest: string; readonly ready: boolean },
  operationAt: DateTime.Utc,
  basis: StaffAccessMemoBasis,
): StaffAccessFenceRefused['reason'] | undefined => {
  if (fence.digest !== basis.digest) {
    return 'moved';
  }
  if (!fence.ready) {
    return 'notReady';
  }
  return DateTime.isLessThan(operationAt, basis.endsAt) ? undefined : 'ended';
};

const evidenceFailure = (cause: unknown) =>
  Object.defineProperty(
    new ReadEvidencePersistenceError({
      code: 'read_evidence_persistence_failed',
      reason: 'Required read evidence could not be persisted',
    }),
    'cause',
    { configurable: true, value: cause },
  );

const asSettleFailure = (
  failure: ReadEvidencePersistenceError | StaffAccessFenceRefused,
): ReadEvidencePersistenceError | StaffAccessFenceRefused => failure;

export const settleStaffSearchEvidence = Effect.fn('StaffAccessFence.settleStaffSearchEvidence')(
  function* settleStaffSearchEvidence(...[database, input]: SettleArguments) {
    return yield* database
      .transaction((transaction) =>
        openAndObserve(transaction, input).pipe(
          Effect.flatMap(({ fence, operationAt }) => {
            const reason = refusalOf(fence, operationAt, input.basis);
            return reason === undefined
              ? persistReadEvidence(transaction, input.row).pipe(Effect.mapError(asSettleFailure))
              : new StaffAccessFenceRefused({ reason }).pipe(asSettleFailure, Effect.fail);
          }),
        ),
      )
      .pipe(
        beginWith('BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE'),
        recoverSqlTransactionError,
        Effect.catchIf(isSqlError, (cause) => cause.pipe(evidenceFailure, Effect.fail)),
      );
  },
);

/** The one evidence row of a search answered from a memoized admission, as the read's own row is written. */
export type StaffSearchEvidenceRow = PersistReadEvidenceInput;
