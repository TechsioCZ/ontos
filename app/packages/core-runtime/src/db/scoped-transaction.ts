import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { pgPolicy } from 'drizzle-orm/pg-core';
import { Context, Effect, Option, Predicate, Redacted, Schema } from 'effect';

import { readVerifiedGatewayScopeAssertion } from '../auth/system-principal-context-provenance.ts';
import type { GatewayScopeAssertion } from '../auth/system-principal-context-provenance.ts';
import type { OperationalScope } from '../operations/context.ts';
import { OperationContextUnavailable } from '../operations/errors.ts';
import { DATABASE_IDENTITIES, gatewayScopeGrantRoleForAudience } from './database-identities.ts';
import type { DatabaseScopeAuthority } from './database-identities.ts';
import { scopedRoutineInvokerFromTransaction } from './scoped-routine.ts';
import type { ScopedRoutineInvoker } from './scoped-routine.ts';
import type { CoreTransaction } from './types.ts';

const scopedTransaction: unique symbol = Symbol('@app/core-runtime/db/scoped-transaction');
type ScopedRoutineRawRow = Record<string, never>;
/** The statements a scope install needs from a driver transaction or a lifetime-bound executor over one. */
export type OperationalScopeRawTransaction = Pick<
  CoreTransaction,
  'delete' | 'execute' | 'insert' | 'select' | 'update'
>;

/** Private owner-factory capability. It is never supplied to an Action or read handler. */
export interface ScopedTransactionExecutor extends ScopedRoutineInvoker {
  readonly delete: CoreTransaction['delete'];
  readonly insert: CoreTransaction['insert'];
  /** Core-installed scope snapshot; owner readers bind their predicates to this transaction. */
  readonly scope: Readonly<Pick<OperationalScope, 'tenantId' | 'legalEntityId'>>;
  readonly [scopedTransaction]: true;
  readonly select: CoreTransaction['select'];
  readonly update: CoreTransaction['update'];
}

interface SettingRow extends Record<string, unknown> {
  readonly legal_entity_id: string;
  readonly tenant_id: string;
}

export interface OperationalScopeTransactionService {
  readonly delete: CoreTransaction['delete'];
  readonly insert: CoreTransaction['insert'];
  readonly install: (scope: OperationalScope) => Effect.Effect<void, OperationContextUnavailable>;
  readonly scopedRoutineInvoker: (scope: OperationalScope) => ScopedRoutineInvoker;
  readonly select: CoreTransaction['select'];
  readonly update: CoreTransaction['update'];
  readonly verify: Effect.Effect<Option.Option<SettingRow>, OperationContextUnavailable>;
}

export class OperationalScopeTransaction extends Context.Service<
  OperationalScopeTransaction,
  OperationalScopeTransactionService
>()('@app/core-runtime/db/scoped-transaction/OperationalScopeTransaction') {}

const operationContextUnavailable = (cause?: unknown) => {
  const failure = new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'The database operation scope could not be installed',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', {
      configurable: true,
      value: cause,
    });
  }
  return failure;
};

interface ScopeVerificationRow extends SettingRow {
  readonly role: string;
}

interface OperationalScopeAuthority {
  readonly install: (scope: OperationalScope) => Effect.Effect<void, OperationContextUnavailable>;
  /**
   * One statement after the install: the installed scope and the connected role, followed by `columns`
   * (further select-list items with a leading comma, and optionally a FROM clause). The row counts only
   * when the connected role installs scope through this authority.
   */
  readonly readBack: (columns: SQL) => Effect.Effect<Option.Option<ScopeVerificationRow>, OperationContextUnavailable>;
}

const readSettingRow = (statement: SQL, transaction: OperationalScopeRawTransaction) =>
  transaction.execute<SettingRow>(statement, 'objects').pipe(
    Effect.mapError(operationContextUnavailable),
    Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
  );

const scopeAuthorityOfRole = (role: string): DatabaseScopeAuthority =>
  DATABASE_IDENTITIES.find((candidate) => candidate.role === role)?.scopeAuthority ?? 'session_setting';

/**
 * Reads the installed scope together with the connected role. The scope counts only when that role's
 * database identity installs scope through `authority`; a gateway-grant role never trusts session
 * settings, and a role without scope authority never trusts either. Logins outside the runtime
 * identities (the migration admin) count as session-setting roles.
 */
