// @effect-diagnostics globalConsole:off strictEffectProvide:off -- Operator verifier boundary; expires: 2027-03-31.
import { DATABASE_POOLS, DatabaseConfig, OwnerDatabasePool, loadDatabaseConnectionPair } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Array as EffectArray, Console, Effect, Layer, Order, Schema } from 'effect';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Reactivity } from 'effect/reactivity';
import { AssortmentDatabase, AssortmentDatabaseLive, AssortmentPgClientLive } from '../src/database/client.ts';
import {
  ASSORTMENT_SCHEMA_NAME,
  ASSORTMENT_TABLES,
  ASSORTMENT_TABLE_INVENTORY,
  DECISION_SET_FENCE_SOURCE_TABLES,
  GUEST_COVERAGE_SCOPE_PREDICATE,
  GUEST_COVERAGE_TABLES,
  GUEST_COVERAGE_TABLE_INVENTORY,
  GUEST_COVERAGE_VERIFICATION_PREDICATE,
  GUEST_COVERAGE_VERIFICATION_TABLES,
  c14RuleFixturePermits,
  gatewayAssertionRedemptions,
  purchaseAdmissions,
} from '../src/database/schema.ts';

class AssortmentVerificationError extends Schema.TaggedError<AssortmentVerificationError>()(
  'AssortmentVerificationError',
  { reason: Schema.String },
) {}

interface CatalogRow extends Readonly<Record<string, string>> {
  readonly table_name: string;
}
interface InfrastructureRow extends Readonly<Record<string, boolean | number>> {
  readonly append_only_trigger_count: number;
  readonly force_rls_count: number;
  readonly journal_count: number;
  readonly policy_count: number;
  readonly role_bypass_rls: boolean;
  readonly role_super: boolean;
  readonly runtime_create: boolean;
  readonly runtime_delete: boolean;
  readonly runtime_insert: boolean;
  readonly runtime_select: boolean;
  readonly runtime_update: boolean;
  readonly table_count: number;
}

const assortmentRoutines = (signatures: readonly string[]) =>
  signatures.map((signature) => `${ASSORTMENT_SCHEMA_NAME}.${signature}`);

/** The owner routines the runtime role reaches policy, browse contexts and Decision Evidence through. */
const runtimeRoutines = assortmentRoutines([
  'lock_decision_set_fence(uuid)',
  'read_guest_coverage_verification(uuid,uuid,jsonb)',
  'read_guest_purchase_candidates(uuid,uuid,jsonb)',
  'read_guest_visibility_candidates(uuid,uuid,jsonb)',
  'read_publication_visibility_rules(uuid,jsonb)',
  'record_guest_browse_context(uuid,uuid,jsonb)',
  'record_guest_purchase_decision_evidence(uuid,uuid,jsonb)',
  'record_guest_visibility_decision_evidence(uuid,uuid,jsonb)',
]);

/** The owner-published staff search visibility functions Core's staff page statement calls as the shared runtime. */
const staffSearchVisibilityFunctions = assortmentRoutines([
  'staff_search_visible_applicability_bindings(uuid)',
  'staff_search_visible_closed_boundaries(uuid)',
]);

/** The paged Tenant-wide reads the Assortment worker builds the staff search units from. */
const staffSearchBuildRoutines = assortmentRoutines([
  'staff_search_stable_rules(uuid,uuid,integer)',
  'staff_search_rule_revisions(uuid,uuid,integer)',
  'staff_search_applicability_bindings(uuid,uuid,integer)',
  'staff_search_closed_boundaries(uuid,uuid,integer)',
]);

/**
 * Every policy table has four shared-runtime policies; the fence routine and the three fixture writers add one each.
 * Every table also has a select and an insert policy for the Assortment request identity, except the fence and the
 * Guest browse contexts, which are reached only through owner routines; only stable Rules add a lock policy.
 * Binding locks go through the owner routine, not a direct update policy.
 * Source visibility statements add one insert policy each on the stable Rules and their revisions.
 */
const routineOnlyTables = 2;
// Seven owner inserts and three admission trigger reads.
const lifecyclePolicyCount = 7 + 3;
const expectedPolicyCount =
  ASSORTMENT_TABLES.length * 4 + 4 + (ASSORTMENT_TABLES.length - routineOnlyTables) * 2 + 1 + 2 + lifecyclePolicyCount;

