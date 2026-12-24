import { PgClient } from '@effect/sql-pg';
import { getTableName, is, sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { getTableConfig, PgRole } from 'drizzle-orm/pg-core';
import type { PgPolicy } from 'drizzle-orm/pg-core';
import { Effect, Redacted, Schema } from 'effect';

import type { CatalogEntry } from '../src/db/catalog.ts';
import { compareApplicationCatalog } from '../src/db/catalog.ts';
import { CoreDatabase } from '../src/db/client.ts';
import { coreSearchDocumentConstraintMatches } from '../src/db/search-document-constraint.ts';
import { loadDatabaseConnectionPair } from '../src/db/config.ts';
import { ASSORTMENT_REQUEST_IDENTITY, SHARED_RUNTIME_IDENTITY } from '../src/db/database-identity-manifest.ts';
import type { DatabaseIdentityEnrollment } from '../src/db/database-identity-manifest.ts';
import { coreIdentityPolicyDescriptors } from '../src/db/identity-policies.ts';
import type { CoreIdentityPolicyDescriptor } from '../src/db/identity-policies.ts';
import {
  CORE_SCHEMA_NAME,
  actionInvocations,
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
  auditEvents,
  coreDatabaseSchema,
  dataAccessEvents,
  domainEvents,
  evidenceReferences,
  legalEntities,
  mediaAssetRenditions,
  mediaAssetDisposals,
  mediaAssets,
  mediaLinks,
  mediaPublicGrants,
  outboxAttempts,
  outboxDeliveries,
  outboxDeliveryResolutions,
  outboxMessages,
  principalAuthBindings,
  principals,
  searchIndexEntries,
  searchDerivedRepairJobs,
  searchLabelRefreshJobs,
  searchLabelSourceRevisions,
  searchProjectionGenerations,
  searchProjectionRebuilds,
  tenantModuleStateChanges,
  tenantModuleStates,
  tenantThemeAttachments,
  tenantThemes,
  tenants,
  workerCheckpoints,
} from '../src/db/schema.ts';

export class DatabaseVerificationError extends Schema.TaggedError<DatabaseVerificationError>()(
  'DatabaseVerificationError',
  {
    reason: Schema.String,
  },
) {}

const CatalogRowSchema = Schema.Struct({
  kind: Schema.Literals(['migration', 'table']),
  schema_name: Schema.String,
  table_name: Schema.Union([Schema.Null, Schema.String]),
});
type CatalogRow = typeof CatalogRowSchema.Type;

const RuntimeRoleRowSchema = Schema.Struct({
  rolbypassrls: Schema.Boolean,
  rolsuper: Schema.Boolean,
});
type RuntimeRoleRow = typeof RuntimeRoleRowSchema.Type;

const SHARED_ROLE = SHARED_RUNTIME_IDENTITY.role;

interface ExpectedPolicy {
  readonly command: 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
  readonly name: string;
  readonly permissive: 'PERMISSIVE' | 'RESTRICTIVE';
  readonly roles: readonly string[];
  readonly trustedLegalEntity: true | undefined;
  readonly trustedTenant: true | undefined;
  readonly using: PgPolicy['using'];
  readonly withCheck: PgPolicy['withCheck'];
}

type ExpectedCorePolicies = ReadonlyMap<string, readonly ExpectedPolicy[]>;

const POLICY_COMMANDS = { all: 'ALL', delete: 'DELETE', insert: 'INSERT', select: 'SELECT', update: 'UPDATE' } as const;
const policyRoles = (to: PgPolicy['to']): readonly string[] => {
  if (to === undefined) {
    return ['public'];
  }
  if (Array.isArray(to)) {
    return to.flatMap(policyRoles);
  }
  return [is(to, PgRole) ? to.name : to];
};

/** Tables whose RLS is enabled but not forced so the admin-owned migrations keep owner access. */
const DEDICATED_IDENTITY_RLS_TABLES = [
  'tenants',
  'tenant_module_states',
  'legal_entities',
  'principals',
  'principal_auth_bindings',
  'action_invocations',
  'audit_events',
  'data_access_events',
  'domain_events',
  'outbox_messages',
] as const;

/** Standalone linked policies do not appear in getTableConfig; combine the two sources explicitly. */
const corePolicyExpectations = (linkedPolicies: readonly CoreIdentityPolicyDescriptor[]): ExpectedCorePolicies =>
  new Map(
    Object.values(coreDatabaseSchema).map((table): [string, readonly ExpectedPolicy[]] => {
      const config = getTableConfig(table);
      const linked = linkedPolicies.filter((descriptor) => descriptor.table === table);
      const definitions: readonly CoreIdentityPolicyDescriptor[] = [
        ...config.policies.map((policy) => ({ policy, table })),
        ...linked,
      ];
      return [
        config.name,
        definitions.map((definition): ExpectedPolicy => ({
          command: POLICY_COMMANDS[definition.policy.for ?? 'all'],
          name: definition.policy.name,
          permissive: definition.policy.as === 'restrictive' ? 'RESTRICTIVE' : 'PERMISSIVE',
          roles: policyRoles(definition.policy.to),
          trustedLegalEntity: definition.trustedLegalEntity,
          trustedTenant: definition.trustedTenant,
          using: definition.policy.using,
          withCheck: definition.policy.withCheck,
        })),
      ];
    }),
  );

const policyIdentity = ({
  command,
  name,
  roles,
}: {
  readonly command: string;
  readonly name: string;
  readonly roles: readonly string[];
}): string => `${name}:${command}:${roles.toSorted().join('+')}`;

const policyClauseIdentity = (permissive: string, using: boolean, withCheck: boolean): string =>
  `${permissive}:${using}:${withCheck}`;

const matchesPolicyClauses = (
  expected: ExpectedPolicy | undefined,
  permissive: string,
  using: boolean,
  withCheck: boolean,
): boolean =>
  policyClauseIdentity(permissive, using, withCheck) ===
  policyClauseIdentity(expected?.permissive ?? '', expected?.using !== undefined, expected?.withCheck !== undefined);

const isUnsafeRuntimeRole = (role: RuntimeRoleRow | undefined): boolean =>
  role === undefined || role.rolsuper || role.rolbypassrls;

const verifyTypedQuery = <Result,>(
  tableName: string,
  query: () => Effect.Effect<Result, EffectDrizzleQueryError>,
): Effect.Effect<void, DatabaseVerificationError> =>
  query().pipe(
    Effect.mapError(
      () =>
        new DatabaseVerificationError({
          reason: `Typed verification failed for ${CORE_SCHEMA_NAME}.${tableName}`,
        }),
    ),
    Effect.asVoid,
  );

const verifyRuntimeRole = Effect.gen(function* verifyRuntimeRoleEffect() {
  const database = yield* CoreDatabase;
  const runtimeRole = yield* database.executor
    .execute<RuntimeRoleRow>(
      sql`
        select role.rolsuper, role.rolbypassrls
        from pg_catalog.pg_roles as role
        where role.rolname = current_user
      `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () =>
          new DatabaseVerificationError({
            reason: 'Unable to verify the PostgreSQL runtime role',
          }),
      ),
    );
  const [role] = runtimeRole;
  if (isUnsafeRuntimeRole(role)) {
    return yield* new DatabaseVerificationError({
      reason: 'The application runtime role must be non-superuser and must not bypass RLS',
    });
  }
  return yield* Effect.void;
});

