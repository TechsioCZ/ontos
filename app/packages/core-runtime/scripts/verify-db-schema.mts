// @effect-diagnostics processEnv:off globalConsole:off strictEffectProvide:off -- Existing compatibility boundary; expires: 2026-12-31.
import { PgClient } from '@effect/sql-pg';
import { getTableName, sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import type { CatalogEntry } from '../src/db/catalog.ts';
import { compareApplicationCatalog } from '../src/db/catalog.ts';
import { CoreDatabase, CoreDatabaseLive } from '../src/db/client.ts';
import { DatabaseConfigLive, loadDatabaseConnectionPair } from '../src/db/config.ts';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  PARTY_REGISTRY_REQUEST_IDENTITY,
  PARTY_REGISTRY_WORKER_IDENTITY,
  SHARED_RUNTIME_IDENTITY,
  TRUST_ROUTINES,
} from '../src/db/database-identities.ts';
import {
  CORE_SCHEMA_NAME,
  actionInvocations,
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
  auditEvents,
  dataAccessEvents,
  domainEvents,
  evidenceReferences,
  legalEntities,
  mediaAssets,
  mediaLinks,
  outboxAttempts,
  outboxDeliveries,
  outboxDeliveryResolutions,
  outboxMessages,
  principalAuthBindings,
  principals,
  searchIndexEntries,
  searchProjectionGenerations,
  searchProjectionInvalidations,
  searchProjectionRebuilds,
  searchRepresentationSources,
  searchRepresentations,
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredKeys,
  searchStructuredMembers,
  searchStructuredScopes,
  searchStructuredTypoTerms,
  tenantModuleStateChanges,
  tenantModuleStates,
  tenantThemeAttachments,
  tenantThemes,
  tenants,
  workerCheckpoints,
} from '../src/db/schema.ts';
import {
  STRUCTURED_MAX_RESOURCE_ID_BYTES,
  STRUCTURED_MAX_TITLE_BYTES,
  STRUCTURED_MAX_TITLE_KEY_BYTES,
} from '../src/search/structured/model.ts';

class DatabaseVerificationError extends Schema.TaggedError<DatabaseVerificationError>()('DatabaseVerificationError', {
  reason: Schema.String,
}) {}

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
const REQUEST_ROLE = PARTY_REGISTRY_REQUEST_IDENTITY.role;
const WORKER_ROLE = PARTY_REGISTRY_WORKER_IDENTITY.role;
const ASSORTMENT_ROLE = ASSORTMENT_REQUEST_IDENTITY.role;
const COMPOSITION_AUTHORITY_ROLES = [SHARED_ROLE, REQUEST_ROLE, WORKER_ROLE, ASSORTMENT_ROLE];

interface ExpectedPolicy {
  readonly command: 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
  readonly name: string;
  readonly roles: readonly string[];
  readonly trustedLegalEntity?: true;
  /** The policy must read the trusted tenant through trust.current_tenant_id(). */
  readonly trustedTenant?: true;
}

const sharedRuntimeAll = (table: string): ExpectedPolicy => ({
  command: 'ALL',
  name: `core_${table}_shared_runtime_all`,
  roles: [SHARED_ROLE],
});

const SEARCH_POLICY_COMMANDS = { delete: 'DELETE', insert: 'INSERT', select: 'SELECT', update: 'UPDATE' } as const;

const sharedSearchPolicies = (
  table: string,
  operations: readonly ('select' | 'insert' | 'update' | 'delete')[],
): readonly ExpectedPolicy[] =>
  operations.map((operation) => ({
    command: SEARCH_POLICY_COMMANDS[operation],
    name: `core_${table}_tenant_${operation}`,
    roles: [SHARED_ROLE],
  }));

const workerSearchPolicies = (table: string): readonly ExpectedPolicy[] => [
  { command: 'SELECT', name: `core_${table}_party_registry_worker_select`, roles: [WORKER_ROLE] },
  { command: 'INSERT', name: `core_${table}_party_registry_worker_insert`, roles: [WORKER_ROLE] },
  { command: 'UPDATE', name: `core_${table}_party_registry_worker_update`, roles: [WORKER_ROLE] },
];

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
  'search_structured_entries',
  'search_structured_typo_terms',
] as const;

const STRUCTURED_SEARCH_OPERATIONS = ['select', 'insert', 'update', 'delete'] as const;

