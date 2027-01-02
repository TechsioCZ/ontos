import type { StoredRequestEvidence } from '../http/request-evidence.ts';
import { defineRelations, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import {
  bigint,
  boolean,
  bytea,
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
  STRUCTURED_MAX_CODES,
  STRUCTURED_MAX_MEMBERS,
  STRUCTURED_SEGMENT_FACET_VALUES,
} from '#search-structured-model';
import { LEGAL_ENTITY_SCOPES } from '../operations/legal-entity-scope.ts';
import type { OutboxWorkerSubscription } from '../outbox/definition.ts';
import type { TenantThemeDefaults } from '../themes/contract.ts';
import { defineAccessTables } from './access-schema.ts';
import type { CompanyAffiliation, CompanyMembershipStatus } from '../permissions/company-membership.ts';

import { SHARED_RUNTIME_IDENTITY } from './database-identity-manifest.ts';
import { STRUCTURED_CODE_FOLD_FROM, STRUCTURED_CODE_FOLD_TO } from '../search/structured/code-prefix.ts';

export { emailDeliveries, emailSchema, emailSettings } from './email-schema.ts';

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

export const ACTION_AUTH_METHODS = [
  'session',
  'api_key',
  'system',
  'support_impersonation',
  'oauth_connection',
] as const;

export type ActionAuthMethod = (typeof ACTION_AUTH_METHODS)[number];

export const PRINCIPAL_KINDS = ['human', 'service', 'integration', 'agent', 'system'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

export const PRINCIPAL_STATUSES = ['active', 'disabled', 'archived'] as const;
export type PrincipalStatus = (typeof PRINCIPAL_STATUSES)[number];

export const BINDING_SUBJECT_TYPES = ['user', 'api_key', 'oauth_grant'] as const;
export type BindingSubjectType = (typeof BINDING_SUBJECT_TYPES)[number];

export const BINDING_STATUSES = ['pending', 'active', 'disabled', 'revoked'] as const;
export type BindingStatus = (typeof BINDING_STATUSES)[number];

export const coreSchema = pgSchema(CORE_SCHEMA_NAME);
export const domainEventTenantSequence = coreSchema.sequence('domain_event_tenant_sequence_no_seq');

const createdAt = () => timestamp('created_at', { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).defaultNow().notNull();
const occurredAt = () => timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull();
const enableCoreGovernedRls = <Table>(table: { readonly enableRLS: () => Table }): Table => table.enableRLS();

const SHARED_RUNTIME_ROLE = SHARED_RUNTIME_IDENTITY.role;
/**
 * The gateway-scoped request roles the access intent tables materialize a read (and evidence insert)
 * policy for. Core stays owner-neutral: the role names must match the request identities the composing
 * application enrolls (`app/database/identity-enrollment.ts`) and the canonical access intent migration
 * (`drizzle/20261103093547_authorization-v2-access-intent`). Adding an owner here without enrolling it
 * would create a policy for a role that never connects.
 */
const ACCESS_GATEWAY_REQUEST_ROLES = ['party_registry_runtime', 'assortment_runtime'] as const;

/** The session tenant and the Party Registry worker the Core Search tables' own policies name. */
const SESSION_TENANT_ID = sql`nullif(current_setting('ontos.tenant_id', true), '')::uuid`;
const PARTY_REGISTRY_WORKER_ROLE = 'party_registry_worker';
const PARTY_REGISTRY_MODULE_KEY = sql.raw(`'party.registry'`);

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
      // When the current revision took the authority, on the database clock. A renewal of the same revision keeps it;
      // only a different revision (a newer release or a rollback) moves it. Module credential retirement cuts off here.
      revisionActivatedAt: timestamp('revision_activated_at', { withTimezone: true }).defaultNow().notNull(),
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
    ],
  ),
);

export const DrainAbandonmentInitiatorSchema = Schema.Literals(['publisher', 'operator']);
export type DrainAbandonmentInitiator = typeof DrainAbandonmentInitiatorSchema.Type;

/**
 * Append-only record of every return of a `draining` authority to `active` for the same revision: the failing
 * publisher's automatic abort, or the operator command when no publisher is alive. Only the migration administrator
 * writes it; its triggers stamp the session identity, transaction, time and the lease it found, and apply the
 * transition in the same statement, refusing unless the row is exactly that revision, `draining` and unexpired. No
 * other path may move a revision from `draining` back to `active`.
 */