const verifySearchIsolation = (expectedCorePolicies: ExpectedCorePolicies) =>
  Effect.gen(function* verifySearchIsolationEffect() {
    const database = yield* CoreDatabase;
    for (const tableName of [
      'search_index_entries',
      'search_projection_generations',
      'search_projection_rebuilds',
      'search_label_source_revisions',
      'search_label_refresh_jobs',
      'search_derived_repair_jobs',
    ]) {
      const searchIsolation = yield* database.executor
        .execute<{
          policy_names: string[];
          relforcerowsecurity: boolean;
          relrowsecurity: boolean;
        }>(
          sql`
        select
          relation.relrowsecurity,
          relation.relforcerowsecurity,
          coalesce(array_agg(policy.policyname::text order by policy.policyname)
            filter (where policy.policyname is not null), array[]::text[]) as policy_names
        from pg_catalog.pg_class as relation
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        left join pg_catalog.pg_policies as policy
          on policy.schemaname = namespace.nspname and policy.tablename = relation.relname
        where namespace.nspname = ${CORE_SCHEMA_NAME}
          and relation.relname = ${tableName}
        group by relation.relrowsecurity, relation.relforcerowsecurity
      `,
          'objects',
        )
        .pipe(
          Effect.mapError(
            () =>
              new DatabaseVerificationError({
                reason: 'Unable to verify Core Search tenant isolation',
              }),
          ),
        );
      const [searchIsolationRow] = searchIsolation;
      const expectedSearchPolicies = (expectedCorePolicies.get(tableName) ?? []).map(({ name }) => name).toSorted();
      if (
        searchIsolationRow === undefined ||
        !searchIsolationRow.relrowsecurity ||
        !searchIsolationRow.relforcerowsecurity ||
        searchIsolationRow.policy_names.length !== expectedSearchPolicies.length ||
        searchIsolationRow.policy_names.some((policy, index) => policy !== expectedSearchPolicies[index])
      ) {
        return yield* new DatabaseVerificationError({
          reason: 'Core Search must enforce forced tenant RLS with complete owner-operation policies',
        });
      }
    }
    const documentChecks = yield* database.executor
      .execute<{ definition: string; validated: boolean }>(
        sql`select pg_get_constraintdef(oid) as definition, convalidated as validated
        from pg_catalog.pg_constraint
        where conrelid = 'core.search_index_entries'::regclass
          and conname = 'core_search_index_entries_document_ck' and contype = 'c'`,
        'objects',
      )
      .pipe(
        Effect.mapError(
          () =>
            new DatabaseVerificationError({
              reason: 'Unable to verify the Core Search v2 document constraint',
            }),
        ),
      );
    const [documentCheck] = documentChecks;
    if (
      documentChecks.length !== 1 ||
      documentCheck === undefined ||
      !documentCheck.validated ||
      !coreSearchDocumentConstraintMatches(documentCheck.definition)
    ) {
      return yield* new DatabaseVerificationError({
        reason: 'Core Search requires the exact document and bounded aggregate constraint',
      });
    }
    return yield* Effect.void;
  });