const readVerifiedScope = (
  statement: SQL,
  transaction: OperationalScopeRawTransaction,
  authority: Exclude<DatabaseScopeAuthority, 'none'>,
) =>
  transaction.execute<ScopeVerificationRow>(statement, 'objects').pipe(
    Effect.mapError(operationContextUnavailable),
    Effect.flatMap(([row]) => {
      if (row === undefined) {
        return Effect.succeed(Option.none<ScopeVerificationRow>());
      }
      return scopeAuthorityOfRole(row.role) === authority
        ? Effect.succeed(Option.some(row))
        : Effect.fail(operationContextUnavailable());
    }),
  );

/** Session-setting authority used by the shared runtime and worker roles. */
const sessionSettingScopeAuthority = (transaction: OperationalScopeRawTransaction): OperationalScopeAuthority => ({
  install: (scope) =>
    transaction
      .execute(
        sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true), set_config('ontos.legal_entity_id', ${scope.legalEntityId ?? ''}, true)`,
        'objects',
      )
      .pipe(Effect.mapError(operationContextUnavailable), Effect.asVoid),
  readBack: (columns) =>
    readVerifiedScope(
      sql`
      select
        current_user::text as role,
        current_setting('ontos.tenant_id', true) as tenant_id,
        current_setting('ontos.legal_entity_id', true) as legal_entity_id${columns}
    `,
      transaction,
      'session_setting',
    ),
});

/** Establishes the gateway-grant scope and returns the tenant and legal entity the database derived. */
export const establishGatewayScopeStatement = (assertion: Redacted.Redacted): SQL =>
  sql`select established_tenant_id::text as tenant_id, coalesce(established_legal_entity_id::text, '') as legal_entity_id from trust.establish_gateway_scope(${Redacted.value(assertion)})`;

/**
 * Gateway-grant authority: the database derives the scope from the redeemed assertion that Shell
 * registered, so the request role never chooses its own tenant.
 */
const gatewayGrantScopeAuthority = (
  transaction: OperationalScopeRawTransaction,
  scopeAssertion: GatewayScopeAssertion,
): OperationalScopeAuthority => ({
  install: () =>
    readSettingRow(establishGatewayScopeStatement(scopeAssertion.assertion), transaction).pipe(Effect.asVoid),
  readBack: (columns) =>
    readVerifiedScope(
      sql`select current_user::text as role, coalesce(trust.current_tenant_id()::text, '') as tenant_id, coalesce(trust.current_legal_entity_id()::text, '') as legal_entity_id${columns}`,
      transaction,
      'gateway_grant',
    ),
});

/** A row of a statement that selected `current_user::text as role`, possibly beside other columns. */
export interface ConnectedRoleRow extends Record<string, unknown> {
  readonly role?: unknown;
}

/** The connected role exactly as one statement reported it: one row with a non-empty role name. */
export const requireConnectedDatabaseRole = (
  rows: readonly ConnectedRoleRow[],
): Effect.Effect<string, OperationContextUnavailable> => {
  const [row] = rows;
  return rows.length === 1 && row !== undefined && Predicate.isString(row.role) && row.role.length > 0
    ? Effect.succeed(row.role)
    : Effect.fail(operationContextUnavailable());
};

/** Chooses how `role` installs `scope`: session settings, or the gateway grant of the role's own audience. */
const operationalScopeAuthorityOfRole = (
  transaction: OperationalScopeRawTransaction,
  scope: OperationalScope,
  role: string,
): Effect.Effect<OperationalScopeAuthority, OperationContextUnavailable> => {
  const authority = scopeAuthorityOfRole(role);
  if (authority === 'session_setting') {
    return Effect.succeed(sessionSettingScopeAuthority(transaction));
  }
  if (authority === 'none') {
    return Effect.fail(operationContextUnavailable());
  }
  const scopeAssertion = readVerifiedGatewayScopeAssertion(scope);
  return scopeAssertion !== undefined &&
    Option.contains(gatewayScopeGrantRoleForAudience(scopeAssertion.audience), role)
    ? Effect.succeed(gatewayGrantScopeAuthority(transaction, scopeAssertion))
    : Effect.fail(operationContextUnavailable());
};

const operationalScopeAuthority = Effect.fn('OperationalScope.resolveDatabaseAuthority')(
  function* operationalScopeAuthority(
    transaction: OperationalScopeRawTransaction,
    scope: OperationalScope,
  ): Effect.fn.Return<OperationalScopeAuthority, OperationContextUnavailable> {
    const rows = yield* transaction
      .execute<ConnectedRoleRow>(sql`select current_user::text as role`, 'objects')
      .pipe(Effect.mapError(operationContextUnavailable));
    const role = yield* requireConnectedDatabaseRole(rows);
    return yield* operationalScopeAuthorityOfRole(transaction, scope, role);
  },
);

const settingOf = (row: ScopeVerificationRow): SettingRow => ({
  legal_entity_id: row.legal_entity_id,
  tenant_id: row.tenant_id,
});

const operationalScopeTransactionFromCoreTransaction = (
  transaction: OperationalScopeRawTransaction,
  scope: OperationalScope,
): OperationalScopeTransactionService => {
  let installedAuthority: OperationalScopeAuthority | undefined;
  return {
    delete: transaction.delete.bind(transaction),
    insert: transaction.insert.bind(transaction),
    install: Effect.fn('OperationalScopeTransaction.installActualRole')(function* installActualRole(requestedScope) {
      const authority = yield* operationalScopeAuthority(transaction, scope);
      yield* authority.install(requestedScope);
      installedAuthority = authority;
    }),
    scopedRoutineInvoker: (routineScope) =>
      scopedRoutineInvokerFromTransaction(
        (statement) => transaction.execute<ScopedRoutineRawRow>(statement, 'objects'),
        routineScope,
      ),
    select: transaction.select.bind(transaction),
    update: transaction.update.bind(transaction),
    verify: Effect.suspend(() =>
      installedAuthority === undefined
        ? Effect.fail(operationContextUnavailable())
        : installedAuthority.readBack(sql.empty()).pipe(Effect.map(Option.map(settingOf))),
    ),
  };
};

/** Exactly the requested tenant and legal entity (none reads back as ''). */
const settingMatchesScope = (setting: SettingRow, scope: OperationalScope) =>
  setting.tenant_id === scope.tenantId && setting.legal_entity_id === (scope.legalEntityId ?? '');

const scopedTransactionExecutor = (
  transaction: Pick<
    OperationalScopeTransactionService,
    'delete' | 'insert' | 'scopedRoutineInvoker' | 'select' | 'update'
  >,
  scope: OperationalScope,
): ScopedTransactionExecutor => {
  const routineInvoker = transaction.scopedRoutineInvoker(scope);
  return Object.freeze({
    delete: transaction.delete.bind(transaction),
    insert: transaction.insert.bind(transaction),
    invoke: routineInvoker.invoke,
    scope: Object.freeze(
      scope.legalEntityId === undefined
        ? { tenantId: scope.tenantId }
        : { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId },
    ),
    [scopedTransaction]: true as const,
    select: transaction.select.bind(transaction),
    update: transaction.update.bind(transaction),
  });
};

export const installOperationalScopeFromTransactionService = Effect.fn('installOperationalScopeFromTransactionService')(
  function* installOperationalScopeFromTransactionServiceEffect(scope: OperationalScope) {
    const transaction = yield* OperationalScopeTransaction;
    yield* transaction.install(scope);
    const setting = yield* transaction.verify;
    if (Option.isNone(setting) || !settingMatchesScope(setting.value, scope)) {
      return yield* operationContextUnavailable();
    }
    return scopedTransactionExecutor(transaction, scope);
  },
);

export const installOperationalScope = (
  transaction: OperationalScopeRawTransaction,
  scope: OperationalScope,
): Effect.Effect<ScopedTransactionExecutor, OperationContextUnavailable> =>
  installOperationalScopeFromTransactionService(scope).pipe(
    Effect.updateContext((context: Context.Context<never>) =>
      Context.add(
        context,
        OperationalScopeTransaction,
        operationalScopeTransactionFromCoreTransaction(transaction, scope),
      ),
    ),
  );

/**
 * What the governed opener reads in the scope read-back statement besides the scope: `columns` are further
 * select-list items with a leading comma (and optionally a FROM clause); `schema` decodes exactly those
 * columns and refuses any other.
 */
export interface ScopeReadBackObservation<Observed> {
  readonly columns: SQL;
  readonly schema: Schema.Decoder<Observed>;
}

/** A scope installed and read back by the governed opener, with what its read-back also observed. */
export interface GovernedOperationalScope<Observed> {
  readonly executor: ScopedTransactionExecutor;
  readonly observed: Observed;
}

/**
 * The scope steps of the governed transaction opener: the install through the authority of `role` (the
 * connected role the opener already read in its first statement), then ONE read-back statement that
 * verifies the installed scope under the role's own authority and also returns `observation`. Install and read-back stay two
 * statements: the read-back is what proves the install took effect for this role.
 */
export const installGovernedOperationalScope = Effect.fn('OperationalScope.installGoverned')(
  function* installGovernedOperationalScopeEffect<Observed>(
    transaction: OperationalScopeRawTransaction,
    scope: OperationalScope,
    role: string,
    observation: ScopeReadBackObservation<Observed>,
  ): Effect.fn.Return<GovernedOperationalScope<Observed>, OperationContextUnavailable> {
    const authority = yield* operationalScopeAuthorityOfRole(transaction, scope, role);
    yield* authority.install(scope);
    const readBack = yield* authority.readBack(observation.columns);
    if (Option.isNone(readBack) || !settingMatchesScope(readBack.value, scope)) {
      return yield* operationContextUnavailable();
    }
    const { legal_entity_id: _legalEntityId, role: _role, tenant_id: _tenantId, ...columns } = readBack.value;
    const observed = yield* Schema.decodeUnknownEffect(observation.schema, { onExcessProperty: 'error' })(columns).pipe(
      Effect.mapError(operationContextUnavailable),
    );
    const service = operationalScopeTransactionFromCoreTransaction(transaction, scope);
    return { executor: scopedTransactionExecutor(service, scope), observed };
  },
);

const operationalRlsPolicies = (prefix: string, predicate: SQL, role: string) =>
  [
    pgPolicy(`${prefix}_select`, {
      for: 'select',
      to: role,
      using: predicate,
    }),
    pgPolicy(`${prefix}_insert`, {
      for: 'insert',
      to: role,
      withCheck: predicate,
    }),
    pgPolicy(`${prefix}_update`, {
      for: 'update',
      to: role,
      using: predicate,
      withCheck: predicate,
    }),
    pgPolicy(`${prefix}_delete`, {
      for: 'delete',
      to: role,
      using: predicate,
    }),
  ] as const;

const sessionTenantPredicate = (tenantColumn: AnyPgColumn) =>
  sql`${tenantColumn} = nullif(current_setting('ontos.tenant_id', true), '')::uuid`;

const sessionTenantLegalEntityPredicate = (tenantColumn: AnyPgColumn, legalEntityColumn: AnyPgColumn) =>
  sql`${tenantColumn} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and ${legalEntityColumn} = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;

const gatewayTenantPredicate = (tenantColumn: AnyPgColumn) => sql`${tenantColumn} = (select trust.current_tenant_id())`;

const gatewayTenantLegalEntityPredicate = (tenantColumn: AnyPgColumn, legalEntityColumn: AnyPgColumn) =>
  sql`${tenantColumn} = (select trust.current_tenant_id()) and ((select trust.current_legal_entity_id()) is null or ${legalEntityColumn} is null or ${legalEntityColumn} = (select trust.current_legal_entity_id()))`;

export const tenantRlsPolicies = (prefix: string, tenantColumn: AnyPgColumn) =>
  operationalRlsPolicies(prefix, sessionTenantPredicate(tenantColumn), 'ontos_runtime');

export const tenantLegalEntityRlsPolicies = (
  prefix: string,
  tenantColumn: AnyPgColumn,
  legalEntityColumn: AnyPgColumn,
) =>
  operationalRlsPolicies(prefix, sessionTenantLegalEntityPredicate(tenantColumn, legalEntityColumn), 'ontos_runtime');

/** Tenant policies for a request role whose scope comes only from a registered gateway grant. */
export const gatewayScopedTenantRlsPolicies = (prefix: string, tenantColumn: AnyPgColumn, role: string) =>
  operationalRlsPolicies(prefix, gatewayTenantPredicate(tenantColumn), role);

/** Tenant and legal-entity policies for a request role whose scope comes only from a gateway grant. */
export const gatewayScopedTenantLegalEntityRlsPolicies = (
  prefix: string,
  tenantColumn: AnyPgColumn,
  legalEntityColumn: AnyPgColumn,
  role: string,
) => operationalRlsPolicies(prefix, gatewayTenantLegalEntityPredicate(tenantColumn, legalEntityColumn), role);

/** Read-only tenant policy for a worker role that installs scope through session settings. */
export const sessionScopedTenantReadRlsPolicy = (prefix: string, tenantColumn: AnyPgColumn, role: string) =>
  pgPolicy(`${prefix}_worker_select`, {
    for: 'select',
    to: role,
    using: sessionTenantPredicate(tenantColumn),
  });

/** Read-only tenant and legal-entity policy for a worker role that installs scope through session settings. */
export const sessionScopedTenantLegalEntityReadRlsPolicy = (
  prefix: string,
  tenantColumn: AnyPgColumn,
  legalEntityColumn: AnyPgColumn,
  role: string,
) =>
  pgPolicy(`${prefix}_worker_select`, {
    for: 'select',
    to: role,
    using: sessionTenantLegalEntityPredicate(tenantColumn, legalEntityColumn),
  });
