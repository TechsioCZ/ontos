import { defineRelations, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  pgPolicy,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Schema } from 'effect';
import {
  STRUCTURED_MAX_RESOURCE_ID_BYTES,
  STRUCTURED_MAX_TITLE_BYTES,
  STRUCTURED_MAX_TITLE_KEY_BYTES,
} from '#search-structured-model';
import type { OutboxWorkerSubscription } from '../outbox/definition.ts';
import type { TenantThemeDefaults } from '../themes/contract.ts';
import { defineAccessTables } from './access-schema.ts';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  PARTY_REGISTRY_REQUEST_IDENTITY,
  PARTY_REGISTRY_WORKER_IDENTITY,
  SHARED_RUNTIME_IDENTITY,
} from './database-identity-manifest.ts';

export const CORE_SCHEMA_NAME = 'core';

export const ACTION_INVOCATION_STATUSES = [
  'received',
  'proposed',
  'rejected',
  'running',
  'succeeded',
  'failed',
  'indeterminate',
  'replayed',
] as const;

export type ActionInvocationStatus = (typeof ACTION_INVOCATION_STATUSES)[number];

export const ACTION_AUTH_METHODS = ['session', 'api_key', 'system', 'support_impersonation', 'oauth_client'] as const;

export type ActionAuthMethod = (typeof ACTION_AUTH_METHODS)[number];