const verifyApplicationCompositionAuthority = (
  table: typeof applicationCompositionAuthority | typeof applicationCompositionDurableWork,
  expectedRoles: readonly string[],
) =>
  Effect.gen(function* verifyApplicationCompositionAuthorityEffect() {
    const database = yield* CoreDatabase;
    const rows = yield* database.executor
      .execute<{
        can_assume_owner: boolean;
        policy_count: number;
        relrowsecurity: boolean;
        select_policy_count: number;
        select_privilege: boolean;
        write_privilege: boolean;
      }>(
        sql`
        select
          relation.relrowsecurity,
          (
            pg_has_role(current_user, relation.relowner, 'USAGE')
            or pg_has_role(current_user, relation.relowner, 'SET')
          ) as can_assume_owner,
          has_table_privilege(current_user, relation.oid, 'SELECT') as select_privilege,
          (
            has_table_privilege(current_user, relation.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
            or has_any_column_privilege(current_user, relation.oid, 'INSERT,UPDATE,REFERENCES')
          ) as write_privilege,
          count(policy.policyname)::integer as policy_count,
          count(policy.policyname) filter (
            where policy.policyname = ${`core_${getTableName(table)}_select`}
              and policy.cmd = 'SELECT'
              and policy.permissive = 'PERMISSIVE'
              and array(select role_name::text from unnest(policy.roles) as role_name order by 1) = array[${sql.join(
                expectedRoles.toSorted().map((role) => sql`${role}`),
                sql`, `,
              )}]::text[]
              and policy.qual = 'true'
              and policy.with_check is null
          )::integer as select_policy_count
        from pg_catalog.pg_class as relation
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        left join pg_catalog.pg_policies as policy
          on policy.schemaname = namespace.nspname and policy.tablename = relation.relname
        where namespace.nspname = ${CORE_SCHEMA_NAME}
          and relation.relname = ${getTableName(table)}
        group by relation.oid, relation.relrowsecurity, relation.relowner
      `,
        'objects',
      )
      .pipe(
        Effect.mapError(
          () =>
            new DatabaseVerificationError({
              reason: 'Unable to verify Application Composition publication authority',
            }),
        ),
      );
    const [authority] = rows;
    if (
      authority === undefined ||
      authority.can_assume_owner ||
      !authority.relrowsecurity ||
      !authority.select_privilege ||
      authority.write_privilege ||
      authority.policy_count !== 1 ||
      authority.select_policy_count !== 1
    ) {
      const details =
        authority === undefined
          ? 'table is missing'
          : `owner access=${authority.can_assume_owner}, RLS=${authority.relrowsecurity}, SELECT=${authority.select_privilege}, writes=${authority.write_privilege}, policies=${authority.policy_count}, valid SELECT policies=${authority.select_policy_count}`;
      return yield* new DatabaseVerificationError({
        reason: `Application runtimes must only read the admin-owned Application Composition authority (${getTableName(table)}: ${details})`,
      });
    }
    return yield* Effect.void;
  });

const verifyDurableWorkRoutine = Effect.gen(function* verifyDurableWorkRoutineEffect() {
  const database = yield* CoreDatabase;
  const rows = yield* database.executor
    .execute<{
      can_assume_owner: boolean;
      can_execute: boolean;
      fixed_search_path: boolean;
      security_definer: boolean;
    }>(
      sql`
    select routine.prosecdef as security_definer,
      routine.proconfig = array['search_path=pg_catalog, core']::text[] as fixed_search_path,
      has_function_privilege(current_user, routine.oid, 'EXECUTE') as can_execute,
      (pg_has_role(current_user, routine.proowner, 'USAGE') or pg_has_role(current_user, routine.proowner, 'SET')) as can_assume_owner
    from pg_catalog.pg_proc as routine
    where routine.oid = to_regprocedure('core.track_application_composition_durable_work(text,text,text,boolean)')
  `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () =>
          new DatabaseVerificationError({
            reason: 'Unable to verify Application Composition durable work tracking routine',
          }),
      ),
    );
  const [routine] = rows;
  if (
    routine === undefined ||
    routine.can_execute ||
    routine.can_assume_owner ||
    routine.security_definer ||
    !routine.fixed_search_path
  ) {
    return yield* new DatabaseVerificationError({
      reason:
        'Application Composition durable work tracking must only be callable by trusted administrator-owned triggers',
    });
  }
  return yield* Effect.void;
});

/** The database orders one Tenant's Domain Events for every writer; without this trigger nothing does. */
const verifyDomainEventOrder = Effect.gen(function* verifyDomainEventOrderEffect() {
  const database = yield* CoreDatabase;
  const rows = yield* database.executor
    .execute<{ readonly ordered: boolean }>(
      sql`
    select trigger.tgenabled = 'O'
        -- BEFORE INSERT FOR EACH ROW, unconditional.
        and trigger.tgtype = 7 and trigger.tgqual is null
        and routine.prosecdef and routine.proconfig = array['search_path=pg_catalog, pg_temp']::text[]
        and not has_function_privilege(current_user, routine.oid, 'EXECUTE') as ordered
    from pg_catalog.pg_trigger as trigger
    join pg_catalog.pg_proc as routine on routine.oid = trigger.tgfoid
    where trigger.tgrelid = to_regclass('core.domain_events') and trigger.tgname = 'core_domain_events_order'
      and routine.oid = to_regprocedure('core.order_domain_event()')
  `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () => new DatabaseVerificationError({ reason: 'Unable to verify the Domain Event order trigger' }),
      ),
    );
  if (rows[0]?.ordered !== true) {
    return yield* new DatabaseVerificationError({
      reason:
        'core.domain_events must order every insert through the administrator-owned trigger core_domain_events_order',
    });
  }
  return yield* Effect.void;
});

const hasEntityOrGlobalPredicate = (expression: string | null): boolean =>
  expression === null ||
  (expression.includes('trust.current_legal_entity_id()') &&
    (expression.match(/IS NULL/gu)?.length ?? 0) >= 2 &&
    (expression.match(/ OR /gu)?.length ?? 0) >= 2);