export const applicationCompositionDrainAbandonments = enableCoreGovernedRls(
  coreSchema.table(
    'application_composition_drain_abandonments',
    {
      drainAbandonmentId: uuid('drain_abandonment_id').defaultRandom().primaryKey(),
      revision: text('revision').notNull(),
      initiatedBy: text('initiated_by').$type<DrainAbandonmentInitiator>().notNull(),
      operatorName: text('operator_name').notNull(),
      reason: text('reason').notNull(),
      leaseValidUntil: timestamp('lease_valid_until', { withTimezone: true }).notNull(),
      recordedBy: text('recorded_by')
        .default(sql`session_user`)
        .notNull(),
      recordedTransactionId: text('recorded_transaction_id')
        .default(sql`(pg_current_xact_id())::text`)
        .notNull(),
      recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
      index('core_application_composition_drain_abandonments_revision_idx').on(table.revision, table.recordedAt),
      check('core_application_composition_drain_abandonments_revision_ck', sql`${table.revision} ~ '^[a-f0-9]{64}$'`),
      check(
        'core_application_composition_drain_abandonments_initiator_ck',
        sql`${table.initiatedBy} in ('publisher', 'operator')`,
      ),
      check(
        'core_application_composition_drain_abandonments_operator_ck',
        sql`length(btrim(${table.operatorName})) between 1 and 200`,
      ),
      check(
        'core_application_composition_drain_abandonments_reason_ck',
        sql`length(btrim(${table.reason})) between 1 and 2000`,
      ),
      pgPolicy('core_application_composition_drain_abandonments_select', {
        for: 'select',
        to: SHARED_RUNTIME_ROLE,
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
      /** Tenant-provided company introduction displayed by the demo. */
      welcome: text('welcome'),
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
      check('core_legal_entities_welcome_ck', sql`length(${table.welcome}) between 1 and 400`),
      sharedRuntimeAllPolicy('legal_entities'),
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
      /**
       * The system workload a `system` principal runs as, written once: the one it was enrolled for, or the release job
       * `core.access-release` for a Tenant's release actor (`platformRole`). Only that kind has one, and always.
       */
      systemWorkloadKey: text('system_workload_key'),
      status: text('status').$type<PrincipalStatus>().notNull(),
      createdAt: createdAt(),
      disabledAt: timestamp('disabled_at', { withTimezone: true }),
      /**
       * The platform's own role of a principal it made; set once, when Core creates it, and never changed. The tenant's
       * access release actor (`install/release-full-access.ts`, a `system` principal) is recognised by the role-revision
       * guard by this marker rather than by its kind or identifier; a module's internal workload principal in one
       * company (`internal_workload`, a `service` principal) is recognised by the release step by this marker and its
       * derived id. No Action or API sets it.
       */
      platformRole: text('platform_role').$type<'access_release_actor' | 'internal_workload'>(),
      /**
       * The connector partner an `integration` principal authenticates for (`symmy`, …), named when it is created; the
       * Shell's connector-partner declaration says what an identifier means. Null for every other principal.
       */
      integrationKind: text('integration_kind'),
    },
    (table) => [
      uniqueIndex('core_principals_tenant_id_uk').on(table.tenantId, table.principalId),
      index('core_principals_tenant_kind_idx').on(table.tenantId, table.kind),
      // One release actor per tenant.
      uniqueIndex('core_principals_release_actor_uk')
        .on(table.tenantId)
        .where(sql`${table.platformRole} = 'access_release_actor'`),
      check('core_principals_kind_ck', sql`${table.kind} in ('human', 'service', 'integration', 'agent', 'system')`),
      check('core_principals_status_ck', sql`${table.status} in ('active', 'disabled', 'archived')`),
      check(
        'core_principals_platform_role_ck',
        sql`${table.platformRole} is null or (${table.platformRole} = 'access_release_actor' and ${table.kind} = 'system') or (${table.platformRole} = 'internal_workload' and ${table.kind} = 'service')`,
      ),
      check(
        'core_principals_integration_kind_ck',
        sql`${table.integrationKind} is null or (${table.kind} = 'integration' and ${table.integrationKind} ~ '^[a-z][a-z0-9-]{0,39}$')`,
      ),
      // One live Principal per Tenant and system workload; an archived one never blocks a new enrollment.
      uniqueIndex('core_principals_system_workload_uk')
        .on(table.tenantId, table.systemWorkloadKey)
        .where(sql`${table.status} <> 'archived'`),
      check('core_principals_system_workload_ck', sql`${table.systemWorkloadKey} is null or ${table.kind} = 'system'`),
      check(
        'core_principals_system_workload_required_ck',
        sql`${table.kind} <> 'system' or ${table.systemWorkloadKey} is not null`,
      ),
      sharedRuntimeAllPolicy('principals'),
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
      check('core_auth_bindings_subject_type_ck', sql`${table.subjectType} in ('user', 'api_key', 'oauth_grant')`),
      check('core_auth_bindings_subject_id_ck', sql`length(${table.providerSubjectId}) between 1 and 500`),
      check('core_auth_bindings_status_ck', sql`${table.status} in ('pending', 'active', 'revoked', 'disabled')`),
      check('core_auth_bindings_revision_ck', sql`${table.bindingRevision} >= 1`),
      check(
        'core_auth_bindings_lifecycle_ck',
        sql`(${table.status} = 'revoked' and ${table.revokedAt} is not null) or (${table.status} in ('pending', 'active', 'disabled') and ${table.revokedAt} is null)`,
      ),
      sharedRuntimeAllPolicy('principal_auth_bindings'),
    ],
  ),
);

/** Core-owned directory membership. Departures retain identity and company history; rows are never deleted. */
export const principalCompanyMemberships = enableCoreGovernedRls(
  coreSchema.table(
    'principal_company_memberships',
    {
      tenantId: tenantId(),
      legalEntityId: uuid('legal_entity_id').notNull(),
      principalId: principalId(),
      affiliation: text('affiliation').$type<CompanyAffiliation>(),
      status: text('status').$type<CompanyMembershipStatus>().notNull(),
      revision: integer('revision').default(1).notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => {
      const scope = sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and ${table.legalEntityId} = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
      return [
        primaryKey({
          name: 'core_principal_company_memberships_pk',
          columns: [table.tenantId, table.legalEntityId, table.principalId],
        }),
        foreignKey({
          name: 'core_company_memberships_principal_fk',
          columns: [table.tenantId, table.principalId],
          foreignColumns: [principals.tenantId, principals.principalId],
        }).onDelete('restrict'),
        foreignKey({
          name: 'core_company_memberships_legal_entity_fk',
          columns: [table.tenantId, table.legalEntityId],
          foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        }).onDelete('restrict'),
        index('core_company_memberships_principal_idx').on(table.tenantId, table.principalId),
        check('core_company_memberships_affiliation_ck', sql`${table.affiliation} in ('employee', 'external')`),
        check(
          'core_company_memberships_status_ck',
          sql`${table.status} in ('invited', 'active', 'disabled', 'departed')`,
        ),
        check('core_company_memberships_revision_ck', sql`${table.revision} >= 1`),
        pgPolicy('core_company_memberships_select', { for: 'select', to: 'ontos_runtime', using: scope }),
        pgPolicy('core_company_memberships_insert', { for: 'insert', to: 'ontos_runtime', withCheck: scope }),
        pgPolicy('core_company_memberships_update', {
          for: 'update',
          to: 'ontos_runtime',
          using: scope,
          withCheck: scope,
        }),
      ];
    },
  ),
);

/** Immutable invitation intent. The one-use secret belongs only to the authentication provider's verification row. */
export const personInvitations = enableCoreGovernedRls(
  coreSchema.table(
    'person_invitations',
    {
      invitationId: uuid('invitation_id').primaryKey(),
      tenantId: tenantId(),
      legalEntityId: uuid('legal_entity_id').notNull(),
      principalId: principalId(),
      providerSubjectId: text('provider_subject_id').notNull(),
      verificationId: text('verification_id').notNull(),
      expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
      createdAt: createdAt(),
    },
    (table) => {
      const scope = sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and ${table.legalEntityId} = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
      return [
        foreignKey({
          name: 'core_person_invitations_membership_fk',
          columns: [table.tenantId, table.legalEntityId, table.principalId],
          foreignColumns: [
            principalCompanyMemberships.tenantId,
            principalCompanyMemberships.legalEntityId,
            principalCompanyMemberships.principalId,
          ],
        }).onDelete('restrict'),
        uniqueIndex('core_person_invitations_verification_uk').on(table.verificationId),
        uniqueIndex('core_person_invitations_principal_uk').on(table.tenantId, table.principalId),
        check('core_person_invitations_provider_subject_ck', sql`length(${table.providerSubjectId}) between 1 and 500`),
        check('core_person_invitations_verification_ck', sql`length(${table.verificationId}) between 1 and 500`),
        check('core_person_invitations_expiry_ck', sql`${table.expiresAt} > ${table.createdAt}`),
        pgPolicy('core_person_invitations_select', { for: 'select', to: 'ontos_runtime', using: scope }),
        pgPolicy('core_person_invitations_insert', { for: 'insert', to: 'ontos_runtime', withCheck: scope }),
      ];
    },
  ),
);

const legalEntityId = () => uuid('legal_entity_id');

const authBindingId = () => uuid('auth_binding_id');

const authContextRefColumns = () => ({
  authBindingId: authBindingId(),
  authContextRef: text('auth_context_ref'),
  impersonatedByPrincipalId: optionalPrincipalId('impersonated_by_principal_id'),
});

/**
 * The access intent generation of each tenant: one counter that every statement writing the tenant's
 * access intent advances in the writer's own transaction (the statement triggers of migration
 * `access-intent-generations`, over every table of `ACCESS_INTENT_GENERATION_TABLES`). A decision
 * memoized from that intent (the staff search admission) is current exactly while the counter is
 * unchanged; a write moves it before the writer commits, so the next reader after the commit sees it.
 */
export const accessIntentGenerations = enableCoreGovernedRls(
  coreSchema.table(
    'access_intent_generations',
    {
      // The generation belongs to its tenant: removing the tenant removes it.
      tenantId: uuid('tenant_id')
        .primaryKey()
        .references(() => tenants.tenantId, { onDelete: 'cascade' }),
      generation: bigint('generation', { mode: 'bigint' }).notNull(),
    },
    (table) => [
      check('core_access_intent_generations_positive_ck', sql`${table.generation} > 0`),
      sharedRuntimeAllPolicy('access_intent_generations'),
    ],
  ),
);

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
      requestEvidence: jsonb('request_evidence').$type<StoredRequestEvidence>(),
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
        sql`${table.authMethod} is null or ${table.authMethod} in ('session', 'api_key', 'system', 'support_impersonation', 'oauth_connection')`,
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
      requestEvidence: jsonb('request_evidence').$type<StoredRequestEvidence>(),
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
      // transactions without application-side max + 1 allocation. The trigger
      // core_domain_events_order replaces this default with a number drawn under
      // the tenant's event order lock, so numbers follow commit order.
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
      // Completing a delivery walks its stream from the tenant's checkpoint by event sequence; without this the
      // event-to-message step scanned every Outbox message (also covers the domain-event foreign key).
      index('core_outbox_messages_tenant_domain_event_idx').on(table.tenantId, table.domainEventId),
      foreignKey({
        columns: [table.tenantId, table.domainEventId],
        foreignColumns: [domainEvents.tenantId, domainEvents.domainEventId],
        name: 'core_outbox_messages_tenant_domain_event_fk',
      }).onDelete('restrict'),
      sharedRuntimeAllPolicy('outbox_messages'),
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
    // A claim takes its worker's earliest due delivery from the front of this index, however many wait behind it. An
    // index on the due time alone would lead a quiet worker through every other worker's queue.
    index('core_outbox_deliveries_worker_due_idx')
      .on(table.workerKey, table.availableAt)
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
    /** The deterministic image destination is reserved before any PUT; no upload bytes or credentials. */
    imageStageProvider: text('image_stage_provider'),
    imageStageOwner: text('image_stage_owner'),
    imageStageThumbnailSha256: text('image_stage_thumbnail_sha256'),
    imageStageRepeated: boolean('image_stage_repeated').notNull().default(false),
    /** A single ordinary writer may attest only its own completed creations. Legacy and repeated writes stay held. */
    imageStageWriterId: uuid('image_stage_writer_id'),
    imageStageInvocationId: uuid('image_stage_invocation_id'),
    imageStageVerifiedAt: timestamp('image_stage_verified_at', { withTimezone: true }),
    /** Set by an accepted disposal request (ADR-0042): from then on no reader is given the content. */
    contentDisposalRequestedAt: timestamp('content_disposal_requested_at', { withTimezone: true }),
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
    index('core_media_assets_pending_image_idx')
      .on(table.tenantId, table.mediaAssetId)
      .where(sql`${table.imageStageProvider} is not null`),
    check(
      'core_media_assets_image_writer_ck',
      sql`(${table.imageStageWriterId} is null and ${table.imageStageInvocationId} is null and ${table.imageStageVerifiedAt} is null) or
          (${table.imageStageWriterId} is not null and ${table.imageStageInvocationId} is not null and
           ${table.imageStageProvider} is not null and ${table.imageStageProvider} = ${table.storageProvider} and
           ${table.imageStageOwner} <> 'migration' and not ${table.imageStageRepeated} and
           ${table.sealedAt} is null and ${table.processingStatus} = 'uploaded' and ${table.ingestedByPrincipalId} is null)`,
    ),
    check(
      'core_media_assets_image_stage_ck',
      sql`(${table.imageStageProvider} is null and ${table.imageStageOwner} is null and ${table.imageStageThumbnailSha256} is null and not ${table.imageStageRepeated}) or (${table.imageStageProvider} is not null and ${table.imageStageOwner} is not null and (${table.imageStageOwner} = 'migration' or ${table.imageStageOwner} ~ '^[0-9a-f]{64}$') and ${table.imageStageProvider} ~ '^r2-image:[0-9a-f]{16}$' and ${table.contentSha256} is not null and ${table.contentSha256} ~ '^[0-9a-f]{64}$' and (${table.imageStageThumbnailSha256} is null or ${table.imageStageThumbnailSha256} ~ '^[0-9a-f]{64}$'))`,
    ),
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

/**
 * `full` is the asset itself; `thumbnail` is an optional smaller rendition of the same image.
 * Each row owns either inline content (documents and unmigrated images) or one verified object reference.
 */
export const mediaAssetRenditions = coreSchema.table(
  'media_asset_renditions',
  {
    tenantId: tenantId(),
    mediaAssetId: mediaAssetId(),
    rendition: text('rendition').notNull(),
    mimeType: text('mime_type').notNull(),
    byteSize: integer('byte_size').notNull(),
    width: integer('width'),
    height: integer('height'),
    contentSha256: text('content_sha256').notNull(),
    bytes: bytea('bytes'),
    storageProvider: text('storage_provider'),
    storageKey: text('storage_key'),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.mediaAssetId, table.rendition],
      name: 'core_media_asset_renditions_pk',
    }),
    foreignKey({
      columns: [table.tenantId, table.mediaAssetId],
      foreignColumns: [mediaAssets.tenantId, mediaAssets.mediaAssetId],
      name: 'core_media_asset_renditions_tenant_asset_fk',
    }).onDelete('restrict'),
    check('core_media_asset_renditions_rendition_ck', sql`${table.rendition} in ('full', 'thumbnail')`),
    check('core_media_asset_renditions_size_ck', sql`${table.byteSize} > 0`),
    check(
      'core_media_asset_renditions_storage_ck',
      sql`(${table.bytes} is not null and ${table.storageProvider} is null and ${table.storageKey} is null)
        or (${table.bytes} is null and ${table.storageProvider} is not null and ${table.storageProvider} ~ '[^[:space:]]'
          and ${table.storageKey} is not null and ${table.storageKey} ~ '[^[:space:]]')`,
    ),
  ],
);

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

/**
 * A Tenant's explicit, revocable grant that one confirmed Media Asset may be read by anyone (D27, #1722, #1730).
 * `publicId` is the only thing an anonymous reader names; a revoked id is never given out again.
 */