export const PRINCIPAL_KINDS = ['human', 'service', 'integration', 'agent', 'system'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

export const PRINCIPAL_STATUSES = ['active', 'disabled', 'archived'] as const;
export type PrincipalStatus = (typeof PRINCIPAL_STATUSES)[number];

export const BINDING_SUBJECT_TYPES = ['user', 'api_key', 'oauth_client'] as const;
export type BindingSubjectType = (typeof BINDING_SUBJECT_TYPES)[number];

export const BINDING_STATUSES = ['pending', 'active', 'disabled', 'revoked'] as const;
export type BindingStatus = (typeof BINDING_STATUSES)[number];

export const coreSchema = pgSchema(CORE_SCHEMA_NAME);
export const domainEventTenantSequence = coreSchema.sequence('domain_event_tenant_sequence_no_seq');

const createdAt = () => timestamp('created_at', { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).defaultNow().notNull();
const occurredAt = () => timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull();
const enableCoreGovernedRls = <Table>(table: { readonly enableRLS: () => Table }): Table => table.enableRLS();

const CANONICAL_MODULE_KEY_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u;

const CorePolicyDefinitionInvariantError = Schema.TaggedError<Error>()('CorePolicyDefinitionInvariantError', {
  message: Schema.String,
});

/** Renders a module key (or its action-key prefix) as a SQL literal only after proving it is canonical. */
const moduleKeyPolicyLiteral = (moduleKey: string | null, suffix: '' | '.'): SQL => {
  if (moduleKey === null || !CANONICAL_MODULE_KEY_PATTERN.test(moduleKey)) {
    throw new CorePolicyDefinitionInvariantError({ message: 'Core policy module key is not canonical' });
  }
  return sql.raw(`'${moduleKey}${suffix}'`);
};

const SHARED_RUNTIME_ROLE = SHARED_RUNTIME_IDENTITY.role;
const ASSORTMENT_REQUEST_ROLE = ASSORTMENT_REQUEST_IDENTITY.role;
const ASSORTMENT_MODULE_KEY = moduleKeyPolicyLiteral(ASSORTMENT_REQUEST_IDENTITY.ownerModuleKey, '');
const ASSORTMENT_ACTION_KEY_PREFIX = moduleKeyPolicyLiteral(ASSORTMENT_REQUEST_IDENTITY.ownerModuleKey, '.');
const PARTY_REGISTRY_REQUEST_ROLE = PARTY_REGISTRY_REQUEST_IDENTITY.role;
const PARTY_REGISTRY_WORKER_ROLE = PARTY_REGISTRY_WORKER_IDENTITY.role;
const PARTY_REGISTRY_ROLES = [PARTY_REGISTRY_REQUEST_ROLE, PARTY_REGISTRY_WORKER_ROLE];
const PARTY_REGISTRY_MODULE_KEY = moduleKeyPolicyLiteral(PARTY_REGISTRY_REQUEST_IDENTITY.ownerModuleKey, '');
const PARTY_REGISTRY_ACTION_KEY_PREFIX = moduleKeyPolicyLiteral(PARTY_REGISTRY_REQUEST_IDENTITY.ownerModuleKey, '.');
const TRUSTED_TENANT_ID = sql`(select trust.current_tenant_id())`;
const SESSION_TENANT_ID = sql`nullif(current_setting('ontos.tenant_id', true), '')::uuid`;

/** A sealed legal entity narrows non-global rows; an unselected scope is tenant-wide. */
const trustedTenantLegalEntityPredicate = (tenantColumn: AnyPgColumn, legalEntityColumn: AnyPgColumn) =>
  sql`${tenantColumn} = ${TRUSTED_TENANT_ID} and ((select trust.current_legal_entity_id()) is null or ${legalEntityColumn} is null or ${legalEntityColumn} = (select trust.current_legal_entity_id()))`;

/** The shared runtime keeps its pre-pilot unrestricted access once RLS guards a Core table. */
const sharedRuntimeAllPolicy = (tableName: string) =>
  pgPolicy(`core_${tableName}_shared_runtime_all`, {
    for: 'all',
    to: SHARED_RUNTIME_ROLE,
    using: sql`true`,
    withCheck: sql`true`,
  });

/** Publication is admin-owned; application runtimes can only observe the complete approved authority. */
export const applicationCompositionAuthority = enableCoreGovernedRls(
  coreSchema.table(
    'application_composition_authority',
    {
      authorityKey: text('authority_key').primaryKey().default('active'),
      revision: text('revision').notNull(),
      phase: text('phase').$type<'active' | 'draining' | 'sealed' | 'migrated'>().notNull(),
      durableWorkAdmission: text('durable_work_admission').$type<'open' | 'closed'>().default('open').notNull(),
      validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
      subscriptionsJson: jsonb('subscriptions_json').$type<readonly OutboxWorkerSubscription[]>().notNull(),
      updatedAt: updatedAt(),
    },
    (table) => [
      check('core_application_composition_authority_key_ck', sql`${table.authorityKey} = 'active'`),
      check('core_application_composition_authority_revision_ck', sql`${table.revision} ~ '^[a-f0-9]{64}$'`),
      check(
        'core_application_composition_authority_durable_admission_ck',
        sql`${table.durableWorkAdmission} in ('open', 'closed')`,
      ),
      check(
        'core_application_composition_authority_phase_ck',
        sql`${table.phase} in ('active', 'draining', 'sealed', 'migrated')`,
      ),
      pgPolicy('core_application_composition_authority_select', {
        for: 'select',
        to: [SHARED_RUNTIME_ROLE, ...PARTY_REGISTRY_ROLES, ASSORTMENT_REQUEST_ROLE],
        using: sql`true`,
      }),
    ],
  ),
);

/** Durable owner workflows participate until their trusted journal transition reaches a terminal state. */
export const applicationCompositionDurableWork = enableCoreGovernedRls(
  coreSchema.table(
    'application_composition_durable_work',
    {
      ownerModuleKey: text('owner_module_key').notNull(),
      originalRevision: text('original_revision').notNull(),
      workId: text('work_id').notNull(),
      createdAt: createdAt(),
    },
    (table) => [
      primaryKey({
        columns: [table.ownerModuleKey, table.originalRevision, table.workId],
        name: 'core_application_composition_durable_work_pk',
      }),
      check(
        'core_application_composition_durable_work_owner_ck',
        sql`${table.ownerModuleKey} ~ '^[a-z][a-z0-9]*([.-][a-z0-9]+)*$'`,
      ),
      check('core_application_composition_durable_work_revision_ck', sql`${table.originalRevision} ~ '^[a-f0-9]{64}$'`),
      check('core_application_composition_durable_work_id_ck', sql`length(${table.workId}) between 1 and 500`),
      pgPolicy('core_application_composition_durable_work_select', {
        for: 'select',
        to: 'ontos_runtime',
        using: sql`true`,
      }),
    ],
  ),
);

export const tenants = enableCoreGovernedRls(
  coreSchema.table(
    'tenants',
    {
      tenantId: uuid('tenant_id').defaultRandom().primaryKey(),
      slug: text('slug').notNull(),
      name: text('name').notNull(),
      status: text('status').notNull(),
      defaultLocale: text('default_locale').notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      uniqueIndex('core_tenants_slug_uk').on(table.slug),
      check('core_tenants_status_ck', sql`${table.status} in ('active', 'suspended', 'archived')`),
      sharedRuntimeAllPolicy('tenants'),
      pgPolicy('core_tenants_party_registry_select', { for: 'select', to: PARTY_REGISTRY_ROLES, using: sql`true` }),
      pgPolicy('core_tenants_assortment_request_select', {
        for: 'select',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`true`,
      }),
      pgPolicy('core_tenants_party_registry_request_lock', {
        for: 'update',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        using: sql`${table.tenantId} = ${TRUSTED_TENANT_ID}`,
        withCheck: sql`false`,
      }),
      pgPolicy('core_tenants_assortment_request_lock', {
        for: 'update',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`${table.tenantId} = ${TRUSTED_TENANT_ID}`,
        withCheck: sql`false`,
      }),
      pgPolicy('core_tenants_party_registry_worker_lock', {
        for: 'update',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`true`,
        withCheck: sql`false`,
      }),
    ],
  ),
);

const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.tenantId, { onDelete: 'restrict' });

export const legalEntities = enableCoreGovernedRls(
  coreSchema.table(
    'legal_entities',
    {
      legalEntityId: uuid('legal_entity_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      legalName: text('legal_name').notNull(),
      registrationCountry: text('registration_country').notNull(),
      registrationNumber: text('registration_number').notNull(),
      vatId: text('vat_id'),
      status: text('status').notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      uniqueIndex('core_legal_entities_tenant_id_uk').on(table.tenantId, table.legalEntityId),
      uniqueIndex('core_legal_entities_registration_uk').on(
        table.tenantId,
        table.registrationCountry,
        table.registrationNumber,
      ),
      index('core_legal_entities_tenant_idx').on(table.tenantId),
      check('core_legal_entities_status_ck', sql`${table.status} in ('active', 'suspended', 'archived')`),
      sharedRuntimeAllPolicy('legal_entities'),
      pgPolicy('core_legal_entities_party_registry_request_select', {
        for: 'select',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        using: sql`${table.tenantId} = ${TRUSTED_TENANT_ID}`,
      }),
      pgPolicy('core_legal_entities_assortment_request_select', {
        for: 'select',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`${table.tenantId} = ${TRUSTED_TENANT_ID}`,
      }),
      pgPolicy('core_legal_entities_party_registry_worker_select', {
        for: 'select',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`true`,
      }),
    ],
  ),
);

export const principals = enableCoreGovernedRls(
  coreSchema.table(
    'principals',
    {
      principalId: uuid('principal_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      kind: text('kind').$type<PrincipalKind>().notNull(),
      displayName: text('display_name').notNull(),
      /** For a `system` principal: the system workload it was enrolled for, written once by its enrollment. */
      systemWorkloadKey: text('system_workload_key'),
      status: text('status').$type<PrincipalStatus>().notNull(),
      createdAt: createdAt(),
      disabledAt: timestamp('disabled_at', { withTimezone: true }),
    },
    (table) => [
      uniqueIndex('core_principals_tenant_id_uk').on(table.tenantId, table.principalId),
      index('core_principals_tenant_kind_idx').on(table.tenantId, table.kind),
      // One live Principal per Tenant and system workload; an archived one never blocks a new enrollment.
      uniqueIndex('core_principals_system_workload_uk')
        .on(table.tenantId, table.systemWorkloadKey)
        .where(sql`${table.status} <> 'archived'`),
      check('core_principals_kind_ck', sql`${table.kind} in ('human', 'service', 'integration', 'agent', 'system')`),
      check('core_principals_status_ck', sql`${table.status} in ('active', 'disabled', 'archived')`),
      check('core_principals_system_workload_ck', sql`${table.systemWorkloadKey} is null or ${table.kind} = 'system'`),
      sharedRuntimeAllPolicy('principals'),
      pgPolicy('core_principals_party_registry_request_select', {
        for: 'select',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        using: sql`${table.tenantId} = ${TRUSTED_TENANT_ID}`,
      }),
      pgPolicy('core_principals_assortment_request_select', {
        for: 'select',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`${table.tenantId} = ${TRUSTED_TENANT_ID}`,
      }),
    ],
  ),
);

const principalId = (columnName = 'principal_id') => uuid(columnName).notNull();

const optionalPrincipalId = (columnName = 'principal_id') => uuid(columnName);

/** Owner-published enrollment changes serialize with the receiving Action's write. */
export const sourceExecutionGates = enableCoreGovernedRls(
  coreSchema.table(
    'source_execution_gates',
    {
      tenantId: uuid('tenant_id').notNull(),
      gateId: uuid('gate_id').notNull(),
      ownerKey: text('owner_key').notNull(),
      principalId: uuid('principal_id').notNull(),
      legalEntityId: uuid('legal_entity_id'),
      revision: text('revision').notNull(),
      mappingVersion: text('mapping_version').notNull(),
      epoch: uuid('epoch').notNull(),
      active: boolean('active').notNull(),
    },
    (table) => [
      primaryKey({ name: 'source_execution_gates_pk', columns: [table.tenantId, table.gateId] }),
      foreignKey({
        name: 'source_execution_gates_principal_scope_fk',
        columns: [table.tenantId, table.principalId],
        foreignColumns: [principals.tenantId, principals.principalId],
      }),
      foreignKey({
        name: 'source_execution_gates_legal_entity_scope_fk',
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
      }),
    ],
  ),
);

/** Protected admission Actions fail closed until an enrollment is bound. */
export const sourceExecutionGateActions = enableCoreGovernedRls(
  coreSchema.table('source_execution_gate_actions', {
    actionKey: text('action_key').primaryKey(),
    ownerKey: text('owner_key').notNull(),
  }),
);

/** Permanent admission tombstones serialize cancellation with remote owner effects. Only scoped trust routines mutate these. */
export const sourceExecutionFences = enableCoreGovernedRls(
  coreSchema.table(
    'source_execution_fences',
    {
      tenantId: uuid('tenant_id').notNull(),
      admissionInvocationId: uuid('admission_invocation_id').notNull(),
      state: text('state').$type<'open' | 'cancelled'>().notNull(),
      gateId: uuid('gate_id'),
      gateEpoch: uuid('gate_epoch'),
    },
    (table) => [
      primaryKey({ name: 'source_execution_fences_pk', columns: [table.tenantId, table.admissionInvocationId] }),
      check('source_execution_fences_state_ck', sql`${table.state} in ('open', 'cancelled')`),
      check('source_execution_fences_gate_pair_ck', sql`(${table.gateId} is null) = (${table.gateEpoch} is null)`),
      foreignKey({
        columns: [table.tenantId, table.gateId],
        foreignColumns: [sourceExecutionGates.tenantId, sourceExecutionGates.gateId],
        name: 'source_execution_fences_gate_fk',
      }),
    ],
  ),
);

export const principalAuthBindings = enableCoreGovernedRls(
  coreSchema.table(
    'principal_auth_bindings',
    {
      principalAuthBindingId: uuid('principal_auth_binding_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      principalId: principalId(),
      authenticationNamespaceId: text('authentication_namespace_id').notNull(),
      provider: text('provider').notNull(),
      subjectType: text('subject_type').$type<BindingSubjectType>().notNull(),
      providerSubjectId: text('provider_subject_id').notNull(),
      status: text('status').$type<BindingStatus>().notNull(),
      bindingRevision: integer('binding_revision').default(1).notNull(),
      // Nullable for legacy/bootstrap rows whose original writer was not an
      // Action invocation. Governed writes set this to their trusted invocation.
      createdByInvocationId: uuid('created_by_invocation_id'),
      // Nullable for legacy/bootstrap rows. Governed transitions set the stable
      // transition reference and same-state no-ops leave it unchanged.
      lastTransitionRef: uuid('last_transition_ref'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
      revokedAt: timestamp('revoked_at', { withTimezone: true }),
    },
    (table) => [
      uniqueIndex('core_auth_bindings_tenant_id_uk').on(table.tenantId, table.principalAuthBindingId),
      uniqueIndex('core_auth_bindings_namespace_subject_uk').on(
        table.tenantId,
        table.authenticationNamespaceId,
        table.subjectType,
        table.providerSubjectId,
      ),
      uniqueIndex('core_auth_bindings_api_key_subject_global_uk')
        .on(table.provider, table.subjectType, table.providerSubjectId)
        .where(sql`${table.subjectType} = 'api_key'`),
      uniqueIndex('core_auth_bindings_oauth_client_subject_global_uk')
        .on(table.provider, table.providerSubjectId)
        .where(sql`${table.subjectType} = 'oauth_client'`),
      index('core_auth_bindings_principal_idx').on(table.principalId),
      foreignKey({
        columns: [table.tenantId, table.principalId],
        foreignColumns: [principals.tenantId, principals.principalId],
        name: 'core_auth_bindings_tenant_principal_fk',
      }).onDelete('restrict'),
      check('core_auth_bindings_provider_ck', sql`length(${table.provider}) between 1 and 500`),
      check(
        'core_auth_bindings_namespace_ck',
        sql`length(btrim(${table.authenticationNamespaceId})) between 1 and 200 and ${table.authenticationNamespaceId} = btrim(${table.authenticationNamespaceId})`,
      ),
      check('core_auth_bindings_subject_type_ck', sql`${table.subjectType} in ('user', 'api_key', 'oauth_client')`),
      check('core_auth_bindings_subject_id_ck', sql`length(${table.providerSubjectId}) between 1 and 500`),
      check('core_auth_bindings_status_ck', sql`${table.status} in ('pending', 'active', 'revoked', 'disabled')`),
      check('core_auth_bindings_revision_ck', sql`${table.bindingRevision} >= 1`),
      check(
        'core_auth_bindings_lifecycle_ck',
        sql`(${table.status} = 'revoked' and ${table.revokedAt} is not null) or (${table.status} in ('pending', 'active', 'disabled') and ${table.revokedAt} is null)`,
      ),
      sharedRuntimeAllPolicy('principal_auth_bindings'),
      pgPolicy('core_principal_auth_bindings_party_registry_request_select', {
        for: 'select',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        using: sql`${table.tenantId} = ${TRUSTED_TENANT_ID}`,
      }),
      pgPolicy('core_principal_auth_bindings_assortment_request_select', {
        for: 'select',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`${table.tenantId} = ${TRUSTED_TENANT_ID}`,
      }),
    ],
  ),
);

const legalEntityId = () => uuid('legal_entity_id');

const authBindingId = () => uuid('auth_binding_id');

const authContextRefColumns = () => ({
  authBindingId: authBindingId(),
  authContextRef: text('auth_context_ref'),
  impersonatedByPrincipalId: optionalPrincipalId('impersonated_by_principal_id'),
});

export const tenantModuleStates = enableCoreGovernedRls(
  coreSchema.table(
    'tenant_module_states',
    {
      tenantModuleStateId: uuid('tenant_module_state_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      moduleKey: text('module_key').notNull(),
      state: text('state').notNull(),
      lastChangeId: uuid('last_change_id'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      uniqueIndex('core_module_states_tenant_module_uk').on(table.tenantId, table.moduleKey),
      check(
        'core_module_states_state_ck',
        sql`${table.state} in ('inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived')`,
      ),
      sharedRuntimeAllPolicy('tenant_module_states'),
      pgPolicy('core_tenant_module_states_assortment_request_select', {
        for: 'select',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`true`,
      }),
      pgPolicy('core_tenant_module_states_party_registry_select', {
        for: 'select',
        to: PARTY_REGISTRY_ROLES,
        using: sql`true`,
      }),
      pgPolicy('core_tenant_module_states_party_registry_worker_lock', {
        for: 'update',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`true`,
        withCheck: sql`false`,
      }),
    ],
  ),
);

const authContextForeignKeys = (
  prefix: string,
  table: {
    readonly authBindingId: AnyPgColumn;
    readonly impersonatedByPrincipalId: AnyPgColumn;
    readonly principalId: AnyPgColumn;
    readonly tenantId: AnyPgColumn;
  },
) => [
  foreignKey({
    columns: [table.tenantId, table.principalId],
    foreignColumns: [principals.tenantId, principals.principalId],
    name: `${prefix}_tenant_principal_fk`,
  }).onDelete('restrict'),
  foreignKey({
    columns: [table.tenantId, table.authBindingId],
    foreignColumns: [principalAuthBindings.tenantId, principalAuthBindings.principalAuthBindingId],
    name: `${prefix}_tenant_auth_binding_fk`,
  }).onDelete('restrict'),
  foreignKey({
    columns: [table.tenantId, table.impersonatedByPrincipalId],
    foreignColumns: [principals.tenantId, principals.principalId],
    name: `${prefix}_tenant_impersonator_fk`,
  }).onDelete('restrict'),
];

export const actionInvocations = enableCoreGovernedRls(
  coreSchema.table(
    'action_invocations',
    {
      actionInvocationId: uuid('action_invocation_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      legalEntityId: legalEntityId(),
      principalId: optionalPrincipalId(),
      ...authContextRefColumns(),
      authMethod: text('auth_method').$type<ActionAuthMethod>(),
      anonymousSessionRef: text('anonymous_session_ref'),
      traceId: text('trace_id'),
      correlationId: text('correlation_id'),
      actionKey: text('action_key').notNull(),
      idempotencyKey: text('idempotency_key'),
      targetModuleKey: text('target_module_key'),
      targetResourceType: text('target_resource_type'),
      targetResourceId: text('target_resource_id'),
      status: text('status').$type<ActionInvocationStatus>().notNull(),
      requestHash: text('request_hash').notNull(),
      startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
      completedAt: timestamp('completed_at', { withTimezone: true }),
      /**
       * The reply a succeeded invocation committed, saved with its commit so a same-key retry receives
       * it again: the canonical JSON encoding of the Action's result (`result`) or of the domain error
       * a committed domain rejection returned (`rejection`).
       */
      committedReplyJson: jsonb('committed_reply_json').$type<{
        readonly encoded: Schema.Json;
        readonly kind: 'rejection' | 'result';
      }>(),
    },
    (table) => [
      uniqueIndex('core_action_invocations_tenant_id_uk').on(table.tenantId, table.actionInvocationId),
      uniqueIndex('core_action_invocations_idempotency_uk')
        .on(table.tenantId, table.actionKey, table.principalId, table.idempotencyKey)
        .where(sql`${table.idempotencyKey} is not null`),
      index('core_action_invocations_tenant_started_idx').on(table.tenantId, table.startedAt),
      index('core_action_invocations_target_idx').on(
        table.tenantId,
        table.targetModuleKey,
        table.targetResourceType,
        table.targetResourceId,
      ),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_action_invocations_tenant_legal_entity_fk',
      }).onDelete('restrict'),
      ...authContextForeignKeys('core_action_invocations', table),
      check(
        'core_action_invocations_auth_method_ck',
        sql`${table.authMethod} is null or ${table.authMethod} in ('session', 'api_key', 'system', 'support_impersonation', 'oauth_client')`,
      ),
      check(
        'core_action_invocations_status_ck',
        sql`${table.status} in ('received', 'proposed', 'rejected', 'running', 'succeeded', 'failed', 'indeterminate', 'replayed')`,
      ),
      check(
        'core_action_invocations_committed_reply_ck',
        // IS TRUE: a missing or JSON-null `kind` makes the comparison UNKNOWN, which a CHECK would pass.
        sql`${table.committedReplyJson} is null or (${table.status} = 'succeeded' and jsonb_typeof(${table.committedReplyJson}) = 'object' and ${table.committedReplyJson} ->> 'kind' in ('result', 'rejection') and ${table.committedReplyJson} -> 'encoded' is not null) is true`,
      ),
      sharedRuntimeAllPolicy('action_invocations'),
      pgPolicy('core_action_invocations_party_registry_request_select', {
        for: 'select',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        using: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and starts_with(${table.actionKey}, ${PARTY_REGISTRY_ACTION_KEY_PREFIX})`,
      }),
      pgPolicy('core_action_invocations_assortment_request_select', {
        for: 'select',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and starts_with(${table.actionKey}, ${ASSORTMENT_ACTION_KEY_PREFIX})`,
      }),
      pgPolicy('core_action_invocations_party_registry_request_insert', {
        for: 'insert',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and starts_with(${table.actionKey}, ${PARTY_REGISTRY_ACTION_KEY_PREFIX})`,
      }),
      pgPolicy('core_action_invocations_assortment_request_insert', {
        for: 'insert',
        to: ASSORTMENT_REQUEST_ROLE,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and starts_with(${table.actionKey}, ${ASSORTMENT_ACTION_KEY_PREFIX})`,
      }),
      pgPolicy('core_action_invocations_party_registry_request_update', {
        for: 'update',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        using: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and starts_with(${table.actionKey}, ${PARTY_REGISTRY_ACTION_KEY_PREFIX})`,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and starts_with(${table.actionKey}, ${PARTY_REGISTRY_ACTION_KEY_PREFIX})`,
      }),
      pgPolicy('core_action_invocations_assortment_request_update', {
        for: 'update',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and starts_with(${table.actionKey}, ${ASSORTMENT_ACTION_KEY_PREFIX})`,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and starts_with(${table.actionKey}, ${ASSORTMENT_ACTION_KEY_PREFIX})`,
      }),
      pgPolicy('core_action_invocations_party_registry_worker_select', {
        for: 'select',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`true`,
      }),
    ],
  ),
);

const actionInvocationId = () => uuid('action_invocation_id');

export const tenantModuleStateChanges = coreSchema.table(
  'tenant_module_state_changes',
  {
    moduleStateChangeId: uuid('module_state_change_id').defaultRandom().primaryKey(),
    tenantId: tenantId(),
    moduleKey: text('module_key').notNull(),
    previousState: text('previous_state'),
    newState: text('new_state').notNull(),
    changedByPrincipalId: optionalPrincipalId('changed_by_principal_id'),
    actionInvocationId: actionInvocationId(),
    changeSource: text('change_source').notNull(),
    reason: text('reason'),
    occurredAt: occurredAt(),
  },
  (table) => [
    index('core_module_state_changes_tenant_module_idx').on(table.tenantId, table.moduleKey, table.occurredAt),
    foreignKey({
      columns: [table.tenantId, table.changedByPrincipalId],
      foreignColumns: [principals.tenantId, principals.principalId],
      name: 'core_module_state_changes_tenant_principal_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.actionInvocationId],
      foreignColumns: [actionInvocations.tenantId, actionInvocations.actionInvocationId],
      name: 'core_module_state_changes_tenant_invocation_fk',
    }).onDelete('restrict'),
    check('core_module_state_changes_source_ck', sql`${table.changeSource} in ('user', 'support', 'system')`),
    check(
      'core_module_state_changes_new_state_ck',
      sql`${table.newState} in ('inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived')`,
    ),
  ],
);

export const auditEvents = enableCoreGovernedRls(
  coreSchema.table(
    'audit_events',
    {
      auditEventId: uuid('audit_event_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      legalEntityId: legalEntityId(),
      actionInvocationId: actionInvocationId(),
      principalId: optionalPrincipalId(),
      ...authContextRefColumns(),
      authMethod: text('auth_method').notNull(),
      eventType: text('event_type').notNull(),
      outcome: text('outcome').notNull(),
      outcomeStage: text('outcome_stage').notNull(),
      outcomeCode: text('outcome_code').notNull(),
      auditProfile: text('audit_profile').notNull(),
      targetModuleKey: text('target_module_key'),
      targetResourceType: text('target_resource_type'),
      targetResourceId: text('target_resource_id'),
      evidenceJson: jsonb('evidence_json')
        .notNull()
        .default(sql`'{}'::jsonb`),
      occurredAt: occurredAt(),
    },
    (table) => [
      uniqueIndex('core_audit_events_tenant_id_uk').on(table.tenantId, table.auditEventId),
      index('core_audit_events_tenant_occurred_idx').on(table.tenantId, table.occurredAt),
      index('core_audit_events_action_idx').on(table.actionInvocationId),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_audit_events_tenant_legal_entity_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.actionInvocationId],
        foreignColumns: [actionInvocations.tenantId, actionInvocations.actionInvocationId],
        name: 'core_audit_events_tenant_invocation_fk',
      }).onDelete('restrict'),
      ...authContextForeignKeys('core_audit_events', table),
      check('core_audit_events_outcome_ck', sql`${table.outcome} in ('allowed', 'denied', 'succeeded', 'failed')`),
      check(
        'core_audit_events_stage_ck',
        sql`${table.outcomeStage} in ('system', 'authn', 'authz', 'policy', 'validation', 'execution')`,
      ),
      check('core_audit_events_profile_ck', sql`${table.auditProfile} in ('standard', 'sensitive', 'minimal')`),
      sharedRuntimeAllPolicy('audit_events'),
      pgPolicy('core_audit_events_party_registry_request_select', {
        for: 'select',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        using: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and exists (select 1 from core.action_invocations as i where i.action_invocation_id = ${table.actionInvocationId} and starts_with(i.action_key, ${PARTY_REGISTRY_ACTION_KEY_PREFIX}))`,
      }),
      pgPolicy('core_audit_events_assortment_request_select', {
        for: 'select',
        to: ASSORTMENT_REQUEST_ROLE,
        using: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and exists (select 1 from core.action_invocations as i where i.action_invocation_id = ${table.actionInvocationId} and starts_with(i.action_key, ${ASSORTMENT_ACTION_KEY_PREFIX}))`,
      }),
      pgPolicy('core_audit_events_party_registry_request_insert', {
        for: 'insert',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and exists (select 1 from core.action_invocations as i where i.action_invocation_id = ${table.actionInvocationId} and starts_with(i.action_key, ${PARTY_REGISTRY_ACTION_KEY_PREFIX}))`,
      }),
      pgPolicy('core_audit_events_assortment_request_insert', {
        for: 'insert',
        to: ASSORTMENT_REQUEST_ROLE,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and exists (select 1 from core.action_invocations as i where i.action_invocation_id = ${table.actionInvocationId} and starts_with(i.action_key, ${ASSORTMENT_ACTION_KEY_PREFIX}))`,
      }),
    ],
  ),
);

const auditEventId = () => uuid('audit_event_id');

/** A tenant's themes: the UI kit's brand data, validated by the kit when saved (core.themes). */
export const tenantThemes = enableCoreGovernedRls(
  coreSchema.table(
    'tenant_themes',
    {
      tenantId: tenantId(),
      themeKey: text('theme_key').notNull(),
      label: text('label').notNull(),
      modes: text('modes').$type<'light' | 'dark'>().array().notNull(),
      tokens: jsonb('tokens').$type<Readonly<Record<string, string>>>().notNull(),
      defaults: jsonb('defaults').$type<TenantThemeDefaults>(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.themeKey], name: 'core_tenant_themes_pk' }),
      check(
        'core_tenant_themes_key_ck',
        sql`length(${table.themeKey}) <= 64 and ${table.themeKey} ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'`,
      ),
      check('core_tenant_themes_label_ck', sql`length(${table.label}) between 1 and 120`),
      check(
        'core_tenant_themes_modes_ck',
        sql`array_ndims(${table.modes}) = 1 and ${table.modes} <@ array['light', 'dark']::text[] and (cardinality(${table.modes}) = 1 or (cardinality(${table.modes}) = 2 and ${table.modes} @> array['light', 'dark']::text[]))`,
      ),
      sharedRuntimeAllPolicy('tenant_themes'),
    ],
  ),
);

/** The one theme a tenant uses. No row is the default (the kit's Business brand). */
export const tenantThemeAttachments = enableCoreGovernedRls(
  coreSchema.table(
    'tenant_theme_attachments',
    {
      tenantId: tenantId().primaryKey(),
      themeKey: text('theme_key').notNull(),
      updatedAt: updatedAt(),
    },
    (table) => [
      foreignKey({
        columns: [table.tenantId, table.themeKey],
        foreignColumns: [tenantThemes.tenantId, tenantThemes.themeKey],
        name: 'core_tenant_theme_attachments_theme_fk',
      }).onDelete('restrict'),
      sharedRuntimeAllPolicy('tenant_theme_attachments'),
    ],
  ),
);

export const dataAccessEvents = enableCoreGovernedRls(
  coreSchema.table(
    'data_access_events',
    {
      dataAccessEventId: uuid('data_access_event_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      legalEntityId: legalEntityId(),
      actionInvocationId: actionInvocationId(),
      principalId: principalId(),
      ...authContextRefColumns(),
      authMethod: text('auth_method').notNull(),
      outcome: text('outcome').notNull(),
      outcomeStage: text('outcome_stage').notNull(),
      outcomeCode: text('outcome_code').notNull(),
      accessKind: text('access_kind').notNull(),
      servingModuleKey: text('serving_module_key').notNull(),
      targetModuleKey: text('target_module_key'),
      targetResourceType: text('target_resource_type'),
      targetResourceId: text('target_resource_id'),
      queryHash: text('query_hash'),
      resultCount: integer('result_count').notNull(),
      resultFingerprintSchema: text('result_fingerprint_schema'),
      resultFingerprintHash: text('result_fingerprint_hash'),
      evidencePolicyKey: text('evidence_policy_key').notNull(),
      evidenceCaptureMode: text('evidence_capture_mode').notNull(),
      evidencePayloadJson: jsonb('evidence_payload_json'),
      redactionProfile: text('redaction_profile'),
      occurredAt: occurredAt(),
    },
    (table) => [
      uniqueIndex('core_data_access_events_tenant_id_uk').on(table.tenantId, table.dataAccessEventId),
      index('core_data_access_events_tenant_occurred_idx').on(table.tenantId, table.occurredAt),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_data_access_events_tenant_legal_entity_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.actionInvocationId],
        foreignColumns: [actionInvocations.tenantId, actionInvocations.actionInvocationId],
        name: 'core_data_access_events_tenant_invocation_fk',
      }).onDelete('restrict'),
      ...authContextForeignKeys('core_data_access_events', table),
      check('core_data_access_events_outcome_ck', sql`${table.outcome} in ('allowed', 'denied', 'failed')`),
      check(
        'core_data_access_events_stage_ck',
        sql`${table.outcomeStage} in ('authn', 'context', 'module_state', 'authz', 'policy', 'execution', 'evidence')`,
      ),
      check(
        'core_data_access_events_access_kind_ck',
        sql`${table.accessKind} in ('read', 'list', 'search', 'export', 'download')`,
      ),
      check(
        'core_data_access_events_capture_mode_ck',
        sql`${table.evidenceCaptureMode} in ('metadata_only', 'hash_only', 'redacted_payload', 'stored_artifact')`,
      ),
      check(
        'core_data_access_events_redaction_ck',
        sql`(${table.evidenceCaptureMode} = 'redacted_payload' and ${table.redactionProfile} is not null and ${table.evidencePayloadJson} is not null) or (${table.evidenceCaptureMode} <> 'redacted_payload' and ${table.redactionProfile} is null)`,
      ),
      sharedRuntimeAllPolicy('data_access_events'),
      pgPolicy('core_data_access_events_party_registry_request_insert', {
        for: 'insert',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and ${table.servingModuleKey} = ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_data_access_events_assortment_request_insert', {
        for: 'insert',
        to: ASSORTMENT_REQUEST_ROLE,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and ${table.servingModuleKey} = ${ASSORTMENT_MODULE_KEY}`,
      }),
    ],
  ),
);

const dataAccessEventId = () => uuid('data_access_event_id');

export const domainEvents = enableCoreGovernedRls(
  coreSchema.table(
    'domain_events',
    {
      domainEventId: uuid('domain_event_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      legalEntityId: legalEntityId(),
      actionInvocationId: actionInvocationId(),
      producerModuleKey: text('producer_module_key').notNull(),
      eventType: text('event_type').notNull(),
      subjectModuleKey: text('subject_module_key').notNull(),
      subjectResourceType: text('subject_resource_type').notNull(),
      subjectResourceId: text('subject_resource_id').notNull(),
      payloadJson: jsonb('payload_json')
        .notNull()
        .default(sql`'{}'::jsonb`),
      // PostgreSQL owns sequence allocation. A global sequence is monotonic for
      // every tenant stream, permits gaps, and is safe across concurrent
      // transactions without application-side max + 1 allocation.
      tenantSequenceNo: bigint('tenant_sequence_no', { mode: 'bigint' })
        .default(sql`nextval('core.domain_event_tenant_sequence_no_seq'::regclass)`)
        .notNull(),
      occurredAt: occurredAt(),
    },
    (table) => [
      uniqueIndex('core_domain_events_tenant_id_uk').on(table.tenantId, table.domainEventId),
      uniqueIndex('core_domain_events_tenant_sequence_uk').on(table.tenantId, table.tenantSequenceNo),
      index('core_domain_events_subject_idx').on(
        table.tenantId,
        table.subjectModuleKey,
        table.subjectResourceType,
        table.subjectResourceId,
      ),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_domain_events_tenant_legal_entity_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.actionInvocationId],
        foreignColumns: [actionInvocations.tenantId, actionInvocations.actionInvocationId],
        name: 'core_domain_events_tenant_invocation_fk',
      }).onDelete('restrict'),
      sharedRuntimeAllPolicy('domain_events'),
      pgPolicy('core_domain_events_party_registry_request_insert', {
        for: 'insert',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and ${table.producerModuleKey} = ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_domain_events_assortment_request_insert', {
        for: 'insert',
        to: ASSORTMENT_REQUEST_ROLE,
        withCheck: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and ${table.producerModuleKey} = ${ASSORTMENT_MODULE_KEY}`,
      }),
      pgPolicy('core_domain_events_party_registry_worker_select', {
        for: 'select',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`true`,
      }),
      pgPolicy('core_domain_events_party_registry_worker_lock', {
        for: 'update',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`true`,
        withCheck: sql`false`,
      }),
    ],
  ),
);