const verifyDedicatedIdentityPolicies = (
  expectedCorePolicies: ExpectedCorePolicies,
  requestRoles: ReadonlySet<string>,
) =>
  Effect.gen(function* verifyDedicatedIdentityPoliciesEffect() {
    const database = yield* CoreDatabase;
    const relations = yield* database.executor
      .execute<{ relforcerowsecurity: boolean; relname: string; relrowsecurity: boolean }>(
        sql`
        select relation.relname, relation.relrowsecurity, relation.relforcerowsecurity
        from pg_catalog.pg_class as relation
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        where namespace.nspname = ${CORE_SCHEMA_NAME}
          and relation.relname in (${sql.join(
            DEDICATED_IDENTITY_RLS_TABLES.map((table) => sql`${table}`),
            sql`, `,
          )})
      `,
        'objects',
      )
      .pipe(
        Effect.mapError(
          () => new DatabaseVerificationError({ reason: 'Unable to verify Core dedicated-identity row security' }),
        ),
      );
    const unprotected = DEDICATED_IDENTITY_RLS_TABLES.filter((table) => {
      const relation = relations.find(({ relname }) => relname === table);
      return relation === undefined || !relation.relrowsecurity || relation.relforcerowsecurity;
    });
    if (unprotected.length > 0) {
      return yield* new DatabaseVerificationError({
        reason: `Core tables must enable, and not force, row security: ${unprotected.join(', ')}`,
      });
    }
    const tables = [...expectedCorePolicies.keys()];
    const policies = yield* database.executor
      .execute<{
        cmd: string;
        permissive: string;
        policyname: string;
        qual: string | null;
        roles: string[];
        tablename: string;
        with_check: string | null;
      }>(
        sql`
        select policy.tablename::text as tablename, policy.policyname::text as policyname, policy.cmd, policy.permissive,
          array(select role_name::text from unnest(policy.roles) as role_name order by 1) as roles,
          policy.qual, policy.with_check
        from pg_catalog.pg_policies as policy
        where policy.schemaname = ${CORE_SCHEMA_NAME}
          and policy.tablename in (${sql.join(
            tables.map((table) => sql`${table}`),
            sql`, `,
          )})
      `,
        'objects',
      )
      .pipe(
        Effect.mapError(
          () => new DatabaseVerificationError({ reason: 'Unable to verify Core dedicated-identity policies' }),
        ),
      );
    for (const table of tables) {
      const expected = (expectedCorePolicies.get(table) ?? []).map(policyIdentity).toSorted();
      const actual = policies
        .flatMap((policy) =>
          policy.tablename === table
            ? [policyIdentity({ command: policy.cmd, name: policy.policyname, roles: policy.roles })]
            : [],
        )
        .toSorted();
      if (actual.length !== expected.length || actual.some((policy, index) => policy !== expected[index])) {
        return yield* new DatabaseVerificationError({
          reason: `Core ${table} policies must be exactly [${expected.join(', ')}], found [${actual.join(', ')}]`,
        });
      }
    }
    const expectedPolicies = [...expectedCorePolicies.values()].flat();
    for (const policy of policies) {
      const expected = expectedPolicies.find(({ name }) => name === policy.policyname);
      const predicate = `${policy.qual ?? ''} ${policy.with_check ?? ''}`;
      if (!matchesPolicyClauses(expected, policy.permissive, policy.qual !== null, policy.with_check !== null)) {
        return yield* new DatabaseVerificationError({
          reason: `Core policy ${policy.policyname} must retain its enrolled mode and predicate clauses`,
        });
      }
      if (
        expected?.trustedLegalEntity === true &&
        ![policy.qual, policy.with_check].every(hasEntityOrGlobalPredicate)
      ) {
        return yield* new DatabaseVerificationError({
          reason: `Core policy ${policy.policyname} must allow global rows and tenant-wide scope while checking sealed legal entity`,
        });
      }
      if (
        policy.roles.some((role) => requestRoles.has(role)) &&
        (predicate.includes('current_setting') ||
          (expected?.trustedTenant === true && !predicate.includes('trust.current_tenant_id()')))
      ) {
        return yield* new DatabaseVerificationError({
          reason: `Core policy ${policy.policyname} must read tenant scope only through trust.current_tenant_id()`,
        });
      }
    }
    return yield* Effect.void;
  });

const TRUST_TABLE_NAMES = ['scope_sealing_keys', 'gateway_audience_roles', 'gateway_scope_grants'] as const;
const TRUST_ROUTINE_SEARCH_PATH = 'search_path=pg_catalog, pg_temp';

const trustCatalogFailure = (reason: string): DatabaseVerificationError => new DatabaseVerificationError({ reason });