const redemptionTable = getTableConfig(gatewayAssertionRedemptions).name;
const permitsTable = getTableConfig(c14RuleFixturePermits).name;
const admissionsTable = getTableConfig(purchaseAdmissions).name;
const permitUsingExpression =
  'SESSION_USER = CURRENT_USER OR tenant_id = (( SELECT trust.current_tenant_id() AS current_tenant_id)) AND legal_entity_id = (( SELECT trust.current_legal_entity_id() AS current_legal_entity_id))';
const permitDiagnosticTokens = new Set([
  'SESSION_USER',
  'CURRENT_USER',
  'tenant_id',
  'legal_entity_id',
  'SELECT',
  'AS',
  'AND',
  'OR',
  'trust.current_tenant_id',
  'trust.current_legal_entity_id',
  'current_tenant_id',
  'current_legal_entity_id',
]);
const describePermitPolicy = (expression: string | null | undefined): string => {
  if (expression === null || expression === undefined) {
    return '[missing]';
  }
  // Quoting or escapes could make an otherwise allowed identifier part of a literal.
  if (expression.length > 512 || /['"$\\]/u.test(expression)) {
    return '[redacted]';
  }
  return expression
    .replaceAll(/[A-Za-z0-9_.]+|[^A-Za-z0-9_.()= \t\n\r]+|[ \t\n\r]+/gu, (token) => {
      if (/^[ \t\n\r]+$/u.test(token)) {
        return ' ';
      }
      return permitDiagnosticTokens.has(token) ? token : '[redacted]';
    })
    .slice(0, 512);
};
const expectedTables = EffectArray.sort(
  [
    ...ASSORTMENT_TABLE_INVENTORY,
    ...GUEST_COVERAGE_TABLE_INVENTORY,
    redemptionTable,
    permitsTable,
    admissionsTable,
  ].map((name) => `${ASSORTMENT_SCHEMA_NAME}.${name}`),
  Order.String,
);
const expectedColumns = EffectArray.sort(
  [
    ...ASSORTMENT_TABLES,
    ...GUEST_COVERAGE_TABLES,
    gatewayAssertionRedemptions,
    c14RuleFixturePermits,
    purchaseAdmissions,
  ].flatMap((table) => {
    const config = getTableConfig(table);
    return config.columns.map((column) => `${config.name}.${column.name}`);
  }),
  Order.String,
);

/** Tables with their own contract below; the policy catalog counts cover only the immutable policy tables. */
const separatelyVerifiedTables = sql.join(
  [redemptionTable, permitsTable, admissionsTable, ...GUEST_COVERAGE_TABLE_INVENTORY].map((name) => sql`${name}`),
  sql`, `,
);
const coverageTables = sql.join(
  GUEST_COVERAGE_TABLE_INVENTORY.map((name) => sql`${name}`),
  sql`, `,
);
const verificationTables = sql.join(
  GUEST_COVERAGE_VERIFICATION_TABLES.map((name) => sql`${name}`),
  sql`, `,
);
/** The exact definition PostgreSQL stores for the audience check of a coverage build. */
const guestCoverageAudienceCheck =
  "CHECK ((((channel = 'B2C'::text) AND (counterparty_id IS NULL)) OR ((channel = 'B2B'::text) AND (counterparty_id IS NOT NULL))))";

const coverageChecks = [
  'table_count',
  'forced_rls',
  'request_policies',
  'verification_policies',
  'no_other_policy',
  'request_grants',
  'request_append_only',
  'shared_denied',
  'no_public_grant',
  'member_key',
  'page_key',
  'one_seal_per_build',
  'previous_seal_scope',
  'coverage_audience',
  'storefront_application_id',
] as const;

/**
 * Guest coverage rows are written once: every table is under forced RLS with one select and one insert policy
 * for the Assortment request identity, which holds exactly select and insert and never update or delete. The
 * build, member and seal tables add one select policy through which the live verification routine, as owner,
 * reads only the calling request session's own seller rows.
 * Each policy expression must equal the tenant-and-seller conjunction as a whole: a predicate that only
 * mentions both trust functions (for example joined by OR) is a mismatch. A build names its Storefront
 * Application by the required Registry UUID, without a default, next to the required slug.
 */
const verifyGuestCoverage = Effect.gen(function* verifyAssortmentGuestCoverage() {
  const database = yield* AssortmentDatabase;
  const [coverage] = yield* database.executor
    .execute<Readonly<Record<string, boolean>>>(
      sql`select
        count(*) = ${GUEST_COVERAGE_TABLE_INVENTORY.length} as table_count,
        coalesce(bool_and(relation.relrowsecurity and relation.relforcerowsecurity), false) as forced_rls,
        coalesce(bool_and((select count(*) = 2
            and count(*) filter (where policy.polcmd = 'r' and policy.polwithcheck is null) = 1
            and count(*) filter (where policy.polcmd = 'a' and policy.polqual is null) = 1
          from pg_catalog.pg_policy as policy
          where policy.polrelid = relation.oid and policy.polpermissive
            and policy.polroles = array['assortment_runtime'::regrole::oid]
            and pg_catalog.regexp_replace(
              pg_catalog.pg_get_expr(coalesce(policy.polqual, policy.polwithcheck), policy.polrelid, true),
              '[[:space:]]+', ' ', 'g') = ${GUEST_COVERAGE_SCOPE_PREDICATE})), false) as request_policies,
        coalesce(bool_and((select count(*) = case when relation.relname in (${verificationTables}) then 1 else 0 end
          from pg_catalog.pg_policy as policy
          where policy.polrelid = relation.oid and policy.polpermissive and policy.polcmd = 'r'
            and policy.polwithcheck is null and policy.polroles = array[0::oid]
            and pg_catalog.regexp_replace(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, true),
              '[[:space:]]+', ' ', 'g') = ${GUEST_COVERAGE_VERIFICATION_PREDICATE})), false) as verification_policies,
        coalesce(bool_and((select count(*) = case when relation.relname in (${verificationTables}) then 3 else 2 end
          from pg_catalog.pg_policy as policy
          where policy.polrelid = relation.oid)), false) as no_other_policy,
        coalesce(bool_and(has_table_privilege('assortment_runtime', relation.oid, 'SELECT')
          and has_table_privilege('assortment_runtime', relation.oid, 'INSERT')), false) as request_grants,
        coalesce(bool_and(not has_table_privilege('assortment_runtime', relation.oid,
            'UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('assortment_runtime', relation.oid, 'UPDATE')), false) as request_append_only,
        coalesce(bool_and(not has_table_privilege('ontos_runtime', relation.oid,
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')), false) as shared_denied,
        coalesce(bool_and(not exists(select from pg_catalog.aclexplode(
            coalesce(relation.relacl, pg_catalog.acldefault('r', relation.relowner))) as acl
          where acl.grantee = 0 or (acl.grantee = 'assortment_runtime'::regrole and acl.is_grantable))), false) as no_public_grant,
        exists(select from pg_catalog.pg_constraint as key
          where key.conrelid = 'assortment.guest_coverage_members'::regclass and key.contype = 'p'
            and pg_catalog.pg_get_constraintdef(key.oid) = 'PRIMARY KEY (build_id, product_ref)') as member_key,
        exists(select from pg_catalog.pg_constraint as key
          where key.conrelid = 'assortment.guest_coverage_pages'::regclass and key.contype = 'p'
            and pg_catalog.pg_get_constraintdef(key.oid) = 'PRIMARY KEY (build_id, page_ordinal)') as page_key,
        exists(select from pg_catalog.pg_constraint as key
          where key.conrelid = 'assortment.guest_coverage_seals'::regclass and key.contype = 'u'
            and pg_catalog.pg_get_constraintdef(key.oid) = 'UNIQUE (build_id)') as one_seal_per_build,
        exists(select from pg_catalog.pg_constraint as key
          where key.conrelid = 'assortment.guest_coverage_builds'::regclass and key.contype = 'f'
            and pg_catalog.pg_get_constraintdef(key.oid) = 'FOREIGN KEY (tenant_id, legal_entity_id, previous_set_id, previous_digest) REFERENCES assortment.guest_coverage_seals(tenant_id, legal_entity_id, set_id, digest) ON DELETE RESTRICT') as previous_seal_scope,
        -- A B2C build is the public Guest and names no company; a B2B build names exactly one company.
        (exists(select from pg_catalog.pg_constraint as audience
            where audience.conrelid = 'assortment.guest_coverage_builds'::regclass and audience.contype = 'c'
              and audience.conname = 'guest_coverage_builds_audience_ck' and audience.convalidated
              and pg_catalog.pg_get_constraintdef(audience.oid) = ${guestCoverageAudienceCheck})
          and not exists(select from pg_catalog.pg_constraint as channel
            where channel.conrelid = 'assortment.guest_coverage_builds'::regclass
              and channel.conname = 'guest_coverage_builds_channel_ck')
          and exists(select from pg_catalog.pg_attribute as attribute
            where attribute.attrelid = 'assortment.guest_coverage_builds'::regclass
              and attribute.attname = 'counterparty_id' and not attribute.attisdropped
              and attribute.atttypid = 'uuid'::regtype and not attribute.attnotnull
              and not attribute.atthasdef)) as coverage_audience,
        exists(select from pg_catalog.pg_attribute as attribute
          where attribute.attrelid = 'assortment.guest_coverage_builds'::regclass
            and attribute.attname = 'storefront_application_id' and not attribute.attisdropped
            and attribute.atttypid = 'uuid'::regtype and attribute.attnotnull and not attribute.atthasdef)
          and exists(select from pg_catalog.pg_attribute as attribute
            where attribute.attrelid = 'assortment.guest_coverage_builds'::regclass
              and attribute.attname = 'storefront_app_id' and not attribute.attisdropped
              and attribute.atttypid = 'text'::regtype and attribute.attnotnull) as storefront_application_id
      from pg_catalog.pg_class as relation
      join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
      where namespace.nspname = ${ASSORTMENT_SCHEMA_NAME} and relation.relkind = 'r'
        and relation.relname in (${coverageTables})`,
      'objects',
    )
    .pipe(
      Effect.mapError(() => new AssortmentVerificationError({ reason: 'Unable to verify Assortment Guest coverage' })),
    );
  const failed = coverageChecks.filter((check) => coverage?.[check] !== true);
  if (failed.length !== 0) {
    return yield* new AssortmentVerificationError({
      reason: `Assortment Guest coverage storage or grants mismatch: ${failed.join(', ')}`,
    });
  }
  return yield* Effect.void;
});

const verifyFixtureInfrastructure = Effect.gen(function* verifyAssortmentFixtureInfrastructure() {
  const database = yield* AssortmentDatabase;
  const [redemption] = yield* database.executor.execute<
    Readonly<Record<string, boolean>> & { readonly valid: boolean }
  >(
    sql`select (
      (select count(*) = 1
        from pg_catalog.pg_class as relation
        join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        where namespace.nspname = ${ASSORTMENT_SCHEMA_NAME} and relation.relname = ${redemptionTable}
          and not relation.relrowsecurity and not relation.relforcerowsecurity)
      and exists(select from pg_catalog.pg_constraint as constraint_record
        where conrelid = 'assortment.gateway_assertion_redemptions'::regclass and contype = 'u'
          and pg_catalog.pg_get_constraintdef(constraint_record.oid) = 'UNIQUE (issuer, audience, jti)')
      and exists(select from pg_catalog.pg_indexes
        where schemaname = ${ASSORTMENT_SCHEMA_NAME} and tablename = ${redemptionTable}
          and indexdef like '% USING btree (expires_at)')
      and has_schema_privilege('ontos_runtime', ${ASSORTMENT_SCHEMA_NAME}, 'USAGE')
      and not has_table_privilege('ontos_runtime', 'assortment.gateway_assertion_redemptions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
      and has_table_privilege('assortment_runtime', 'assortment.gateway_assertion_redemptions', 'SELECT')
      and has_table_privilege('assortment_runtime', 'assortment.gateway_assertion_redemptions', 'INSERT')
      and has_table_privilege('assortment_runtime', 'assortment.gateway_assertion_redemptions', 'DELETE')
      and not exists(select from pg_catalog.pg_class as relation,
        lateral pg_catalog.aclexplode(coalesce(relation.relacl, pg_catalog.acldefault('r', relation.relowner))) as acl
        where relation.oid = 'assortment.gateway_assertion_redemptions'::regclass
          and (acl.grantee = 0 or
            (acl.grantee = 'assortment_runtime'::regrole and (acl.is_grantable or acl.privilege_type not in ('SELECT', 'INSERT', 'DELETE')))))
    ) as valid`,
    'objects',
  );
  if (redemption?.valid !== true) {
    return yield* new AssortmentVerificationError({ reason: 'Assortment gateway replay evidence or grants mismatch' });
  }
  const [admissions] = yield* database.executor.execute<
    Readonly<Record<string, boolean>> & { readonly valid: boolean }
  >(
    sql`select (
      (select count(*) = 1
        from pg_catalog.pg_class as relation
        join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        where namespace.nspname = ${ASSORTMENT_SCHEMA_NAME} and relation.relname = ${admissionsTable}
          and relation.relrowsecurity and relation.relforcerowsecurity)
      and (select count(*) = 3 from pg_catalog.pg_policies
        where schemaname = ${ASSORTMENT_SCHEMA_NAME} and tablename = ${admissionsTable} and roles = '{assortment_runtime}')
      and not has_table_privilege('ontos_runtime', 'assortment.assortment_purchase_admissions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
      and has_table_privilege('assortment_runtime', 'assortment.assortment_purchase_admissions', 'SELECT')
      and has_table_privilege('assortment_runtime', 'assortment.assortment_purchase_admissions', 'INSERT')
      and has_column_privilege('assortment_runtime', 'assortment.assortment_purchase_admissions', 'expires_at', 'UPDATE')
      and not has_column_privilege('assortment_runtime', 'assortment.assortment_purchase_admissions', 'principal_id', 'UPDATE')
      and not has_column_privilege('assortment_runtime', 'assortment.assortment_purchase_admissions', 'candidate_digest', 'UPDATE')
      and not has_table_privilege('assortment_runtime', 'assortment.assortment_purchase_admissions', 'DELETE')
      and not has_table_privilege('assortment_runtime', 'assortment.assortment_purchase_admissions', 'TRUNCATE')
      and not exists(select from pg_catalog.pg_class as relation,
        lateral pg_catalog.aclexplode(coalesce(relation.relacl, pg_catalog.acldefault('r', relation.relowner))) as acl
        where relation.oid = 'assortment.assortment_purchase_admissions'::regclass and acl.grantee = 0)
    ) as valid`,
    'objects',
  );
  if (admissions?.valid !== true) {
    return yield* new AssortmentVerificationError({
      reason: 'Assortment purchase admission row security or grants mismatch',
    });
  }
  const [fixturePermits] = yield* database.executor.execute<
    Readonly<Record<string, boolean | string | null>> & {
      readonly using_expr: string | null;
      readonly write_expr: string | null;
    }
  >(
    sql`select
      relation.relrowsecurity and relation.relforcerowsecurity as rls,
      (select count(*) = 1 from pg_catalog.pg_policy as policy where policy.polrelid = relation.oid) as policy_count,
      policy.polcmd = '*' and policy.polpermissive as policy_command,
      policy.polroles = array[relation.relowner] as policy_owner,
      pg_catalog.left(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, true), 513) as using_expr,
      pg_catalog.left(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, true), 513) as write_expr,
      pg_catalog.regexp_replace(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, true), '[[:space:]]+', ' ', 'g') = ${permitUsingExpression} as policy_using,
      pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, true) = 'SESSION_USER = CURRENT_USER' as policy_write,
      not has_table_privilege('ontos_runtime', relation.oid,
        'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as shared_denied,
      not exists(select from pg_catalog.aclexplode(
        coalesce(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
      ) as acl where acl.grantee <> relation.relowner) as owner_acl_only
    from pg_catalog.pg_class as relation
    left join pg_catalog.pg_policy as policy
      on policy.polrelid = relation.oid and policy.polname = 'c14_rule_fixture_permits_owner'
    where relation.oid = 'assortment.c14_rule_fixture_permits'::regclass`,
    'objects',
  );
  const failedPermitChecks = [
    'rls',
    'policy_count',
    'policy_command',
    'policy_owner',
    'policy_using',
    'policy_write',
    'shared_denied',
    'owner_acl_only',
  ].filter((check) => fixturePermits?.[check] !== true);
  if (failedPermitChecks.length !== 0) {
    const policyDiagnostics = [
      ...(failedPermitChecks.includes('policy_using')
        ? [`USING: ${describePermitPolicy(fixturePermits?.using_expr)}`]
        : []),
      ...(failedPermitChecks.includes('policy_write')
        ? [`WITH CHECK: ${describePermitPolicy(fixturePermits?.write_expr)}`]
        : []),
    ];
    return yield* new AssortmentVerificationError({
      reason: `Assortment fixture permit row security or grants mismatch: ${[...failedPermitChecks, ...policyDiagnostics].join(', ')}`,
    });
  }
  const [fixtureRoutine] = yield* database.executor.execute<
    Readonly<Record<string, boolean>> & { readonly valid: boolean }
  >(
    sql`select (
      routine.prosecdef
      and 'search_path=pg_catalog, pg_temp' = any(routine.proconfig)
      and 'row_security=on' = any(routine.proconfig)
      and routine.proowner = permits.relowner
      and writer.proowner = permits.relowner
      and writer.prosecdef
      and 'search_path=pg_catalog, assortment, pg_temp' = any(writer.proconfig)
      and 'row_security=on' = any(writer.proconfig)
      and exists(select from information_schema.columns
        where table_schema = ${ASSORTMENT_SCHEMA_NAME} and table_name = 'assortment_applicability_bindings'
          and column_name = 'fixture_scope_version' and data_type = 'text'
          and is_nullable = 'YES' and column_default is null)
      and exists(select from pg_catalog.pg_constraint
        where conrelid = 'assortment.assortment_applicability_bindings'::regclass
          and conname = 'assortment_bindings_fixture_scope_version_ck' and contype = 'c' and convalidated)
      and not has_function_privilege('ontos_runtime', routine.oid, 'EXECUTE')
      and has_function_privilege('assortment_runtime', routine.oid, 'EXECUTE')
      and to_regprocedure('assortment.import_c14_rule_fixture(uuid,uuid,uuid,uuid,uuid,uuid,jsonb)') is null
      and not has_function_privilege('ontos_runtime', writer.oid, 'EXECUTE')
      and (select count(*) = 2
        and count(*) filter (where acl.grantee = routine.proowner) = 1
        and count(*) filter (where acl.grantee = 'assortment_runtime'::regrole) = 1
        and bool_and(acl.grantor = routine.proowner and acl.privilege_type = 'EXECUTE' and not acl.is_grantable)
        from pg_catalog.aclexplode(
          coalesce(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
        ) as acl)
      and (select count(*) = 1
        and bool_and(acl.grantee = writer.proowner and acl.grantor = writer.proowner
          and acl.privilege_type = 'EXECUTE' and not acl.is_grantable)
        from pg_catalog.aclexplode(
          coalesce(writer.proacl, pg_catalog.acldefault('f', writer.proowner))
        ) as acl)
    ) as valid
    from pg_catalog.pg_proc as routine
    cross join pg_catalog.pg_proc as writer
    cross join pg_catalog.pg_class as permits
    where writer.oid = to_regprocedure('assortment.write_c14_rule_fixture(uuid,uuid,uuid,uuid,uuid,uuid,jsonb)')
      and permits.oid = 'assortment.c14_rule_fixture_permits'::regclass
      and routine.oid = to_regprocedure('assortment.import_c14_rule_fixture(uuid,uuid,uuid,uuid,uuid,uuid,uuid,jsonb)')`,
    'objects',
  );
  if (fixtureRoutine?.valid !== true) {
    return yield* new AssortmentVerificationError({ reason: 'Assortment fixture routine privileges mismatch' });
  }

  return yield* Effect.void;
});

/**
 * Each is SECURITY DEFINER under the table owner, pins its search path and is executable by exactly the owner and the
 * Assortment request identity, each once, without grant option, and never by PUBLIC or the shared runtime role.
 */
/**
 * Each routine is a SECURITY DEFINER routine under the table owner with a pinned search path (and STABLE when
 * `stable`), executable by exactly the owner and `grantee`, each once, without grant option, and never by PUBLIC.
 */
const verifyRoutinesExecutableBy = Effect.fn('AssortmentVerification.routines')(function* verifyRoutinesExecutableBy(
  signatures: readonly string[],
  grantee: string,
  options: { readonly reason: string; readonly stable: boolean },
) {
  const database = yield* AssortmentDatabase;
  const [routines] = yield* database.executor.execute<
    Readonly<Record<string, number>> & { readonly valid_count: number }
  >(
    sql`select count(*)::integer as valid_count
    from (values ${sql.join(
      signatures.map((signature) => sql`(${signature})`),
      sql`, `,
    )}) as expected(signature)
    join pg_catalog.pg_proc as routine on routine.oid = to_regprocedure(expected.signature)
    join pg_catalog.pg_class as governed on governed.oid = 'assortment.assortment_stable_rules'::regclass
    where routine.prosecdef
      and (not ${options.stable} or routine.provolatile = 's')
      and routine.proowner = governed.relowner
      and 'search_path=pg_catalog, assortment, pg_temp' = any(routine.proconfig)
      and (select count(*) = 2
        and count(*) filter (where acl.grantee = routine.proowner) = 1
        and count(*) filter (where acl.grantee = ${grantee}::regrole) = 1
        and bool_and(acl.grantor = routine.proowner and acl.privilege_type = 'EXECUTE' and not acl.is_grantable)
        from pg_catalog.aclexplode(
          coalesce(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
        ) as acl)`,
    'objects',
  );
  if (routines?.valid_count !== signatures.length) {
    return yield* new AssortmentVerificationError({ reason: options.reason });
  }
  return yield* Effect.void;
});

const verification = Effect.gen(function* verifyAssortmentDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const database = yield* AssortmentDatabase;
  const catalog = yield* database.executor
    .execute<CatalogRow>(
      sql`select relation.relname as table_name from pg_catalog.pg_class as relation inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace where namespace.nspname = ${ASSORTMENT_SCHEMA_NAME} and relation.relkind in ('r', 'p') order by relation.relname`,
      'objects',
    )
    .pipe(
      Effect.mapError(() => new AssortmentVerificationError({ reason: 'Unable to read Assortment table catalog' })),
    );
  const actualTables = catalog.map((row) => `${ASSORTMENT_SCHEMA_NAME}.${row.table_name}`);
  if (
    actualTables.length !== expectedTables.length ||
    actualTables.some((value, index) => value !== expectedTables[index])
  ) {
    return yield* new AssortmentVerificationError({ reason: 'Assortment table catalog mismatch' });
  }

  const columns = yield* database.executor
    .execute<Readonly<Record<string, string>> & { readonly column_name: string; readonly table_name: string }>(
      sql`select table_name, column_name from information_schema.columns where table_schema = ${ASSORTMENT_SCHEMA_NAME} order by table_name, column_name`,
      'objects',
    )
    .pipe(Effect.mapError(() => new AssortmentVerificationError({ reason: 'Unable to read Assortment columns' })));
  const actualColumns = EffectArray.sort(
    columns.map((row) => `${row.table_name}.${row.column_name}`),
    Order.String,
  );
  if (
    actualColumns.length !== expectedColumns.length ||
    actualColumns.some((value, index) => value !== expectedColumns[index])
  ) {
    return yield* new AssortmentVerificationError({ reason: 'Assortment column catalog mismatch' });
  }

  yield* verifyFixtureInfrastructure;
  yield* verifyRoutinesExecutableBy(runtimeRoutines, 'assortment_runtime', {
    reason: 'Assortment runtime routine privileges mismatch',
    stable: false,
  });
  yield* verifyRoutinesExecutableBy(staffSearchVisibilityFunctions, 'ontos_runtime', {
    reason: 'Assortment staff search visibility function privileges mismatch',
    stable: true,
  });
  yield* verifyRoutinesExecutableBy(staffSearchBuildRoutines, 'assortment_worker', {
    reason: 'Assortment staff search build routine privileges mismatch',
    stable: true,
  });
  yield* verifyGuestCoverage;

  const [infrastructure] = yield* database.executor
    .execute<InfrastructureRow>(
      sql`select count(distinct relation.oid)::integer as table_count, count(distinct relation.oid) filter (where relation.relrowsecurity and relation.relforcerowsecurity)::integer as force_rls_count, (select count(*)::integer from pg_catalog.pg_policy as policy inner join pg_catalog.pg_class as governed on governed.oid = policy.polrelid inner join pg_catalog.pg_namespace as governed_namespace on governed_namespace.oid = governed.relnamespace where governed_namespace.nspname = ${ASSORTMENT_SCHEMA_NAME} and governed.relname not in (${separatelyVerifiedTables})) as policy_count, (select count(*)::integer from pg_catalog.pg_trigger as trigger_record inner join pg_catalog.pg_class as triggered on triggered.oid = trigger_record.tgrelid inner join pg_catalog.pg_namespace as trigger_namespace on trigger_namespace.oid = triggered.relnamespace where trigger_namespace.nspname = ${ASSORTMENT_SCHEMA_NAME} and trigger_record.tgname like 'assortment_%_append_only' and not trigger_record.tgisinternal) as append_only_trigger_count, (select count(*)::integer from pg_catalog.pg_class as journal inner join pg_catalog.pg_namespace as journal_namespace on journal_namespace.oid = journal.relnamespace where journal_namespace.nspname = 'drizzle' and journal.relname = '__drizzle_migrations_assortment') as journal_count, has_schema_privilege('ontos_runtime', ${ASSORTMENT_SCHEMA_NAME}, 'CREATE') as runtime_create, bool_or(has_table_privilege('ontos_runtime', format('%I.%I', namespace.nspname, relation.relname), 'SELECT')) as runtime_select, bool_or(has_table_privilege('ontos_runtime', format('%I.%I', namespace.nspname, relation.relname), 'INSERT')) as runtime_insert, bool_or(has_table_privilege('ontos_runtime', format('%I.%I', namespace.nspname, relation.relname), 'UPDATE')) as runtime_update, bool_or(has_table_privilege('ontos_runtime', format('%I.%I', namespace.nspname, relation.relname), 'DELETE')) as runtime_delete, runtime_role.rolsuper as role_super, runtime_role.rolbypassrls as role_bypass_rls from pg_catalog.pg_class as relation inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace cross join pg_catalog.pg_roles as runtime_role where namespace.nspname = ${ASSORTMENT_SCHEMA_NAME} and relation.relkind in ('r', 'p') and relation.relname not in (${separatelyVerifiedTables}) and runtime_role.rolname = 'ontos_runtime' group by runtime_role.rolsuper, runtime_role.rolbypassrls`,
      'objects',
    )
    .pipe(
      Effect.mapError(() => new AssortmentVerificationError({ reason: 'Unable to verify Assortment RLS and grants' })),
    );
  const fenceTriggers = yield* database.executor
    .execute<Readonly<Record<string, number>> & { readonly trigger_count: number }>(
      sql`select count(*)::integer as trigger_count from pg_catalog.pg_trigger where tgname like 'assortment_decision_set_fence_%' and not tgisinternal`,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () => new AssortmentVerificationError({ reason: 'Unable to verify Decision Set fence triggers' }),
      ),
    );
  if (
    infrastructure === undefined ||
    infrastructure.table_count !== ASSORTMENT_TABLES.length ||
    infrastructure.force_rls_count !== ASSORTMENT_TABLES.length ||
    infrastructure.policy_count !== expectedPolicyCount ||
    infrastructure.append_only_trigger_count !== ASSORTMENT_TABLES.length - 1 ||
    fenceTriggers[0]?.trigger_count !== DECISION_SET_FENCE_SOURCE_TABLES.length ||
    infrastructure.journal_count !== 1 ||
    infrastructure.runtime_create ||
    infrastructure.runtime_select ||
    infrastructure.runtime_insert ||
    infrastructure.runtime_update ||
    infrastructure.runtime_delete ||
    infrastructure.role_super ||
    infrastructure.role_bypass_rls
  ) {
    return yield* new AssortmentVerificationError({
      reason: 'Assortment owner isolation or append-only contract failed',
    });
  }
  return { adminUser: connections.admin.user, typedTableCount: expectedTables.length };
});

const runtime = AssortmentDatabaseLive.pipe(
  Layer.provide(AssortmentPgClientLive),
  Layer.provide(Layer.succeed(OwnerDatabasePool, DATABASE_POOLS.operator)),
  Layer.provide(
    Layer.mergeAll(
      Layer.effect(DatabaseConfig, loadDatabaseConnectionPair().pipe(Effect.map(({ admin }) => admin))),
      Reactivity.layer,
    ),
  ),
);
export const databaseVerification = Layer.effectDiscard(
  verification.pipe(
    Effect.tap((result) =>
      Console.log(`Verified ${result.typedTableCount} typed tables in PostgreSQL schema ${ASSORTMENT_SCHEMA_NAME}`),
    ),
  ),
).pipe(Layer.provide(runtime));
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