const domainEventId = () => uuid('domain_event_id');

export const outboxMessages = enableCoreGovernedRls(
  coreSchema.table(
    'outbox_messages',
    {
      outboxMessageId: uuid('outbox_message_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      domainEventId: domainEventId().notNull(),
      producerModuleKey: text('producer_module_key').notNull(),
      topic: text('topic').notNull(),
      completionConsumerModuleKey: text('completion_consumer_module_key'),
      completionOriginalRevision: text('completion_original_revision'),
      payloadJson: jsonb('payload_json')
        .notNull()
        .default(sql`'{}'::jsonb`),
      matchedAt: timestamp('matched_at', { withTimezone: true }),
      createdAt: createdAt(),
    },
    (table) => [
      check(
        'core_outbox_messages_completion_pair_ck',
        sql`(
      ${table.completionConsumerModuleKey} is null and ${table.completionOriginalRevision} is null
    ) or (
      length(btrim(${table.completionConsumerModuleKey})) > 0 and
      length(btrim(${table.completionOriginalRevision})) > 0 and
      ${table.completionConsumerModuleKey} is not null and ${table.completionOriginalRevision} is not null
    )`,
      ),
      index('core_outbox_messages_unmatched_idx')
        .on(table.createdAt)
        .where(sql`${table.matchedAt} is null`),
      foreignKey({
        columns: [table.tenantId, table.domainEventId],
        foreignColumns: [domainEvents.tenantId, domainEvents.domainEventId],
        name: 'core_outbox_messages_tenant_domain_event_fk',
      }).onDelete('restrict'),
      sharedRuntimeAllPolicy('outbox_messages'),
      pgPolicy('core_outbox_messages_party_registry_request_insert', {
        for: 'insert',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        withCheck: sql`${table.tenantId} = ${TRUSTED_TENANT_ID} and ${table.producerModuleKey} = ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_outbox_messages_assortment_request_insert', {
        for: 'insert',
        to: ASSORTMENT_REQUEST_ROLE,
        withCheck: sql`${table.tenantId} = ${TRUSTED_TENANT_ID} and ${table.producerModuleKey} = ${ASSORTMENT_MODULE_KEY}`,
      }),
      pgPolicy('core_outbox_messages_party_registry_worker_select', {
        for: 'select',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`true`,
      }),
      pgPolicy('core_outbox_messages_party_registry_worker_update', {
        for: 'update',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`true`,
        withCheck: sql`true`,
      }),
    ],
  ),
);

export const outboxDeliveries = coreSchema.table(
  'outbox_deliveries',
  {
    outboxDeliveryId: uuid('outbox_delivery_id').defaultRandom().primaryKey(),
    outboxMessageId: uuid('outbox_message_id')
      .notNull()
      .references(() => outboxMessages.outboxMessageId, {
        onDelete: 'cascade',
      }),
    workerKey: text('worker_key').notNull(),
    consumerModuleKey: text('consumer_module_key').notNull(),
    status: text('status').default('pending').notNull(),
    attemptsCount: integer('attempts_count').default(0).notNull(),
    availableAt: timestamp('available_at', { withTimezone: true }).defaultNow().notNull(),
    claimedBy: text('claimed_by'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('core_outbox_deliveries_message_worker_uk').on(table.outboxMessageId, table.workerKey),
    index('core_outbox_deliveries_pending_idx')
      .on(table.availableAt)
      .where(sql`${table.status} = 'pending'`),
    index('core_outbox_deliveries_message_idx').on(table.outboxMessageId),
    index('core_outbox_deliveries_worker_status_idx').on(table.workerKey, table.status),
    check(
      'core_outbox_deliveries_status_ck',
      sql`${table.status} in ('pending', 'processing', 'done', 'dead', 'released')`,
    ),
    check('core_outbox_deliveries_attempts_count_ck', sql`${table.attemptsCount} >= 0`),
  ],
);

export const OutboxDeliveryResolutionActionSchema = Schema.Literals(['redrive', 'release']);
export type OutboxDeliveryResolutionAction = typeof OutboxDeliveryResolutionActionSchema.Type;

/**
 * Append-only operator decisions about dead deliveries. Only the migration administrator writes it; its
 * triggers bind each row to one exact dead delivery and apply the redrive or release in the same statement.
 */
export const outboxDeliveryResolutions = enableCoreGovernedRls(
  coreSchema.table(
    'outbox_delivery_resolutions',
    {
      outboxDeliveryResolutionId: uuid('outbox_delivery_resolution_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      outboxMessageId: uuid('outbox_message_id').notNull(),
      outboxDeliveryId: uuid('outbox_delivery_id').notNull(),
      workerKey: text('worker_key').notNull(),
      action: text('action').$type<OutboxDeliveryResolutionAction>().notNull(),
      deadAttemptsCount: integer('dead_attempts_count').notNull(),
      operatorName: text('operator_name').notNull(),
      reason: text('reason').notNull(),
      recordedBy: text('recorded_by')
        .default(sql`session_user`)
        .notNull(),
      recordedTransactionId: text('recorded_transaction_id')
        .default(sql`(pg_current_xact_id())::text`)
        .notNull(),
      recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
      index('core_outbox_delivery_resolutions_delivery_idx').on(table.outboxDeliveryId, table.recordedAt),
      foreignKey({
        columns: [table.tenantId],
        foreignColumns: [tenants.tenantId],
        name: 'core_outbox_delivery_resolutions_tenant_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.outboxDeliveryId],
        foreignColumns: [outboxDeliveries.outboxDeliveryId],
        name: 'core_outbox_delivery_resolutions_delivery_fk',
      }).onDelete('restrict'),
      check('core_outbox_delivery_resolutions_action_ck', sql`${table.action} in ('redrive', 'release')`),
      check(
        'core_outbox_delivery_resolutions_operator_ck',
        sql`length(btrim(${table.operatorName})) between 1 and 200`,
      ),
      check('core_outbox_delivery_resolutions_reason_ck', sql`length(btrim(${table.reason})) between 1 and 2000`),
      check('core_outbox_delivery_resolutions_attempts_ck', sql`${table.deadAttemptsCount} >= 0`),
      pgPolicy('core_outbox_delivery_resolutions_select', {
        for: 'select',
        to: SHARED_RUNTIME_ROLE,
        using: sql`true`,
      }),
    ],
  ),
);

export const outboxAttempts = coreSchema.table(
  'outbox_attempts',
  {
    outboxAttemptId: uuid('outbox_attempt_id').defaultRandom().primaryKey(),
    outboxDeliveryId: uuid('outbox_delivery_id')
      .notNull()
      .references(() => outboxDeliveries.outboxDeliveryId, {
        onDelete: 'cascade',
      }),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    errorMessage: text('error_message'),
  },
  (table) => [index('core_outbox_attempts_delivery_started_idx').on(table.outboxDeliveryId, table.startedAt)],
);

export const mediaAssets = coreSchema.table(
  'media_assets',
  {
    mediaAssetId: uuid('media_asset_id').defaultRandom().primaryKey(),
    tenantId: tenantId(),
    legalEntityId: legalEntityId(),
    ingestedByPrincipalId: optionalPrincipalId('ingested_by_principal_id'),
    ingestionSource: text('ingestion_source').notNull(),
    externalSourceRef: text('external_source_ref'),
    storageProvider: text('storage_provider').notNull(),
    storageKey: text('storage_key').notNull(),
    storageObjectVersionRef: text('storage_object_version_ref'),
    originalFilename: text('original_filename'),
    displayFilename: text('display_filename').notNull(),
    mimeType: text('mime_type').notNull(),
    byteSize: bigint('byte_size', { mode: 'bigint' }).notNull(),
    contentSha256: text('content_sha256'),
    sealedAt: timestamp('sealed_at', { withTimezone: true }),
    processingStatus: text('processing_status').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('core_media_assets_tenant_id_uk').on(table.tenantId, table.mediaAssetId),
    uniqueIndex('core_media_assets_storage_uk').on(
      table.storageProvider,
      table.storageKey,
      table.storageObjectVersionRef,
    ),
    index('core_media_assets_tenant_idx').on(table.tenantId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId],
      foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
      name: 'core_media_assets_tenant_legal_entity_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.ingestedByPrincipalId],
      foreignColumns: [principals.tenantId, principals.principalId],
      name: 'core_media_assets_tenant_principal_fk',
    }).onDelete('restrict'),
    check(
      'core_media_assets_ingestion_source_ck',
      sql`${table.ingestionSource} in ('user', 'integration', 'import', 'system')`,
    ),
    check(
      'core_media_assets_processing_status_ck',
      sql`${table.processingStatus} in ('uploaded', 'scanning', 'ready', 'failed')`,
    ),
  ],
);

const mediaAssetId = () => uuid('media_asset_id').notNull();

export const mediaLinks = coreSchema.table(
  'media_links',
  {
    mediaLinkId: uuid('media_link_id').defaultRandom().primaryKey(),
    tenantId: tenantId(),
    mediaAssetId: mediaAssetId(),
    linkedByPrincipalId: optionalPrincipalId('linked_by_principal_id'),
    actionInvocationId: actionInvocationId(),
    linkSource: text('link_source').notNull(),
    targetModuleKey: text('target_module_key').notNull(),
    targetResourceType: text('target_resource_type').notNull(),
    targetResourceId: text('target_resource_id').notNull(),
    linkKind: text('link_kind').notNull(),
    createdAt: createdAt(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    index('core_media_links_target_idx').on(
      table.tenantId,
      table.targetModuleKey,
      table.targetResourceType,
      table.targetResourceId,
    ),
    foreignKey({
      columns: [table.tenantId, table.mediaAssetId],
      foreignColumns: [mediaAssets.tenantId, mediaAssets.mediaAssetId],
      name: 'core_media_links_tenant_asset_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.linkedByPrincipalId],
      foreignColumns: [principals.tenantId, principals.principalId],
      name: 'core_media_links_tenant_principal_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.actionInvocationId],
      foreignColumns: [actionInvocations.tenantId, actionInvocations.actionInvocationId],
      name: 'core_media_links_tenant_invocation_fk',
    }).onDelete('restrict'),
    check('core_media_links_source_ck', sql`${table.linkSource} in ('user', 'integration', 'import', 'system')`),
  ],
);

export const evidenceReferences = coreSchema.table(
  'evidence_references',
  {
    evidenceReferenceId: uuid('evidence_reference_id').defaultRandom().primaryKey(),
    tenantId: tenantId(),
    legalEntityId: legalEntityId(),
    mediaAssetId: mediaAssetId(),
    sourceKind: text('source_kind').notNull(),
    actionInvocationId: actionInvocationId(),
    auditEventId: auditEventId(),
    dataAccessEventId: dataAccessEventId(),
    domainEventId: domainEventId(),
    evidenceKind: text('evidence_kind').notNull(),
    subjectModuleKey: text('subject_module_key'),
    subjectResourceType: text('subject_resource_type'),
    subjectResourceId: text('subject_resource_id'),
    evidencePolicyKey: text('evidence_policy_key').notNull(),
    retentionPolicyKey: text('retention_policy_key').notNull(),
    artifactContentSha256: text('artifact_content_sha256').notNull(),
    storageLockScope: text('storage_lock_scope').notNull(),
    storageLockMode: text('storage_lock_mode').notNull(),
    storageLegalHold: boolean('storage_legal_hold').default(false).notNull(),
    storageRetainUntil: timestamp('storage_retain_until', {
      withTimezone: true,
    }),
    storageLockStatus: text('storage_lock_status').notNull(),
    storageLockVerifiedAt: timestamp('storage_lock_verified_at', {
      withTimezone: true,
    }),
    storageLockEvidenceJson: jsonb('storage_lock_evidence_json')
      .notNull()
      .default(sql`'{}'::jsonb`),
    retainUntil: timestamp('retain_until', { withTimezone: true }),
    legalHoldUntil: timestamp('legal_hold_until', { withTimezone: true }),
    dispositionStatus: text('disposition_status').notNull(),
    dataClassification: text('data_classification').notNull(),
    schemaKey: text('schema_key'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    index('core_evidence_references_subject_idx').on(
      table.tenantId,
      table.subjectModuleKey,
      table.subjectResourceType,
      table.subjectResourceId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId],
      foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
      name: 'core_evidence_tenant_legal_entity_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.mediaAssetId],
      foreignColumns: [mediaAssets.tenantId, mediaAssets.mediaAssetId],
      name: 'core_evidence_tenant_asset_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.actionInvocationId],
      foreignColumns: [actionInvocations.tenantId, actionInvocations.actionInvocationId],
      name: 'core_evidence_tenant_invocation_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.auditEventId],
      foreignColumns: [auditEvents.tenantId, auditEvents.auditEventId],
      name: 'core_evidence_tenant_audit_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.dataAccessEventId],
      foreignColumns: [dataAccessEvents.tenantId, dataAccessEvents.dataAccessEventId],
      name: 'core_evidence_tenant_data_access_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.domainEventId],
      foreignColumns: [domainEvents.tenantId, domainEvents.domainEventId],
      name: 'core_evidence_tenant_domain_event_fk',
    }).onDelete('restrict'),
    check(
      'core_evidence_references_source_kind_ck',
      sql`${table.sourceKind} in ('action', 'audit', 'data_access', 'domain_event')`,
    ),
    check(
      'core_evidence_references_source_one_ck',
      sql`num_nonnulls(${table.actionInvocationId}, ${table.auditEventId}, ${table.dataAccessEventId}, ${table.domainEventId}) = 1`,
    ),
    check(
      'core_evidence_references_subject_all_ck',
      sql`num_nonnulls(${table.subjectModuleKey}, ${table.subjectResourceType}, ${table.subjectResourceId}) in (0, 3)`,
    ),
    check(
      'core_evidence_references_disposition_ck',
      sql`${table.dispositionStatus} in ('active', 'expired', 'deleted', 'legal_hold')`,
    ),
    check(
      'core_evidence_references_classification_ck',
      sql`${table.dataClassification} in ('internal', 'confidential', 'restricted')`,
    ),
  ],
);

/** The Party Registry worker maintains only Party Registry projections under its session tenant setting. */
const partyRegistryWorkerSearchPolicies = (
  prefix: string,
  table: { readonly sourceModuleKey: AnyPgColumn; readonly tenantId: AnyPgColumn },
  writerModuleKey?: AnyPgColumn,
) => {
  const writer =
    writerModuleKey === undefined
      ? table.sourceModuleKey
      : sql`coalesce(nullif(${writerModuleKey}, ''), ${table.sourceModuleKey})`;
  const predicate =
    writerModuleKey === undefined
      ? sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.sourceModuleKey} = ${PARTY_REGISTRY_MODULE_KEY}`
      : sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${writer} = ${PARTY_REGISTRY_MODULE_KEY} and ${table.sourceModuleKey} = ${PARTY_REGISTRY_MODULE_KEY}`;
  return [
    pgPolicy(`${prefix}_party_registry_worker_select`, {
      for: 'select',
      to: PARTY_REGISTRY_WORKER_ROLE,
      using: predicate,
    }),
    pgPolicy(`${prefix}_party_registry_worker_insert`, {
      for: 'insert',
      to: PARTY_REGISTRY_WORKER_ROLE,
      withCheck: predicate,
    }),
    pgPolicy(`${prefix}_party_registry_worker_update`, {
      for: 'update',
      to: PARTY_REGISTRY_WORKER_ROLE,
      using: predicate,
      withCheck: predicate,
    }),
  ];
};

/** PostgreSQL `tsvector`; Core Search writes application-built lexemes with an explicit cast. */
const tsvector = customType<{ data: string; driverData: string }>({ dataType: () => 'tsvector' });

/** A numeric array whose `NULL` elements mean "unknown"; the array itself is never null. */
const structuredMetricArray = (name: string) => numeric(name).array().$type<(string | null)[]>().notNull();

const structuredScopeId = () => bigint('scope_id', { mode: 'bigint' }).notNull();
const structuredTenantId = () => uuid('tenant_id').notNull();

/**
 * UTF-8 byte bounds of the three name-order keys. The order index holds the complete
 * `(title_key, title_sort, resource_id)` key in "C", so one index scan returns a keyset page with
 * every tie-break and no sort. A btree tuple is limited to 2704 bytes; the tuple header, the tenant
 * id, the scope id and three aligned text headers take at most 53, and these bounds 2640. The check
 * constraint `core_search_structured_entries_order_key_ck` rejects a row outside the bounds, so a
 * document whose folded title or resource id is longer cannot be staged.
 */
const structuredByteBound = (bytes: number): SQL => sql.raw(bytes.toString());

/** Structured search rows are visible to the shared runtime only inside its session tenant. */
const structuredSearchTenantPolicies = (tableName: string, predicate: SQL) => [
  pgPolicy(`core_${tableName}_tenant_select`, { for: 'select', to: SHARED_RUNTIME_ROLE, using: predicate }),
  pgPolicy(`core_${tableName}_tenant_insert`, { for: 'insert', to: SHARED_RUNTIME_ROLE, withCheck: predicate }),
  pgPolicy(`core_${tableName}_tenant_update`, {
    for: 'update',
    to: SHARED_RUNTIME_ROLE,
    using: predicate,
    withCheck: predicate,
  }),
  pgPolicy(`core_${tableName}_tenant_delete`, { for: 'delete', to: SHARED_RUNTIME_ROLE, using: predicate }),
];

const structuredTenantPredicate = (tenantColumn: AnyPgColumn): SQL => sql`${tenantColumn} = ${SESSION_TENANT_ID}`;

/**
 * One allocated scope per (unit, generation); it owns the facet dictionary and the index profile.
 * Like the rebuild and index rows of the same unit, a Party Registry scope is closed to the shared
 * runtime; the tenant-qualified foreign keys bind every child table to its scope. The index rows of
 * the generation reference the scope together with its unit and generation, so a scope is deleted
 * only after them.
 */
export const searchStructuredScopes = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_scopes',
    {
      scopeId: bigint('scope_id', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
      tenantId: tenantId(),
      sourceModuleKey: text('source_module_key').notNull(),
      sourceResourceType: text('source_resource_type').notNull(),
      writerModuleKey: text('writer_module_key').notNull(),
      projectionKey: text('projection_key').notNull(),
      sliceKey: text('slice_key').notNull(),
      generationKey: text('generation_key').notNull(),
      profileFingerprint: text('profile_fingerprint').notNull(),
      profileJson: jsonb('profile_json').notNull(),
      nextKeyId: integer('next_key_id').default(1).notNull(),
      createdAt: createdAt(),
    },
    (table) => [
      uniqueIndex('core_search_structured_scopes_unit_uk').on(
        table.tenantId,
        table.sourceModuleKey,
        table.sourceResourceType,
        table.writerModuleKey,
        table.projectionKey,
        table.sliceKey,
        table.generationKey,
      ),
      uniqueIndex('core_search_structured_scopes_tenant_uk').on(table.tenantId, table.scopeId),
      uniqueIndex('core_search_structured_scopes_generation_uk').on(
        table.tenantId,
        table.scopeId,
        table.sourceModuleKey,
        table.sourceResourceType,
        table.writerModuleKey,
        table.projectionKey,
        table.sliceKey,
        table.generationKey,
      ),
      check('core_search_structured_scopes_fingerprint_ck', sql`${table.profileFingerprint} ~ '^[a-f0-9]{64}$'`),
      ...structuredSearchTenantPolicies(
        'search_structured_scopes',
        sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
      ),
    ],
  ),
);

/** Every structured child row belongs to exactly one scope of its own tenant. */
const structuredScopeForeignKey = (name: string, tenantColumn: AnyPgColumn, scopeColumn: AnyPgColumn) =>
  foreignKey({
    columns: [tenantColumn, scopeColumn],
    foreignColumns: [searchStructuredScopes.tenantId, searchStructuredScopes.scopeId],
    name,
  }).onDelete('cascade');

export const searchIndexEntries = enableCoreGovernedRls(
  coreSchema.table(
    'search_index_entries',
    {
      searchIndexEntryId: uuid('search_index_entry_id').defaultRandom().primaryKey(),
      tenantId: tenantId(),
      legalEntityId: legalEntityId(),
      sourceModuleKey: text('source_module_key').notNull(),
      sourceResourceType: text('source_resource_type').notNull(),
      sourceResourceId: text('source_resource_id').notNull(),
      writerModuleKey: text('writer_module_key').default('').notNull(),
      projectionKey: text('projection_key').default('owner').notNull(),
      sliceKey: text('slice_key').default('default').notNull(),
      generationKey: text('generation_key').default('live').notNull(),
      /** The structured scope this row is indexed in; null for a projection without a structured profile. */
      structuredScopeId: bigint('structured_scope_id', { mode: 'bigint' }),
      title: text('title').notNull(),
      bodyText: text('body_text').notNull(),
      deleted: boolean('deleted').default(false).notNull(),
      facetsJson: jsonb('facets_json')
        .notNull()
        .default(sql`'{}'::jsonb`),
      projectionVersion: bigint('projection_version', { mode: 'bigint' })
        .default(sql`1`)
        .notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      uniqueIndex('core_search_index_entries_source_uk').on(
        table.tenantId,
        table.sourceModuleKey,
        table.sourceResourceType,
        table.sourceResourceId,
        table.writerModuleKey,
        table.projectionKey,
        table.sliceKey,
        table.generationKey,
      ),
      index('core_search_index_entries_query_idx').on(
        table.tenantId,
        table.sourceModuleKey,
        table.sourceResourceType,
        table.legalEntityId,
        table.deleted,
        table.writerModuleKey,
        table.projectionKey,
        table.sliceKey,
        table.generationKey,
      ),
      uniqueIndex('core_search_index_entries_structured_uk').on(
        table.tenantId,
        table.searchIndexEntryId,
        table.structuredScopeId,
        table.sourceResourceId,
      ),
      foreignKey({
        columns: [
          table.tenantId,
          table.structuredScopeId,
          table.sourceModuleKey,
          table.sourceResourceType,
          table.writerModuleKey,
          table.projectionKey,
          table.sliceKey,
          table.generationKey,
        ],
        foreignColumns: [
          searchStructuredScopes.tenantId,
          searchStructuredScopes.scopeId,
          searchStructuredScopes.sourceModuleKey,
          searchStructuredScopes.sourceResourceType,
          searchStructuredScopes.writerModuleKey,
          searchStructuredScopes.projectionKey,
          searchStructuredScopes.sliceKey,
          searchStructuredScopes.generationKey,
        ],
        name: 'core_search_index_entries_structured_scope_fk',
      }),
      index('core_search_index_entries_generation_idx').on(
        table.tenantId,
        table.sourceModuleKey,
        table.sourceResourceType,
        table.writerModuleKey,
        table.projectionKey,
        table.sliceKey,
        table.generationKey,
      ),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_search_index_entries_tenant_legal_entity_fk',
      }).onDelete('restrict'),
      check(
        'core_search_index_entries_document_ck',
        sql`${table.deleted} or (length(btrim(${table.title})) > 0 and length(${table.title}) <= 300 and length(${table.bodyText}) <= 40000)`,
      ),
      check('core_search_index_entries_version_ck', sql`${table.projectionVersion} > 0`),
      pgPolicy('core_search_index_entries_tenant_select', {
        for: 'select',
        to: 'ontos_runtime',
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_index_entries_tenant_insert', {
        for: 'insert',
        to: 'ontos_runtime',
        withCheck: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_index_entries_tenant_update', {
        for: 'update',
        to: 'ontos_runtime',
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
        withCheck: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_index_entries_tenant_delete', {
        for: 'delete',
        to: 'ontos_runtime',
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_index_entries_party_registry_request_select', {
        for: 'select',
        to: PARTY_REGISTRY_REQUEST_ROLE,
        using: sql`${trustedTenantLegalEntityPredicate(table.tenantId, table.legalEntityId)} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) = ${PARTY_REGISTRY_MODULE_KEY} and ${table.sourceModuleKey} = ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      ...partyRegistryWorkerSearchPolicies('core_search_index_entries', table, table.writerModuleKey),
    ],
  ),
);

/** Core-only snapshot ordering; event sequence allocation is not commit ordering. */
export const searchProjectionGenerations = enableCoreGovernedRls(
  coreSchema.table(
    'search_projection_generations',
    {
      tenantId: tenantId(),
      sourceModuleKey: text('source_module_key').notNull(),
      generation: bigint('generation', { mode: 'bigint' }).notNull(),
      eventWatermark: bigint('event_watermark', { mode: 'bigint' }),
      updatedAt: updatedAt(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_projection_generations_pk',
        columns: [table.tenantId, table.sourceModuleKey],
      }),
      check('core_search_projection_generations_positive_ck', sql`${table.generation} > 0`),
      pgPolicy('core_search_projection_generations_tenant_select', {
        for: 'select',
        to: 'ontos_runtime',
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.sourceModuleKey} <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_projection_generations_tenant_insert', {
        for: 'insert',
        to: 'ontos_runtime',
        withCheck: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.sourceModuleKey} <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_projection_generations_tenant_update', {
        for: 'update',
        to: 'ontos_runtime',
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.sourceModuleKey} <> ${PARTY_REGISTRY_MODULE_KEY}`,
        withCheck: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.sourceModuleKey} <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      ...partyRegistryWorkerSearchPolicies('core_search_projection_generations', table),
    ],
  ),
);

/** Atomic projection-unit floor protects even resources never seen before a rebuild. */
export const searchProjectionRebuilds = enableCoreGovernedRls(
  coreSchema.table(
    'search_projection_rebuilds',
    {
      tenantId: tenantId(),
      sourceModuleKey: text('source_module_key').notNull(),
      sourceResourceType: text('source_resource_type').notNull(),
      writerModuleKey: text('writer_module_key').default('').notNull(),
      projectionKey: text('projection_key').default('owner').notNull(),
      sliceKey: text('slice_key').default('default').notNull(),
      activeGenerationKey: text('active_generation_key').default('live').notNull(),
      coverageVerified: boolean('coverage_verified').default(false).notNull(),
      latestProjectionVersion: bigint('latest_projection_version', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      activeRevision: bigint('active_revision', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      invalidationRevision: bigint('invalidation_revision', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      coveredInvalidationRevision: bigint('covered_invalidation_revision', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      stagingJson: jsonb('staging_json'),
      rebuildVersion: bigint('rebuild_version', { mode: 'bigint' }).notNull(),
      fingerprint: text('fingerprint').notNull(),
      updatedAt: updatedAt(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_projection_rebuilds_pk',
        columns: [
          table.tenantId,
          table.sourceModuleKey,
          table.sourceResourceType,
          table.writerModuleKey,
          table.projectionKey,
          table.sliceKey,
        ],
      }),
      check(
        'core_search_projection_rebuilds_version_ck',
        sql`${table.rebuildVersion} >= 0 and ${table.activeRevision} >= 0 and ${table.invalidationRevision} >= ${table.coveredInvalidationRevision} and ${table.coveredInvalidationRevision} >= 0`,
      ),
      check('core_search_projection_rebuilds_fingerprint_ck', sql`${table.fingerprint} ~ '^[a-f0-9]{64}$'`),
      pgPolicy('core_search_projection_rebuilds_tenant_select', {
        for: 'select',
        to: 'ontos_runtime',
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_projection_rebuilds_tenant_insert', {
        for: 'insert',
        to: 'ontos_runtime',
        withCheck: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_projection_rebuilds_tenant_update', {
        for: 'update',
        to: 'ontos_runtime',
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
        withCheck: sql`${table.tenantId} = ${SESSION_TENANT_ID} and coalesce(nullif(${table.writerModuleKey}, ''), ${table.sourceModuleKey}) <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      ...partyRegistryWorkerSearchPolicies('core_search_projection_rebuilds', table, table.writerModuleKey),
    ],
  ),
);