const verifyTrustAudience = (client: PgClient.PgClient, enrollment: DatabaseIdentityEnrollment) =>
  Effect.gen(function* verifyTrustAudienceEffect() {
    const audiences = yield* client
      .unsafe<{ audience: string; role_name: string }>(
        'select audience, role_name::text from trust.gateway_audience_roles order by audience',
      )
      .pipe(Effect.mapError(() => trustCatalogFailure('Unable to verify trust gateway audiences')));
    const expectedAudiences = enrollment.identities
      .flatMap(({ gatewayScopeAudiences, role, scopeAuthority }) =>
        scopeAuthority === 'gateway_grant'
          ? gatewayScopeAudiences.map((audience) => ({ audience, role_name: role }))
          : [],
      )
      .toSorted((left, right) => left.audience.localeCompare(right.audience));
    if (
      audiences.length !== expectedAudiences.length ||
      audiences.some(
        (audience, index) =>
          audience.audience !== expectedAudiences[index]?.audience ||
          audience.role_name !== expectedAudiences[index]?.role_name,
      )
    ) {
      const expectedNames = expectedAudiences
        .map(({ audience, role_name }) => `${audience} -> ${role_name}`)
        .join(', ');
      return yield* trustCatalogFailure(`trust.gateway_audience_roles must contain exactly [${expectedNames}]`);
    }
    return yield* Effect.void;
  });

/**
 * Verifies the trust schema as the migration administrator: only that session can see the sealing-key
 * count, and the routines must be owned by it.
 */
const verifyTrustCatalog = (enrollment: DatabaseIdentityEnrollment) =>
  Effect.gen(function* verifyTrustCatalogEffect() {
    const connections = yield* loadDatabaseConnectionPair().pipe(
      Effect.mapError((failure) => trustCatalogFailure(failure.reason)),
    );
    const client = yield* PgClient.makeClient({ url: Redacted.make(connections.admin.connectionString) }).pipe(
      Effect.mapError((cause) =>
        trustCatalogFailure(`Unable to connect as the PostgreSQL administrator: ${cause.message}`),
      ),
    );
    const query = <Row extends object>(text: string, values?: readonly string[]) =>
      client
        .unsafe<Row>(text, values)
        .pipe(Effect.mapError((cause) => trustCatalogFailure(`Unable to verify the trust catalog: ${cause.message}`)));
    const [schema] = yield* query<{ present: boolean }>(
      "select exists(select 1 from pg_catalog.pg_namespace where nspname = 'trust') as present",
    );
    if (schema?.present !== true) {
      return yield* trustCatalogFailure('PostgreSQL schema trust is missing');
    }
    for (const table of TRUST_TABLE_NAMES) {
      const [relation] = yield* query<{ foreign_grantees: number; present: boolean }>(
        `select pg_catalog.to_regclass($1) is not null as present,
         (select count(*)::int from pg_catalog.pg_class as relation
            cross join lateral pg_catalog.aclexplode(relation.relacl) as acl
           where relation.oid = pg_catalog.to_regclass($1) and acl.grantee <> relation.relowner) as foreign_grantees`,
        [`trust.${table}`],
      );
      if (relation?.present !== true || relation.foreign_grantees !== 0) {
        return yield* trustCatalogFailure(`trust.${table} must exist and grant nothing beyond its owner`);
      }
    }
    for (const routine of enrollment.trustRoutines) {
      const [row] = yield* query<{
        config: string[] | null;
        executors: string[];
        owned_by_admin: boolean;
        public_execute: boolean;
        security_definer: boolean;
      }>(
        `select routine.prosecdef as security_definer, routine.proconfig as config,
         routine.proowner = (select oid from pg_catalog.pg_roles where rolname = session_user) as owned_by_admin,
         exists (select 1 from pg_catalog.aclexplode(coalesce(routine.proacl, pg_catalog.acldefault('f', routine.proowner))) as acl
           where acl.grantee = 0 and acl.privilege_type = 'EXECUTE') as public_execute,
         array(select grantee.rolname::text
                 from pg_catalog.aclexplode(routine.proacl) as acl
                 join pg_catalog.pg_roles as grantee on grantee.oid = acl.grantee
                where acl.privilege_type = 'EXECUTE' and acl.grantee <> routine.proowner
                order by 1) as executors
        from pg_catalog.pg_proc as routine
       where routine.oid = pg_catalog.to_regprocedure($1)`,
        [routine.signature],
      );
      const expectedExecutors = routine.executableBy.toSorted();
      if (
        row === undefined ||
        row.security_definer !== routine.securityDefiner ||
        row.config?.length !== 1 ||
        row.config[0] !== TRUST_ROUTINE_SEARCH_PATH ||
        !row.owned_by_admin ||
        row.public_execute ||
        row.executors.length !== expectedExecutors.length ||
        row.executors.some((executor, index) => executor !== expectedExecutors[index])
      ) {
        return yield* trustCatalogFailure(
          `${routine.signature} must exist, be admin-owned, ${routine.securityDefiner ? '' : 'not '}be SECURITY DEFINER, pin ${TRUST_ROUTINE_SEARCH_PATH} and be executable only by [${expectedExecutors.join(', ')}]`,
        );
      }
    }
    yield* verifyTrustAudience(client, enrollment);
    const [keys] = yield* query<{ key_count: number }>(
      'select count(*)::int as key_count from trust.scope_sealing_keys',
    );
    if (keys?.key_count !== 1) {
      return yield* trustCatalogFailure('trust.scope_sealing_keys must hold exactly one sealing key');
    }
    return yield* Effect.void;
  }).pipe(Effect.scoped);

