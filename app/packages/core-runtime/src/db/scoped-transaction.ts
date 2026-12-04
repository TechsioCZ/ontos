import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { pgPolicy } from 'drizzle-orm/pg-core';
import { Context, Effect, Option, Predicate, Redacted } from 'effect';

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
type OperationalScopeRawTransaction = Pick<CoreTransaction, 'delete' | 'execute' | 'insert' | 'select' | 'update'>;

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

interface OperationalScopeAuthority {
  readonly install: (scope: OperationalScope) => Effect.Effect<void, OperationContextUnavailable>;
  readonly verify: Effect.Effect<Option.Option<SettingRow>, OperationContextUnavailable>;
}

interface ScopeVerificationRow extends SettingRow {
  readonly role: string;
}

const readSettingRow = (statement: SQL, transaction: OperationalScopeRawTransaction) =>
  transaction.execute<SettingRow>(statement, 'objects').pipe(
    Effect.mapError(operationContextUnavailable),
    Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
  );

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
        return Effect.succeed(Option.none<SettingRow>());
      }
      const identityAuthority =
        DATABASE_IDENTITIES.find((candidate) => candidate.role === row.role)?.scopeAuthority ?? 'session_setting';
      return identityAuthority === authority
        ? Effect.succeed(Option.some<SettingRow>({ legal_entity_id: row.legal_entity_id, tenant_id: row.tenant_id }))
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
  verify: readVerifiedScope(
    sql`
      select
        current_user::text as role,
        current_setting('ontos.tenant_id', true) as tenant_id,
        current_setting('ontos.legal_entity_id', true) as legal_entity_id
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
  verify: readVerifiedScope(
    sql`select current_user::text as role, coalesce(trust.current_tenant_id()::text, '') as tenant_id, coalesce(trust.current_legal_entity_id()::text, '') as legal_entity_id`,
    transaction,
    'gateway_grant',
  ),
});

interface CurrentDatabaseRoleRow extends Record<string, unknown> {
  readonly role: string;
}

const operationalScopeAuthority = Effect.fn('OperationalScope.resolveDatabaseAuthority')(
  function* operationalScopeAuthority(
    transaction: OperationalScopeRawTransaction,
    scope: OperationalScope,
  ): Effect.fn.Return<OperationalScopeAuthority, OperationContextUnavailable> {
    const rows = yield* transaction
      .execute<CurrentDatabaseRoleRow>(sql`select current_user::text as role`, 'objects')
      .pipe(Effect.mapError(operationContextUnavailable));
    const [row] = rows;
    if (rows.length !== 1 || row === undefined || !Predicate.isString(row.role) || row.role.length === 0) {
      return yield* operationContextUnavailable();
    }
    const authority =
      DATABASE_IDENTITIES.find((candidate) => candidate.role === row.role)?.scopeAuthority ?? 'session_setting';
    if (authority === 'session_setting') {
      return sessionSettingScopeAuthority(transaction);
    }
    if (authority === 'none') {
      return yield* operationContextUnavailable();
    }
    const scopeAssertion = readVerifiedGatewayScopeAssertion(scope);
    if (
      scopeAssertion === undefined ||
      !Option.contains(gatewayScopeGrantRoleForAudience(scopeAssertion.audience), row.role)
    ) {
      return yield* operationContextUnavailable();
    }
    return gatewayGrantScopeAuthority(transaction, scopeAssertion);
  },
);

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
      installedAuthority === undefined ? Effect.fail(operationContextUnavailable()) : installedAuthority.verify,
    ),
  };
};

export const installOperationalScopeFromTransactionService = Effect.fn('installOperationalScopeFromTransactionService')(
  function* installOperationalScopeFromTransactionServiceEffect(scope: OperationalScope) {
    const transaction = yield* OperationalScopeTransaction;
    yield* transaction.install(scope);
    const setting = yield* transaction.verify;
    if (
      Option.isNone(setting) ||
      setting.value.tenant_id !== scope.tenantId ||
      setting.value.legal_entity_id !== (scope.legalEntityId ?? '')
    ) {
      return yield* operationContextUnavailable();
    }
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

/**
 * Tenant policies for `ontos_runtime`, which installs its own scope through session settings. They
 * isolate correct code, not a compromised process; a role whose scope must come from Shell uses the
 * gateway-scoped helpers instead.
 */
export const tenantRlsPolicies = (prefix: string, tenantColumn: AnyPgColumn) =>
  operationalRlsPolicies(prefix, sessionTenantPredicate(tenantColumn), 'ontos_runtime');

/**
 * Tenant and legal-entity policies for `ontos_runtime`. A row is visible only when its legal entity
 * equals the selected one, so rows without a legal entity and requests without a selection see none.
 */
export const tenantLegalEntityRlsPolicies = (
  prefix: string,
  tenantColumn: AnyPgColumn,
  legalEntityColumn: AnyPgColumn,
) =>
  operationalRlsPolicies(prefix, sessionTenantLegalEntityPredicate(tenantColumn, legalEntityColumn), 'ontos_runtime');

/** Tenant policies for a request role whose scope comes only from a registered gateway grant. */
export const gatewayScopedTenantRlsPolicies = (prefix: string, tenantColumn: AnyPgColumn, role: string) =>
  operationalRlsPolicies(prefix, gatewayTenantPredicate(tenantColumn), role);

/**
 * Tenant and legal-entity policies for a request role whose scope comes only from a gateway grant.
 * An unselected scope sees the whole tenant; a selected one sees its legal entity and rows without one.
 */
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