/** Durable deduplication of known invalidations; a failed projection write cannot erase this fence. */
export const searchProjectionInvalidations = enableCoreGovernedRls(
  coreSchema.table(
    'search_projection_invalidations',
    {
      tenantId: tenantId(),
      sourceModuleKey: text('source_module_key').notNull(),
      sourceResourceType: text('source_resource_type').notNull(),
      writerModuleKey: text('writer_module_key').notNull(),
      projectionKey: text('projection_key').notNull(),
      sliceKey: text('slice_key').notNull(),
      changeKey: text('change_key').notNull(),
      coveredAdvanced: boolean('covered_advanced'),
      coveredFingerprint: text('covered_fingerprint'),
      revision: bigint('revision', { mode: 'bigint' }).notNull(),
      createdAt: createdAt(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_projection_invalidations_pk',
        columns: [
          table.tenantId,
          table.sourceModuleKey,
          table.sourceResourceType,
          table.writerModuleKey,
          table.projectionKey,
          table.sliceKey,
          table.changeKey,
        ],
      }),
      check(
        'core_search_projection_invalidations_covered_ck',
        sql`(${table.coveredFingerprint} is null) = (${table.coveredAdvanced} is null) and (${table.coveredFingerprint} is null or ${table.coveredFingerprint} ~ '^[0-9a-f]{64}$')`,
      ),
      index('core_search_projection_invalidations_revision_idx').on(
        table.tenantId,
        table.sourceModuleKey,
        table.sourceResourceType,
        table.writerModuleKey,
        table.projectionKey,
        table.sliceKey,
        table.revision,
      ),
      check('core_search_projection_invalidations_revision_ck', sql`${table.revision} > 0`),
      pgPolicy('core_search_projection_invalidations_tenant_select', {
        for: 'select',
        to: SHARED_RUNTIME_ROLE,
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.writerModuleKey} <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_projection_invalidations_tenant_insert', {
        for: 'insert',
        to: SHARED_RUNTIME_ROLE,
        withCheck: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.writerModuleKey} <> ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_invalidations_party_registry_worker_select', {
        for: 'select',
        to: PARTY_REGISTRY_WORKER_ROLE,
        using: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.writerModuleKey} = ${PARTY_REGISTRY_MODULE_KEY} and ${table.sourceModuleKey} = ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
      pgPolicy('core_search_invalidations_party_registry_worker_insert', {
        for: 'insert',
        to: PARTY_REGISTRY_WORKER_ROLE,
        withCheck: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.writerModuleKey} = ${PARTY_REGISTRY_MODULE_KEY} and ${table.sourceModuleKey} = ${PARTY_REGISTRY_MODULE_KEY}`,
      }),
    ],
  ),
);

/**
 * One structured document per search index entry. Row security is enabled but not forced: the
 * `core.search_structured_candidates` definer routine reads the GIN index as the table owner.
 *
 * The entry link carries the scope and the resource id. The index row names the same scope, and
 * that scope must be the one of the index row's own projection unit and generation
 * (`core_search_index_entries_structured_scope_fk`). A structured row therefore cannot name one
 * generation's scope and another generation's index row, and retiring a generation cannot cascade
 * into the rows of another.
 */
export const searchStructuredEntries = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_entries',
    {
      entryId: uuid('entry_id').primaryKey(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      resourceId: text('resource_id').notNull(),
      titleSort: text('title_sort').notNull(),
      titleKey: text('title_key').notNull(),
      lexShort: tsvector('lex_short').notNull(),
      lexFull: tsvector('lex_full').notNull(),
      roleSpans: integer('role_spans').array().notNull(),
      hasMemberText: boolean('has_member_text').notNull(),
      productValueIds: integer('product_value_ids').array().notNull(),
      productMetrics: structuredMetricArray('product_metrics'),
      typoTermIds: integer('typo_term_ids').array().notNull(),
      structuredFingerprint: text('structured_fingerprint').notNull(),
    },
    (table) => [
      uniqueIndex('core_search_structured_entries_resource_uk').on(table.tenantId, table.scopeId, table.resourceId),
      uniqueIndex('core_search_structured_entries_scope_entry_uk').on(table.tenantId, table.scopeId, table.entryId),
      foreignKey({
        columns: [table.tenantId, table.entryId, table.scopeId, table.resourceId],
        foreignColumns: [
          searchIndexEntries.tenantId,
          searchIndexEntries.searchIndexEntryId,
          searchIndexEntries.structuredScopeId,
          searchIndexEntries.sourceResourceId,
        ],
        name: 'core_search_structured_entries_tenant_entry_fk',
      }).onDelete('cascade'),
      structuredScopeForeignKey('core_search_structured_entries_tenant_scope_fk', table.tenantId, table.scopeId),
      index('core_search_structured_entries_lex_gin')
        .using('gin', table.lexFull)
        .with({ fastupdate: true, gin_pending_list_limit: 512 }),
      index('core_search_structured_entries_order_idx').on(
        table.tenantId,
        table.scopeId,
        sql`${table.titleKey} collate "C"`,
        sql`${table.titleSort} collate "C"`,
        sql`${table.resourceId} collate "C"`,
      ),
      check(
        'core_search_structured_entries_order_key_ck',
        sql`octet_length(${table.titleKey}) <= ${structuredByteBound(STRUCTURED_MAX_TITLE_KEY_BYTES)} and octet_length(${table.titleSort}) <= ${structuredByteBound(STRUCTURED_MAX_TITLE_BYTES)} and octet_length(${table.resourceId}) <= ${structuredByteBound(STRUCTURED_MAX_RESOURCE_ID_BYTES)}`,
      ),
      ...structuredSearchTenantPolicies('search_structured_entries', structuredTenantPredicate(table.tenantId)),
    ],
  ),
);

/** Members and codes belong to an entry of the same tenant and the same scope. */
const structuredEntryForeignKey = (
  name: string,
  tenantColumn: AnyPgColumn,
  scopeColumn: AnyPgColumn,
  entryColumn: AnyPgColumn,
) =>
  foreignKey({
    columns: [tenantColumn, scopeColumn, entryColumn],
    foreignColumns: [
      searchStructuredEntries.tenantId,
      searchStructuredEntries.scopeId,
      searchStructuredEntries.entryId,
    ],
    name,
  }).onDelete('cascade');

/** One row per document member (Variant path); a member-less document has one virtual member. */
export const searchStructuredMembers = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_members',
    {
      entryId: uuid('entry_id').notNull(),
      ordinal: integer('ordinal').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      memberKey: text('member_key'),
      lexemes: tsvector('lexemes'),
      roleSpans: integer('role_spans').array().notNull(),
      valueIds: integer('value_ids').array().notNull(),
      numIds: integer('num_ids').array().notNull(),
      numValues: numeric('num_values').array().notNull(),
      metrics: structuredMetricArray('metrics'),
    },
    (table) => [
      primaryKey({ name: 'core_search_structured_members_pk', columns: [table.entryId, table.ordinal] }),
      index('core_search_structured_members_scope_idx').on(table.tenantId, table.scopeId, table.entryId),
      structuredEntryForeignKey(
        'core_search_structured_members_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      check('core_search_structured_members_ordinal_ck', sql`${table.ordinal} >= 0`),
      ...structuredSearchTenantPolicies('search_structured_members', structuredTenantPredicate(table.tenantId)),
    ],
  ),
);

/** Facet dictionary of one scope: kind 2 is a term value, kind 3 a numeric facet with its unit. */
export const searchStructuredKeys = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_keys',
    {
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      keyId: integer('key_id').notNull(),
      kind: smallint('kind').notNull(),
      facetKey: text('facet_key').notNull(),
      valueKey: text('value_key').default('').notNull(),
      unitKey: text('unit_key').default('').notNull(),
      memberLevel: boolean('member_level').default(false).notNull(),
    },
    (table) => [
      primaryKey({ name: 'core_search_structured_keys_pk', columns: [table.tenantId, table.scopeId, table.keyId] }),
      uniqueIndex('core_search_structured_keys_uk').on(
        table.tenantId,
        table.scopeId,
        table.kind,
        table.facetKey,
        table.valueKey,
        table.unitKey,
      ),
      structuredScopeForeignKey('core_search_structured_keys_tenant_scope_fk', table.tenantId, table.scopeId),
      check('core_search_structured_keys_kind_ck', sql`${table.kind} in (2, 3)`),
      ...structuredSearchTenantPolicies('search_structured_keys', structuredTenantPredicate(table.tenantId)),
    ],
  ),
);

/** Exact codes of a document; a null member ordinal marks a product-level code. */
export const searchStructuredCodes = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_codes',
    {
      entryId: uuid('entry_id').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      codeKind: text('code_kind').notNull(),
      codeValue: text('code_value').notNull(),
      state: text('state').notNull(),
      memberOrdinal: integer('member_ordinal'),
      target: text('target').notNull(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_codes_pk',
        columns: [table.entryId, table.codeKind, table.codeValue, table.state, table.target],
      }),
      index('core_search_structured_codes_lookup_idx').on(table.tenantId, table.scopeId, table.codeValue),
      structuredEntryForeignKey(
        'core_search_structured_codes_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      check('core_search_structured_codes_state_ck', sql`${table.state} in ('current', 'historical')`),
      ...structuredSearchTenantPolicies('search_structured_codes', structuredTenantPredicate(table.tenantId)),
    ],
  ),
);

/**
 * Symmetric-delete typo dictionary of one scope. Row security is enabled but not forced: the
 * `core.search_structured_typo_lookup` definer routine reads the GIN index as the table owner.
 */
export const searchStructuredTypoTerms = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_typo_terms',
    {
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      termId: integer('term_id').notNull(),
      term: text('term').notNull(),
      docFrequency: integer('doc_frequency').notNull(),
      deleteKeys: bigint('delete_keys', { mode: 'bigint' }).array().notNull(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_typo_terms_pk',
        columns: [table.tenantId, table.scopeId, table.termId],
      }),
      uniqueIndex('core_search_structured_typo_terms_uk').on(table.tenantId, table.scopeId, table.term),
      index('core_search_structured_typo_terms_gin').using('gin', table.deleteKeys),
      structuredScopeForeignKey('core_search_structured_typo_terms_tenant_scope_fk', table.tenantId, table.scopeId),
      check('core_search_structured_typo_terms_frequency_ck', sql`${table.docFrequency} >= 0`),
      ...structuredSearchTenantPolicies('search_structured_typo_terms', structuredTenantPredicate(table.tenantId)),
    ],
  ),
);

export const workerCheckpoints = coreSchema.table(
  'worker_checkpoints',
  {
    tenantId: tenantId(),
    consumerName: text('consumer_name').notNull(),
    streamKey: text('stream_key').notNull(),
    lastTenantSequenceNo: bigint('last_tenant_sequence_no', { mode: 'bigint' }),
    lastProcessedAt: timestamp('last_processed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      name: 'core_worker_checkpoints_pk',
      columns: [table.tenantId, table.consumerName, table.streamKey],
    }),
  ],
);

/** The access intent tables, materialized against this module's Core identity tables. */
const accessTables = defineAccessTables({
  legalEntities,
  principals,
  requestRoles: [PARTY_REGISTRY_REQUEST_ROLE, ASSORTMENT_REQUEST_ROLE],
  tenants,
});

export const {
  accessAgentConnections,
  accessAssignments,
  accessCatalogEntries,
  accessCatalogSnapshots,
  accessChangeDecisions,
  accessChangeItems,
  accessConsentSnapshots,
  accessDecisionLogs,
  accessDelegations,
  accessFrozenCommands,
  accessGrantIncarnations,
  accessMandateGrants,
  accessMandates,
  accessMemberships,
  accessOperationJournals,
  accessProposals,
  accessRoleRevisions,
  accessRoles,
  accessScopeFences,
  accessScopes,
  accessTeamMembers,
  accessTeams,
  accessWorkloadBindings,
} = accessTables.tables;

export const accessDatabaseSchema = accessTables.tables;
export const ACCESS_TABLE_INVENTORY = accessTables.inventory;
export const ACCESS_TABLES = accessTables.all;

const REPRESENTATION_SOURCES_TABLE = 'search_representation_sources';
const REPRESENTATIONS_TABLE = 'search_representations';
const representationSourceKeyColumn = () => text('source_key').notNull();
// Keep JSON escapes intact for extracted text containing U+0000 and for exact snapshot CAS.
const representationSnapshotColumn = () => text('snapshot').notNull();

const representationPolicies = (table: string, predicate: SQL) => [
  pgPolicy(`core_${table}_tenant_select`, { for: 'select', to: SHARED_RUNTIME_ROLE, using: predicate }),
  pgPolicy(`core_${table}_tenant_insert`, { for: 'insert', to: SHARED_RUNTIME_ROLE, withCheck: predicate }),
  pgPolicy(`core_${table}_tenant_update`, {
    for: 'update',
    to: SHARED_RUNTIME_ROLE,
    using: predicate,
    withCheck: predicate,
  }),
];

/** The current owner source fence, independent of source revision or representation generation. */
export const searchRepresentationSources = enableCoreGovernedRls(
  coreSchema.table(
    REPRESENTATION_SOURCES_TABLE,
    {
      admission: text('admission').notNull(),
      fence: bigint('fence', { mode: 'bigint' }).notNull(),
      legalEntityId: legalEntityId(),
      snapshot: representationSnapshotColumn(),
      sourceKey: representationSourceKeyColumn(),
      tenantId: tenantId(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.sourceKey], name: 'core_search_representation_sources_pk' }),
      check('core_search_representation_sources_key_ck', sql`${table.sourceKey} ~ '^[0-9a-f]{64}$'`),
      check('core_search_representation_sources_fence_ck', sql`${table.fence} >= 0`),
      check(
        'core_search_representation_sources_admission_ck',
        sql`${table.admission} in ('current', 'unavailable', 'invalidated', 'restricted')`,
      ),
      ...representationPolicies(
        REPRESENTATION_SOURCES_TABLE,
        sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.legalEntityId} is not distinct from nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`,
      ),
    ],
  ),
);