/** Exact policy sets per Core table that the dedicated database identities depend on. */
const INVALIDATION_LEDGER = 'search_projection_invalidations';
const EXPECTED_CORE_POLICIES: ReadonlyMap<string, readonly ExpectedPolicy[]> = new Map(
  Object.entries({
    action_invocations: [
      sharedRuntimeAll('action_invocations'),
      {
        command: 'SELECT',
        name: 'core_action_invocations_party_registry_request_select',
        roles: [REQUEST_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'SELECT',
        name: 'core_action_invocations_assortment_request_select',
        roles: [ASSORTMENT_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'INSERT',
        name: 'core_action_invocations_party_registry_request_insert',
        roles: [REQUEST_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'INSERT',
        name: 'core_action_invocations_assortment_request_insert',
        roles: [ASSORTMENT_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'UPDATE',
        name: 'core_action_invocations_party_registry_request_update',
        roles: [REQUEST_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'UPDATE',
        name: 'core_action_invocations_assortment_request_update',
        roles: [ASSORTMENT_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      { command: 'SELECT', name: 'core_action_invocations_party_registry_worker_select', roles: [WORKER_ROLE] },
    ],
    audit_events: [
      sharedRuntimeAll('audit_events'),
      {
        command: 'SELECT',
        name: 'core_audit_events_party_registry_request_select',
        roles: [REQUEST_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'SELECT',
        name: 'core_audit_events_assortment_request_select',
        roles: [ASSORTMENT_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'INSERT',
        name: 'core_audit_events_party_registry_request_insert',
        roles: [REQUEST_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'INSERT',
        name: 'core_audit_events_assortment_request_insert',
        roles: [ASSORTMENT_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
    ],
    data_access_events: [
      sharedRuntimeAll('data_access_events'),
      {
        command: 'INSERT',
        name: 'core_data_access_events_party_registry_request_insert',
        roles: [REQUEST_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'INSERT',
        name: 'core_data_access_events_assortment_request_insert',
        roles: [ASSORTMENT_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
    ],
    domain_events: [
      sharedRuntimeAll('domain_events'),
      {
        command: 'INSERT',
        name: 'core_domain_events_party_registry_request_insert',
        roles: [REQUEST_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      {
        command: 'INSERT',
        name: 'core_domain_events_assortment_request_insert',
        roles: [ASSORTMENT_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      { command: 'SELECT', name: 'core_domain_events_party_registry_worker_select', roles: [WORKER_ROLE] },
      { command: 'UPDATE', name: 'core_domain_events_party_registry_worker_lock', roles: [WORKER_ROLE] },
    ],
    [INVALIDATION_LEDGER]: [
      ...sharedSearchPolicies(INVALIDATION_LEDGER, ['select', 'insert']),
      {
        command: 'SELECT',
        name: 'core_search_invalidations_party_registry_worker_select',
        roles: [WORKER_ROLE],
      },
      {
        command: 'INSERT',
        name: 'core_search_invalidations_party_registry_worker_insert',
        roles: [WORKER_ROLE],
      },
    ],
    legal_entities: [
      sharedRuntimeAll('legal_entities'),
      {
        command: 'SELECT',
        name: 'core_legal_entities_party_registry_request_select',
        roles: [REQUEST_ROLE],
        trustedTenant: true,
      },
      {
        command: 'SELECT',
        name: 'core_legal_entities_assortment_request_select',
        roles: [ASSORTMENT_ROLE],
        trustedTenant: true,
      },
      { command: 'SELECT', name: 'core_legal_entities_party_registry_worker_select', roles: [WORKER_ROLE] },
    ],
    outbox_messages: [
      sharedRuntimeAll('outbox_messages'),
      {
        command: 'INSERT',
        name: 'core_outbox_messages_party_registry_request_insert',
        roles: [REQUEST_ROLE],
        trustedTenant: true,
      },
      {
        command: 'INSERT',
        name: 'core_outbox_messages_assortment_request_insert',
        roles: [ASSORTMENT_ROLE],
        trustedTenant: true,
      },
      { command: 'SELECT', name: 'core_outbox_messages_party_registry_worker_select', roles: [WORKER_ROLE] },
      { command: 'UPDATE', name: 'core_outbox_messages_party_registry_worker_update', roles: [WORKER_ROLE] },
    ],
    principal_auth_bindings: [
      sharedRuntimeAll('principal_auth_bindings'),
      {
        command: 'SELECT',
        name: 'core_principal_auth_bindings_party_registry_request_select',
        roles: [REQUEST_ROLE],
        trustedTenant: true,
      },
      {
        command: 'SELECT',
        name: 'core_principal_auth_bindings_assortment_request_select',
        roles: [ASSORTMENT_ROLE],
        trustedTenant: true,
      },
    ],
    principals: [
      sharedRuntimeAll('principals'),
      {
        command: 'SELECT',
        name: 'core_principals_party_registry_request_select',
        roles: [REQUEST_ROLE],
        trustedTenant: true,
      },
      {
        command: 'SELECT',
        name: 'core_principals_assortment_request_select',
        roles: [ASSORTMENT_ROLE],
        trustedTenant: true,
      },
    ],
    search_index_entries: [
      ...sharedSearchPolicies('search_index_entries', ['select', 'insert', 'update', 'delete']),
      {
        command: 'SELECT',
        name: 'core_search_index_entries_party_registry_request_select',
        roles: [REQUEST_ROLE],
        trustedLegalEntity: true,
        trustedTenant: true,
      },
      ...workerSearchPolicies('search_index_entries'),
    ],
    search_projection_generations: [
      ...sharedSearchPolicies('search_projection_generations', ['select', 'insert', 'update']),
      ...workerSearchPolicies('search_projection_generations'),
    ],
    search_projection_rebuilds: [
      ...sharedSearchPolicies('search_projection_rebuilds', ['select', 'insert', 'update']),
      ...workerSearchPolicies('search_projection_rebuilds'),
    ],
    search_representation_sources: sharedSearchPolicies('search_representation_sources', [
      'select',
      'insert',
      'update',
    ]),
    search_representations: sharedSearchPolicies('search_representations', ['select', 'insert', 'update']),
    search_structured_codes: sharedSearchPolicies('search_structured_codes', STRUCTURED_SEARCH_OPERATIONS),
    search_structured_entries: sharedSearchPolicies('search_structured_entries', STRUCTURED_SEARCH_OPERATIONS),
    search_structured_keys: sharedSearchPolicies('search_structured_keys', STRUCTURED_SEARCH_OPERATIONS),
    search_structured_members: sharedSearchPolicies('search_structured_members', STRUCTURED_SEARCH_OPERATIONS),
    search_structured_scopes: sharedSearchPolicies('search_structured_scopes', STRUCTURED_SEARCH_OPERATIONS),
    search_structured_typo_terms: sharedSearchPolicies('search_structured_typo_terms', STRUCTURED_SEARCH_OPERATIONS),
    tenant_module_states: [
      sharedRuntimeAll('tenant_module_states'),
      {
        command: 'SELECT',
        name: 'core_tenant_module_states_party_registry_select',
        roles: [REQUEST_ROLE, WORKER_ROLE],
      },
      { command: 'SELECT', name: 'core_tenant_module_states_assortment_request_select', roles: [ASSORTMENT_ROLE] },
      { command: 'UPDATE', name: 'core_tenant_module_states_party_registry_worker_lock', roles: [WORKER_ROLE] },
    ],
    tenants: [
      sharedRuntimeAll('tenants'),
      { command: 'SELECT', name: 'core_tenants_party_registry_select', roles: [REQUEST_ROLE, WORKER_ROLE] },
      { command: 'SELECT', name: 'core_tenants_assortment_request_select', roles: [ASSORTMENT_ROLE] },
      {
        command: 'UPDATE',
        name: 'core_tenants_party_registry_request_lock',
        roles: [REQUEST_ROLE],
        trustedTenant: true,
      },
      {
        command: 'UPDATE',
        name: 'core_tenants_assortment_request_lock',
        roles: [ASSORTMENT_ROLE],
        trustedTenant: true,
      },
      { command: 'UPDATE', name: 'core_tenants_party_registry_worker_lock', roles: [WORKER_ROLE] },
    ],
  } satisfies Record<string, readonly ExpectedPolicy[]>),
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

const verifySearchIsolation = Effect.gen(function* verifySearchIsolationEffect() {
  const database = yield* CoreDatabase;
  for (const tableName of [
    'search_index_entries',
    'search_projection_generations',
    INVALIDATION_LEDGER,
    'search_projection_rebuilds',
    'search_representation_sources',
    'search_representations',
    'search_structured_codes',
    'search_structured_keys',
    'search_structured_members',
    'search_structured_scopes',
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
    const expectedSearchPolicies = (EXPECTED_CORE_POLICIES.get(tableName) ?? []).map(({ name }) => name).toSorted();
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

const STRUCTURED_SEARCH_ROUTINES = [
  'core.search_structured_candidates(uuid,bigint,tsquery)',
  'core.search_structured_typo_lookup(uuid,bigint,bigint[])',
] as const;
/** Tables the definer routines read as their owner; row security there is enabled but not forced. */
const STRUCTURED_SEARCH_DEFINER_TABLES = ['search_structured_entries', 'search_structured_typo_terms'] as const;
/** Identities outside the routines' contract: they must not reach EXECUTE by grant or membership. */
const STRUCTURED_SEARCH_DENIED_ROLES = [REQUEST_ROLE, WORKER_ROLE, ASSORTMENT_ROLE];

const sqlTextArray = (values: readonly string[]) =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

/**
 * The structured index reads its two GIN indexes only through tenant-checked definer routines. Each
 * routine must be owned by the owner of both definer tables (otherwise row security applies to it
 * and every structured query returns an empty set), the runtime must execute it without being able
 * to become that owner, and nobody but the owner and the shared runtime may hold EXECUTE.
 */
const verifyStructuredSearchRoutines = Effect.gen(function* verifyStructuredSearchRoutinesEffect() {
  const database = yield* CoreDatabase;
  const routines = yield* database.executor
    .execute<{ hardened: boolean; signature: string }>(
      sql`
        select signature,
          coalesce(routine.prosecdef
            and routine.provolatile = 's'
            and routine.proconfig = array['search_path=pg_catalog, pg_temp']::text[]
            and has_function_privilege(current_user, routine.oid, 'EXECUTE')
            and not has_function_privilege('public', routine.oid, 'EXECUTE')
            and not (
              pg_has_role(current_user, routine.proowner, 'USAGE')
              or pg_has_role(current_user, routine.proowner, 'SET')
            )
            and routine.proacl is not null
            and not exists (
              select 1
              from aclexplode(routine.proacl) as grant_record
              where grant_record.privilege_type = 'EXECUTE'
                and grant_record.grantee <> routine.proowner
                and grant_record.grantee is distinct from (
                  select role.oid from pg_catalog.pg_roles as role where role.rolname = ${SHARED_ROLE}
                )
            )
            and not exists (
              select 1
              from unnest(${sqlTextArray(STRUCTURED_SEARCH_DENIED_ROLES)}) as denied_role(role_name)
              where has_function_privilege(denied_role.role_name::name, routine.oid, 'EXECUTE')
            )
            and (
              select count(*)
              from pg_catalog.pg_class as relation
              inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
              where namespace.nspname = ${CORE_SCHEMA_NAME}
                and relation.relname = any(${sqlTextArray(STRUCTURED_SEARCH_DEFINER_TABLES)})
                and relation.relowner = routine.proowner
            ) = ${STRUCTURED_SEARCH_DEFINER_TABLES.length}, false) as hardened
        from unnest(${sqlTextArray(STRUCTURED_SEARCH_ROUTINES)}) as signature
        left join pg_catalog.pg_proc as routine on routine.oid = to_regprocedure(signature)
      `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () => new DatabaseVerificationError({ reason: 'Unable to verify Core structured search routines' }),
      ),
    );
  const unhardened = STRUCTURED_SEARCH_ROUTINES.filter(
    (signature) => routines.find((routine) => routine.signature === signature)?.hardened !== true,
  );
  if (unhardened.length > 0) {
    return yield* new DatabaseVerificationError({
      reason: `Core structured search routines must be stable, security definer, search-path pinned, owned by the owner of their tables, and executable by the owner and ${SHARED_ROLE} only: ${unhardened.join(', ')}`,
    });
  }
  return yield* Effect.void;
});

const hasEntityOrGlobalPredicate = (expression: string | null): boolean =>
  expression === null ||
  (expression.includes('trust.current_legal_entity_id()') &&
    (expression.match(/IS NULL/gu)?.length ?? 0) >= 2 &&
    (expression.match(/ OR /gu)?.length ?? 0) >= 2);

interface RepresentationPolicy {
  readonly cmd: string;
  readonly permissive: string;
  readonly qual: string | null;
  readonly tablename: string;
  readonly with_check: string | null;
}

const verifyDedicatedIdentityPolicies = (verifyRepresentationPolicy: (policy: RepresentationPolicy) => boolean) =>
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
    const tables = [...EXPECTED_CORE_POLICIES.keys()];
    const policies = yield* database.executor
      .execute<
        Pick<RepresentationPolicy, keyof RepresentationPolicy> & {
          policyname: string;
          roles: string[];
        }
      >(
        sql`
        select policy.tablename::text as tablename, policy.policyname::text as policyname, policy.cmd,
          policy.permissive,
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
      const expected = (EXPECTED_CORE_POLICIES.get(table) ?? []).map(policyIdentity).toSorted();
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
    const expectedPolicies = [...EXPECTED_CORE_POLICIES.values()].flat();
    for (const policy of policies) {
      const expected = expectedPolicies.find(({ name }) => name === policy.policyname);
      const predicate = `${policy.qual ?? ''} ${policy.with_check ?? ''}`;
      if (!verifyRepresentationPolicy(policy)) {
        return yield* new DatabaseVerificationError({
          reason: `Core policy ${policy.policyname} must enforce the exact representation source scope`,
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
        (policy.roles.includes(REQUEST_ROLE) || policy.roles.includes(ASSORTMENT_ROLE)) &&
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

/**
 * Verifies the trust schema as the migration administrator: only that session can see the sealing-key
 * count, and the routines must be owned by it.
 */
const verifyTrustCatalog = Effect.gen(function* verifyTrustCatalogEffect() {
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
  for (const routine of TRUST_ROUTINES) {
    const [row] = yield* query<{
      config: string[] | null;
      executors: string[];
      owned_by_admin: boolean;
      public_execute: boolean;
      security_definer: boolean;
    }>(
      `select routine.prosecdef as security_definer, routine.proconfig as config,
         routine.proowner = (select oid from pg_catalog.pg_roles where rolname = session_user) as owned_by_admin,
         pg_catalog.has_function_privilege('public', routine.oid, 'EXECUTE') as public_execute,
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
  const [keys] = yield* query<{ key_count: number }>('select count(*)::int as key_count from trust.scope_sealing_keys');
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
  'core_media_assets_tenant_legal_entity_fk',
  'core_media_assets_tenant_principal_fk',
  'core_media_links_tenant_asset_fk',
  'core_media_links_tenant_invocation_fk',
  'core_media_links_tenant_principal_fk',
  'core_module_state_changes_tenant_invocation_fk',
  'core_module_state_changes_tenant_principal_fk',
  'core_outbox_messages_tenant_domain_event_fk',
  'core_search_index_entries_structured_scope_fk',
  'core_search_index_entries_tenant_legal_entity_fk',
  'core_search_representations_source_fk',
  'core_search_structured_codes_tenant_entry_fk',
  'core_search_structured_entries_tenant_entry_fk',
  'core_search_structured_entries_tenant_scope_fk',
  'core_search_structured_keys_tenant_scope_fk',
  'core_search_structured_members_tenant_entry_fk',
  'core_search_structured_typo_terms_tenant_scope_fk',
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
    columns: ['provider', 'provider_subject_id'],
    name: 'core_auth_bindings_oauth_client_subject_global_uk',
    predicate: `subject_type = 'oauth_client'`,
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

const STRUCTURED_TENANT_PREDICATE = `tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid`;
/** Scopes additionally stay closed to the shared runtime for the Party Registry writer. */
const STRUCTURED_SCOPE_PREDICATE = `${STRUCTURED_TENANT_PREDICATE} and coalesce(nullif(writer_module_key, ''), source_module_key) <> '${PARTY_REGISTRY_REQUEST_IDENTITY.ownerModuleKey}'`;
const STRUCTURED_SCOPES_TABLE = 'search_structured_scopes';
const STRUCTURED_ENTRIES_TABLE = 'search_structured_entries';
const STRUCTURED_MEMBERS_TABLE = 'search_structured_members';
const STRUCTURED_KEYS_TABLE = 'search_structured_keys';
const STRUCTURED_CODES_TABLE = 'search_structured_codes';
const STRUCTURED_TYPO_TERMS_TABLE = 'search_structured_typo_terms';
const SEARCH_INDEX_ENTRIES_TABLE = 'search_index_entries';
const STRUCTURED_TABLE_PREDICATES: ReadonlyMap<string, string> = new Map([
  [STRUCTURED_CODES_TABLE, STRUCTURED_TENANT_PREDICATE],
  [STRUCTURED_ENTRIES_TABLE, STRUCTURED_TENANT_PREDICATE],
  [STRUCTURED_KEYS_TABLE, STRUCTURED_TENANT_PREDICATE],
  [STRUCTURED_MEMBERS_TABLE, STRUCTURED_TENANT_PREDICATE],
  [STRUCTURED_SCOPES_TABLE, STRUCTURED_SCOPE_PREDICATE],
  [STRUCTURED_TYPO_TERMS_TABLE, STRUCTURED_TENANT_PREDICATE],
]);
const TENANT_COLUMN = 'tenant_id';
const SCOPE_COLUMN = 'scope_id';
const ENTRY_COLUMN = 'entry_id';
const TSVECTOR_TYPE = 'tsvector';
const NUMERIC_ARRAY_TYPE = 'numeric[]';
const BTREE = 'btree';
const GIN = 'gin';
const RESOURCE_COLUMN = 'resource_id';
const TITLE_KEY_COLUMN = 'title_key';
const TITLE_SORT_COLUMN = 'title_sort';
const STRUCTURED_SCOPE_COLUMN = 'structured_scope_id';
const SEARCH_INDEX_ENTRY_COLUMN = 'search_index_entry_id';
const TENANT_SCOPE_COLUMNS = [TENANT_COLUMN, SCOPE_COLUMN];
const TENANT_SCOPE_ENTRY_COLUMNS = [TENANT_COLUMN, SCOPE_COLUMN, ENTRY_COLUMN];
/** Projection unit and generation, as both the scope and the index row carry them. */
const UNIT_GENERATION_COLUMNS = [
  'source_module_key',
  'source_resource_type',
  'writer_module_key',
  'projection_key',
  'slice_key',
  'generation_key',
];
/** An index key with a collation other than the database default is reported with this suffix. */
const INDEX_KEY_COLLATION_SEPARATOR = ' collate ';
const DEFAULT_COLLATION = 'default';
const byteOrderKey = (column: string): string => [column, 'C'].join(INDEX_KEY_COLLATION_SEPARATOR);
const FOREIGN_KEY_CASCADE = 'c';
const FOREIGN_KEY_NO_ACTION = 'a';
const ORDER_KEY_CHECK = 'core_search_structured_entries_order_key_ck';
const ORDER_KEY_CHECK_DEFINITION = `check (octet_length(${TITLE_KEY_COLUMN}) <= ${STRUCTURED_MAX_TITLE_KEY_BYTES.toString()} and octet_length(${TITLE_SORT_COLUMN}) <= ${STRUCTURED_MAX_TITLE_BYTES.toString()} and octet_length(${RESOURCE_COLUMN}) <= ${STRUCTURED_MAX_RESOURCE_ID_BYTES.toString()})`;

const ROLE_SPANS_COLUMN = 'role_spans';
const INTEGER_ARRAY_TYPE = 'integer[]';
const STRUCTURED_COLUMNS = [
  { column: 'lex_short', notNull: true, table: STRUCTURED_ENTRIES_TABLE, type: TSVECTOR_TYPE },
  { column: 'lex_full', notNull: true, table: STRUCTURED_ENTRIES_TABLE, type: TSVECTOR_TYPE },
  { column: TITLE_KEY_COLUMN, notNull: true, table: STRUCTURED_ENTRIES_TABLE, type: 'text' },
  { column: STRUCTURED_SCOPE_COLUMN, notNull: false, table: SEARCH_INDEX_ENTRIES_TABLE, type: 'bigint' },
  { column: 'product_metrics', notNull: true, table: STRUCTURED_ENTRIES_TABLE, type: NUMERIC_ARRAY_TYPE },
  { column: ROLE_SPANS_COLUMN, notNull: true, table: STRUCTURED_ENTRIES_TABLE, type: INTEGER_ARRAY_TYPE },
  { column: 'lexemes', notNull: false, table: STRUCTURED_MEMBERS_TABLE, type: TSVECTOR_TYPE },
  { column: 'metrics', notNull: true, table: STRUCTURED_MEMBERS_TABLE, type: NUMERIC_ARRAY_TYPE },
  { column: ROLE_SPANS_COLUMN, notNull: true, table: STRUCTURED_MEMBERS_TABLE, type: INTEGER_ARRAY_TYPE },
  { column: 'delete_keys', notNull: true, table: STRUCTURED_TYPO_TERMS_TABLE, type: 'bigint[]' },
] as const;

const COVERED_LEDGER_CHECK = 'core_search_projection_invalidations_covered_ck';

const STRUCTURED_INDEXES = [
  {
    columns: [TENANT_COLUMN, ...UNIT_GENERATION_COLUMNS.slice(0, -1), 'revision'],
    method: BTREE,
    name: 'core_search_projection_invalidations_revision_idx',
    table: INVALIDATION_LEDGER,
    unique: false,
  },
  {
    columns: [TENANT_COLUMN, ...UNIT_GENERATION_COLUMNS],
    method: BTREE,
    name: 'core_search_index_entries_generation_idx',
    table: SEARCH_INDEX_ENTRIES_TABLE,
    unique: false,
  },
  {
    columns: [TENANT_COLUMN, SEARCH_INDEX_ENTRY_COLUMN, STRUCTURED_SCOPE_COLUMN, 'source_resource_id'],
    method: BTREE,
    name: 'core_search_index_entries_structured_uk',
    table: SEARCH_INDEX_ENTRIES_TABLE,
    unique: true,
  },
  {
    columns: [...TENANT_SCOPE_COLUMNS, 'code_value'],
    method: BTREE,
    name: 'core_search_structured_codes_lookup_idx',
    table: STRUCTURED_CODES_TABLE,
    unique: false,
  },
  {
    columns: ['lex_full'],
    method: GIN,
    name: 'core_search_structured_entries_lex_gin',
    table: STRUCTURED_ENTRIES_TABLE,
    unique: false,
  },
  {
    columns: [
      ...TENANT_SCOPE_COLUMNS,
      byteOrderKey(TITLE_KEY_COLUMN),
      byteOrderKey(TITLE_SORT_COLUMN),
      byteOrderKey(RESOURCE_COLUMN),
    ],
    method: BTREE,
    name: 'core_search_structured_entries_order_idx',
    table: STRUCTURED_ENTRIES_TABLE,
    unique: false,
  },
  {
    columns: [...TENANT_SCOPE_COLUMNS, RESOURCE_COLUMN],
    method: BTREE,
    name: 'core_search_structured_entries_resource_uk',
    table: STRUCTURED_ENTRIES_TABLE,
    unique: true,
  },
  {
    columns: TENANT_SCOPE_ENTRY_COLUMNS,
    method: BTREE,
    name: 'core_search_structured_entries_scope_entry_uk',
    table: STRUCTURED_ENTRIES_TABLE,
    unique: true,
  },
  {
    columns: [...TENANT_SCOPE_COLUMNS, 'kind', 'facet_key', 'value_key', 'unit_key'],
    method: BTREE,
    name: 'core_search_structured_keys_uk',
    table: STRUCTURED_KEYS_TABLE,
    unique: true,
  },
  {
    columns: TENANT_SCOPE_ENTRY_COLUMNS,
    method: BTREE,
    name: 'core_search_structured_members_scope_idx',
    table: STRUCTURED_MEMBERS_TABLE,
    unique: false,
  },
  {
    columns: [...TENANT_SCOPE_COLUMNS, ...UNIT_GENERATION_COLUMNS],
    method: BTREE,
    name: 'core_search_structured_scopes_generation_uk',
    table: STRUCTURED_SCOPES_TABLE,
    unique: true,
  },
  {
    columns: TENANT_SCOPE_COLUMNS,
    method: BTREE,
    name: 'core_search_structured_scopes_tenant_uk',
    table: STRUCTURED_SCOPES_TABLE,
    unique: true,
  },
  {
    columns: [TENANT_COLUMN, ...UNIT_GENERATION_COLUMNS],
    method: BTREE,
    name: 'core_search_structured_scopes_unit_uk',
    table: STRUCTURED_SCOPES_TABLE,
    unique: true,
  },
  {
    columns: ['delete_keys'],
    method: GIN,
    name: 'core_search_structured_typo_terms_gin',
    table: STRUCTURED_TYPO_TERMS_TABLE,
    unique: false,
  },
  {
    columns: [...TENANT_SCOPE_COLUMNS, 'term'],
    method: BTREE,
    name: 'core_search_structured_typo_terms_uk',
    table: STRUCTURED_TYPO_TERMS_TABLE,
    unique: true,
  },
] as const;

/**
 * Every structured parent link carries the tenant, and the scope where the parent has one. An index
 * row names its scope together with its own projection unit and generation, and a structured entry
 * names its index row together with that scope and the resource id: a structured row can only join
 * an index row of the generation of its scope. The scope link of the index row does not cascade, so
 * a scope cannot be deleted under index rows that still name it.
 */
const STRUCTURED_FOREIGN_KEYS = [
  {
    columns: [TENANT_COLUMN, STRUCTURED_SCOPE_COLUMN, ...UNIT_GENERATION_COLUMNS],
    deleteAction: FOREIGN_KEY_NO_ACTION,
    name: 'core_search_index_entries_structured_scope_fk',
    parent: STRUCTURED_SCOPES_TABLE,
    parentColumns: [...TENANT_SCOPE_COLUMNS, ...UNIT_GENERATION_COLUMNS],
    table: SEARCH_INDEX_ENTRIES_TABLE,
  },
  {
    columns: TENANT_SCOPE_ENTRY_COLUMNS,
    deleteAction: FOREIGN_KEY_CASCADE,
    name: 'core_search_structured_codes_tenant_entry_fk',
    parent: STRUCTURED_ENTRIES_TABLE,
    parentColumns: TENANT_SCOPE_ENTRY_COLUMNS,
    table: STRUCTURED_CODES_TABLE,
  },
  {
    columns: [TENANT_COLUMN, ENTRY_COLUMN, SCOPE_COLUMN, RESOURCE_COLUMN],
    deleteAction: FOREIGN_KEY_CASCADE,
    name: 'core_search_structured_entries_tenant_entry_fk',
    parent: SEARCH_INDEX_ENTRIES_TABLE,
    parentColumns: [TENANT_COLUMN, SEARCH_INDEX_ENTRY_COLUMN, STRUCTURED_SCOPE_COLUMN, 'source_resource_id'],
    table: STRUCTURED_ENTRIES_TABLE,
  },
  {
    columns: TENANT_SCOPE_COLUMNS,
    deleteAction: FOREIGN_KEY_CASCADE,
    name: 'core_search_structured_entries_tenant_scope_fk',
    parent: STRUCTURED_SCOPES_TABLE,
    parentColumns: TENANT_SCOPE_COLUMNS,
    table: STRUCTURED_ENTRIES_TABLE,
  },
  {
    columns: TENANT_SCOPE_COLUMNS,
    deleteAction: FOREIGN_KEY_CASCADE,
    name: 'core_search_structured_keys_tenant_scope_fk',
    parent: STRUCTURED_SCOPES_TABLE,
    parentColumns: TENANT_SCOPE_COLUMNS,
    table: STRUCTURED_KEYS_TABLE,
  },
  {
    columns: TENANT_SCOPE_ENTRY_COLUMNS,
    deleteAction: FOREIGN_KEY_CASCADE,
    name: 'core_search_structured_members_tenant_entry_fk',
    parent: STRUCTURED_ENTRIES_TABLE,
    parentColumns: TENANT_SCOPE_ENTRY_COLUMNS,
    table: STRUCTURED_MEMBERS_TABLE,
  },
  {
    columns: TENANT_SCOPE_COLUMNS,
    deleteAction: FOREIGN_KEY_CASCADE,
    name: 'core_search_structured_typo_terms_tenant_scope_fk',
    parent: STRUCTURED_SCOPES_TABLE,
    parentColumns: TENANT_SCOPE_COLUMNS,
    table: STRUCTURED_TYPO_TERMS_TABLE,
  },
] as const;

const sameList = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

const structuredStorageFailure = (reason: string) => () => new DatabaseVerificationError({ reason });

const SQL_LITERAL_QUOTE = "'";

/**
 * A predicate as PostgreSQL deparses it, without its added casts, brackets and keyword case. The
 * contents of string literals are kept exactly: `'PARTY.REGISTRY'` is not `'party.registry'`.
 */
const normalizeStructuredPredicate = (predicate: string | null): string | null =>
  predicate === null
    ? null
    : predicate
        .split(SQL_LITERAL_QUOTE)
        .map((part, index) =>
          index % 2 === 1
            ? part
            : part
                .replaceAll('"', '')
                .replaceAll('(', '')
                .replaceAll(')', '')
                .replaceAll('::text', '')
                .replaceAll(/\s+/gu, ' ')
                .toLowerCase(),
        )
        .join(SQL_LITERAL_QUOTE)
        .trim();

const hasStructuredPredicate = (expression: string | null, expected: string | null): boolean =>
  normalizeStructuredPredicate(expression) === normalizeStructuredPredicate(expected);

const REPRESENTATION_SOURCE_TABLE = getTableName(searchRepresentationSources);
const REPRESENTATION_TABLE = getTableName(searchRepresentations);
const REPRESENTATION_TENANT_SOURCE_KEY = [TENANT_COLUMN, 'source_key'];
const REPRESENTATION_PARENT_FK = 'core_search_representations_source_fk';
const REPRESENTATION_LOOKUP_INDEX = 'core_search_representations_source_idx';
const LEGAL_ENTITY_COLUMN = 'legal_entity_id';

// pg_get_expr can render the null-safe comparison as NOT (a IS DISTINCT FROM b).
const REPRESENTATION_SESSION_ENTITY = `nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
const REPRESENTATION_SCOPE_EXPRESSIONS = [
  `${STRUCTURED_TENANT_PREDICATE} and ${LEGAL_ENTITY_COLUMN} is not distinct from ${REPRESENTATION_SESSION_ENTITY}`,
  `${STRUCTURED_TENANT_PREDICATE} and not (${LEGAL_ENTITY_COLUMN} is distinct from ${REPRESENTATION_SESSION_ENTITY})`,
];
const REPRESENTATION_PARENT_EXPRESSIONS = ['', 'as '].map(
  (alias) =>
    `exists (select 1 from core.${REPRESENTATION_SOURCE_TABLE} ${alias}parent where parent.tenant_id = ${REPRESENTATION_TABLE}.tenant_id and parent.source_key = ${REPRESENTATION_TABLE}.source_key)`,
);

const representationPolicyExpressions: ReadonlyMap<string, readonly string[]> = new Map([
  [REPRESENTATION_SOURCE_TABLE, REPRESENTATION_SCOPE_EXPRESSIONS],
  [REPRESENTATION_TABLE, REPRESENTATION_PARENT_EXPRESSIONS],
]);

const hasRepresentationPolicyPredicate = (policy: RepresentationPolicy): boolean => {
  const predicates = representationPolicyExpressions.get(policy.tablename);
  if (predicates === undefined) {
    return true;
  }
  return (
    policy.permissive === 'PERMISSIVE' &&
    predicates.some(
      (predicate) =>
        hasStructuredPredicate(policy.qual, policy.cmd === SEARCH_POLICY_COMMANDS.insert ? null : predicate) &&
        hasStructuredPredicate(policy.with_check, policy.cmd === SEARCH_POLICY_COMMANDS.select ? null : predicate),
    )
  );
};

const REPRESENTATION_ADMISSION_COLUMN = 'admission';
const REPRESENTATION_FENCE_COLUMN = 'fence';
const REPRESENTATION_IDENTITY_COLUMN = 'identity_key';
const REPRESENTATION_SNAPSHOT_COLUMN = 'snapshot';
const REPRESENTATION_SOURCE_KEY_COLUMN = 'source_key';
const REPRESENTATION_STATUS_COLUMN = 'status';
const representationDigestCheck = (column: string) => `${column} ~ '^[0-9a-f]{64}$'`;
const representationStatesCheck = (column: string, values: readonly string[]) => {
  const literals = values.map((value) => `'${value}'`).join(', ');
  return `${column} = any (array[${literals}])`;
};
const REPRESENTATION_STORAGE = [
  {
    checks: [
      [
        'core_search_representation_sources_admission_ck',
        representationStatesCheck(REPRESENTATION_ADMISSION_COLUMN, [
          'current',
          'unavailable',
          'invalidated',
          'restricted',
        ]),
      ],
      ['core_search_representation_sources_fence_ck', `${REPRESENTATION_FENCE_COLUMN} >= 0`],
      ['core_search_representation_sources_key_ck', representationDigestCheck(REPRESENTATION_SOURCE_KEY_COLUMN)],
    ],
    columns: [
      [REPRESENTATION_ADMISSION_COLUMN, 'text', true, true],
      [REPRESENTATION_FENCE_COLUMN, 'bigint', true, true],
      [LEGAL_ENTITY_COLUMN, 'uuid', false, false],
      [REPRESENTATION_SNAPSHOT_COLUMN, 'text', true, true],
      [REPRESENTATION_SOURCE_KEY_COLUMN, 'text', true, false],
      [TENANT_COLUMN, 'uuid', true, false],
    ],
    primaryKey: REPRESENTATION_TENANT_SOURCE_KEY,
    stateColumn: REPRESENTATION_ADMISSION_COLUMN,
    table: REPRESENTATION_SOURCE_TABLE,
  },
  {
    checks: [
      ['core_search_representations_identity_ck', representationDigestCheck(REPRESENTATION_IDENTITY_COLUMN)],
      [
        'core_search_representations_status_ck',
        representationStatesCheck(REPRESENTATION_STATUS_COLUMN, [
          'pending',
          'processing',
          'ready',
          'unsupported',
          'failed',
          'invalidated',
        ]),
      ],
    ],
    columns: [
      [REPRESENTATION_IDENTITY_COLUMN, 'text', true, false],
      [REPRESENTATION_SNAPSHOT_COLUMN, 'text', true, true],
      [REPRESENTATION_SOURCE_KEY_COLUMN, 'text', true, false],
      [REPRESENTATION_STATUS_COLUMN, 'text', true, true],
      [TENANT_COLUMN, 'uuid', true, false],
    ],
    primaryKey: [TENANT_COLUMN, REPRESENTATION_IDENTITY_COLUMN],
    stateColumn: REPRESENTATION_STATUS_COLUMN,
    table: REPRESENTATION_TABLE,
  },
] as const;

const verifyRepresentationStorage = Effect.gen(function* verifyRepresentationStorageEffect() {
  const database = yield* CoreDatabase;
  for (const { checks, columns, primaryKey, stateColumn, table } of REPRESENTATION_STORAGE) {
    const [storage] = yield* database.executor
      .execute<{
        grants_match: boolean;
        primary_key: string[];
        source_link_matches: boolean;
      }>(
        sql`
      select
        pg_catalog.has_table_privilege(${SHARED_ROLE}, relation.oid, 'SELECT')
          and pg_catalog.has_table_privilege(${SHARED_ROLE}, relation.oid, 'INSERT')
          and not pg_catalog.has_table_privilege(${SHARED_ROLE}, relation.oid,
            'UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
          and not pg_catalog.has_any_column_privilege(${SHARED_ROLE}, relation.oid, 'REFERENCES')
          as grants_match,
        array(select attribute.attname::text
          from pg_catalog.pg_constraint as key_constraint
          cross join lateral unnest(key_constraint.conkey) with ordinality as key(attnum, position)
          join pg_catalog.pg_attribute as attribute on attribute.attrelid = relation.oid and attribute.attnum = key.attnum
          where key_constraint.conrelid = relation.oid and key_constraint.contype = 'p'
            and not key_constraint.condeferrable
          order by key.position) as primary_key,
        (${table === REPRESENTATION_SOURCE_TABLE} or (
          exists (select 1 from pg_catalog.pg_constraint as link
            join pg_catalog.pg_class as parent on parent.oid = link.confrelid
            where link.conrelid = relation.oid and link.conname = ${REPRESENTATION_PARENT_FK}
              and link.contype = 'f' and link.convalidated and link.confdeltype = 'r'
              and parent.relname = ${REPRESENTATION_SOURCE_TABLE} and parent.relnamespace = namespace.oid
              and array(select a.attname::text from unnest(link.conkey) with ordinality as k(attnum, position)
                join pg_catalog.pg_attribute as a on a.attrelid = relation.oid and a.attnum = k.attnum
                order by k.position) = ${sqlTextArray(REPRESENTATION_TENANT_SOURCE_KEY)}
              and array(select a.attname::text from unnest(link.confkey) with ordinality as k(attnum, position)
                join pg_catalog.pg_attribute as a on a.attrelid = parent.oid and a.attnum = k.attnum
                order by k.position) = ${sqlTextArray(REPRESENTATION_TENANT_SOURCE_KEY)})
          and exists (select 1 from pg_catalog.pg_index as lookup
            join pg_catalog.pg_class as idx on idx.oid = lookup.indexrelid
            join pg_catalog.pg_am as method on method.oid = idx.relam
            where lookup.indrelid = relation.oid and idx.relname = ${REPRESENTATION_LOOKUP_INDEX}
              and method.amname = ${BTREE} and lookup.indisvalid and lookup.indisready and not lookup.indisunique
              and lookup.indnkeyatts = 2 and lookup.indpred is null and lookup.indexprs is null
              and array(select a.attname::text from unnest(lookup.indkey) with ordinality as k(attnum, position)
                join pg_catalog.pg_attribute as a on a.attrelid = relation.oid and a.attnum = k.attnum
                order by k.position) = ${sqlTextArray(REPRESENTATION_TENANT_SOURCE_KEY)}))) as source_link_matches
      from pg_catalog.pg_class as relation
      join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CORE_SCHEMA_NAME} and relation.relname = ${table}
    `,
        'objects',
      )
      .pipe(Effect.mapError(structuredStorageFailure(`Unable to verify Core ${table} relations and grants`)));
    if (
      storage === undefined ||
      !storage.grants_match ||
      !sameList(storage.primary_key, primaryKey) ||
      !storage.source_link_matches
    ) {
      return yield* new DatabaseVerificationError({
        reason: `Core ${table} has incompatible keys, lookup index or runtime grants`,
      });
    }

    const attributes = yield* database.executor
      .execute<{
        column_name: string;
        column_type: string;
        not_null: boolean;
        runtime_update: boolean;
      }>(
        sql`
      select attribute.attname::text as column_name,
        pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) as column_type,
        attribute.attnotnull as not_null,
        pg_catalog.has_column_privilege(${SHARED_ROLE}, relation.oid, attribute.attnum, 'UPDATE') as runtime_update
      from pg_catalog.pg_attribute as attribute
      join pg_catalog.pg_class as relation on relation.oid = attribute.attrelid
      join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CORE_SCHEMA_NAME} and relation.relname = ${table}
        and attribute.attnum > 0 and not attribute.attisdropped
    `,
        'objects',
      )
      .pipe(Effect.mapError(structuredStorageFailure(`Unable to verify Core ${table} columns`)));
    if (
      attributes.length !== columns.length ||
      !columns.every(([name, type, notNull, runtimeUpdate]) =>
        attributes.some(
          (attribute) =>
            attribute.column_name === name &&
            attribute.column_type === type &&
            attribute.not_null === notNull &&
            attribute.runtime_update === runtimeUpdate,
        ),
      )
    ) {
      return yield* new DatabaseVerificationError({
        reason: `Core ${table} has incompatible columns or column UPDATE grants`,
      });
    }

    const constraints = yield* database.executor
      .execute<{ constraint_name: string; expression: string; involves_state: boolean; validated: boolean }>(
        sql`
      select check_constraint.conname::text as constraint_name,
        pg_catalog.pg_get_expr(check_constraint.conbin, check_constraint.conrelid) as expression,
        exists (select 1 from pg_catalog.pg_attribute as attribute
          where attribute.attrelid = check_constraint.conrelid and attribute.attname = ${stateColumn}
            and attribute.attnum = any(check_constraint.conkey)) as involves_state,
        check_constraint.convalidated as validated
      from pg_catalog.pg_constraint as check_constraint
      join pg_catalog.pg_class as relation on relation.oid = check_constraint.conrelid
      join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CORE_SCHEMA_NAME} and relation.relname = ${table}
        and check_constraint.contype = 'c'
    `,
        'objects',
      )
      .pipe(Effect.mapError(structuredStorageFailure(`Unable to verify Core ${table} check expressions`)));
    if (
      !checks.every(([name, expression]) =>
        constraints.some(
          (constraint) =>
            constraint.constraint_name === name &&
            constraint.validated &&
            hasStructuredPredicate(constraint.expression, expression),
        ),
      ) ||
      constraints.some(
        (constraint) => constraint.involves_state && !checks.some(([name]) => name === constraint.constraint_name),
      )
    ) {
      return yield* new DatabaseVerificationError({
        reason: `Core ${table} has incompatible digest, fence or state checks`,
      });
    }
  }
  return yield* Effect.void;
});

/**
 * Negative control: the scope predicate with upper-cased keywords and literals differs from the
 * expected one only inside its literals (the excluded writer among them) and must not verify.
 */
const STRUCTURED_PREDICATE_COMPARISON_IS_EXACT =
  hasStructuredPredicate(STRUCTURED_SCOPE_PREDICATE, STRUCTURED_SCOPE_PREDICATE) &&
  !hasStructuredPredicate(STRUCTURED_SCOPE_PREDICATE.toUpperCase(), STRUCTURED_SCOPE_PREDICATE);

/**
 * Names alone do not prove the structured index: this checks the tenant predicate of every policy,
 * the stored column types, the table, method, uniqueness and ordered keys of every index the engine
 * depends on, and that every parent link is tenant-qualified and cascades.
 */
const verifyStructuredSearchStorage = Effect.gen(function* verifyStructuredSearchStorageEffect() {
  const database = yield* CoreDatabase;
  if (!STRUCTURED_PREDICATE_COMPARISON_IS_EXACT) {
    return yield* new DatabaseVerificationError({
      reason: 'Core structured search policy comparison must preserve the case of string literals',
    });
  }
  const tables = [...STRUCTURED_TABLE_PREDICATES.keys()];
  const policies = yield* database.executor
    .execute<{ cmd: string; policyname: string; qual: string | null; tablename: string; with_check: string | null }>(
      sql`
        select policy.tablename::text as tablename, policy.policyname::text as policyname, policy.cmd,
          policy.qual, policy.with_check
        from pg_catalog.pg_policies as policy
        where policy.schemaname = ${CORE_SCHEMA_NAME}
          and policy.permissive = 'PERMISSIVE'
          and policy.tablename = any(${sqlTextArray(tables)})
      `,
      'objects',
    )
    .pipe(Effect.mapError(structuredStorageFailure('Unable to verify Core structured search policy predicates')));
  const openPolicies = policies.flatMap((policy) => {
    const predicate = STRUCTURED_TABLE_PREDICATES.get(policy.tablename) ?? null;
    const reads = policy.cmd !== SEARCH_POLICY_COMMANDS.insert;
    const writes = policy.cmd === SEARCH_POLICY_COMMANDS.insert || policy.cmd === SEARCH_POLICY_COMMANDS.update;
    return hasStructuredPredicate(policy.qual, reads ? predicate : null) &&
      hasStructuredPredicate(policy.with_check, writes ? predicate : null)
      ? []
      : [policy.policyname];
  });
  if (openPolicies.length > 0 || policies.length !== tables.length * STRUCTURED_SEARCH_OPERATIONS.length) {
    return yield* new DatabaseVerificationError({
      reason: `Core structured search policies must check the session tenant in USING and WITH CHECK: ${openPolicies.join(', ')}`,
    });
  }

  const columns = yield* database.executor
    .execute<{ column_name: string; column_type: string; not_null: boolean; table_name: string }>(
      sql`
        select relation.relname::text as table_name, attribute.attname::text as column_name,
          pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) as column_type,
          attribute.attnotnull as not_null
        from pg_catalog.pg_attribute as attribute
        inner join pg_catalog.pg_class as relation on relation.oid = attribute.attrelid
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        where namespace.nspname = ${CORE_SCHEMA_NAME}
          and relation.relname = any(${sqlTextArray([...tables, SEARCH_INDEX_ENTRIES_TABLE])})
          and attribute.attnum > 0
          and not attribute.attisdropped
      `,
      'objects',
    )
    .pipe(Effect.mapError(structuredStorageFailure('Unable to verify Core structured search column types')));
  const wrongColumns = STRUCTURED_COLUMNS.filter((expected) => {
    const actual = columns.find(
      ({ column_name, table_name }) => table_name === expected.table && column_name === expected.column,
    );
    return actual === undefined || actual.column_type !== expected.type || actual.not_null !== expected.notNull;
  });
  if (wrongColumns.length > 0) {
    const names = wrongColumns.map(({ column, table }) => [table, column].join('.'));
    return yield* new DatabaseVerificationError({
      reason: `Core structured search columns have incompatible types or nullability: ${names.join(', ')}`,
    });
  }

  const indexes = yield* database.executor
    .execute<{
      column_names: string[];
      index_name: string;
      is_unique: boolean;
      method: string;
      table_name: string;
    }>(
      sql`
        select index_relation.relname::text as index_name, table_relation.relname::text as table_name,
          access_method.amname::text as method, index_record.indisunique as is_unique,
          array(
            select pg_catalog.pg_get_indexdef(index_record.indexrelid, index_key.ordinality::integer, false)
              || case
                when index_collation.collname is null or index_collation.collname = ${DEFAULT_COLLATION} then ''
                else ${INDEX_KEY_COLLATION_SEPARATOR} || index_collation.collname::text
              end
            from unnest(index_record.indcollation::oid[]) with ordinality as index_key(collation_oid, ordinality)
            left join pg_catalog.pg_collation as index_collation on index_collation.oid = index_key.collation_oid
            where index_key.ordinality <= index_record.indnkeyatts
            order by index_key.ordinality
          ) as column_names
        from pg_catalog.pg_index as index_record
        inner join pg_catalog.pg_class as index_relation on index_relation.oid = index_record.indexrelid
        inner join pg_catalog.pg_class as table_relation on table_relation.oid = index_record.indrelid
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = table_relation.relnamespace
        inner join pg_catalog.pg_am as access_method on access_method.oid = index_relation.relam
        where namespace.nspname = ${CORE_SCHEMA_NAME}
          and index_record.indisvalid
          and index_record.indisready
          and index_record.indpred is null
          and index_relation.relname = any(${sqlTextArray(STRUCTURED_INDEXES.map(({ name }) => name))})
      `,
      'objects',
    )
    .pipe(Effect.mapError(structuredStorageFailure('Unable to verify Core structured search indexes')));
  const wrongIndexes = STRUCTURED_INDEXES.filter((expected) => {
    const actual = indexes.find(({ index_name }) => index_name === expected.name);
    return (
      actual === undefined ||
      actual.table_name !== expected.table ||
      actual.method !== expected.method ||
      actual.is_unique !== expected.unique ||
      !sameList(actual.column_names, expected.columns)
    );
  });
  if (wrongIndexes.length > 0) {
    return yield* new DatabaseVerificationError({
      reason: `Core structured search indexes are missing, invalid, or cover the wrong table or columns: ${wrongIndexes.map(({ name }) => name).join(', ')}`,
    });
  }

  const foreignKeys = yield* database.executor
    .execute<{
      column_names: string[];
      constraint_name: string;
      delete_action: string;
      parent_column_names: string[];
      parent_name: string;
      table_name: string;
    }>(
      sql`
        select constraint_record.conname::text as constraint_name, table_relation.relname::text as table_name,
          parent_relation.relname::text as parent_name, constraint_record.confdeltype::text as delete_action,
          array(
            select attribute.attname::text
            from unnest(constraint_record.conkey) with ordinality as child_key(attnum, ordinality)
            inner join pg_catalog.pg_attribute as attribute
              on attribute.attrelid = constraint_record.conrelid and attribute.attnum = child_key.attnum
            order by child_key.ordinality
          ) as column_names,
          array(
            select attribute.attname::text
            from unnest(constraint_record.confkey) with ordinality as parent_key(attnum, ordinality)
            inner join pg_catalog.pg_attribute as attribute
              on attribute.attrelid = constraint_record.confrelid and attribute.attnum = parent_key.attnum
            order by parent_key.ordinality
          ) as parent_column_names
        from pg_catalog.pg_constraint as constraint_record
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = constraint_record.connamespace
        inner join pg_catalog.pg_class as table_relation on table_relation.oid = constraint_record.conrelid
        inner join pg_catalog.pg_class as parent_relation on parent_relation.oid = constraint_record.confrelid
        where namespace.nspname = ${CORE_SCHEMA_NAME}
          and parent_relation.relnamespace = namespace.oid
          and constraint_record.contype = 'f'
          and constraint_record.convalidated
          and constraint_record.conname = any(${sqlTextArray(STRUCTURED_FOREIGN_KEYS.map(({ name }) => name))})
      `,
      'objects',
    )
    .pipe(Effect.mapError(structuredStorageFailure('Unable to verify Core structured search foreign keys')));
  const wrongForeignKeys = STRUCTURED_FOREIGN_KEYS.filter((expected) => {
    const actual = foreignKeys.find(({ constraint_name }) => constraint_name === expected.name);
    return (
      actual === undefined ||
      actual.table_name !== expected.table ||
      actual.parent_name !== expected.parent ||
      actual.delete_action !== expected.deleteAction ||
      !sameList(actual.column_names, expected.columns) ||
      !sameList(actual.parent_column_names, expected.parentColumns)
    );
  });
  if (wrongForeignKeys.length > 0) {
    return yield* new DatabaseVerificationError({
      reason: `Core structured search foreign keys must bind the tenant, scope and generation: ${wrongForeignKeys.map(({ name }) => name).join(', ')}`,
    });
  }

  const orderKeyChecks = yield* database.executor
    .execute<{ definition: string }>(
      sql`
        select pg_catalog.pg_get_constraintdef(constraint_record.oid) as definition
        from pg_catalog.pg_constraint as constraint_record
        inner join pg_catalog.pg_class as table_relation on table_relation.oid = constraint_record.conrelid
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = table_relation.relnamespace
        where namespace.nspname = ${CORE_SCHEMA_NAME}
          and table_relation.relname = ${STRUCTURED_ENTRIES_TABLE}
          and constraint_record.contype = 'c'
          and constraint_record.convalidated
          and constraint_record.conname = ${ORDER_KEY_CHECK}
      `,
      'objects',
    )
    .pipe(Effect.mapError(structuredStorageFailure('Unable to verify the Core structured search order key bound')));
  if (!orderKeyChecks.some(({ definition }) => hasStructuredPredicate(definition, ORDER_KEY_CHECK_DEFINITION))) {
    return yield* new DatabaseVerificationError({
      reason: `Core structured search order keys must be bounded to fit one index tuple: ${ORDER_KEY_CHECK}`,
    });
  }
  return yield* Effect.void;
});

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
  const coveredLedgerChecks = yield* database.executor
    .execute<{ present: boolean }>(
      sql`
    select exists (
      select 1 from pg_catalog.pg_constraint as constraint_record
      join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
      join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${CORE_SCHEMA_NAME}
        and relation.relname = ${INVALIDATION_LEDGER}
        and constraint_record.conname = ${COVERED_LEDGER_CHECK}
        and constraint_record.contype = 'c'
        and constraint_record.convalidated
    ) as present
  `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () => new DatabaseVerificationError({ reason: 'Unable to verify covered invalidation ledger constraint' }),
      ),
    );
  if (coveredLedgerChecks[0]?.present !== true) {
    return yield* new DatabaseVerificationError({
      reason: 'Covered invalidation ledger constraint is missing or not validated',
    });
  }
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

const verifyDatabase = Effect.gen(function* verifyDatabaseEffect() {
  const database = yield* CoreDatabase;
  yield* verifyRuntimeRole;
  yield* verifyApplicationCompositionAuthority(applicationCompositionAuthority, COMPOSITION_AUTHORITY_ROLES);
  yield* verifyApplicationCompositionAuthority(applicationCompositionDurableWork, [SHARED_ROLE]);
  yield* verifyDurableWorkRoutine;
  yield* verifySearchIsolation;
  yield* verifyStructuredSearchRoutines;
  yield* verifyStructuredSearchStorage;
  yield* verifyDedicatedIdentityPolicies(hasRepresentationPolicyPredicate);
  yield* verifyRepresentationStorage;
  yield* verifyTrustCatalog;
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
    mediaLinks,
    evidenceReferences,
    searchIndexEntries,
    searchProjectionGenerations,
    searchProjectionInvalidations,
    searchProjectionRebuilds,
    searchRepresentationSources,
    searchRepresentations,
    searchStructuredCodes,
    searchStructuredEntries,
    searchStructuredKeys,
    searchStructuredMembers,
    searchStructuredScopes,
    searchStructuredTypoTerms,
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

const DatabaseRuntimeLive = CoreDatabaseLive.pipe(Layer.provide(DatabaseConfigLive));
const result = await Effect.runPromise(
  verifyDatabase.pipe(Effect.provide(Layer.merge(Reactivity.layer, DatabaseRuntimeLive))),
);

console.log(`Verified ${result.tableCount} typed tables in PostgreSQL schema ${CORE_SCHEMA_NAME}`);