export const mediaPublicGrants = coreSchema.table(
  'media_public_grants',
  {
    publicId: uuid('public_id').primaryKey(),
    tenantId: tenantId(),
    mediaAssetId: mediaAssetId(),
    /** The Storefront Application of the grant; empty publishes the image for every application of the Tenant. */
    storefrontApplicationId: uuid('storefront_application_id'),
    grantedByPrincipalId: optionalPrincipalId('granted_by_principal_id'),
    grantedAt: timestamp('granted_at', { withTimezone: true }).defaultNow().notNull(),
    revokedByPrincipalId: optionalPrincipalId('revoked_by_principal_id'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('core_media_public_grants_current_uk')
      .on(table.tenantId, table.mediaAssetId)
      .where(sql`${table.revokedAt} is null and ${table.storefrontApplicationId} is null`),
    uniqueIndex('core_media_public_grants_current_application_uk')
      .on(table.tenantId, table.mediaAssetId, table.storefrontApplicationId)
      .where(sql`${table.revokedAt} is null and ${table.storefrontApplicationId} is not null`),
    foreignKey({
      columns: [table.tenantId, table.mediaAssetId],
      foreignColumns: [mediaAssets.tenantId, mediaAssets.mediaAssetId],
      name: 'core_media_public_grants_tenant_asset_fk',
    }).onDelete('restrict'),
  ],
);

/**
 * The accepted disposal of one Media Asset's content (ADR-0042): the decision it executes, who asked for it and what
 * the erasure has proven so far. The asset row stays beside it as the tombstone.
 */
export const mediaAssetDisposals = coreSchema.table(
  'media_asset_disposals',
  {
    tenantId: tenantId(),
    mediaAssetId: mediaAssetId(),
    decisionRef: text('decision_ref').notNull(),
    decisionRevision: integer('decision_revision').notNull(),
    blockerAssessedByRef: text('blocker_assessed_by_ref').notNull(),
    requestedByPrincipalId: uuid('requested_by_principal_id').notNull(),
    requestActionInvocationId: uuid('request_action_invocation_id').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    status: text('status').notNull(),
    executedAt: timestamp('executed_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.mediaAssetId], name: 'core_media_asset_disposals_pk' }),
    foreignKey({
      columns: [table.tenantId, table.mediaAssetId],
      foreignColumns: [mediaAssets.tenantId, mediaAssets.mediaAssetId],
      name: 'core_media_asset_disposals_tenant_asset_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.requestedByPrincipalId],
      foreignColumns: [principals.tenantId, principals.principalId],
      name: 'core_media_asset_disposals_tenant_principal_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.requestActionInvocationId],
      foreignColumns: [actionInvocations.tenantId, actionInvocations.actionInvocationId],
      name: 'core_media_asset_disposals_tenant_invocation_fk',
    }).onDelete('restrict'),
    check('core_media_asset_disposals_decision_revision_ck', sql`${table.decisionRevision} >= 1`),
    check(
      'core_media_asset_disposals_status_ck',
      sql`${table.status} in ('requested', 'succeeded', 'partial', 'blocked', 'technical_failed', 'indeterminate')`,
    ),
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

/** PostgreSQL `tsvector`; Core Search writes application-built lexemes with an explicit cast. */
const tsvector = customType<{ data: string; driverData: string }>({ dataType: () => 'tsvector' });

/** A numeric array whose `NULL` elements mean "unknown"; the array itself is never null. */
const structuredMetricArray = (name: string) => numeric(name).array().$type<(string | null)[]>().notNull();

const structuredScopeId = () => bigint('scope_id', { mode: 'bigint' }).notNull();
const structuredTenantId = () => uuid('tenant_id').notNull();

/**
 * Characters of `title_key` in the name-order prefix index. The index narrows a name-order seek to
 * the rows sharing a bounded prefix; it never decides the order, which is the complete logical
 * `(title_key, title_sort, resource_id, entry_id)` tuple in "C", so no title or resource id inside
 * the logical bounds is refused for the size of an index tuple.
 */
const STRUCTURED_TITLE_PREFIX = sql.raw('128');

/** Last member ordinal and last code ordinal of one document (the logical bounds of `model.ts`). */
const STRUCTURED_LAST_MEMBER = sql.raw((STRUCTURED_MAX_MEMBERS - 1).toString());
const STRUCTURED_LAST_CODE = sql.raw((STRUCTURED_MAX_CODES - 1).toString());
const STRUCTURED_MEMBER_BOUND = sql.raw(STRUCTURED_MAX_MEMBERS.toString());

/**
 * The staff resource id contract (`CoreSearchResourceIdSchema`): 1 to 300 characters. It bounds the
 * version ledger, which a tombstone writes without any name-order entry.
 */
const STRUCTURED_STAFF_RESOURCE_ID_LENGTH = sql.raw('300');

/** PostgreSQL `bit varying`; bit i of a member bitmap is member ordinal i of its entry. */
const varbit = customType<{ data: string; driverData: string }>({ dataType: () => 'bit varying' });

/** A positive unit epoch of a staff corpus entry; 0 is "never flipped" and only a serving value. */
const structuredUnitEpoch = () => bigint('unit_epoch', { mode: 'bigint' });

/**
 * The corpus revision: every applied staff write takes the next value. It orders nothing across
 * transactions; it only tells a reader that the corpus changed since a page was read.
 */
export const searchStructuredStaffRevisions = coreSchema.sequence('search_structured_staff_revision_seq');

/**
 * The building epochs of every staff unit. `core.search_structured_staff_change_epoch` takes the next
 * value under the unit lock, so an epoch is an opaque positive bigint that is never reused, across
 * replaced, withdrawn and readmitted units, abandoned builds and corpus generations alike. The
 * sequence never cycles: once exhausted a begin fails and changes nothing.
 */
export const searchStructuredStaffEpochs = coreSchema.sequence('search_structured_staff_epoch_seq', {
  cycle: false,
  increment: 1,
  minValue: 1,
  startWith: 1,
});

/**
 * The dictionary key ids and typo term ids of every staff corpus scope. The staff routines take
 * them from this sequence instead of the scope counter `next_key_id`, so owner transactions writing
 * into one staff scope never serialize on, or deadlock over, the scope row. Ids are unique across
 * scopes, so key ids and term ids of one scope never collide.
 */
export const searchStructuredStaffIds = coreSchema.sequence('search_structured_staff_id_seq', {
  cycle: false,
  increment: 1,
  maxValue: 2_147_483_647,
  minValue: 1,
  startWith: 1,
});

/** The row-security predicates of the shared runtime on one structured table; an absent one grants nothing. */
interface StructuredSearchPolicyPredicates {
  readonly delete?: SQL;
  readonly insert?: SQL;
  readonly select: SQL;
  readonly update?: SQL;
}

/** Structured search rows are visible to the shared runtime only inside its session tenant. */
const structuredSearchPolicies = (tableName: string, predicates: StructuredSearchPolicyPredicates) => [
  pgPolicy(`core_${tableName}_tenant_select`, { for: 'select', to: SHARED_RUNTIME_ROLE, using: predicates.select }),
  ...(predicates.insert === undefined
    ? []
    : [
        pgPolicy(`core_${tableName}_tenant_insert`, {
          for: 'insert',
          to: SHARED_RUNTIME_ROLE,
          withCheck: predicates.insert,
        }),
      ]),
  ...(predicates.update === undefined
    ? []
    : [
        pgPolicy(`core_${tableName}_tenant_update`, {
          for: 'update',
          to: SHARED_RUNTIME_ROLE,
          using: predicates.update,
          withCheck: predicates.update,
        }),
      ]),
  ...(predicates.delete === undefined
    ? []
    : [
        pgPolicy(`core_${tableName}_tenant_delete`, {
          for: 'delete',
          to: SHARED_RUNTIME_ROLE,
          using: predicates.delete,
        }),
      ]),
];

/** The shared runtime reads and writes the rows of its session tenant. */
const structuredSearchTenantPolicies = (tableName: string, predicate: SQL) =>
  structuredSearchPolicies(tableName, { delete: predicate, insert: predicate, select: predicate, update: predicate });

const structuredTenantPredicate = (tenantColumn: AnyPgColumn): SQL => sql`${tenantColumn} = ${SESSION_TENANT_ID}`;

/** A public entry (no unit) of the session tenant. */
const structuredPublicEntryPredicate = (tenantColumn: AnyPgColumn, unitColumn: AnyPgColumn): SQL =>
  sql`${tenantColumn} = ${SESSION_TENANT_ID} and ${unitColumn} is null`;

/** The corpus kinds of a structured scope: a public slice generation or a staff (OntOS Search) corpus. */
export const STRUCTURED_CORPUS_KINDS = ['public', 'staff'] as const;
/** The company scopes of a staff unit: the `legalEntityScope` of its owner's staff LIST read (F-8). */
const STAFF_LEGAL_ENTITY_SCOPES = sql.raw(LEGAL_ENTITY_SCOPES.map((scope) => `'${scope}'`).join(', '));
const PUBLIC_CORPUS = sql.raw(`'${STRUCTURED_CORPUS_KINDS[0]}'`);
const STAFF_CORPUS = sql.raw(`'${STRUCTURED_CORPUS_KINDS[1]}'`);

/**
 * The child rows of a staff entry are written only by the staff definer routines: the shared
 * runtime reads every row of its tenant and writes only rows of a public scope.
 */
const structuredChildPolicies = (tableName: string, tenantColumn: AnyPgColumn, scopeColumn: AnyPgColumn) => {
  const publicScope = sql`${tenantColumn} = ${SESSION_TENANT_ID} and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = ${tenantColumn} and s.scope_id = ${scopeColumn} and s.corpus_kind = ${PUBLIC_CORPUS})`;
  return structuredSearchPolicies(tableName, {
    delete: publicScope,
    insert: publicScope,
    select: structuredTenantPredicate(tenantColumn),
    update: publicScope,
  });
};

/**
 * One allocated scope per (unit, generation); it owns the facet dictionary and the index profile.
 * Like the rebuild and index rows of the same unit, a Party Registry scope is closed to the shared
 * runtime; the tenant-qualified foreign keys bind every child table to its scope. The index rows of
 * the generation reference the scope together with its unit and generation, so a scope is deleted
 * only after them. Row security is enabled and forced: no definer routine reads or writes a scope.
 *
 * `corpus_kind` says whether the scope holds a public slice generation or a staff corpus. Public
 * and staff corpora never share a scope, dictionary or statistic: a staff unit references only a
 * staff scope and an entry references the scope together with the kind its own `unit_id` implies,
 * both through foreign keys that include the kind, so a public entry exists only in a public scope
 * and a staff entry only in a staff scope. The kind is fixed when the scope is created: the trigger
 * `core_search_structured_scopes_corpus_kind_guard` refuses any change of it (55000), so a staff
 * scope whose last unit was deregistered can never hand its keys and typo terms to a public corpus.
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
      corpusKind: text('corpus_kind').default(STRUCTURED_CORPUS_KINDS[0]).notNull(),
      /**
       * Next dictionary key id and next typo term id of a public scope (one id space). A staff scope
       * takes both from `search_structured_staff_id_seq` and never advances it.
       */
      nextKeyId: integer('next_key_id').default(1).notNull(),
      /** Next dense entry ordinal of a public generation (`search_structured_entries.entry_ordinal`). */
      nextEntryOrdinal: integer('next_entry_ordinal').default(0).notNull(),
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
      uniqueIndex('core_search_structured_scopes_corpus_uk').on(table.tenantId, table.scopeId, table.corpusKind),
      /** The corpus kind, index profile and generation a staff unit names its scope by. */
      uniqueIndex('core_search_structured_scopes_profile_uk').on(
        table.tenantId,
        table.scopeId,
        table.corpusKind,
        table.profileFingerprint,
        table.generationKey,
      ),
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
      check('core_search_structured_scopes_counters_ck', sql`${table.nextEntryOrdinal} >= 0`),
      check(
        'core_search_structured_scopes_corpus_kind_ck',
        sql`${table.corpusKind} in (${PUBLIC_CORPUS}, ${STAFF_CORPUS})`,
      ),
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

/** A row that belongs to a scope of its own tenant and of the corpus kind in `kindColumn`. */
const structuredCorpusScopeForeignKey = (
  name: string,
  tenantColumn: AnyPgColumn,
  scopeColumn: AnyPgColumn,
  kindColumn: AnyPgColumn,
) =>
  foreignKey({
    columns: [tenantColumn, scopeColumn, kindColumn],
    foreignColumns: [
      searchStructuredScopes.tenantId,
      searchStructuredScopes.scopeId,
      searchStructuredScopes.corpusKind,
    ],
    name,
  }).onDelete('cascade');

/**
 * The contributing units of a staff corpus scope (one scope per tenant, consumer and corpus
 * generation). A unit is a source module, its resource type and the registered writer; only that
 * writer writes the unit's entries, through `core.search_structured_staff_write`. `corpus_kind` is
 * the constant `staff`, so a unit references only a staff scope. `serving_epoch` is the epoch
 * readers see (0 until the first flip); `building_epoch` is the rebuild in progress, written
 * together with the serving one and made serving by compare-and-set. Epochs change only through
 * `core.search_structured_staff_change_epoch`: `begin` opens the next value of
 * `search_structured_staff_epoch_seq`, so an epoch is never reused by any unit, incarnation or
 * generation, and `flip` serves the building epoch. Neither routine deletes the rows of an
 * abandoned or previous epoch; readers filter on the serving epoch, so those rows are invisible
 * until the runtime retires them. A public slice scope has no unit. `profile_fingerprint` and
 * `generation_key` are the index profile and corpus generation of the unit's scope, bound to it by
 * the foreign key, so the staff routines verify a writer's expected profile on the locked unit row
 * without reading the (forced) scope, and resolve a writer's scope of one generation and profile
 * from its units (`core.search_structured_staff_scope`).
 * `registration_fingerprint` is the `coreSearchStaffRegistrationFingerprint` of the registration
 * the unit was provisioned under. Every staff write, preparation and epoch command names the
 * registration its writer was deployed with and is refused (55000) under the unit lock unless it
 * is this one, so an old incarnation of a unit is never written. `legal_entity_scope` is the
 * company scope of the unit's entries (F-8): the `legalEntityScope` of the owner's staff LIST read.
 * `required` entries name one legal entity, `forbidden` entries none, `optional` entries either; the
 * staff write refuses an entry or tombstone that contradicts it. Both are fixed for the life of the
 * unit row (`core_search_structured_units_registration_guard`, 55000), so they hold for every epoch;
 * Core re-registers a unit whose registration changed, and the new unit serves nothing until its
 * owner rebuilds it.
 * Row security is enabled but not forced: the routines read and lock the row as the table owner.
 * Core provisions units on module activation (`provisionOntosSearchStaffCorpus`) as the shared
 * runtime: it reads units, registers one with no epoch (`serving_epoch` 0, no building epoch) and
 * deregisters one; it has no update policy.
 */
export const searchStructuredUnits = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_units',
    {
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      unitId: integer('unit_id').generatedAlwaysAsIdentity(),
      sourceModuleKey: text('source_module_key').notNull(),
      sourceResourceType: text('source_resource_type').notNull(),
      writerModuleKey: text('writer_module_key').notNull(),
      servingEpoch: bigint('serving_epoch', { mode: 'bigint' })
        .default(sql`0`)
        .notNull(),
      buildingEpoch: bigint('building_epoch', { mode: 'bigint' }),
      profileFingerprint: text('profile_fingerprint').notNull(),
      generationKey: text('generation_key').notNull(),
      registrationFingerprint: text('registration_fingerprint').notNull(),
      legalEntityScope: text('legal_entity_scope').notNull(),
      /**
       * Every alias key of the unit's current owner data is written (`search_structured_staff_aliases`): set by
       * the owner's first alias build through `core.search_structured_staff_alias`; a new incarnation starts without.
       */
      aliasesComplete: boolean('aliases_complete').default(false).notNull(),
      createdAt: createdAt(),
      /** Always `staff`; declared last because it is computed. */
      corpusKind: text('corpus_kind')
        .generatedAlwaysAs(sql`${STAFF_CORPUS}`)
        .notNull(),
    },
    (table) => [
      primaryKey({ name: 'core_search_structured_units_pk', columns: [table.tenantId, table.scopeId, table.unitId] }),
      uniqueIndex('core_search_structured_units_writer_uk').on(
        table.tenantId,
        table.scopeId,
        table.sourceModuleKey,
        table.sourceResourceType,
        table.writerModuleKey,
      ),
      foreignKey({
        columns: [table.tenantId, table.scopeId, table.corpusKind, table.profileFingerprint, table.generationKey],
        foreignColumns: [
          searchStructuredScopes.tenantId,
          searchStructuredScopes.scopeId,
          searchStructuredScopes.corpusKind,
          searchStructuredScopes.profileFingerprint,
          searchStructuredScopes.generationKey,
        ],
        name: 'core_search_structured_units_tenant_scope_fk',
      }).onDelete('cascade'),
      check(
        'core_search_structured_units_epoch_ck',
        sql`${table.servingEpoch} >= 0 and (${table.buildingEpoch} is null or ${table.buildingEpoch} > ${table.servingEpoch})`,
      ),
      check(
        'core_search_structured_units_legal_entity_scope_ck',
        sql`${table.legalEntityScope} in (${STAFF_LEGAL_ENTITY_SCOPES})`,
      ),
      check('core_search_structured_units_registration_ck', sql`${table.registrationFingerprint} ~ '^[a-f0-9]{64}$'`),
      ...structuredSearchPolicies('search_structured_units', {
        delete: structuredTenantPredicate(table.tenantId),
        insert: sql`${table.tenantId} = ${SESSION_TENANT_ID} and ${table.servingEpoch} = 0 and ${table.buildingEpoch} is null`,
        select: structuredTenantPredicate(table.tenantId),
      }),
    ],
  ),
);

/**
 * The alias keys of a staff unit's records: another key a related entry may name a record by (a Counterparty its
 * Party), with the record key it stands for. Written only by `core.search_structured_staff_alias` under the unit's
 * writer admission, in the owner transaction that establishes the key; a merged record's aliases are moved to the
 * record it was merged into. Aliases belong to the unit, not to an epoch, and go with its incarnation. The staff page
 * statement reads them to find an entry through a related entry named by an alias.
 */
export const searchStructuredStaffAliases = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_staff_aliases',
    {
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      unitId: integer('unit_id').notNull(),
      aliasKey: text('alias_key').notNull(),
      recordKey: text('record_key').notNull(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_staff_aliases_pk',
        columns: [table.tenantId, table.scopeId, table.unitId, table.aliasKey],
      }),
      index('core_search_structured_staff_aliases_record_idx').on(
        table.tenantId,
        table.scopeId,
        table.unitId,
        table.recordKey,
      ),
      foreignKey({
        columns: [table.tenantId, table.scopeId, table.unitId],
        foreignColumns: [searchStructuredUnits.tenantId, searchStructuredUnits.scopeId, searchStructuredUnits.unitId],
        name: 'core_search_structured_staff_aliases_unit_fk',
      }).onDelete('cascade'),
      check(
        'core_search_structured_staff_aliases_keys_ck',
        sql`length(${table.aliasKey}) between 1 and 500 and length(${table.recordKey}) between 1 and 500`,
      ),
      ...structuredSearchPolicies('search_structured_staff_aliases', {
        select: structuredTenantPredicate(table.tenantId),
      }),
    ],
  ),
);