/** Owner-source representations only. The identity digest binds the complete canonical representation identity. */
export const searchRepresentations = enableCoreGovernedRls(
  coreSchema.table(
    REPRESENTATIONS_TABLE,
    {
      identityKey: text('identity_key').notNull(),
      snapshot: representationSnapshotColumn(),
      sourceKey: representationSourceKeyColumn(),
      status: text('status').notNull(),
      tenantId: uuid('tenant_id').notNull(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.identityKey], name: 'core_search_representations_pk' }),
      foreignKey({
        columns: [table.tenantId, table.sourceKey],
        foreignColumns: [searchRepresentationSources.tenantId, searchRepresentationSources.sourceKey],
        name: 'core_search_representations_source_fk',
      }).onDelete('restrict'),
      index('core_search_representations_source_idx').on(table.tenantId, table.sourceKey),
      check('core_search_representations_identity_ck', sql`${table.identityKey} ~ '^[0-9a-f]{64}$'`),
      check(
        'core_search_representations_status_ck',
        sql`${table.status} in ('pending', 'processing', 'ready', 'unsupported', 'failed', 'invalidated')`,
      ),
      ...representationPolicies(
        REPRESENTATIONS_TABLE,
        sql`exists (select 1 from ${searchRepresentationSources} as parent where parent.tenant_id = ${table.tenantId} and parent.source_key = ${table.sourceKey})`,
      ),
    ],
  ),
);