const verifyCatalog = Effect.gen(function* verifyCatalogEffect() {
  const database = yield* CoreDatabase;
  // Necessary migration-verification exception: Drizzle has no typed builder
  // for PostgreSQL catalog metadata. Values stay parameterized and the query is
  // covered by exact-set mismatch tests.
  const catalogResult = yield* database.executor
    .execute<CatalogRow>(
      sql`
        with application_tables as (
          select
            ${'table'}::text as kind,
            namespace.nspname as schema_name,
            relation.relname as table_name
          from pg_catalog.pg_namespace as namespace
          inner join pg_catalog.pg_class as relation
            on relation.relnamespace = namespace.oid
          where relation.relkind in (${'r'}, ${'p'})
            and namespace.nspname = ${CORE_SCHEMA_NAME}
        ),
        migration_bookkeeping as (
          select
            ${'migration'}::text as kind,
            namespace.nspname as schema_name,
            relation.relname as table_name
          from pg_catalog.pg_namespace as namespace
          inner join pg_catalog.pg_class as relation
            on relation.relnamespace = namespace.oid
          where relation.relkind = ${'r'}
            and namespace.nspname = ${'drizzle'}
            and relation.relname = ${'__drizzle_migrations_core'}
        )
        select kind, schema_name, table_name from application_tables
        union all
        select kind, schema_name, table_name from migration_bookkeeping
        order by kind, schema_name, table_name
      `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () =>
          new DatabaseVerificationError({
            reason: 'Unable to compare the PostgreSQL application catalog',
          }),
      ),
    );

  const entries: CatalogEntry[] = [];
  const migrationBookkeepingTables: string[] = [];

  for (const row of catalogResult) {
    if (row.kind === 'migration') {
      if (row.table_name !== null) {
        migrationBookkeepingTables.push(row.table_name);
      }
      continue;
    }

    if (row.table_name === null) {
      return yield* new DatabaseVerificationError({
        reason: `Catalog table ${row.schema_name} is missing its table name`,
      });
    }

    entries.push({
      kind: 'table',
      schemaName: row.schema_name,
      tableName: row.table_name,
    });
  }

  const expectedMigrationBookkeepingTables = ['__drizzle_migrations_core'];
  migrationBookkeepingTables.sort();

  if (
    migrationBookkeepingTables.length !== expectedMigrationBookkeepingTables.length ||
    migrationBookkeepingTables.some((tableName, index) => tableName !== expectedMigrationBookkeepingTables[index])
  ) {
    return yield* new DatabaseVerificationError({
      reason: `Expected Drizzle migration bookkeeping tables [${expectedMigrationBookkeepingTables.join(', ')}], found [${migrationBookkeepingTables.join(', ')}]`,
    });
  }

  const difference = compareApplicationCatalog(entries);

  if (difference.missing.length > 0 || difference.unexpected.length > 0) {
    return yield* new DatabaseVerificationError({
      reason: `Core catalog mismatch; missing=[${difference.missing.join(', ')}], unexpected=[${difference.unexpected.join(', ')}]`,
    });
  }
  return yield* Effect.void;
});

const EXPECTED_COMPOSITE_CONSTRAINTS = [
  'core_action_invocations_tenant_auth_binding_fk',
  'core_action_invocations_tenant_impersonator_fk',
  'core_action_invocations_tenant_legal_entity_fk',
  'core_action_invocations_tenant_principal_fk',
  'core_audit_events_tenant_auth_binding_fk',
  'core_audit_events_tenant_impersonator_fk',
  'core_audit_events_tenant_invocation_fk',
  'core_audit_events_tenant_legal_entity_fk',
  'core_audit_events_tenant_principal_fk',
  'core_auth_bindings_tenant_principal_fk',
  'core_data_access_events_tenant_auth_binding_fk',
  'core_data_access_events_tenant_impersonator_fk',
  'core_data_access_events_tenant_invocation_fk',
  'core_data_access_events_tenant_legal_entity_fk',
  'core_data_access_events_tenant_principal_fk',
  'core_domain_events_tenant_invocation_fk',
  'core_domain_events_tenant_legal_entity_fk',
  'core_evidence_tenant_asset_fk',
  'core_evidence_tenant_audit_fk',
  'core_evidence_tenant_data_access_fk',
  'core_evidence_tenant_domain_event_fk',
  'core_evidence_tenant_invocation_fk',
  'core_evidence_tenant_legal_entity_fk',
  'core_media_asset_disposals_tenant_asset_fk',
  'core_media_asset_disposals_tenant_invocation_fk',
  'core_media_asset_disposals_tenant_principal_fk',
  'core_media_assets_tenant_legal_entity_fk',
  'core_media_asset_renditions_tenant_asset_fk',
  'core_media_assets_tenant_principal_fk',
  'core_media_links_tenant_asset_fk',
  'core_media_links_tenant_invocation_fk',
  'core_media_links_tenant_principal_fk',
  'core_media_public_grants_tenant_asset_fk',
  'core_module_state_changes_tenant_invocation_fk',
  'core_module_state_changes_tenant_principal_fk',
  'core_outbox_messages_tenant_domain_event_fk',
  'core_search_index_entries_tenant_legal_entity_fk',
  'core_search_label_refresh_jobs_tenant_legal_entity_fk',
  'core_search_label_source_revisions_tenant_legal_entity_fk',
  'core_tenant_theme_attachments_theme_fk',
].toSorted();

const EXPECTED_AUTH_CONSTRAINTS = [
  'core_auth_bindings_tenant_principal_fk',
  'core_auth_bindings_provider_ck',
  'core_auth_bindings_namespace_ck',
  'core_auth_bindings_subject_type_ck',
  'core_auth_bindings_subject_id_ck',
  'core_auth_bindings_status_ck',
  'core_auth_bindings_revision_ck',
  'core_auth_bindings_lifecycle_ck',
].toSorted();