/**
 * The version ledger of a staff unit epoch: the last version an owner wrote for one resource,
 * upsert or tombstone. A tombstone keeps its row, so an older version can never resurrect the
 * resource (a rebuild reading before a delete commits after it). An equal version is a replay of
 * the same content (`fingerprint`, null for a tombstone, and `legal_entity_id`); a lower one is
 * refused from a live write and kept from a backfill. `legal_entity_id` is the company that owns
 * the resource in the epoch (null: owned by the tenant), kept on a tombstone as on an upsert: the
 * staff routines check it before any version, so a company never takes over another company's
 * resource by advancing its version, and a tombstone must name the owner it removes the resource
 * of. `entry_id` is the stable id of the epoch's entry of the resource. The resource id is bounded
 * by the staff resource id contract (1 to 300 characters).
 * Written only by `core.search_structured_staff_write`, which never deletes the rows of an abandoned
 * or previous epoch: readers filter on the serving epoch, so those rows are invisible. Row security
 * is enabled but not forced. The shared runtime reads the rows of its tenant and may delete only a
 * row whose epoch is neither the serving nor the building epoch of its unit (bounded retirement of
 * dead epochs; the delete cascades to the entry); it has no insert or update policy.
 */
export const searchStructuredStaffVersions = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_staff_versions',
    {
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      unitId: integer('unit_id').notNull(),
      unitEpoch: structuredUnitEpoch().notNull(),
      resourceId: text('resource_id').notNull(),
      entryId: uuid('entry_id').notNull(),
      version: bigint('version', { mode: 'bigint' }).notNull(),
      revision: bigint('revision', { mode: 'bigint' }).notNull(),
      live: boolean('live').notNull(),
      fingerprint: text('fingerprint'),
      legalEntityId: legalEntityId(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_staff_versions_pk',
        columns: [table.tenantId, table.scopeId, table.unitId, table.unitEpoch, table.resourceId],
      }),
      uniqueIndex('core_search_structured_staff_versions_entry_uk').on(table.entryId),
      foreignKey({
        columns: [table.tenantId, table.scopeId, table.unitId],
        foreignColumns: [searchStructuredUnits.tenantId, searchStructuredUnits.scopeId, searchStructuredUnits.unitId],
        name: 'core_search_structured_staff_versions_unit_fk',
      }).onDelete('cascade'),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_search_structured_staff_versions_legal_entity_fk',
      }).onDelete('restrict'),
      check(
        'core_search_structured_staff_versions_ck',
        sql`${table.unitEpoch} > 0 and ${table.version} > 0 and ${table.revision} > 0 and ${table.live} = (${table.fingerprint} is not null) and length(${table.resourceId}) between 1 and ${STRUCTURED_STAFF_RESOURCE_ID_LENGTH}`,
      ),
      ...structuredSearchPolicies('search_structured_staff_versions', {
        delete: sql`${table.tenantId} = ${SESSION_TENANT_ID} and exists (select 1 from core.search_structured_units as u where u.tenant_id = ${table.tenantId} and u.scope_id = ${table.scopeId} and u.unit_id = ${table.unitId} and u.serving_epoch <> ${table.unitEpoch} and u.building_epoch is distinct from ${table.unitEpoch})`,
        select: structuredTenantPredicate(table.tenantId),
      }),
    ],
  ),
);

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
      searchTextV1: text('search_text_v1'),
      searchFormatVersion: integer('search_format_version'),
      searchSourceVersion: bigint('search_source_version', { mode: 'bigint' }),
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
      index('core_search_index_entries_text_v1_idx')
        .using('gin', table.searchTextV1.op('gin_trgm_ops'))
        .where(sql`${table.deleted} = false and ${table.searchFormatVersion} = 1`),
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
    ],
  ),
);

/**
 * Retained source-label revision barrier. Keyed by the exact canonical owner reference, the observing
 * consumer module and the selected company; it is never deleted when the dependent document or its
 * edge is removed, so a late older observation cannot roll an observed revision back.
 */
export const searchLabelSourceRevisions = enableCoreGovernedRls(
  coreSchema.table(
    'search_label_source_revisions',
    {
      tenantId: tenantId(),
      sourceModuleKey: text('source_module_key').notNull(),
      labelSourceModuleKey: text('label_source_module_key').notNull(),
      labelSourceResourceType: text('label_source_resource_type').notNull(),
      labelSourceResourceId: text('label_source_resource_id').notNull(),
      legalEntityId: uuid('legal_entity_id').notNull(),
      sourceRevision: bigint('source_revision', { mode: 'bigint' }).notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_label_source_revisions_pk',
        columns: [
          table.tenantId,
          table.sourceModuleKey,
          table.labelSourceModuleKey,
          table.labelSourceResourceType,
          table.labelSourceResourceId,
          table.legalEntityId,
        ],
      }),
      check('core_search_label_source_revisions_revision_ck', sql`${table.sourceRevision} >= 0`),
      index('core_search_label_source_revisions_lookup_idx').on(
        table.tenantId,
        table.sourceModuleKey,
        table.legalEntityId,
      ),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_search_label_source_revisions_tenant_legal_entity_fk',
      }).onDelete('restrict'),
    ],
  ),
);

/**
 * Durable label-refresh continuation: job epoch, optimistic CAS version and keyset cursors. A newer
 * source revision advances the retained barrier and opens a strictly greater epoch; a stale token is
 * rejected. Cursors are canonical `[resourceType, resourceId]` tuples, never row ordinals.
 */
export const searchLabelRefreshJobs = enableCoreGovernedRls(
  coreSchema.table(
    'search_label_refresh_jobs',
    {
      tenantId: tenantId(),
      sourceModuleKey: text('source_module_key').notNull(),
      labelSourceModuleKey: text('label_source_module_key').notNull(),
      labelSourceResourceType: text('label_source_resource_type').notNull(),
      labelSourceResourceId: text('label_source_resource_id').notNull(),
      legalEntityId: uuid('legal_entity_id').notNull(),
      sourceRevision: bigint('source_revision', { mode: 'bigint' }).notNull(),
      epoch: bigint('epoch', { mode: 'bigint' }).notNull(),
      casVersion: bigint('cas_version', { mode: 'bigint' }).notNull(),
      cursor: text('cursor'),
      sweepCursor: text('sweep_cursor'),
      state: text('state').notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_label_refresh_jobs_pk',
        columns: [
          table.tenantId,
          table.sourceModuleKey,
          table.labelSourceModuleKey,
          table.labelSourceResourceType,
          table.labelSourceResourceId,
          table.legalEntityId,
        ],
      }),
      check('core_search_label_refresh_jobs_revision_ck', sql`${table.sourceRevision} >= 0`),
      check('core_search_label_refresh_jobs_epoch_ck', sql`${table.epoch} > 0`),
      check('core_search_label_refresh_jobs_cas_ck', sql`${table.casVersion} > 0`),
      check('core_search_label_refresh_jobs_state_ck', sql`${table.state} in ('sweeping', 'resweep', 'complete')`),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_search_label_refresh_jobs_tenant_legal_entity_fk',
      }).onDelete('restrict'),
    ],
  ),
);

/**
 * Durable stamp-repair continuation: epoch, optimistic CAS version and keyset cursors for the
 * derived-representation repair of one projection unit. It is deliberately separate from the owner
 * label-refresh job so a stamp repair can never be mistaken for an owner label revision.
 */
export const searchDerivedRepairJobs = enableCoreGovernedRls(
  coreSchema.table(
    'search_derived_repair_jobs',
    {
      tenantId: tenantId(),
      sourceModuleKey: text('source_module_key').notNull(),
      sourceResourceType: text('source_resource_type').notNull(),
      epoch: bigint('epoch', { mode: 'bigint' }).notNull(),
      casVersion: bigint('cas_version', { mode: 'bigint' }).notNull(),
      cursor: text('cursor'),
      sweepCursor: text('sweep_cursor'),
      state: text('state').notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_derived_repair_jobs_pk',
        columns: [table.tenantId, table.sourceModuleKey, table.sourceResourceType],
      }),
      check('core_search_derived_repair_jobs_epoch_ck', sql`${table.epoch} > 0`),
      check('core_search_derived_repair_jobs_cas_ck', sql`${table.casVersion} > 0`),
      check('core_search_derived_repair_jobs_state_ck', sql`${table.state} in ('sweeping', 'resweep', 'complete')`),
    ],
  ),
);

