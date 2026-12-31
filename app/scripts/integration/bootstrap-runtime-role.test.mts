import { DATABASE_IDENTITIES, APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import type { PgClient } from '@effect/sql-pg';
import { Effect, Option } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { NodeCrypto } from '@effect/platform-node';
import { assert, expect, it } from 'effect-rstest';

import { findPostgresFailure } from '../../packages/core-runtime/src/database/postgres-failure.ts';

import { loadDatabaseIdentityConnections } from '../../packages/core-runtime/src/db/config.ts';
import { makeTestPgSession } from '../../packages/core-runtime/tests/support/database.ts';
import { RuntimeRoleBootstrapError, quoteIdentifier } from '../postgres/database-login-roles.mts';
import { manifestEntryForRole } from '../postgres/database-role-manifest.mts';
import {
  assertDatabaseRoleManifestComplete,
  assertExplicitRole,
  explicitEntries,
  grantExplicitRole,
  grantSharedRuntimeRole,
  grantTrustAuthority,
  legacySharedEntries,
  revokePublicStatementStatistics,
  tableGrantTarget,
} from '../postgres/runtime-role-bootstrap.mts';
import type { ExplicitManifestEntry } from '../postgres/runtime-role-bootstrap.mts';
import { PRICING_RUNTIME_ROUTINE_SIGNATURES, PRICING_RUNTIME_TABLE_GRANTS } from '../postgres/runtime-role-grants.mts';

const qualified = (relation: string): string => relation.split('.').map(quoteIdentifier).join('.');

/** Applies the database-local grant passes inside one transaction that is always rolled back. */
const rolledBack = <Value, Failure>(body: (session: PgClient.PgClient) => Effect.Effect<Value, Failure>) =>
  Effect.gen(function* rolledBackBootstrap() {
    const connections = yield* loadDatabaseIdentityConnections({ enrollment: APP_DATABASE_IDENTITY_ENROLLMENT });
    const session = yield* makeTestPgSession(connections.admin.connectionString);
    yield* session.unsafe('begin');
    return yield* Effect.gen(function* grantThenRun() {
      yield* revokePublicStatementStatistics(session);
      yield* Effect.forEach(legacySharedEntries, (entry) => grantSharedRuntimeRole(session, entry), { discard: true });
      yield* Effect.forEach(explicitEntries, (entry) => grantExplicitRole(session, entry), { discard: true });
      yield* grantTrustAuthority(session);
      return yield* body(session);
    }).pipe(Effect.ensuring(session.unsafe('rollback').pipe(Effect.ignore)));
  }).pipe(Effect.scoped);

const assertionFailure = (session: PgClient.PgClient, entry: ExplicitManifestEntry) =>
  assertExplicitRole(session, entry).pipe(
    Effect.flip,
    Effect.map(({ reason }) => reason),
  );

const entryWith = (predicate: (entry: ExplicitManifestEntry) => boolean): ExplicitManifestEntry => {
  const entry = explicitEntries.find(predicate);
  if (entry === undefined) {
    throw new Error('Expected a manifest entry for this probe');
  }
  return entry;
};

const isWholeTableSelect = ({ columns, privileges }: ExplicitManifestEntry['grants']['tables'][number]) =>
  privileges.includes('select') && columns?.select === undefined;

/** Small grant fixtures need explicit test URLs, not migrated owner tables or a workspace .env. */
const rolledBackGrantProbe = <Value, Failure>(body: (session: PgClient.PgClient) => Effect.Effect<Value, Failure>) =>
  Effect.gen(function* rolledBackProbe() {
    const connections = yield* loadDatabaseIdentityConnections({
      enrollment: APP_DATABASE_IDENTITY_ENROLLMENT,
      envPath: '/dev/null',
    });
    const session = yield* makeTestPgSession(connections.admin.connectionString);
    yield* session.unsafe('begin');
    return yield* body(session).pipe(Effect.ensuring(session.unsafe('rollback').pipe(Effect.orDie)));
  }).pipe(Effect.scoped);

const makeGrantProbeSession = Effect.gen(function* makeGrantProbeSessionEffect() {
  const connections = yield* loadDatabaseIdentityConnections({
    enrollment: APP_DATABASE_IDENTITY_ENROLLMENT,
    envPath: '/dev/null',
  });
  const crypto = yield* SecureRandom.SecureRandom;
  const database = `bootstrap_grants_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  const server = yield* makeTestPgSession(connections.admin.connectionString);
  yield* Effect.acquireRelease(server.unsafe(`create database ${database}`), () =>
    server.unsafe(`drop database ${database} with (force)`).pipe(Effect.orDie),
  );
  const url = new URL(connections.admin.connectionString);
  url.pathname = `/${database}`;
  return yield* makeTestPgSession(url.href);
});

const grantShared = (session: PgClient.PgClient) =>
  Effect.forEach(legacySharedEntries, (entry) => grantSharedRuntimeRole(session, entry), { discard: true });

const pricingAcls = (session: PgClient.PgClient) =>
  session.unsafe<{ acl: string | null; target: string }>(`
    select 'schema' as target, nspacl::text as acl from pg_namespace where nspname = 'pricing'
    union all
    select 'table:' || relname, relacl::text from pg_class where relnamespace = 'pricing'::regnamespace
    union all
    select 'column:' || c.relname || '.' || a.attname, a.attacl::text
      from pg_attribute a join pg_class c on c.oid = a.attrelid
      where c.relnamespace = 'pricing'::regnamespace and a.attacl is not null
    union all
    select 'routine:' || oid::regprocedure::text, proacl::text from pg_proc where pronamespace = 'pricing'::regnamespace
    order by 1`);

// Same starting ACLs and object identities on each side. Include PUBLIC, grant options, unrelated grantees
// and objects outside the manifest, not just effective access for the shared role.
const comparePricingGrants = (session: PgClient.PgClient, complete: boolean) =>
  session.withTransaction(
    Effect.gen(function* comparePricingAclSnapshots() {
      const tables = PRICING_RUNTIME_TABLE_GRANTS.filter(
        ({ table }) => complete || table === 'contractual_discount_action_invocation_receipts',
      );
      const routines = PRICING_RUNTIME_ROUTINE_SIGNATURES.filter(
        (signature) => complete || signature === 'pricing.assess_external_price_source_authority_v1(uuid,uuid,jsonb)',
      );
      for (const { table } of tables) {
        yield* session.unsafe(`create table if not exists pricing.${quoteIdentifier(table)} (id integer)`);
      }
      for (const signature of routines) {
        yield* session.unsafe(`create or replace function ${signature} returns integer language sql as 'select 1'`);
      }
      yield* session.unsafe('grant all on schema pricing to public, ontos_runtime');
      yield* session.unsafe('grant all on all tables in schema pricing to public, assortment_worker');
      yield* session.unsafe('grant all on all tables in schema pricing to ontos_runtime with grant option');
      yield* session.unsafe('grant execute on all functions in schema pricing to public, assortment_worker');
      yield* session.unsafe('grant execute on all functions in schema pricing to ontos_runtime with grant option');
      yield* session.unsafe(
        'grant update(id) on pricing.contractual_discount_action_invocation_receipts to ontos_runtime',
      );
      yield* session.unsafe('revoke all on pricing.unlisted from public, ontos_runtime');
      yield* session.unsafe('grant select on pricing.unlisted to ontos_runtime');
      yield* session.unsafe(
        'revoke all on function pricing.assess_external_price_source_authority_v1(text) from public, ontos_runtime',
      );

      yield* session.unsafe('savepoint original_grants');
      yield* session.unsafe('revoke all on schema pricing from public, ontos_runtime');
      yield* session.unsafe('grant usage on schema pricing to ontos_runtime');
      for (const { privileges, table } of tables) {
        const target = `pricing.${quoteIdentifier(table)}`;
        yield* session.unsafe(`revoke all on table ${target} from public, ontos_runtime`);
        yield* session.unsafe(`grant ${privileges.join(', ')} on table ${target} to ontos_runtime`);
      }
      for (const signature of routines) {
        yield* session.unsafe(`revoke all on function ${signature} from public, ontos_runtime`);
        yield* session.unsafe(`grant execute on function ${signature} to ontos_runtime`);
      }
      const sequential = yield* pricingAcls(session);
      yield* session.unsafe('rollback to savepoint original_grants');
      for (const pass of [1, 2]) {
        yield* grantShared(session);
        expect(yield* pricingAcls(session), `${complete ? 'full' : 'partial'} Pricing pass ${pass}`).toEqual(
          sequential,
        );
      }
    }),
  );

it.layer(NodeCrypto.layerSecureRandom, { excludeTestServices: true })((suite) => {
  suite.effect('preserves sequential Pricing ACLs across migrations, overloads, retries and a failed grant', () =>
    Effect.scoped(
      Effect.gen(function* pricingGrantParity() {
        const session = yield* makeGrantProbeSession;
        const grant = grantShared(session);
        yield* grant;
        expect(yield* session.unsafe("select to_regnamespace('pricing') is null as absent")).toEqual([
          { absent: true },
        ]);
        yield* session.unsafe('create schema pricing');
        yield* grant;
        expect(
          yield* session.unsafe("select has_schema_privilege('ontos_runtime', 'pricing', 'usage') as usable"),
        ).toEqual([{ usable: true }]);
        yield* session.unsafe('create table pricing.unlisted (id integer)');
        yield* session.unsafe(
          "create function pricing.assess_external_price_source_authority_v1(text) returns integer language sql as 'select 2'",
        );
        // A manifest name occupied by an index resolves in to_regclass but cannot receive a table grant.
        // The earlier schema changes must not survive the failed transaction.
        yield* session.unsafe('create index fees on pricing.unlisted (id)');
        yield* session.unsafe('grant all on schema pricing to public');
        const before = yield* pricingAcls(session);
        const failure = yield* session.withTransaction(grant).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(RuntimeRoleBootstrapError);
        expect(failure.reason).toBe('PostgreSQL runtime-role bootstrap query failed');
        expect(yield* pricingAcls(session)).toEqual(before);
        yield* session.unsafe('alter index pricing.fees rename to unlisted_index');
        yield* comparePricingGrants(session, false);
        yield* comparePricingGrants(session, true);
      }),
    ),
  );

  suite.effect('only retires Finance writes after the move and never reopens them on a later bootstrap', () =>
    Effect.scoped(
      Effect.gen(function* financeRecoveryGrants() {
        const session = yield* makeGrantProbeSession;
        const grant = grantShared(session);
        yield* grant;
        yield* session.unsafe('create schema finance_billing');
        yield* session.unsafe('create table finance_billing.finance_states (state jsonb)');
        yield* grant;
        const privileges = session.unsafe(`select rolname,
      has_table_privilege(oid, 'finance_billing.finance_states', 'SELECT') as readable,
      has_any_column_privilege(oid, 'finance_billing.finance_states', 'INSERT,UPDATE') or
      has_table_privilege(oid, 'finance_billing.finance_states', 'DELETE,TRUNCATE') as writable
      from pg_roles where rolname in ('ontos_runtime','assortment_worker') order by rolname`);
        expect(yield* privileges).toEqual([
          { readable: false, rolname: 'assortment_worker', writable: false },
          { readable: true, rolname: 'ontos_runtime', writable: true },
        ]);
        yield* session.unsafe('create table finance_billing.ledger_revisions (revision integer)');
        yield* session.unsafe('grant usage on schema finance_billing to assortment_worker');
        yield* session.unsafe('grant all on finance_billing.finance_states to assortment_worker, ontos_runtime');
        for (const pass of [1, 2]) {
          yield* grant;
          expect(yield* privileges, `pass ${pass}`).toEqual([
            { readable: true, rolname: 'assortment_worker', writable: false },
            { readable: true, rolname: 'ontos_runtime', writable: false },
          ]);
          expect(
            yield* session.unsafe(
              `select has_table_privilege('ontos_runtime','finance_billing.ledger_revisions','UPDATE') as writable`,
            ),
          ).toEqual([{ writable: true }]);
        }
      }),
    ),
  );
});

for (const columns of [
  undefined,
  { insert: ['present', 'future'], select: ['present', 'future'], update: ['future'] },
  { insert: ['missing'], select: ['missing'], update: ['missing'] },
] as const) {
  it.live(`matches sequential table and column ACLs with one GRANT: ${JSON.stringify(columns)}`, () =>
    rolledBackGrantProbe((session) =>
      Effect.gen(function* batchedTablePrivilegeParity() {
        const original = entryWith(() => true);
        const role = quoteIdentifier(original.identity.role);
        const table = 'core.bootstrap_batch_probe';
        const privileges = ['select', 'insert', 'update', 'delete'] as const;
        const tableGrantReason = 'Compare sequential and batched table grants';
        const entry: ExplicitManifestEntry = {
          grants: {
            ...original.grants,
            routines: [],
            schemas: ['core'],
            sequences: [],
            tables: [
              columns === undefined
                ? { privileges, reason: tableGrantReason, table }
                : { columns, privileges, reason: tableGrantReason, table },
            ],
          },
          identity: original.identity,
        };
        yield* session.unsafe(`create table ${table} (present text, future text)`);
        const snapshot = session.unsafe<{ column_name: string; grantable: boolean; privilege: string }>(
          `select '' as column_name, acl.is_grantable as grantable, acl.privilege_type as privilege
             from pg_catalog.pg_class as relation
             cross join lateral pg_catalog.aclexplode(relation.relacl) as acl
            where relation.oid = pg_catalog.to_regclass($1)
              and acl.grantee = (select oid from pg_catalog.pg_roles where rolname = $2)
           union all
           select attribute.attname, acl.is_grantable, acl.privilege_type
             from pg_catalog.pg_attribute as attribute
             cross join lateral pg_catalog.aclexplode(attribute.attacl) as acl
            where attribute.attrelid = pg_catalog.to_regclass($1)
              and acl.grantee = (select oid from pg_catalog.pg_roles where rolname = $2)
           order by 1, 3, 2`,
          [table, original.identity.role],
        );
        // Compare both sides from the same ACL state, before and after a column migration.
        for (const existingColumns of [['present'], ['present', 'future']]) {
          yield* session.unsafe('savepoint batch_parity');
          if (!existingColumns.includes('future')) {
            yield* session.unsafe(`alter table ${table} drop column future`);
          }
          for (const privilege of privileges) {
            const target = tableGrantTarget(privilege, columns, existingColumns);
            if (target !== undefined) {
              yield* session.unsafe(`grant ${target} on table ${table} to ${role}`);
            }
          }
          const sequential = yield* snapshot;
          yield* session.unsafe('rollback to savepoint batch_parity');
          if (!existingColumns.includes('future')) {
            yield* session.unsafe(`alter table ${table} drop column future`);
          }
          yield* grantExplicitRole(session, entry);
          expect(yield* snapshot).toEqual(sequential);
          yield* grantExplicitRole(session, entry);
          expect(yield* snapshot).toEqual(sequential);
          yield* session.unsafe('rollback to savepoint batch_parity');
          yield* session.unsafe('release savepoint batch_parity');
        }
      }),
    ),
  );
}

it.live('accepts the exact manifest privileges for every explicit role', () =>
  rolledBack((session) =>
    Effect.forEach(explicitEntries, (entry) => assertExplicitRole(session, entry), { discard: true }),
  ),
);

it.live('preserves shared-owner replay receipt permissions after both bootstrap grant passes', () =>
  rolledBack((session) =>
    Effect.gen(function* replayReceiptPrivileges() {
      const rows = yield* session.unsafe<{ schema_name: string; updatable: boolean; usable: boolean }>(
        `select namespace.nspname as schema_name,
                pg_catalog.has_table_privilege('ontos_runtime', relation.oid, 'UPDATE') as updatable,
                (pg_catalog.has_table_privilege('ontos_runtime', relation.oid, 'SELECT')
                 and pg_catalog.has_table_privilege('ontos_runtime', relation.oid, 'INSERT')
                 and pg_catalog.has_table_privilege('ontos_runtime', relation.oid, 'DELETE')) as usable
           from pg_catalog.pg_class as relation
           join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
          where relation.relname = 'gateway_assertion_redemptions'
            and namespace.nspname in ('catalog', 'inventory')
          order by namespace.nspname`,
      );
      expect(rows).toEqual([
        { schema_name: 'catalog', updatable: false, usable: true },
        { schema_name: 'inventory', updatable: false, usable: true },
      ]);
    }),
  ),
);

it.live('bootstraps pre-namespace auth bindings while final readiness rejects the incomplete migration', () =>
  rolledBack((session) =>
    Effect.gen(function* preNamespaceBindings() {
      const entry = entryWith(({ identity }) => identity.role === 'party_registry_runtime');
      yield* assertDatabaseRoleManifestComplete(session);
      yield* session.unsafe('savepoint pre_namespace_bindings');
      // These four columns were introduced by 20260916130129_auth-namespace-bindings.
      yield* session.unsafe(
        `alter table core.principal_auth_bindings
           drop column authentication_namespace_id,
           drop column binding_revision,
           drop column created_by_invocation_id,
           drop column last_transition_ref`,
      );
      yield* grantExplicitRole(session, entry);
      yield* assertExplicitRole(session, entry);
      const incomplete = yield* assertDatabaseRoleManifestComplete(session).pipe(Effect.flip);
      expect(incomplete.reason).toContain('core.principal_auth_bindings.authentication_namespace_id');
      expect(incomplete.reason).toContain('core.principal_auth_bindings.binding_revision');

      // An absent grant on an existing column must still fail the pre-migration assertion.
      yield* session.unsafe(
        'revoke select (principal_auth_binding_id) on core.principal_auth_bindings from party_registry_runtime',
      );
      expect(yield* assertionFailure(session, entry)).toContain(
        'core.principal_auth_bindings.principal_auth_binding_id:SELECT',
      );

      yield* session.unsafe('rollback to savepoint pre_namespace_bindings');
      yield* session.unsafe(
        'revoke select (authentication_namespace_id, binding_revision) on core.principal_auth_bindings from party_registry_runtime',
      );
      const missingGrants = yield* assertDatabaseRoleManifestComplete(session).pipe(Effect.flip);
      expect(missingGrants.reason).toContain('is missing manifest column privileges');
      yield* grantExplicitRole(session, entry);
      yield* assertDatabaseRoleManifestComplete(session);
    }),
  ),
);

it.live('keeps the shared runtime role out of every schema the manifest withholds', () =>
  rolledBack((session) =>
    Effect.all(
      legacySharedEntries.map(({ identity, revokedSchemas }) =>
        session
          .unsafe<{ grant: string }>(
            `select namespace.nspname || '.' || relation.relname || ':' || privilege as grant
             from pg_catalog.pg_class as relation
             join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
            cross join pg_catalog.unnest(array['SELECT','INSERT','UPDATE','DELETE','USAGE']) as privilege
            where namespace.nspname = any($2::text[])
              and case
                    when relation.relkind = 'S' then
                      privilege in ('SELECT', 'UPDATE', 'USAGE')
                      and pg_catalog.has_sequence_privilege($1, relation.oid, privilege)
                    when relation.relkind in ('r', 'p', 'v', 'm', 'f') then
                      privilege <> 'USAGE' and pg_catalog.has_table_privilege($1, relation.oid, privilege)
                    else false
                  end
           union all
           select namespace.nspname || ':USAGE'
             from pg_catalog.pg_namespace as namespace
            where namespace.nspname = any($2::text[])
              and pg_catalog.has_schema_privilege($1, namespace.oid, 'USAGE')`,
            [identity.role, `{${revokedSchemas.join(',')}}`],
          )
          .pipe(Effect.map((rows) => expect(rows.map(({ grant }) => grant)).toEqual([]))),
      ),
      { discard: true },
    ),
  ),
);

it.live('detects a missing manifest table privilege', () =>
  rolledBack((session) =>
    Effect.gen(function* missingTablePrivilege() {
      const entry = entryWith(({ grants }) => grants.tables.some(isWholeTableSelect));
      const table = entry.grants.tables.find(isWholeTableSelect)?.table ?? '';
      yield* session.unsafe(`revoke select on table ${qualified(table)} from ${quoteIdentifier(entry.identity.role)}`);
      expect(yield* assertionFailure(session, entry)).toContain(
        `is missing manifest table privileges: ${table}:SELECT`,
      );
    }),
  ),
);

it.live('detects a missing manifest sequence privilege', () =>
  rolledBack((session) =>
    Effect.gen(function* missingSequencePrivilege() {
      const entry = entryWith(({ grants }) => grants.sequences.length > 0);
      const [grant] = entry.grants.sequences;
      const privilege = grant?.privileges[0] ?? 'usage';
      yield* session.unsafe(
        `revoke ${privilege} on sequence ${qualified(grant?.sequence ?? '')} from ${quoteIdentifier(entry.identity.role)}`,
      );
      expect(yield* assertionFailure(session, entry)).toContain(
        `is missing manifest sequence privileges: ${grant?.sequence}:${privilege.toUpperCase()}`,
      );
    }),
  ),
);

it.live('detects a sequence privilege outside the manifest', () =>
  rolledBack((session) =>
    Effect.gen(function* extraSequencePrivilege() {
      const entry = entryWith(() => true);
      const granted = entry.grants.sequences.map(({ sequence }) => sequence);
      const [sequence] = yield* session.unsafe<{ name: string }>(
        `select namespace.nspname || '.' || relation.relname as name
           from pg_catalog.pg_class as relation
           join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
          where relation.relkind = 'S' and namespace.nspname = 'core'
            and namespace.nspname || '.' || relation.relname <> all($1::text[])
          order by 1
          limit 1`,
        [`{${granted.join(',')}}`],
      );
      expect(sequence).toBeDefined();
      yield* session.unsafe(
        `grant usage on sequence ${qualified(sequence?.name ?? '')} to ${quoteIdentifier(entry.identity.role)}`,
      );
      expect(yield* assertionFailure(session, entry)).toContain(
        `has sequence privileges outside its manifest: ${sequence?.name}:USAGE`,
      );
    }),
  ),
);

/**
 * The whole scope x object x grantee matrix shares one `rolledBack` bootstrap, which is the expensive
 * part. `alter default privileges` is transactional, so each variant runs behind its own savepoint and
 * the rollback to it is what keeps the next variant from passing on the previous variant's leftover
 * default grant. The variant is named in every assertion so a failure stays attributable.
 */
it.live('rejects every undeclared default privilege grant, across scope, object and grantee', () =>
  rolledBack((session) =>
    Effect.gen(function* defaultPrivilegeDrift() {
      const entry = entryWith(({ identity }) => identity.role === 'party_registry_runtime');
      for (const scope of ['', 'in schema core']) {
        for (const object of ['tables', 'sequences']) {
          for (const grantee of ['party_registry_runtime', 'public']) {
            const variant = `default ${object} grants ${scope || 'globally'} to ${grantee}`;
            yield* session.unsafe('savepoint default_privilege_variant');
            yield* session.unsafe(`alter default privileges ${scope} grant select on ${object} to ${grantee}`);
            // Reconciliation must not bless a latent grant merely because no table exists yet.
            yield* grantExplicitRole(session, entry);
            const reason = yield* assertionFailure(session, entry).pipe(
              // Reconciliation accepting the drift fails this effect rather than the expectation, and
              // the merged test's own name no longer says which variant was accepted, so name it here.
              Effect.mapError(() => new Error(`Reconciliation accepted ${variant}`)),
            );
            expect(reason, variant).toContain('has default privileges outside its manifest');
            yield* session.unsafe('rollback to savepoint default_privilege_variant');
            yield* session.unsafe('release savepoint default_privilege_variant');
          }
        }
      }
    }),
  ),
);

it.live('rejects ordinary default grants made by a different object creator', () =>
  rolledBack((session) =>
    Effect.gen(function* otherCreatorDefaults() {
      const entry = entryWith(({ identity }) => identity.role === 'party_registry_runtime');
      yield* session.unsafe(
        'alter default privileges for role ontos_runtime in schema core grant select on tables to public',
      );
      expect(yield* assertionFailure(session, entry)).toContain('ontos_runtime:core:r:SELECT');
    }),
  ),
);

it.live('every runtime login is denied changing protected logging defaults', () =>
  Effect.gen(function* runtimeSelfSettings() {
    const connections = yield* loadDatabaseIdentityConnections({ enrollment: APP_DATABASE_IDENTITY_ENROLLMENT });
    for (const { id, role } of DATABASE_IDENTITIES) {
      const connection = connections.runtime[id];
      assert.isOk(connection !== undefined, `The enrolled ${id} database connection must be present`);
      const session = yield* makeTestPgSession(connection.connectionString);
      // RESET of an absent setting is a harmless no-op. Configured bearer-role defaults must be protected too.
      const clauses = ['set log_parameter_max_length = -1'];
      if (manifestEntryForRole(role)?.roleSettings.includes('log_parameter_max_length=0') === true) {
        clauses.push('reset log_parameter_max_length');
      }
      for (const clause of clauses) {
        yield* session.unsafe('begin');
        yield* session.unsafe(`alter role ${quoteIdentifier(role)} ${clause}`).pipe(
          Effect.flip,
          Effect.map((failure) => expect(Option.getOrUndefined(findPostgresFailure(failure))?.code).toBe('42501')),
          Effect.ensuring(session.unsafe('rollback').pipe(Effect.orDie)),
        );
      }
    }
  }).pipe(Effect.scoped),
);

for (const relation of ['pg_stat_statements', 'pg_stat_statements_info']) {
  it.live(`removes PUBLIC SELECT on public.${relation} before exact role assertions`, () =>
    rolledBack((session) =>
      Effect.gen(function* statisticsPrivilegeDrift() {
        const [existing] = yield* session.unsafe<{ present: boolean }>(
          'select pg_catalog.to_regclass($1) is not null as present',
          [`public.${relation}`],
        );
        if (existing?.present !== true) {
          yield* session.unsafe(`create view public.${quoteIdentifier(relation)} as select 1 as probe`);
        }
        yield* session.unsafe(`grant select on public.${quoteIdentifier(relation)} to public`);
        const entry = entryWith(() => true);
        expect(yield* assertionFailure(session, entry)).toContain(`public.${relation}:SELECT`);
        yield* revokePublicStatementStatistics(session);
        yield* revokePublicStatementStatistics(session);
        yield* assertExplicitRole(session, entry);
      }),
    ),
  );
}

for (const [statement, missing] of [
  [
    'alter table contacts.gateway_assertion_redemptions rename to missing_redemptions_probe',
    'contacts.gateway_assertion_redemptions',
  ],
  [
    'alter sequence core.domain_event_tenant_sequence_no_seq rename to missing_sequence_probe',
    'core.domain_event_tenant_sequence_no_seq',
  ],
  [
    'drop function contacts.sweep_expired_gateway_assertion_redemptions(double precision, integer)',
    'contacts.sweep_expired_gateway_assertion_redemptions',
  ],
] as const) {
  it.live(`readiness rejects missing ${missing}`, () =>
    rolledBack((session) =>
      Effect.gen(function* missingRequiredObject() {
        yield* assertDatabaseRoleManifestComplete(session);
        yield* session.unsafe(statement);
        const failure = yield* assertDatabaseRoleManifestComplete(session).pipe(Effect.flip);
        expect(failure.reason).toContain('Required database role manifest objects are missing');
        expect(failure.reason).toContain(missing);
      }),
    ),
  );
}

it.live('readiness rejects an audience assigned to the worker identity', () =>
  rolledBack((session) =>
    Effect.gen(function* wrongAudience() {
      yield* session.unsafe(
        "update trust.gateway_audience_roles set role_name = 'party_registry_worker' where audience = 'party-registry'",
      );
      const failure = yield* assertDatabaseRoleManifestComplete(session).pipe(Effect.flip);
      expect(failure.reason).toContain(
        'exactly assortment -> assortment_runtime, party-registry -> party_registry_runtime',
      );
    }),
  ),
);