const EXPECTED_AUTH_COLUMNS = [
  { columnName: 'authentication_namespace_id', dataType: 'text', isNullable: 'NO' },
  { columnName: 'provider', dataType: 'text', isNullable: 'NO' },
  { columnName: 'binding_revision', dataType: 'integer', isNullable: 'NO' },
  { columnName: 'provider_subject_id', dataType: 'text', isNullable: 'NO' },
  { columnName: 'created_by_invocation_id', dataType: 'uuid', isNullable: 'YES' },
  { columnName: 'last_transition_ref', dataType: 'uuid', isNullable: 'YES' },
] as const;

const EXPECTED_AUTH_INDEXES = [
  {
    columns: ['tenant_id', 'principal_auth_binding_id'],
    name: 'core_auth_bindings_tenant_id_uk',
    predicate: null,
    unique: true,
  },
  {
    columns: ['tenant_id', 'authentication_namespace_id', 'subject_type', 'provider_subject_id'],
    name: 'core_auth_bindings_namespace_subject_uk',
    predicate: null,
    unique: true,
  },
  {
    columns: ['provider', 'subject_type', 'provider_subject_id'],
    name: 'core_auth_bindings_api_key_subject_global_uk',
    predicate: `subject_type = 'api_key'`,
    unique: true,
  },
  {
    columns: ['principal_id'],
    name: 'core_auth_bindings_principal_idx',
    predicate: null,
    unique: false,
  },
] as const;

const normalizeIndexPredicate = (predicate: string | null): string | null =>
  predicate === null
    ? null
    : predicate
        .replaceAll('"', '')
        .replaceAll('(', '')
        .replaceAll(')', '')
        .replaceAll('::text', '')
        .replaceAll(/\s+/gu, ' ')
        .trim()
        .toLowerCase();

const verifyCoreConstraints = Effect.gen(function* verifyCoreConstraintsEffect() {
  const database = yield* CoreDatabase;
  const constraintRows = yield* database.executor
    .execute<{ conname: string }>(
      sql`
        select constraint_record.conname
        from pg_catalog.pg_constraint as constraint_record
        inner join pg_catalog.pg_namespace as namespace
          on namespace.oid = constraint_record.connamespace
        where namespace.nspname = ${CORE_SCHEMA_NAME}
        order by constraint_record.conname
      `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () =>
          new DatabaseVerificationError({
            reason: 'Unable to verify same-tenant constraints',
          }),
      ),
    );
  const presentCompositeConstraints = constraintRows
    .flatMap(({ conname }) => (EXPECTED_COMPOSITE_CONSTRAINTS.includes(conname) ? [conname] : []))
    .toSorted();
  if (
    presentCompositeConstraints.length !== EXPECTED_COMPOSITE_CONSTRAINTS.length ||
    presentCompositeConstraints.some((name, index) => name !== EXPECTED_COMPOSITE_CONSTRAINTS[index])
  ) {
    return yield* new DatabaseVerificationError({
      reason: 'Required composite same-tenant constraints are missing',
    });
  }

  const actualAuthConstraints = constraintRows
    .flatMap(({ conname }) => (conname.startsWith('core_auth_bindings_') ? [conname] : []))
    .toSorted();
  if (
    actualAuthConstraints.length !== EXPECTED_AUTH_CONSTRAINTS.length ||
    actualAuthConstraints.some((name, index) => name !== EXPECTED_AUTH_CONSTRAINTS[index])
  ) {
    return yield* new DatabaseVerificationError({
      reason: 'Core authentication binding constraints are missing or unexpected',
    });
  }
  return yield* Effect.void;
});

const verifyAuthBindingColumns = Effect.gen(function* verifyAuthBindingColumnsEffect() {
  const database = yield* CoreDatabase;
  const authColumnRows = yield* database.executor
    .execute<{
      column_default: string | null;
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      sql`
        select column_name, is_nullable, data_type, column_default
        from information_schema.columns
        where table_schema = ${CORE_SCHEMA_NAME}
          and table_name = ${getTableName(principalAuthBindings)}
        order by ordinal_position
      `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () =>
          new DatabaseVerificationError({
            reason: 'Unable to verify Core authentication binding columns',
          }),
      ),
    );
  const authColumns = new Map(authColumnRows.map((row) => [row.column_name, row]));
  const requiredColumnsMatch = EXPECTED_AUTH_COLUMNS.every(({ columnName, dataType, isNullable }) => {
    const column = authColumns.get(columnName);
    return column !== undefined && column.data_type === dataType && column.is_nullable === isNullable;
  });
  const namespaceColumn = authColumns.get('authentication_namespace_id');
  const revisionColumn = authColumns.get('binding_revision');
  const normalizedRevisionDefault = revisionColumn?.column_default
    ?.replaceAll('::integer', '')
    .replaceAll('(', '')
    .replaceAll(')', '')
    .trim();
  if (!requiredColumnsMatch || namespaceColumn?.column_default !== null || normalizedRevisionDefault !== '1') {
    return yield* new DatabaseVerificationError({
      reason:
        'Core authentication binding namespace, revision, or subject columns have incompatible nullability or types',
    });
  }
  return yield* Effect.void;
});