export const CORE_TABLE_INVENTORY = [
  'application_composition_authority',
  'application_composition_durable_work',
  'tenants',
  'legal_entities',
  'principals',
  'principal_auth_bindings',
  'tenant_module_states',
  'action_invocations',
  'tenant_module_state_changes',
  'tenant_themes',
  'tenant_theme_attachments',
  'audit_events',
  'data_access_events',
  'domain_events',
  'outbox_messages',
  'outbox_deliveries',
  'outbox_attempts',
  'outbox_delivery_resolutions',
  'media_assets',
  'media_links',
  'evidence_references',
  'search_index_entries',
  'search_projection_generations',
  'search_projection_rebuilds',
  'search_projection_invalidations',
  'search_representation_sources',
  'search_representations',
  'search_structured_scopes',
  'search_structured_entries',
  'search_structured_members',
  'search_structured_keys',
  'search_structured_codes',
  'search_structured_typo_terms',
  'worker_checkpoints',
  'source_execution_gates',
  'source_execution_gate_actions',
  'source_execution_fences',
  ...ACCESS_TABLE_INVENTORY,
] as const;

export const coreDatabaseSchema = {
  ...accessDatabaseSchema,
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
  actionInvocations,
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
  searchProjectionRebuilds,
  searchProjectionInvalidations,
  searchRepresentationSources,
  searchRepresentations,
  searchStructuredScopes,
  searchStructuredEntries,
  searchStructuredMembers,
  searchStructuredKeys,
  searchStructuredCodes,
  searchStructuredTypoTerms,
  tenantModuleStateChanges,
  tenantModuleStates,
  tenantThemeAttachments,
  tenantThemes,
  tenants,
  workerCheckpoints,
  sourceExecutionGates,
  sourceExecutionGateActions,
  sourceExecutionFences,
} as const;

export const CORE_TABLES = [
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
  searchProjectionRebuilds,
  searchProjectionInvalidations,
  searchRepresentationSources,
  searchRepresentations,
  searchStructuredScopes,
  searchStructuredEntries,
  searchStructuredMembers,
  searchStructuredKeys,
  searchStructuredCodes,
  searchStructuredTypoTerms,
  workerCheckpoints,
  sourceExecutionGates,
  sourceExecutionGateActions,
  sourceExecutionFences,
  ...ACCESS_TABLES,
] as const;

export type TenantRow = typeof tenants.$inferSelect;
export type TenantInsert = typeof tenants.$inferInsert;

/**
 * Relational Queries v2 entry point for the Core owner. Core currently declares no navigational
 * relations; the empty graph still exposes typed `db.query.<table>` access for every Core table.
 */
export const coreRelations = defineRelations(coreDatabaseSchema);