/** Core-only snapshot ordering; an owner fact can commit behind the last event a snapshot saw, so no event sequence orders snapshots. */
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
 * One structured document (entry) per resource. Row security is enabled but not forced: the
 * definer routines read the GIN index and write staff entries as the table owner. The shared
 * runtime reads every entry of its tenant and writes only public entries; a staff entry is written
 * only by `core.search_structured_staff_write`.
 *
 * Two corpus kinds share the table and never a scope. A public slice entry (`unit_id` null) hangs
 * off its search index row: the link carries the scope and the resource id, the index row names the
 * same scope, and that scope must be the one of the index row's own projection unit and generation
 * (`core_search_index_entries_structured_scope_fk`), so a structured row cannot name one
 * generation's scope and another generation's index row, and retiring a generation cannot cascade
 * into the rows of another. A public entry has a dense generation-local `entry_ordinal` (allocated
 * from `search_structured_scopes.next_entry_ordinal`), the key of the member-bitmap postings.
 *
 * A staff corpus entry (`unit_id` set) has no index row; it hangs off its version ledger row and
 * carries the visibility columns: unit, unit epoch, legal entity (null for a record without one, as
 * its unit's company scope allows) and the `ListRowProjection`
 * columns (record key, assigned and entrusted holder, teams, amount), and the owner's
 * `source_revision` when it has one (a public entry's source revision is on its index row). An
 * absent column never matches a condition. Its resource id is unique per unit and epoch only; the
 * name order breaks a tie of two staff entries by `entry_id`. `corpus_kind` is computed from
 * `unit_id` and binds the entry to a scope of that kind.
 *
 * Name order: the complete `title_key`, `title_sort` and `resource_id` in "C" (then `entry_id`),
 * none of them bounded by an index tuple. `core_search_structured_entries_title_prefix_idx` holds
 * only a bounded prefix of `title_key`, to narrow a seek; equal prefixes are ordered by the uncut
 * tuple.
 *
 * Text: when the logical vectors of the document fit one PostgreSQL vector, `lex_full` (scope
 * prefixed: document lexemes positional, member lexemes and facet markers positionless) and
 * `lex_short` hold them; otherwise `segmented` is set, both are null and every vector of the
 * document is in `search_structured_text_segments`.
 *
 * Values: `product_value_ids`, `product_num_ids` / `product_num_values` and `product_metrics` are
 * the product-level values, stored once; members store their own values only. A path carries the
 * product values and its member's own values. When every facet of the product values holds at most
 * `STRUCTURED_SEGMENT_FACET_VALUES` values, they are inline in these arrays; otherwise
 * `values_segmented` is set, the three arrays are empty and every product value is in
 * `search_structured_value_segments`. Whether an entry-level decision holds for every path is
 * proven only by the entry's per-key summaries (`search_structured_value_summaries`).
 */
export const searchStructuredEntries = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_entries',
    {
      entryId: uuid('entry_id').primaryKey(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      resourceId: text('resource_id').notNull(),
      entryOrdinal: integer('entry_ordinal'),
      memberCount: integer('member_count').notNull(),
      titleSort: text('title_sort').notNull(),
      titleKey: text('title_key').notNull(),
      segmented: boolean('segmented').notNull(),
      lexShort: tsvector('lex_short'),
      lexFull: tsvector('lex_full'),
      roleSpans: integer('role_spans').array().notNull(),
      hasMemberText: boolean('has_member_text').notNull(),
      productValueIds: integer('product_value_ids').array().notNull(),
      productNumIds: integer('product_num_ids').array().notNull(),
      productNumValues: numeric('product_num_values').array().notNull(),
      valuesSegmented: boolean('values_segmented').notNull(),
      productMetrics: structuredMetricArray('product_metrics'),
      typoTermIds: integer('typo_term_ids').array().notNull(),
      structuredFingerprint: text('structured_fingerprint').notNull(),
      sourceRevision: text('source_revision'),
      expiresAt: timestamp('expires_at', { withTimezone: true }),
      unitId: integer('unit_id'),
      unitEpoch: structuredUnitEpoch(),
      legalEntityId: legalEntityId(),
      recordKey: text('record_key'),
      assignedKind: text('assigned_kind'),
      assignedId: uuid('assigned_id'),
      entrustedKind: text('entrusted_kind'),
      entrustedId: uuid('entrusted_id'),
      teamIds: uuid('team_ids').array(),
      amountCurrency: text('amount_currency'),
      amountMinor: bigint('amount_minor', { mode: 'bigint' }),
      /**
       * The entries of other units a staff entry is related to (`coreSearchStaffRelatedRef`: the target unit key and
       * record key): the entry also matches a query its admitted related entries match. Null without relations.
       */
      relatedRefs: text('related_refs').array(),
      /**
       * The resource ids of the page's scope a public entry of a group unit requires (`requiredResourceIds`): a group
       * read beside a page sees the entry only while that scope holds an entry of each. Null for none.
       */
      requiredResourceIds: text('required_resource_ids').array(),
      /**
       * The resource id of a public entry; null for a staff entry, which has no index row. Declared
       * last: it is computed from `unit_id` and `resource_id`.
       */
      publicResourceId: text('public_resource_id').generatedAlwaysAs(
        sql`case when "unit_id" is null then "resource_id" end`,
      ),
      /** The corpus kind of the entry's scope: `public` without a unit, else `staff`. Computed from `unit_id`. */
      corpusKind: text('corpus_kind')
        .generatedAlwaysAs(sql`case when "unit_id" is null then ${PUBLIC_CORPUS} else ${STAFF_CORPUS} end`)
        .notNull(),
    },
    (table) => [
      uniqueIndex('core_search_structured_entries_resource_uk')
        .on(table.tenantId, table.scopeId, table.resourceId)
        .where(sql`${table.unitId} is null`),
      uniqueIndex('core_search_structured_entries_staff_uk')
        .on(table.tenantId, table.scopeId, table.unitId, table.unitEpoch, table.resourceId)
        .where(sql`${table.unitId} is not null`),
      uniqueIndex('core_search_structured_entries_scope_entry_uk').on(table.tenantId, table.scopeId, table.entryId),
      uniqueIndex('core_search_structured_entries_ordinal_uk').on(table.tenantId, table.scopeId, table.entryOrdinal),
      foreignKey({
        columns: [table.tenantId, table.entryId, table.scopeId, table.publicResourceId],
        foreignColumns: [
          searchIndexEntries.tenantId,
          searchIndexEntries.searchIndexEntryId,
          searchIndexEntries.structuredScopeId,
          searchIndexEntries.sourceResourceId,
        ],
        name: 'core_search_structured_entries_tenant_entry_fk',
      }).onDelete('cascade'),
      foreignKey({
        columns: [table.tenantId, table.scopeId, table.unitId, table.unitEpoch, table.resourceId],
        foreignColumns: [
          searchStructuredStaffVersions.tenantId,
          searchStructuredStaffVersions.scopeId,
          searchStructuredStaffVersions.unitId,
          searchStructuredStaffVersions.unitEpoch,
          searchStructuredStaffVersions.resourceId,
        ],
        name: 'core_search_structured_entries_staff_version_fk',
      }).onDelete('cascade'),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId],
        foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
        name: 'core_search_structured_entries_legal_entity_fk',
      }).onDelete('restrict'),
      structuredCorpusScopeForeignKey(
        'core_search_structured_entries_tenant_scope_fk',
        table.tenantId,
        table.scopeId,
        table.corpusKind,
      ),
      index('core_search_structured_entries_lex_gin')
        .using('gin', table.lexFull)
        .with({ fastupdate: true, gin_pending_list_limit: 512 }),
      index('core_search_structured_entries_related_gin')
        .using('gin', table.relatedRefs)
        .where(sql`${table.relatedRefs} is not null`),
      index('core_search_structured_entries_title_prefix_idx').on(
        table.tenantId,
        table.scopeId,
        sql`left(${table.titleKey}, ${STRUCTURED_TITLE_PREFIX}) collate "C"`,
      ),
      check(
        'core_search_structured_entries_shape_ck',
        sql`${table.memberCount} between 1 and ${STRUCTURED_MEMBER_BOUND} and ${table.segmented} = (${table.lexFull} is null) and ${table.segmented} = (${table.lexShort} is null)`,
      ),
      check(
        'core_search_structured_entries_values_ck',
        sql`not ${table.valuesSegmented} or (cardinality(${table.productValueIds}) = 0 and cardinality(${table.productNumIds}) = 0 and cardinality(${table.productNumValues}) = 0)`,
      ),
      check(
        'core_search_structured_entries_corpus_ck',
        sql`(${table.unitId} is null and ${table.entryOrdinal} is not null and ${table.entryOrdinal} >= 0 and ${table.unitEpoch} is null and ${table.legalEntityId} is null and ${table.recordKey} is null and ${table.assignedKind} is null and ${table.entrustedKind} is null and ${table.teamIds} is null and ${table.amountCurrency} is null and ${table.sourceRevision} is null) or (${table.unitId} is not null and ${table.entryOrdinal} is null and ${table.unitEpoch} is not null and ${table.unitEpoch} > 0 and ${table.recordKey} is not null and length(${table.recordKey}) between 1 and 500 and ${table.teamIds} is not null and cardinality(${table.teamIds}) <= 256 and array_position(${table.teamIds}, null) is null and (${table.sourceRevision} is null or length(${table.sourceRevision}) between 1 and 300))`,
      ),
      check(
        'core_search_structured_entries_list_access_ck',
        sql`(${table.assignedKind} is null) = (${table.assignedId} is null) and (${table.assignedKind} is null or ${table.assignedKind} in ('Principal', 'Agent')) and (${table.entrustedKind} is null) = (${table.entrustedId} is null) and (${table.entrustedKind} is null or ${table.entrustedKind} in ('Principal', 'Agent')) and (${table.amountCurrency} is null) = (${table.amountMinor} is null) and (${table.amountCurrency} is null or ${table.amountCurrency} ~ '^[A-Z]{3}$')`,
      ),
      ...structuredSearchPolicies('search_structured_entries', {
        delete: structuredPublicEntryPredicate(table.tenantId, table.unitId),
        insert: structuredPublicEntryPredicate(table.tenantId, table.unitId),
        select: structuredTenantPredicate(table.tenantId),
        update: structuredPublicEntryPredicate(table.tenantId, table.unitId),
      }),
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

/**
 * One row per document member (Variant path); a member-less document has one virtual member.
 * `ordinal` is the dense member ordinal of the entry (0 to `member_count - 1`), the bit of the
 * member in a member bitmap. `value_ids`, `num_ids` / `num_values` are the member's OWN values;
 * the product values are stored once on the entry. `metrics` is positional by `profile.metrics`:
 * own value, else the product value, null = unknown. `lexemes` is the member text when it fits one
 * vector; otherwise `segmented` is set, `lexemes` is null and the member's vector is in
 * `search_structured_text_segments`. When every facet of the member's own values holds at most
 * `STRUCTURED_SEGMENT_FACET_VALUES` values they are inline; otherwise `values_segmented` is set,
 * the three value arrays are empty and the member's values are in
 * `search_structured_value_segments`. Row security is enabled but not forced: the staff write
 * routine writes the members of a staff entry as the table owner; the shared runtime reads every
 * member of its tenant and writes only members of a public scope.
 */
export const searchStructuredMembers = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_members',
    {
      entryId: uuid('entry_id').notNull(),
      ordinal: integer('ordinal').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      memberKey: text('member_key'),
      segmented: boolean('segmented').notNull(),
      lexemes: tsvector('lexemes'),
      roleSpans: integer('role_spans').array().notNull(),
      valueIds: integer('value_ids').array().notNull(),
      numIds: integer('num_ids').array().notNull(),
      numValues: numeric('num_values').array().notNull(),
      valuesSegmented: boolean('values_segmented').notNull(),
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
      check(
        'core_search_structured_members_ordinal_ck',
        sql`${table.ordinal} between 0 and ${STRUCTURED_LAST_MEMBER} and (not ${table.segmented} or ${table.lexemes} is null)`,
      ),
      check(
        'core_search_structured_members_values_ck',
        sql`not ${table.valuesSegmented} or (cardinality(${table.valueIds}) = 0 and cardinality(${table.numIds}) = 0 and cardinality(${table.numValues}) = 0)`,
      ),
      ...structuredChildPolicies('search_structured_members', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * Facet dictionary of one scope: kind 2 is a term value, kind 3 a numeric facet with its unit. The
 * keys of a staff scope are written only by the `core.search_structured_staff_keys` definer routine
 * (insert only, ids from `search_structured_staff_id_seq`), so row security is enabled but not
 * forced: the routine writes as the table owner. The shared runtime reads every key of its tenant
 * and writes only keys of a public scope, so it can never rename or remove a key a staff entry
 * still carries.
 */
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
      ...structuredChildPolicies('search_structured_keys', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * Exact codes of a document, one row per code; a null member ordinal marks a product-level code.
 * `code_ordinal` is the logical slot of the code in document order (0 to 3,999), so equal codes on
 * different members are distinct rows and an occurrence names its code exactly. The lookup index
 * covers the probe (value, then state, entry and member), so a code probe is an index-only scan.
 * Row security is enabled but not forced: the staff write routine writes the codes of a staff
 * entry as the table owner; the shared runtime reads every code of its tenant and writes only codes
 * of a public scope.
 */
export const searchStructuredCodes = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_codes',
    {
      entryId: uuid('entry_id').notNull(),
      codeOrdinal: integer('code_ordinal').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      codeKind: text('code_kind').notNull(),
      codeValue: text('code_value').notNull(),
      state: text('state').notNull(),
      memberOrdinal: integer('member_ordinal'),
      target: text('target').notNull(),
    },
    (table) => [
      primaryKey({ name: 'core_search_structured_codes_pk', columns: [table.entryId, table.codeOrdinal] }),
      index('core_search_structured_codes_lookup_idx').on(
        table.tenantId,
        table.scopeId,
        table.codeValue,
        table.state,
        table.entryId,
        table.memberOrdinal,
      ),
      // The codes a probe starts: one range of the ASCII-folded value per probe (`code-prefix.ts`).
      index('core_search_structured_codes_prefix_idx').on(
        table.tenantId,
        table.scopeId,
        sql`(translate(${table.codeValue}, ${sql.raw(STRUCTURED_CODE_FOLD_FROM)}, ${sql.raw(STRUCTURED_CODE_FOLD_TO)}) collate "C")`,
      ),
      structuredEntryForeignKey(
        'core_search_structured_codes_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      check(
        'core_search_structured_codes_state_ck',
        sql`${table.state} in ('current', 'historical') and ${table.codeOrdinal} between 0 and ${STRUCTURED_LAST_CODE} and (${table.memberOrdinal} is null or ${table.memberOrdinal} between 0 and ${STRUCTURED_LAST_MEMBER})`,
      ),
      ...structuredChildPolicies('search_structured_codes', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * Symmetric-delete typo dictionary of one scope. Row security is enabled but not forced: the
 * `core.search_structured_typo_lookup` definer routine reads the GIN index as the table owner, and
 * the staff write routine adds new terms (insert only) as the table owner. In a staff corpus the
 * row says only that the term exists; its statistics come from the caller-visible population. The
 * shared runtime reads every term of its tenant and writes only terms of a public scope, so the
 * term ids a staff entry carries always resolve.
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
      // No pending list: every indexing write updates a term's frequency (re-inserting its delete keys), and a pending
      // list grown by those updates made the planner abandon this index for an array overlap over every term of the
      // scope (DEV 2026-12-12: 55-190 ms per typo lookup, 8 ms through the index).
      index('core_search_structured_typo_terms_gin').using('gin', table.deleteKeys).with({ fastupdate: false }),
      structuredScopeForeignKey('core_search_structured_typo_terms_tenant_scope_fk', table.tenantId, table.scopeId),
      check('core_search_structured_typo_terms_frequency_ck', sql`${table.docFrequency} >= 0`),
      ...structuredChildPolicies('search_structured_typo_terms', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * The physical segments of the vectors of a `segmented` entry or member: bounded vectors of one
 * logical vector (`segmentCoreSearchVector`), so nothing inside the logical bounds is refused for
 * the PostgreSQL vector limits. Physical position p of a segment is logical position
 * `base_position + p`; consecutive positional segments overlap by the longest legal phrase, so a
 * positional operator holds when it holds inside one segment, and a lexeme when it holds in any.
 * Vector kind 1 is the document full vector (scope prefixed, the prefilter; read through
 * `core.search_structured_segment_candidates`), 2 the document short vector, 3 the member vector
 * of `member_ordinal` (0 for the document kinds). Row security is enabled but not forced: the staff
 * write routine writes the segments of a staff entry as the table owner; the shared runtime reads
 * every segment of its tenant and writes only segments of a public scope.
 */
export const searchStructuredTextSegments = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_text_segments',
    {
      entryId: uuid('entry_id').notNull(),
      vectorKind: smallint('vector_kind').notNull(),
      memberOrdinal: integer('member_ordinal').notNull(),
      segmentOrdinal: integer('segment_ordinal').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      basePosition: integer('base_position').notNull(),
      lexemes: tsvector('lexemes').notNull(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_text_segments_pk',
        columns: [table.entryId, table.vectorKind, table.memberOrdinal, table.segmentOrdinal],
      }),
      index('core_search_structured_text_segments_scope_idx').on(table.tenantId, table.scopeId, table.entryId),
      index('core_search_structured_text_segments_lex_gin')
        .using('gin', table.lexemes)
        .with({ fastupdate: true, gin_pending_list_limit: 512 })
        .where(sql`${table.vectorKind} = 1`),
      structuredEntryForeignKey(
        'core_search_structured_text_segments_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      check(
        'core_search_structured_text_segments_ck',
        sql`${table.vectorKind} in (1, 2, 3) and ${table.memberOrdinal} between 0 and ${STRUCTURED_LAST_MEMBER} and (${table.vectorKind} = 3 or ${table.memberOrdinal} = 0) and ${table.segmentOrdinal} >= 0 and ${table.basePosition} >= 0`,
      ),
      ...structuredChildPolicies('search_structured_text_segments', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * Occurrence evidence: one row per declared fact source of a field value or a code
 * (`coreSearchDocumentOccurrences`), written in the same transaction as the entry. It names the
 * members it is incident on (`member_from` to `member_to`, inclusive; a product-level value is
 * incident on every path, so a text inherited by 1,000 members is one row), what it is incident on
 * (a field value: level, role, logical field slot and logical positions; or a code by its
 * `code_ordinal`), the fact, its revision, locale and locus, and the MATCH and DISPLAY grants.
 * Evidence is read for page rows only and decided over ALL qualifying occurrences; nothing is
 * truncated. Row security is enabled but not forced: the staff write routine writes the occurrences
 * of a staff entry as the table owner; the shared runtime reads every occurrence of its tenant and
 * writes only occurrences of a public scope.
 */
export const searchStructuredOccurrences = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_occurrences',
    {
      entryId: uuid('entry_id').notNull(),
      occurrenceOrdinal: integer('occurrence_ordinal').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      memberFrom: integer('member_from').notNull(),
      memberTo: integer('member_to').notNull(),
      targetKind: text('target_kind').notNull(),
      fieldLevel: text('field_level'),
      fieldRole: text('field_role'),
      fieldSlot: integer('field_slot'),
      positionFrom: integer('position_from'),
      positionTo: integer('position_to'),
      codeOrdinal: integer('code_ordinal'),
      fact: text('fact').notNull(),
      factRevision: text('fact_revision').notNull(),
      locale: text('locale'),
      locus: text('locus'),
      matchGranted: boolean('match_granted').notNull(),
      displayGranted: boolean('display_granted').notNull(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_occurrences_pk',
        columns: [table.entryId, table.occurrenceOrdinal],
      }),
      index('core_search_structured_occurrences_scope_idx').on(table.tenantId, table.scopeId, table.entryId),
      index('core_search_structured_occurrences_member_field_idx')
        .on(table.entryId, table.memberFrom)
        .where(sql`${table.targetKind} = 'field' and ${table.fieldLevel} = 'member'`),
      index('core_search_structured_occurrences_code_presence_idx')
        .on(table.entryId)
        .where(sql`${table.targetKind} = 'code'`),
      structuredEntryForeignKey(
        'core_search_structured_occurrences_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      foreignKey({
        columns: [table.entryId, table.codeOrdinal],
        foreignColumns: [searchStructuredCodes.entryId, searchStructuredCodes.codeOrdinal],
        name: 'core_search_structured_occurrences_code_fk',
      }).onDelete('cascade'),
      check(
        'core_search_structured_occurrences_members_ck',
        sql`${table.occurrenceOrdinal} >= 0 and ${table.memberFrom} >= 0 and ${table.memberTo} between ${table.memberFrom} and ${STRUCTURED_LAST_MEMBER}`,
      ),
      check(
        'core_search_structured_occurrences_target_ck',
        sql`(${table.targetKind} = 'field' and ${table.fieldLevel} is not null and ${table.fieldLevel} in ('product', 'member') and (${table.fieldLevel} = 'product' or ${table.memberFrom} = ${table.memberTo}) and ${table.fieldRole} is not null and ${table.fieldSlot} is not null and ${table.fieldSlot} >= 0 and ${table.positionFrom} is not null and ${table.positionFrom} >= 0 and ${table.positionTo} is not null and ${table.positionTo} >= ${table.positionFrom} and ${table.codeOrdinal} is null) or (${table.targetKind} = 'code' and ${table.fieldLevel} is null and ${table.fieldRole} is null and ${table.fieldSlot} is null and ${table.positionFrom} is null and ${table.positionTo} is null and ${table.codeOrdinal} is not null)`,
      ),
      ...structuredChildPolicies('search_structured_occurrences', table.tenantId, table.scopeId),
    ],
  ),
);

/** Facet values per physical segment row; the logical bounds of one row. */
const STRUCTURED_FACET_SEGMENT_BOUND = sql.raw(STRUCTURED_SEGMENT_FACET_VALUES.toString());

/** The kinds of a per-key value summary: a term facet, a numeric facet with its unit, a metric. */
export const STRUCTURED_SUMMARY_KINDS = ['terms', 'number', 'metric'] as const;
const SUMMARY_TERMS = sql.raw(`'${STRUCTURED_SUMMARY_KINDS[0]}'`);
const SUMMARY_NUMBER = sql.raw(`'${STRUCTURED_SUMMARY_KINDS[1]}'`);
const SUMMARY_METRIC = sql.raw(`'${STRUCTURED_SUMMARY_KINDS[2]}'`);

/** The states of a per-key value summary. */
export const STRUCTURED_SUMMARY_STATES = ['uniform', 'varying'] as const;
const SUMMARY_UNIFORM = sql.raw(`'${STRUCTURED_SUMMARY_STATES[0]}'`);
const SUMMARY_VARYING = sql.raw(`'${STRUCTURED_SUMMARY_STATES[1]}'`);

/**
 * The per-key value summaries of one entry: whether every path of the entry (the virtual member 0
 * of a memberless entry, else every member) carries the same EFFECTIVE values of one key, under the
 * inheritance and matching rules of the F0 oracle (a path carries the product values and its
 * member's own values). The semantic key is `(entry_id, summary_kind, summary_key)`: `terms` with a
 * facet key, `number` with a facet-unit key, `metric` with a metric key. A key without a row is
 * uniformly absent on every path. `uniform` proves the common value: for `terms` and `number` the
 * `value_count` (at least 1) values are the bounded level-3 rows of
 * `search_structured_value_segments` under the same key; for `metric` `metric_value` is the common
 * metric, null when it is unknown on every path. `varying` proves nothing about any value of the key
 * and carries none. A summary is decided per key, so a varying key never disqualifies another one; a
 * header whose segments are missing or whose count disagrees is not a proof. Written with the entry
 * and removed with it (cascade). Row security is enabled but not forced: the staff write routine
 * writes the summaries of a staff entry as the table owner; the shared runtime reads every summary of
 * its tenant and writes only summaries of a public scope.
 */
export const searchStructuredValueSummaries = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_value_summaries',
    {
      entryId: uuid('entry_id').notNull(),
      summaryKind: text('summary_kind').notNull(),
      summaryKey: text('summary_key').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      state: text('state').notNull(),
      valueCount: integer('value_count').notNull(),
      metricValue: numeric('metric_value'),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_value_summaries_pk',
        columns: [table.entryId, table.summaryKind, table.summaryKey],
      }),
      index('core_search_structured_value_summaries_scope_idx').on(table.tenantId, table.scopeId, table.entryId),
      structuredEntryForeignKey(
        'core_search_structured_value_summaries_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      check(
        'core_search_structured_value_summaries_ck',
        sql`${table.summaryKind} in (${SUMMARY_TERMS}, ${SUMMARY_NUMBER}, ${SUMMARY_METRIC}) and length(${table.summaryKey}) >= 1 and ((${table.state} = ${SUMMARY_VARYING} and ${table.valueCount} = 0 and ${table.metricValue} is null) or (${table.state} = ${SUMMARY_UNIFORM} and ((${table.summaryKind} = ${SUMMARY_METRIC} and ${table.valueCount} = 0) or (${table.summaryKind} <> ${SUMMARY_METRIC} and ${table.valueCount} >= 1 and ${table.metricValue} is null))))`,
      ),
      ...structuredChildPolicies('search_structured_value_summaries', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * The facet values of one key on one level of one entry, one bounded physical row per slot segment
 * (`segmentCoreSearchFacetValues`), so no facet inside the logical bounds is refused or truncated.
 * `value_level` 1 is the entry's product values and 2 the own values of member `member_ordinal`
 * (both only when the entry or member is `values_segmented`); 3 is the common values of a uniform
 * `terms` or `number` summary (always segmented), whose `facet_key` is the summary key and whose
 * rows belong to that summary (`core_search_structured_value_segments_summary_fk`, through the
 * computed `summary_kind`). `member_ordinal` is 0 except on level 2. `value_kind` is the dictionary
 * kind of the ids (2 term values, 3 numeric facets, whose `num_values` holds one value per id).
 * Slot `first_slot + i` of the key is item i of the row, so the values in `first_slot` order are
 * its logical value sequence. Row security is enabled but not forced: the staff write routine
 * writes the segments of a staff entry as the table owner; the shared runtime reads every segment
 * of its tenant and writes only segments of a public scope.
 */
export const searchStructuredValueSegments = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_value_segments',
    {
      entryId: uuid('entry_id').notNull(),
      valueLevel: smallint('value_level').notNull(),
      memberOrdinal: integer('member_ordinal').notNull(),
      valueKind: smallint('value_kind').notNull(),
      facetKey: text('facet_key').notNull(),
      firstSlot: integer('first_slot').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      keyIds: integer('key_ids').array().notNull(),
      numValues: numeric('num_values').array(),
      /** The summary kind of a level-3 row (null on the other levels). Declared last: it is computed. */
      summaryKind: text('summary_kind').generatedAlwaysAs(
        sql`case when "value_level" = 3 then case when "value_kind" = 2 then ${SUMMARY_TERMS} else ${SUMMARY_NUMBER} end end`,
      ),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_value_segments_pk',
        columns: [
          table.entryId,
          table.valueLevel,
          table.memberOrdinal,
          table.valueKind,
          table.facetKey,
          table.firstSlot,
        ],
      }),
      index('core_search_structured_value_segments_scope_idx').on(
        table.tenantId,
        table.scopeId,
        table.entryId,
        table.valueLevel,
        table.memberOrdinal,
        table.valueKind,
        table.facetKey,
      ),
      structuredEntryForeignKey(
        'core_search_structured_value_segments_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      foreignKey({
        columns: [table.entryId, table.summaryKind, table.facetKey],
        foreignColumns: [
          searchStructuredValueSummaries.entryId,
          searchStructuredValueSummaries.summaryKind,
          searchStructuredValueSummaries.summaryKey,
        ],
        name: 'core_search_structured_value_segments_summary_fk',
      }).onDelete('cascade'),
      check(
        'core_search_structured_value_segments_level_ck',
        sql`${table.valueLevel} in (1, 2, 3) and ${table.memberOrdinal} between 0 and ${STRUCTURED_LAST_MEMBER} and (${table.valueLevel} = 2 or ${table.memberOrdinal} = 0)`,
      ),
      check(
        'core_search_structured_value_segments_slots_ck',
        sql`cardinality(${table.keyIds}) between 1 and ${STRUCTURED_FACET_SEGMENT_BOUND} and array_position(${table.keyIds}, null) is null and ${table.firstSlot} >= 0 and ${table.firstSlot} % ${STRUCTURED_FACET_SEGMENT_BOUND} = 0`,
      ),
      check(
        'core_search_structured_value_segments_kind_ck',
        sql`(${table.valueKind} = 2 and ${table.numValues} is null) or (${table.valueKind} = 3 and ${table.numValues} is not null and cardinality(${table.numValues}) = cardinality(${table.keyIds}) and array_position(${table.numValues}, null) is null)`,
      ),
      ...structuredChildPolicies('search_structured_value_segments', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * Neutral keyed sets of one entry: a generation-local, nonsearchable page attachment (for example
 * `commerce.direct-category`), never lexical evidence or a facet. The header states the `basis` the
 * owner derived the set under and its `value_count`; the ordered values are the bounded rows of
 * `search_structured_keyed_set_segments`. A header with `value_count` 0 attests an empty set; an
 * absent header, a mismatched basis, a duplicate value, a disagreeing count or a missing segment is
 * not a proof. Written with the entry and removed with it (cascade). Row security is enabled but
 * not forced: the staff write routine writes the sets of a staff entry as the table owner; the
 * shared runtime reads every set of its tenant and writes only sets of a public scope.
 */
export const searchStructuredKeyedSets = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_keyed_sets',
    {
      entryId: uuid('entry_id').notNull(),
      setKey: text('set_key').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      basis: text('basis').notNull(),
      valueCount: integer('value_count').notNull(),
    },
    (table) => [
      primaryKey({ name: 'core_search_structured_keyed_sets_pk', columns: [table.entryId, table.setKey] }),
      index('core_search_structured_keyed_sets_scope_idx').on(table.tenantId, table.scopeId, table.entryId),
      structuredEntryForeignKey(
        'core_search_structured_keyed_sets_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      check(
        'core_search_structured_keyed_sets_ck',
        sql`length(${table.setKey}) >= 1 and length(${table.basis}) >= 1 and ${table.valueCount} >= 0`,
      ),
      ...structuredChildPolicies('search_structured_keyed_sets', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * The ordered values of one keyed set, one bounded physical row per slot segment: slot
 * `first_slot + i` of the set is item i of the row, so the values in `first_slot` order are the
 * set's logical sequence. Row security is enabled but not forced, like its header.
 */
export const searchStructuredKeyedSetSegments = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_keyed_set_segments',
    {
      entryId: uuid('entry_id').notNull(),
      setKey: text('set_key').notNull(),
      firstSlot: integer('first_slot').notNull(),
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      setValues: text('set_values').array().notNull(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_keyed_set_segments_pk',
        columns: [table.entryId, table.setKey, table.firstSlot],
      }),
      index('core_search_structured_keyed_set_segments_scope_idx').on(table.tenantId, table.scopeId, table.entryId),
      structuredEntryForeignKey(
        'core_search_structured_keyed_set_segments_tenant_entry_fk',
        table.tenantId,
        table.scopeId,
        table.entryId,
      ),
      foreignKey({
        columns: [table.entryId, table.setKey],
        foreignColumns: [searchStructuredKeyedSets.entryId, searchStructuredKeyedSets.setKey],
        name: 'core_search_structured_keyed_set_segments_set_fk',
      }).onDelete('cascade'),
      check(
        'core_search_structured_keyed_set_segments_ck',
        sql`cardinality(${table.setValues}) between 1 and ${STRUCTURED_FACET_SEGMENT_BOUND} and array_position(${table.setValues}, null) is null and ${table.firstSlot} >= 0 and ${table.firstSlot} % ${STRUCTURED_FACET_SEGMENT_BOUND} = 0`,
      ),
      ...structuredChildPolicies('search_structured_keyed_set_segments', table.tenantId, table.scopeId),
    ],
  ),
);

/**
 * Member-bitmap postings: for one posting key (a lexeme or a facet marker, in the namespaces of
 * `lex_full`) and one public entry, the bitmap of the members that carry it. Created empty; it is
 * populated only if the row-work gate fails on the worst-case fixture (F-1). Row security is
 * enabled and forced: the table is read and written by the runtime only.
 */
export const searchStructuredMemberPostings = enableCoreGovernedRls(
  coreSchema.table(
    'search_structured_member_postings',
    {
      tenantId: structuredTenantId(),
      scopeId: structuredScopeId(),
      postingKey: text('posting_key').notNull(),
      entryOrdinal: integer('entry_ordinal').notNull(),
      memberBits: varbit('member_bits').notNull(),
    },
    (table) => [
      primaryKey({
        name: 'core_search_structured_member_postings_pk',
        columns: [table.tenantId, table.scopeId, table.postingKey, table.entryOrdinal],
      }),
      index('core_search_structured_member_postings_entry_idx').on(table.tenantId, table.scopeId, table.entryOrdinal),
      foreignKey({
        columns: [table.tenantId, table.scopeId, table.entryOrdinal],
        foreignColumns: [
          searchStructuredEntries.tenantId,
          searchStructuredEntries.scopeId,
          searchStructuredEntries.entryOrdinal,
        ],
        name: 'core_search_structured_member_postings_entry_fk',
      }).onDelete('cascade'),
      check(
        'core_search_structured_member_postings_bits_ck',
        sql`length(${table.memberBits}) between 1 and ${STRUCTURED_MEMBER_BOUND} and bit_count(${table.memberBits}) > 0`,
      ),
      ...structuredSearchTenantPolicies('search_structured_member_postings', structuredTenantPredicate(table.tenantId)),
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

/** Platform approval queue: write proposals of AI agents for any module (approvals-platform lane). No RLS: the
 * shell filters by tenant and legal entity; bootstrap-runtime-role grants the runtime role on all core tables. */
export const agentProposals = coreSchema.table(
  'agent_proposals',
  {
    proposalId: uuid('proposal_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    batchId: uuid('batch_id').notNull(),
    batchInstruction: text('batch_instruction').notNull(),
    runId: text('run_id'),
    position: integer('position').notNull(),
    agentPrincipalId: uuid('agent_principal_id').notNull(),
    agentLabel: text('agent_label').notNull(),
    appId: text('app_id').notNull(),
    moduleKey: text('module_key').notNull(),
    actionSlug: text('action_slug').notNull().default('apply-command'),
    commandJson: jsonb('command_json').$type<Readonly<Record<string, Schema.Json>>>().notNull(),
    referenceAudiencesJson: jsonb('reference_audiences_json')
      .$type<readonly string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    summary: text('summary').notNull(),
    targetLabel: text('target_label').notNull(),
    reason: text('reason').notNull(),
    risk: text('risk').notNull(),
    diffJson: jsonb('diff_json')
      .$type<readonly unknown[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    revertJson: jsonb('revert_json').$type<unknown>(),
    status: text('status').notNull().default('pending'),
    createdAt: createdAt(),
    decidedByPrincipalId: uuid('decided_by_principal_id'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    applyResultJson: jsonb('apply_result_json').$type<unknown>(),
    failure: text('failure'),
    revertedByPrincipalId: uuid('reverted_by_principal_id'),
    revertedAt: timestamp('reverted_at', { withTimezone: true }),
    batchRevertedAt: timestamp('batch_reverted_at', { withTimezone: true }),
    batchRevertedByPrincipalId: uuid('batch_reverted_by_principal_id'),
    batchRevertNote: text('batch_revert_note'),
  },
  (table) => [
    index('core_agent_proposals_company_created_idx').on(table.tenantId, table.legalEntityId, table.createdAt),
    index('core_agent_proposals_batch_idx').on(table.batchId),
    uniqueIndex('core_agent_proposals_run_uk')
      .on(table.tenantId, table.agentPrincipalId, table.runId, table.position)
      .where(sql`${table.runId} is not null`),
    check(
      'core_agent_proposals_status_ck',
      sql`${table.status} in ('pending', 'applied', 'rejected', 'failed', 'reverted', 'revert_failed')`,
    ),
    check('core_agent_proposals_risk_ck', sql`${table.risk} in ('low', 'medium', 'high')`),
  ],
);

/** MCP OAuth connection grants (lane mcp-connection-grants). Written only by the shell grant store
 * (apps/shell-super-app/api/oauth-connections/grant-store.ts); Core only sees the derived `oauth_grant` binding. */
export const oauthConnectionGrants = coreSchema.table(
  'oauth_connection_grants',
  {
    grantId: uuid('grant_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    userId: text('user_id').notNull(),
    userPrincipalId: uuid('user_principal_id').notNull(),
    actingPrincipalId: uuid('acting_principal_id').notNull(),
    actingKind: text('acting_kind').notNull(),
    clientId: text('client_id').notNull(),
    clientName: text('client_name').notNull(),
    clientHost: text('client_host').notNull(),
    clientKind: text('client_kind').notNull(),
    clientLogoUri: text('client_logo_uri'),
    modulesJson: jsonb('modules_json').$type<unknown>().notNull(),
    writePolicy: text('write_policy').notNull(),
    profileId: uuid('profile_id').notNull(),
    authBindingId: uuid('auth_binding_id'),
    consentId: text('consent_id'),
    sessionId: text('session_id'),
    status: text('status').notNull().default('draft'),
    createdAt: createdAt(),
    consentedAt: timestamp('consented_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedByPrincipalId: uuid('revoked_by_principal_id'),
    revokeReason: text('revoke_reason'),
  },
  (table) => [
    index('core_oauth_grants_company_status_idx').on(table.tenantId, table.legalEntityId, table.status),
    index('core_oauth_grants_user_status_idx').on(table.userId, table.status),
    index('core_oauth_grants_acting_status_idx').on(table.actingPrincipalId, table.status),
    index('core_oauth_grants_client_idx').on(table.clientId),
    index('core_oauth_grants_session_idx').on(table.sessionId),
    check(
      'core_oauth_grants_status_ck',
      sql`${table.status} in ('draft', 'active', 'denied', 'revoked', 'superseded')`,
    ),
    check('core_oauth_grants_acting_kind_ck', sql`${table.actingKind} in ('human', 'agent')`),
    check('core_oauth_grants_client_kind_ck', sql`${table.clientKind} in ('cimd', 'loopback')`),
    check('core_oauth_grants_write_policy_ck', sql`${table.writePolicy} in ('read_only', 'approval', 'direct')`),
    check(
      'core_oauth_grants_revoke_reason_ck',
      sql`${table.revokeReason} is null or ${table.revokeReason} in ('user', 'admin', 'superseded', 'operator_removed', 'agent_disabled', 'user_disabled', 'password_changed')`,
    ),
  ],
);

/**
 * Shell navigation destinations a company does not offer, keyed by the contribution's page entrypoint. Tenant data
 * filled by installation or seed tooling; the Shell composition drops listed destinations for that legal entity.
 */
export const legalEntityNavigationExclusions = coreSchema.table(
  'legal_entity_navigation_exclusions',
  {
    tenantId: uuid('tenant_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    entrypointKey: text('entrypoint_key').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      name: 'core_legal_entity_navigation_exclusions_pk',
      columns: [table.tenantId, table.legalEntityId, table.entrypointKey],
    }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId],
      foreignColumns: [legalEntities.tenantId, legalEntities.legalEntityId],
      name: 'core_legal_entity_navigation_exclusions_legal_entity_fk',
    }).onDelete('cascade'),
    check(
      'core_legal_entity_navigation_exclusions_entrypoint_ck',
      sql`${table.entrypointKey} ~ '^[a-z][a-z0-9]*([.-][a-z0-9]+)*$' and length(${table.entrypointKey}) <= 200`,
    ),
  ],
);

/** The access intent tables, materialized against this module's Core identity tables. */
const accessTables = defineAccessTables({
  legalEntities,
  principals,
  requestRoles: [...ACCESS_GATEWAY_REQUEST_ROLES],
  tenants,
});

export const {
  accessAgentConnections,
  accessAssignments,
  accessCatalogEntries,
  accessCatalogFieldPaths,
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
  accessWorkloadCompanyBindings,
  accessWriteProvenance,
} = accessTables.tables;

export const accessDatabaseSchema = accessTables.tables;
export const accessProjectionTokens = accessTables.projectionTokens;
export const ACCESS_TABLE_INVENTORY = accessTables.inventory;
export const ACCESS_TABLES = accessTables.all;

/** One reference per proposing invocation, not a count on an asset. Even a sealed image may have many holds.
 * Commands own the immutable metadata. Only opaque binding fingerprints and fencing identities live here. */
export const mediaProposalImages = coreSchema.table(
  'media_proposal_images',
  {
    tenantId: tenantId(),
    mediaAssetId: mediaAssetId(),
    proposalInvocationId: uuid('proposal_invocation_id').notNull(),
    bindingHash: text('binding_hash').notNull(),
    /** Set only on verified freeze. A missing seal keeps a pre-upgrade or incomplete hold indefinitely. */
    protectionHash: text('protection_hash'),
    /** Only an unparked, confirmed-settled writer can supply a read-only retry. */
    settledWriterHash: text('settled_writer_hash'),
    writerId: uuid('writer_id').notNull(),
    proposalId: uuid('proposal_id'),
    executionInvocationId: uuid('execution_invocation_id'),
    readerId: uuid('reader_id'),
    releasedAt: timestamp('released_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.proposalInvocationId], name: 'core_media_proposal_images_pk' }),
    uniqueIndex('core_media_proposal_images_proposal_uk').on(t.tenantId, t.proposalId),
    index('core_media_proposal_images_active_idx')
      .on(t.tenantId, t.mediaAssetId)
      .where(sql`${t.releasedAt} is null`),
    foreignKey({
      columns: [t.tenantId, t.mediaAssetId],
      foreignColumns: [mediaAssets.tenantId, mediaAssets.mediaAssetId],
      name: 'core_media_proposal_images_asset_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.tenantId, t.proposalInvocationId],
      foreignColumns: [actionInvocations.tenantId, actionInvocations.actionInvocationId],
      name: 'core_media_proposal_images_invocation_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.tenantId, t.proposalId],
      foreignColumns: [accessFrozenCommands.tenantId, accessFrozenCommands.proposalId],
      name: 'core_media_proposal_images_frozen_fk',
    }).onDelete('restrict'),
    check(
      'core_media_proposal_images_protection_ck',
      sql`${t.protectionHash} is null or (${t.proposalId} is not null and ${t.protectionHash} ~ '^[0-9a-f]{64}$')`,
    ),
    check('core_media_proposal_images_identity_ck', sql`${t.bindingHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'core_media_proposal_images_lifecycle_ck',
      sql`(${t.executionInvocationId} is null) = (${t.readerId} is null) and
      (${t.readerId} is null or (${t.proposalId} is not null and ${t.releasedAt} is null)) and
      ((${t.releasedAt} is not null and ${t.proposalId} is null) = (${t.settledWriterHash} is not null)) and
      (${t.settledWriterHash} is null or ${t.settledWriterHash} ~ '^[0-9a-f]{64}$')`,
    ),
  ],
);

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
  'application_composition_drain_abandonments',
  'application_composition_durable_work',
  'tenants',
  'legal_entities',
  'principals',
  'principal_auth_bindings',
  'principal_company_memberships',
  'person_invitations',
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
  'media_asset_renditions',
  'media_proposal_images',
  'media_asset_disposals',
  'media_links',
  'media_public_grants',
  'evidence_references',
  'search_index_entries',
  'search_projection_generations',
  'search_projection_rebuilds',
  'search_label_source_revisions',
  'search_label_refresh_jobs',
  'search_derived_repair_jobs',
  'search_projection_invalidations',
  'search_representation_sources',
  'search_representations',
  'search_structured_scopes',
  'search_structured_entries',
  'search_structured_members',
  'search_structured_keys',
  'search_structured_codes',
  'search_structured_typo_terms',
  'search_structured_units',
  'search_structured_staff_versions',
  'search_structured_staff_aliases',
  'search_structured_text_segments',
  'search_structured_occurrences',
  'search_structured_value_summaries',
  'search_structured_value_segments',
  'search_structured_keyed_sets',
  'search_structured_keyed_set_segments',
  'search_structured_member_postings',
  'worker_checkpoints',
  'agent_proposals',
  'legal_entity_navigation_exclusions',
  'oauth_connection_grants',
  'source_execution_gates',
  'source_execution_gate_actions',
  'source_execution_fences',
  'access_intent_generations',
  'access_projection_tokens',
  ...ACCESS_TABLE_INVENTORY,
] as const;

export const coreDatabaseSchema = {
  ...accessDatabaseSchema,
  accessIntentGenerations,
  accessProjectionTokens,
  applicationCompositionAuthority,
  applicationCompositionDrainAbandonments,
  applicationCompositionDurableWork,
  actionInvocations,
  agentProposals,
  auditEvents,
  dataAccessEvents,
  domainEvents,
  evidenceReferences,
  legalEntities,
  legalEntityNavigationExclusions,
  mediaAssetRenditions,
  mediaAssets,
  mediaAssetDisposals,
  mediaProposalImages,
  mediaLinks,
  oauthConnectionGrants,
  mediaPublicGrants,
  outboxAttempts,
  outboxDeliveries,
  outboxDeliveryResolutions,
  outboxMessages,
  personInvitations,
  principalAuthBindings,
  principalCompanyMemberships,
  principals,
  searchIndexEntries,
  searchDerivedRepairJobs,
  searchLabelRefreshJobs,
  searchLabelSourceRevisions,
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
  searchStructuredUnits,
  searchStructuredStaffVersions,
  searchStructuredStaffAliases,
  searchStructuredTextSegments,
  searchStructuredOccurrences,
  searchStructuredValueSummaries,
  searchStructuredValueSegments,
  searchStructuredKeyedSets,
  searchStructuredKeyedSetSegments,
  searchStructuredMemberPostings,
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

/**
 * The access tables whose writes do not advance the access intent generation, each with the reason.
 * Every other access table carries the generation triggers, so an access table added to the inventory
 * advances the generation, or a test fails, until it is listed here with its reason.
 */
export const ACCESS_INTENT_GENERATION_EXEMPT_TABLES = {
  access_catalog_entries: 'global entries publish atomically with the snapshot observed by the staff access fence',
  access_catalog_field_paths: 'global append-only registrations observed directly by the staff access fence',
  access_catalog_snapshots: 'global append-only publications observed directly by the staff access fence',
  access_decision_logs: 'the evidence of decisions taken, not the intent they are taken from',
  access_operation_journals: 'the write journal; the scope fences it drives are read live',
  access_scope_fences: 'the writers lock; read live (revision and state) by every memo check',
  access_write_provenance: 'append-only attribution of a change; the changed access row already advances intent',
} as const satisfies Partial<Readonly<Record<(typeof ACCESS_TABLE_INVENTORY)[number], string>>>;

/** The access intent tables: each advances its tenant's access intent generation in the writer's transaction. */
export const ACCESS_INTENT_GENERATION_TABLES: readonly string[] = ACCESS_TABLE_INVENTORY.filter(
  (table) => !Object.hasOwn(ACCESS_INTENT_GENERATION_EXEMPT_TABLES, table),
);

export const CORE_TABLES = [
  applicationCompositionAuthority,
  applicationCompositionDrainAbandonments,
  applicationCompositionDurableWork,
  tenants,
  legalEntities,
  principals,
  principalAuthBindings,
  principalCompanyMemberships,
  personInvitations,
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
  mediaProposalImages,
  mediaLinks,
  mediaPublicGrants,
  evidenceReferences,
  searchIndexEntries,
  searchDerivedRepairJobs,
  searchLabelRefreshJobs,
  searchLabelSourceRevisions,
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
  searchStructuredUnits,
  searchStructuredStaffVersions,
  searchStructuredStaffAliases,
  searchStructuredTextSegments,
  searchStructuredOccurrences,
  searchStructuredValueSummaries,
  searchStructuredValueSegments,
  searchStructuredKeyedSets,
  searchStructuredKeyedSetSegments,
  searchStructuredMemberPostings,
  workerCheckpoints,
  sourceExecutionGates,
  sourceExecutionGateActions,
  sourceExecutionFences,
  accessIntentGenerations,
  accessProjectionTokens,
  ...ACCESS_TABLES,
  agentProposals,
  legalEntityNavigationExclusions,
] as const;

export type TenantRow = typeof tenants.$inferSelect;
export type TenantInsert = typeof tenants.$inferInsert;

/**
 * Relational Queries v2 entry point for the Core owner. Core currently declares no navigational
 * relations; the empty graph still exposes typed `db.query.<table>` access for every Core table.
 */
export const coreRelations = defineRelations(coreDatabaseSchema);