const verifyAuthBindingIndexes = Effect.gen(function* verifyAuthBindingIndexesEffect() {
  const database = yield* CoreDatabase;
  const authIndexRows = yield* database.executor
    .execute<{
      column_names: string[];
      index_name: string;
      is_unique: boolean;
      predicate: string | null;
    }>(
      sql`
        select
          index_relation.relname as index_name,
          index_record.indisunique as is_unique,
          max(pg_get_expr(index_record.indpred, index_record.indrelid)) as predicate,
          coalesce(
            array_agg(attribute.attname::text order by index_key.ordinality)
              filter (where attribute.attname is not null),
            array[]::text[]
          ) as column_names
        from pg_catalog.pg_class as table_relation
        inner join pg_catalog.pg_namespace as table_namespace
          on table_namespace.oid = table_relation.relnamespace
        inner join pg_catalog.pg_index as index_record
          on index_record.indrelid = table_relation.oid
        inner join pg_catalog.pg_class as index_relation
          on index_relation.oid = index_record.indexrelid
        cross join lateral unnest(index_record.indkey) with ordinality as index_key(attnum, ordinality)
        left join pg_catalog.pg_attribute as attribute
          on attribute.attrelid = table_relation.oid and attribute.attnum = index_key.attnum
        where table_namespace.nspname = ${CORE_SCHEMA_NAME}
          and table_relation.relname = ${getTableName(principalAuthBindings)}
        group by index_relation.relname, index_record.indisunique, index_record.indrelid
        order by index_relation.relname
      `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () =>
          new DatabaseVerificationError({
            reason: 'Unable to verify Core authentication binding indexes',
          }),
      ),
    );
  const namedAuthIndexRows = authIndexRows.filter(({ index_name }) => index_name.startsWith('core_auth_bindings_'));
  const expectedAuthIndexNames = EXPECTED_AUTH_INDEXES.map(({ name }) => name).toSorted();
  const actualAuthIndexNames = namedAuthIndexRows.map(({ index_name }) => index_name).toSorted();
  if (
    actualAuthIndexNames.length !== expectedAuthIndexNames.length ||
    actualAuthIndexNames.some((name, index) => name !== expectedAuthIndexNames[index])
  ) {
    return yield* new DatabaseVerificationError({
      reason: 'Core authentication binding indexes are missing or unexpected',
    });
  }

  const authIndexes = new Map(namedAuthIndexRows.map((row) => [row.index_name, row]));
  const mismatchedAuthIndex = EXPECTED_AUTH_INDEXES.find((expectedIndex) => {
    const actualIndex = authIndexes.get(expectedIndex.name);
    return (
      actualIndex === undefined ||
      actualIndex.is_unique !== expectedIndex.unique ||
      actualIndex.column_names.length !== expectedIndex.columns.length ||
      actualIndex.column_names.some((name, index) => name !== expectedIndex.columns[index]) ||
      normalizeIndexPredicate(actualIndex.predicate) !== normalizeIndexPredicate(expectedIndex.predicate)
    );
  });
  if (mismatchedAuthIndex !== undefined) {
    return yield* new DatabaseVerificationError({
      reason: `Core authentication binding index ${mismatchedAuthIndex.name} is missing or incompatible`,
    });
  }
  return yield* Effect.void;
});

/** Builds lazy Core verification from explicit enrollment; the application owns CLI execution. */
export const verifyCoreDatabaseSchema = (enrollment: DatabaseIdentityEnrollment) => {
  const expectedCorePolicies = corePolicyExpectations(coreIdentityPolicyDescriptors(enrollment));
  const requestRoles = new Set(enrollment.owners.map(({ request }) => request.role));
  // The readers `core_application_composition_authority_select` names: Core's own logins and every owner's.
  const compositionAuthorityRoles = [
    SHARED_ROLE,
    ASSORTMENT_REQUEST_IDENTITY.role,
    ...enrollment.owners.flatMap(({ request, worker }) => [request.role, worker.role]),
  ];
  return Effect.gen(function* verifyCoreDatabaseSchemaEffect() {
    const database = yield* CoreDatabase;
    yield* verifyRuntimeRole;
    yield* verifyApplicationCompositionAuthority(applicationCompositionAuthority, compositionAuthorityRoles);
    yield* verifyApplicationCompositionAuthority(applicationCompositionDurableWork, [SHARED_ROLE]);
    yield* verifyDurableWorkRoutine;
    yield* verifyDomainEventOrder;
    yield* verifySearchIsolation(expectedCorePolicies);
    yield* verifyDedicatedIdentityPolicies(expectedCorePolicies, requestRoles);
    yield* verifyTrustCatalog(enrollment);
    yield* verifyCoreConstraints;
    yield* verifyAuthBindingColumns;
    yield* verifyAuthBindingIndexes;
    const typedQueries = [
      applicationCompositionAuthority,
      applicationCompositionDurableWork,
      tenants,
      legalEntities,
      principals,
      principalAuthBindings,
      tenantModuleStates,
      actionInvocations,
      tenantModuleStateChanges,
      tenantThemes,
      tenantThemeAttachments,
      auditEvents,
      dataAccessEvents,
      domainEvents,
      outboxMessages,
      outboxDeliveries,
      outboxAttempts,
      outboxDeliveryResolutions,
      mediaAssets,
      mediaAssetRenditions,
      mediaAssetDisposals,
      mediaLinks,
      mediaPublicGrants,
      evidenceReferences,
      searchIndexEntries,
      searchDerivedRepairJobs,
      searchLabelRefreshJobs,
      searchLabelSourceRevisions,
      searchProjectionGenerations,
      searchProjectionRebuilds,
      workerCheckpoints,
    ].map((table) => verifyTypedQuery(getTableName(table), () => database.executor.select().from(table).limit(0)));

    for (const query of typedQueries) {
      yield* query;
    }

    yield* verifyCatalog;

    return {
      tableCount: typedQueries.length,
    };
  });
};
