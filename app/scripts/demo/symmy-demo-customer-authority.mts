#!/usr/bin/env node
/**
 * Noninteractive AKROS-only source enrollment. Run after internal workload registration.
 *
 * node scripts/demo/symmy-demo-customer-authority.mts --mode apply
 * node scripts/demo/symmy-demo-customer-authority.mts --mode verify
 *
 * No person, API key, Privacy decision, receipt, contract or legal basis is invented here.
 * The existing customer-group route identifies the integration; Core identifies the real source writers.
 * Initialize missing owner routes. On an active bootstrap-owned route the canonical reader may be appended;
 * conflicting or operator-managed policy is never replaced. A bootstrap-owned Symmy route whose configuration lacks
 * operations this release enrolls gets them appended once (a replace, so its execution epoch rotates once); an
 * unchanged route is only verified and its epoch is not rotated.
 *
 * Required: ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage, DATABASE_URL, DATABASE_ADMIN_URL. No published-composition URL
 * is needed. The retention policies its routes pin are route data it records with them, never configuration.
 * Customer synchronization uses the persisted, operator-authorized source policy. Publish the environment builder's
 * ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED and ONTOS_PARTY_CLIENT_SOURCE_BINDINGS before starting owners.
 * Source-sync evidence authorizes this integration; it never fabricates consent or a business-only exemption.
 * A parent host must hand these environment additions to the owner processes; setting this child's environment
 * cannot reconfigure an already running owner. This script does not claim an end-to-end owner smoke passed.
 */
import { buyerVatImportAuthority } from '../../verticals/tax/src/services/buyer-vat-status-source-authority.ts';
import { CoreDatabasePool, DATABASE_POOLS } from '../../packages/core-runtime/src/db/pool-configuration.ts';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { parseDatabaseConnectionPair } from '@app/core-runtime';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { ConfigProvider } from 'effect';
import { Config, Console, DateTime, Effect, FileSystem, Layer, Match, Option, Redacted, Result, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { Reactivity } from 'effect/reactivity';
import { v5 } from 'uuid';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { LegalEntityIdSchema, PrincipalIdSchema, TenantIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
import {
  AccessWorkloadBindingStoreLive,
  writeWorkloadBindings,
} from '../../packages/core-runtime/src/access/workloads/binding-store.ts';
import {
  AccessWorkloadCompanyBindingStoreLive,
  writeWorkloadCompanyBindings,
} from '../../packages/core-runtime/src/access/workloads/company-bindings.ts';
import { AccessWorkloadCompanyBindingIdSchema } from '../../packages/core-runtime/src/access/workloads/company-store.ts';
import {
  AccessWorkloadBindingIdSchema,
  AccessWorkloadBindingStore,
} from '../../packages/core-runtime/src/access/workloads/store.ts';
import { selectWorkloadExecutors } from '../../packages/core-runtime/src/access/workloads/workload-executors.ts';
import { WorkloadKeySchema } from '../../packages/core-runtime/src/authorization/access-declaration.ts';
import { CoreDatabaseLive, CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import {
  checkSymmyDemoCustomerImportReadiness,
  readSymmyDemoAuthorityDates,
} from './symmy-demo-customer-readiness.mts';
import { DatabaseConfig } from '../../packages/core-runtime/src/db/config.ts';
import { DatabaseIdentityEnrollmentContext } from '../../packages/core-runtime/src/db/database-identities.ts';
import {
  registerAdditiveCompanyInternalWorkloads,
  ReleaseInternalWorkloadError,
} from '../../packages/core-runtime/src/install/release-internal-workloads.ts';
import {
  accessWorkloadBindings,
  accessWorkloadCompanyBindings,
  coreRelations,
} from '../../packages/core-runtime/src/db/schema.ts';
import { stageScopeOf } from '../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import { internalWorkloadPrincipalId } from '../../packages/core-runtime/src/auth/module-credentials.ts';
import { SourceProcessingContextSchema } from '../../verticals/privacy/shared/domain/source-processing-context.ts';
import { executeSourceProcessingEligibilityWithAuthorization } from '@app/privacy-contracts/source-processing-eligibility/client';
import { SourceSyncProcessingPolicySchema } from '@app/privacy-contracts/domain/source-sync-processing-policy';
import { stageWorkloadBindingIds, stageWorkloadCompanyIds } from './register-stage-workloads.mts';
import { DemoSeedError } from './seed-client.mts';
import {
  ensureSymmyDemoPrivacyAuthority,
  symmyDemoCustomerPrivacyAuthority,
  symmyDemoMembershipPrivacyAuthority,
  SymmyDemoPrivacyAuthorityError,
} from './symmy-demo-privacy-authority.mts';
import type { SeedClient, SeedWriteCheckpoint } from './seed-client.mts';
import {
  AssignLegalBasisPayloadSchema,
  AssignLegalBasisResultSchema,
  AssignPrivacyResponsibilityPayloadSchema,
  AssignPrivacyResponsibilityResultSchema,
  CreatePrivacySubjectPayloadSchema,
  CreatePrivacySubjectResultSchema,
  RecordApplicabilityPolicyPayloadSchema,
  RecordApplicabilityPolicyResultSchema,
  RecordPrivacyApplicabilityPayloadSchema,
  RecordPrivacyApplicabilityResultSchema,
} from '../../verticals/privacy/shared/actions/privacy-operations.ts';
import {
  CreateProcessingPurposePayloadSchema,
  CreateProcessingPurposeResultSchema,
} from '../../verticals/privacy/shared/actions/create-processing-purpose.ts';

export const SYMMY_DEMO_CUSTOMER_TENANT = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
export const SYMMY_DEMO_CUSTOMER_COMPANY = 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
export const SYMMY_DEMO_CUSTOMERS_ROUTE = '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1';
export const SYMMY_DEMO_CUSTOMERS_READ_ROUTE = '03f02f99-ec4a-56a1-8baa-9802207741b3';
export const SYMMY_DEMO_GROUPS_ROUTE = 'f637a6ec-865b-43bc-9c28-57783757f367';
/** The genuine logical group source named by that enrolled transport route, not its physical route id. */
export const SYMMY_DEMO_GROUPS_SOURCE_ROUTE = '5a6fb39a-c26e-4186-9dc2-5e410210d36c';
export const SYMMY_DEMO_MEMBERSHIP_POLICY_ID = 'akros-symmy-memberships';
const issuer = 'symmy-akros';
const namespace = 'akros-erp';

/** Report only the decision. Never emit the configuration, change source or infer a handover from enrollment. */
export const symmyDemoBuyerVatAuthority = (now: DateTime.Utc, provider: ConfigProvider.ConfigProvider) =>
  buyerVatImportAuthority(
    SYMMY_DEMO_CUSTOMER_TENANT,
    { issuerId: issuer, routeId: SYMMY_DEMO_CUSTOMERS_ROUTE, sourceNamespace: namespace },
    now,
  )
    .parse(provider)
    .pipe(Effect.match({ onFailure: () => 'unavailable' as const, onSuccess: ({ state }) => state }));

/**
 * The source of the AKROS group memberships: the namespace reserved for ERP memberships (`erp-membership-v1:`), whose
 * orders the Symmy ledger issues, for the customers of `akros-erp`. Symmy's public membership body names a customer by
 * its ERP customer id; only a route of this namespace admits it (`SYMMY_ERP_MEMBERSHIP_CONTRACT`).
 */
export const SYMMY_DEMO_MEMBERSHIP_NAMESPACE = `erp-membership-v1:${namespace}`;
const erpMembershipDecisionScope = 'commerce.customer-context.erp-membership-decision.v1';
/** Enrollment records of the membership routes the database materializes for a new AKROS group. */
const membershipRouteAttribution = 'symmy-demo-source-binding';
const revision = 'v1';
const recordType = 'CUSTOMER';
const symmyWorker = 'integration.symmy.execute-symmy-job';
const buyerVatWorkload = 'commerce.tax.symmy-buyer-vat-status';
const sourceReader = 'commerce.customer-context.source-read';
const sourceWriter = 'commerce.customer-context.source-write';
const partyWriter = 'party.registry.source-write';
const partyReaderWorkload = 'party.registry.source-read';
const privacySourceCheck = 'privacy.core.source-processing-check';
const privacyIntake = 'privacy.core.source-processing-intake';
const partyApp = 'party-registry';
const partyModule = 'party.registry';
const privacyModule = 'privacy.core';
const commerceModule = 'commerce.customer-context';
const stageOnlyReason = 'Customer authority bootstrap is restricted to stage';
const routeAttribution = 'ontos:stage:symmy-demo-customer-authority:v1';
const routeReason = 'Standing-approved AKROS stage customer route brought to the operations its plans need';
const membershipRouteReason =
  'Owner decision 2026-12-17: the AKROS customer group route admits the ERP memberships Symmy sends by customer id';
const enrollmentDatabaseConfig = 'enrollment-database-config';
const customerReceiverWorkloads = [
  partyReaderWorkload,
  'commerce.customer-context.source-read',
  privacySourceCheck,
  'privacy.core.organization-business-check',
  'privacy.core.organization-profile-ico-check',
  'commerce.customer-context.organization-ico-facts.read',
  'integration.symmy.source-organization-facts.read',
  'pricing.price-group-catalog.source-read',
] as const;
// Every receiver workload, including the platform-internal Privacy check, belongs to a native system principal;
// the external integration uses its own non-internal workloads and retires any bootstrap-owned receiver aliases.
const obsoleteExternalExecutorWorkloads = [...customerReceiverWorkloads, partyWriter, sourceWriter] as const;
export const symmyDemoReceiverWorkloadsForPhase = (phase: 'pre-owner' | 'post-registration'): readonly string[] =>
  phase === 'pre-owner' ? [partyReaderWorkload] : customerReceiverWorkloads;
const integrationWorkloads = ['integration.symmy-admit', 'integration.symmy-poll', privacyIntake] as const;
export const symmyDemoCustomerWorkloadRequirements = {
  existingSystemWriters: [partyWriter, sourceWriter],
  integration: integrationWorkloads,
} as const;
export const symmyDemoCustomerInternalWorkloadDeclarations = [
  {
    appId: partyApp,
    label: 'Party register enrichment',
    moduleKey: partyModule,
    workloadKey: 'party.registry.register-enrichment',
  },
  {
    appId: partyApp,
    label: 'Party source write',
    moduleKey: partyModule,
    workloadKey: 'party.registry.source-write',
  },
  {
    appId: partyApp,
    label: 'Party source read',
    moduleKey: partyModule,
    workloadKey: partyReaderWorkload,
  },
  {
    appId: 'privacy',
    label: 'Privacy source processing',
    moduleKey: privacyModule,
    workloadKey: privacySourceCheck,
  },
  {
    appId: 'privacy',
    label: 'Privacy organization business',
    moduleKey: privacyModule,
    workloadKey: 'privacy.core.organization-business-check',
  },
  {
    appId: 'privacy',
    label: 'Privacy organization ICO',
    moduleKey: privacyModule,
    workloadKey: 'privacy.core.organization-profile-ico-check',
  },
  {
    appId: 'commerce-customer-context',
    label: 'Commerce organization ICO facts',
    moduleKey: commerceModule,
    workloadKey: 'commerce.customer-context.organization-ico-facts.read',
  },
  {
    appId: 'symmy-integration',
    label: 'Symmy organization facts',
    moduleKey: 'integration.symmy',
    workloadKey: 'integration.symmy.source-organization-facts.read',
  },
] as const;

export class SymmyDemoCustomerAuthorityError extends Schema.TaggedError<SymmyDemoCustomerAuthorityError>()(
  'SymmyDemoCustomerAuthorityError',
  { reason: Schema.String },
) {}
const fail = (message: string) => new SymmyDemoCustomerAuthorityError({ reason: message });
export const symmyDemoDiscoveryFailure =
  (phase: 'integration-route' | 'party-writer' | 'commerce-writer' | 'party-reader' | 'membership-decision-key') =>
  () =>
    fail(phase);
const tenantId = TenantIdSchema.make(SYMMY_DEMO_CUSTOMER_TENANT);
const legalEntityId = LegalEntityIdSchema.make(SYMMY_DEMO_CUSTOMER_COMPANY);
const Uuid = Schema.String.check(Schema.isUUID());
const DemoRouteIdSchema = Uuid.pipe(Schema.brand('SymmyDemoRouteId'));
const DemoGroupIdSchema = Uuid.pipe(Schema.brand('SymmyDemoGroupId'));
const DemoRecordIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('SymmyDemoRecordId'),
);
const IdentitySchema = Schema.Struct({
  commerceWriterId: PrincipalIdSchema,
  integrationPrincipalId: PrincipalIdSchema,
  partyReaderId: PrincipalIdSchema,
  partyWriterId: PrincipalIdSchema,
  privacyReceiverId: PrincipalIdSchema,
});
type Identities = typeof IdentitySchema.Encoded;
type EnvironmentIdentities = Pick<
  Identities,
  'integrationPrincipalId' | 'partyWriterId' | 'commerceWriterId' | 'partyReaderId'
>;
const SymmyDemoSourceWriterCandidateSchema = Schema.Struct({
  bindingId: Schema.optional(AccessWorkloadBindingIdSchema),
  kind: Schema.Literals(['service', 'system']),
  legalEntityId: Schema.OptionFromNullOr(LegalEntityIdSchema),
  platformRole: Schema.OptionFromNullOr(Schema.String),
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
  workloadKey: WorkloadKeySchema,
});

const SymmyDemoSourceWriterCandidatesSchema = Schema.Array(SymmyDemoSourceWriterCandidateSchema);
type SourceWriterCandidate = typeof SymmyDemoSourceWriterCandidateSchema.Type;
type RawSourceWriterCandidate = Omit<typeof SymmyDemoSourceWriterCandidateSchema.Encoded, 'kind'> & {
  readonly kind: string;
};

const filterReceiverCandidates = (
  candidates: readonly SourceWriterCandidate[],
  excludedBindingIds: readonly string[],
) => {
  if (candidates.filter(({ kind }) => kind === 'system').length <= 1) {
    return candidates;
  }
  const excluded = new Set(excludedBindingIds);
  return candidates.filter(({ bindingId }) => bindingId === undefined || !excluded.has(bindingId));
};

export const symmyDemoReceiverCandidates = (
  input: readonly RawSourceWriterCandidate[],
  excludedBindingIds: readonly string[],
) =>
  Schema.decodeUnknownEffect(SymmyDemoSourceWriterCandidatesSchema)(input).pipe(
    Effect.map((candidates) =>
      filterReceiverCandidates(candidates, excludedBindingIds).map((candidate) => ({
        ...candidate,
        legalEntityId: Option.getOrNull(candidate.legalEntityId),
        platformRole: Option.getOrNull(candidate.platformRole),
      })),
    ),
  );

/**
 * Preserve the native tenant-wide system writer even before its company registration exists. Otherwise select
 * only Core's actual platform-marked, canonically identified service registration of this workload and company.
 * Never use a tenant-wide first match: other companies have separate platform source-writer principals.
 */
const selectDecodedSourceWriter = (workloadKey: string, candidates: readonly SourceWriterCandidate[]) =>
  Effect.gen(function* selectWriter() {
    const scoped = candidates.filter(
      (candidate) => candidate.tenantId === tenantId && candidate.workloadKey === workloadKey,
    );
    const systems = scoped.filter(({ kind }) => kind === 'system');
    const eligible =
      systems.length > 0
        ? systems
        : scoped.filter(
            (candidate) =>
              candidate.kind === 'service' &&
              Option.contains(candidate.legalEntityId, legalEntityId) &&
              Option.contains(candidate.platformRole, 'internal_workload') &&
              candidate.principalId === internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey }),
          );
    const principals = [...new Set(eligible.map(({ principalId }) => principalId))];
    const [principalId] = principals;
    if (principals.length !== 1 || principalId === undefined) {
      return yield* fail(
        `AKROS workload ${workloadKey} needs one native system writer or authentic company-bound service writer; no identity was inferred`,
      );
    }
    return principalId;
  });

export const selectSymmyDemoSourceWriter = (workloadKey: string, input: readonly RawSourceWriterCandidate[]) =>
  Schema.decodeUnknownEffect(SymmyDemoSourceWriterCandidatesSchema)(input).pipe(
    Effect.flatMap((candidates) => selectDecodedSourceWriter(workloadKey, candidates)),
  );

const readSymmyDemoSourceWriterCandidates = (workloadKey: string) =>
  Effect.gen(function* readCandidates() {
    const sql = yield* PgClient.PgClient;
    const candidates = yield* sql`select distinct b.binding_id as "bindingId", p.principal_id as "principalId", p.kind,
      p.platform_role as "platformRole", b.tenant_id as "tenantId",
      c.legal_entity_id as "legalEntityId", b.workload_key as "workloadKey"
      from core.access_workload_bindings b
      left join core.access_workload_company_bindings c
        on c.tenant_id=b.tenant_id and c.workload_binding_id=b.binding_id
        and c.legal_entity_id=${legalEntityId} and c.status='active'
      join core.principals p on p.tenant_id=b.tenant_id and p.principal_id=b.principal_id
      join core.tenants t on t.tenant_id=b.tenant_id
      join core.legal_entities l on l.tenant_id=b.tenant_id and l.legal_entity_id=${legalEntityId}
      where b.tenant_id=${tenantId} and b.workload_key=${workloadKey}
        and b.status='active' and p.status='active'
        and p.kind in ('system','service') and t.status='active' and l.status='active'`;
    return yield* Schema.decodeUnknownEffect(SymmyDemoSourceWriterCandidatesSchema)(candidates);
  });

/** Discover IDs only. A company receiver binding is not authority to assume the worker’s identity. */
export const resolveSymmyDemoSourceWriter = (workloadKey: string, excludedBindingIds: readonly string[] = []) =>
  Effect.gen(function* resolveWriter() {
    const candidates = yield* readSymmyDemoSourceWriterCandidates(workloadKey);
    const principalId = yield* selectDecodedSourceWriter(
      workloadKey,
      filterReceiverCandidates(candidates, excludedBindingIds),
    );
    return { principalId };
  });

export const symmyDemoObsoleteReceiverBindingIds = (partyId: string, commerceId: string, key: string) =>
  [partyId, commerceId].map((principalId) => stageWorkloadBindingIds(tenantId, principalId, key).bindingId);

const resolveSymmyDemoCustomerReceivers = (
  partyId: string,
  commerceId: string,
  phase: 'pre-owner' | 'post-registration',
) =>
  Effect.gen(function* resolveReceivers() {
    const resolved = [];
    for (const key of symmyDemoReceiverWorkloadsForPhase(phase)) {
      const principal = yield* resolveSymmyDemoSourceWriter(
        key,
        symmyDemoObsoleteReceiverBindingIds(partyId, commerceId, key),
      );
      resolved.push({ key, principalId: principal.principalId });
    }
    const partyReader = resolved.find(({ key }) => key === partyReaderWorkload);
    const commerceReader = resolved.find(({ key }) => key === sourceReader);
    const privacyReceiver = resolved.find(({ key }) => key === privacySourceCheck);
    if (partyReader === undefined || commerceReader === undefined || privacyReceiver === undefined) {
      return yield* fail('Native customer receiver enrollment is absent');
    }
    return {
      commerceReaderId: commerceReader.principalId,
      partyReaderId: partyReader.principalId,
      privacyReceiverId: privacyReceiver.principalId,
      receivers: resolved,
    };
  });

/** An existing native reader is never replaced. An operator-managed route must be changed by its own Action. */
export const symmyDemoNativeReaderNeedsEnrollment = (
  route: { readonly managed: boolean; readonly readers: readonly string[] },
  integration: string,
  nativeReader: string,
) =>
  Effect.gen(function* needsEnrollment() {
    if (integration === nativeReader) {
      return yield* fail('The external integration cannot be the native source reader');
    }
    if (route.readers.includes(nativeReader)) {
      return false;
    }
    if (!route.readers.includes(integration)) {
      return yield* fail('The exact legacy integration reader is not enrolled on this owner route');
    }
    if (route.managed) {
      return yield* fail('Name the canonical Commerce reader through the managed source route Action');
    }
    return true;
  });

const GroupSchema = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,80}$/u)),
  groupId: DemoGroupIdSchema,
  recordId: DemoRecordIdSchema,
});
type Group = typeof GroupSchema.Encoded;

/**
 * Why the source synchronization policy exists and why it has no end. v2 was issued for the customer demonstration
 * and lapsed on 2026-12-23T00:00Z; v3 replaces it (a new policy id, as v1 to v2 did, so v2 is never rewritten).
 */
export const symmySourceSyncDecision =
  'Owner decision 2026-12-17: the Symmy customer synchronisation from the AKROS ERP is authorized on every environment with no end date; it ends only when an operator deactivates this policy';

export const buildSymmySourceSyncProcessingPolicy = (identities: Identities) =>
  Schema.decodeUnknownEffect(SourceSyncProcessingPolicySchema)({
    active: true,
    callers: [
      { authMethod: 'api_key', principalId: identities.integrationPrincipalId },
      { authMethod: 'system', principalId: identities.partyWriterId },
      { authMethod: 'system', principalId: identities.commerceWriterId },
      { authMethod: 'system', principalId: identities.privacyReceiverId },
    ],
    customerRouteId: SYMMY_DEMO_CUSTOMERS_ROUTE,
    dataUse: 'SOURCE_CUSTOMER_SYNC',
    effectiveFrom: '2026-11-23T00:00:00.000Z',
    groupRouteId: SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
    issuer,
    legalEntityId,
    namespace,
    policyId: 'akros-symmy-source-sync-v3',
    purpose: 'CUSTOMER_IMPORT',
    reason: symmySourceSyncDecision,
    revision: 'v3',
    tenantId,
    validUntil: null,
  });

const CustomerWriteKeySchema = Schema.fromJsonString(
  Schema.Tuple([TenantIdSchema, LegalEntityIdSchema, Schema.String, Schema.String, Schema.String]),
);
/**
 * Use as connectSeedClient's checkpoint callback. Native Action replay recovers generated owner IDs after a lost
 * reply; a new approved command has a different key. No receipt file, random ID or automatic HTTP retry is used.
 */
export const symmyDemoCustomerWriteKey: SeedWriteCheckpoint = (audience, path, encodedPayload) =>
  Schema.encodeEffect(CustomerWriteKeySchema)([tenantId, legalEntityId, audience, path, encodedPayload]).pipe(
    Effect.mapError(() => new DemoSeedError({ reason: 'Unable to encode the customer authority write key.' })),
    Effect.map((encoded) => `akros-customer-authority:${createHash('sha256').update(encoded).digest('hex')}`),
  );

const PrivacyStepSchema = Schema.Union([
  Schema.TaggedStruct('CREATE_PURPOSE', { payload: CreateProcessingPurposePayloadSchema }),
  Schema.TaggedStruct('CREATE_SUBJECT', { payload: CreatePrivacySubjectPayloadSchema }),
  Schema.TaggedStruct('ASSIGN_RESPONSIBILITY', { payload: AssignPrivacyResponsibilityPayloadSchema }),
  Schema.TaggedStruct('RECORD_POLICY', { payload: RecordApplicabilityPolicyPayloadSchema }),
  Schema.TaggedStruct('RECORD_APPLICABILITY', { payload: RecordPrivacyApplicabilityPayloadSchema }),
  Schema.TaggedStruct('ASSIGN_BASIS', { payload: AssignLegalBasisPayloadSchema }),
]);
export { PrivacyStepSchema as SymmyDemoCustomerPrivacyStepSchema };

/**
 * The actual Privacy provisioning path for an already authorized company-scoped owner client. Supply an approved
 * native command; use the returned owner IDs in the next command. Never turn a source locator into a Data Subject:
 * CREATE_SUBJECT delegates that admission to Privacy/Party. In particular no CONTRACT or consent is inferred here.
 * The client's target must be the pinned AKROS target, authenticated by connectSeedClient; a command is not a plan.
 */
export const applySymmyDemoCustomerPrivacy = (
  client: Pick<SeedClient, 'call'>,
  target: { readonly legalEntityId: string; readonly tenantId: string },
  input: typeof PrivacyStepSchema.Encoded,
) =>
  Effect.gen(function* privacyStep() {
    if (target.tenantId !== tenantId || target.legalEntityId !== legalEntityId) {
      return yield* fail('Privacy provisioning is restricted to the declared AKROS tenant and company');
    }
    const step = yield* Schema.decodeUnknownEffect(PrivacyStepSchema, { onExcessProperty: 'error' })(input);
    return yield* Match.value(step).pipe(
      Match.tags({
        ASSIGN_BASIS: (command) =>
          client.call(
            'privacy',
            '/privacy/actions/assign-legal-basis',
            AssignLegalBasisPayloadSchema,
            command.payload,
            AssignLegalBasisResultSchema,
            true,
          ),
        ASSIGN_RESPONSIBILITY: (command) =>
          client.call(
            'privacy',
            '/privacy/actions/assign-privacy-responsibility',
            AssignPrivacyResponsibilityPayloadSchema,
            command.payload,
            AssignPrivacyResponsibilityResultSchema,
            true,
          ),
        CREATE_PURPOSE: (command) =>
          client.call(
            'privacy',
            '/privacy/actions/create-processing-purpose',
            CreateProcessingPurposePayloadSchema,
            command.payload,
            CreateProcessingPurposeResultSchema,
            true,
          ),
        CREATE_SUBJECT: (command) =>
          client.call(
            'privacy',
            '/privacy/actions/create-privacy-subject',
            CreatePrivacySubjectPayloadSchema,
            command.payload,
            CreatePrivacySubjectResultSchema,
            true,
            [partyApp],
          ),
        RECORD_APPLICABILITY: (command) =>
          client.call(
            'privacy',
            '/privacy/actions/record-privacy-applicability',
            RecordPrivacyApplicabilityPayloadSchema,
            command.payload,
            RecordPrivacyApplicabilityResultSchema,
            true,
          ),
        RECORD_POLICY: (command) =>
          client.call(
            'privacy',
            '/privacy/actions/record-applicability-policy',
            RecordApplicabilityPolicyPayloadSchema,
            command.payload,
            RecordApplicabilityPolicyResultSchema,
            true,
          ),
      }),
      Match.exhaustive,
    );
  });

/** Run with the real caller's Privacy gateway credential after publishing the approved owner context. */
export const verifySymmyDemoCustomerSourceProcessing = (
  context: typeof SourceProcessingContextSchema.Type,
  authorization: {
    readonly credential: Redacted.Redacted;
    readonly options: NonNullable<Parameters<typeof executeSourceProcessingEligibilityWithAuthorization>[3]>;
    readonly requestCorrelation: string;
  },
) =>
  Effect.gen(function* verifySourceProcessing() {
    if (context.tenantId !== tenantId || context.legalEntityId !== legalEntityId) {
      return yield* fail('Source processing verification is restricted to the declared AKROS tenant and company');
    }
    const result = yield* executeSourceProcessingEligibilityWithAuthorization(
      context.request,
      Redacted.value(authorization.credential),
      authorization.requestCorrelation,
      authorization.options,
    );
    if (result.outcome !== 'ALLOWED') {
      return yield* fail(`Privacy refused the exact source use: ${result.reason}`);
    }
    if (
      result.authorityIncarnation !== context.authorityIncarnation ||
      result.authorityRevision !== context.authorityRevision
    ) {
      return yield* fail('Privacy source authority changed after preparation; use its current approved context');
    }
    return result;
  });

/** Physical selected routes are deterministic, but never stand in for a Party, group or principal identity. */
export const symmyDemoMembershipRouteId = (groupId: string) => v5(groupId, SYMMY_DEMO_GROUPS_ROUTE);

const operation = (moduleId: string, entrypointKey: string) => ({ entrypointKey, moduleId, schemaVersion: '1' });
export const symmyDemoCustomerOperations = [
  operation(partyModule, 'party.registry.create-party'),
  operation(partyModule, 'party.registry.add-contact-point'),
  operation(partyModule, 'party.registry.counterparty-customer-onboard'),
  operation(commerceModule, 'commerce.customer-context.ensure-retail-customer-profile'),
  operation(commerceModule, 'commerce.customer-context.create-counterparty-purchasing-profile'),
  operation(commerceModule, 'commerce.customer-context.add-saved-address'),
  operation(commerceModule, 'commerce.customer-context.change-organization-customer-profile-ico'),
  // An organization's plan updates its business name after the Party create (`buildSymmyCustomerPlan`); without it the
  // route plans no organization row and every company customer is refused as `symmy_job_route_denied`.
  operation(partyModule, 'party.registry.update-party'),
  operation('commerce.tax', 'commerce.tax.import-buyer-vat-status'),
  // A company's price class: the list its code names, and the assignment of its profile to that list.
  operation(commerceModule, 'commerce.customer-context.assign-counterparty-price-group'),
  operation('pricing.price-group-catalog', 'pricing.price-group-catalog.api.price-group-source-associations'),
];
const customerReadOperations = [
  operation(commerceModule, 'commerce.customer-context.api.customer-profile-source-page'),
  operation(commerceModule, 'commerce.customer-context.api.customer-profile-source-parties'),
  operation(commerceModule, 'commerce.customer-context.api.organization-customer-profile-ico'),
  operation(partyModule, 'party.registry.api.source-profile-export'),
  operation(partyModule, 'party.registry.api.organization-business-name-export'),
  operation(partyModule, 'party.registry.api.source-party-search'),
  // A person's IČO in the customers read (`readCustomerIco`); the organization one is enrolled above.
  operation(commerceModule, 'commerce.customer-context.api.customer-profile-ico'),
];
const configuration = (
  logicalRouteId: string,
  entityKind: string,
  operations: readonly ReturnType<typeof operation>[],
  sourceNamespace: string = namespace,
) => ({
  items: [
    {
      effects: operations.map((entry, index) => ({ effectKey: `operation-${index}`, operation: entry })),
      itemKey: 'source-template',
      source: {
        entityKind,
        issuerId: issuer,
        sourceNamespace,
        sourceRecordId: 'ENROLLMENT_TEMPLATE',
      },
    },
  ],
  sourceMappingVersion: revision,
  sourceRouteId: logicalRouteId,
  sourceRouteRevision: revision,
});

/** The JSON shape of a route configuration, its owner fields unknown to this release retained. */
const StoredRouteConfigurationSchema = Schema.StructWithRest(
  Schema.Struct({
    items: Schema.Array(
      Schema.StructWithRest(Schema.Struct({ effects: Schema.Array(Schema.Json) }), [
        Schema.Record(Schema.String, Schema.Json),
      ]),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
type StoredRouteConfiguration = typeof StoredRouteConfigurationSchema.Type;
export const decodeSymmyDemoRouteConfiguration = Schema.decodeUnknownOption(StoredRouteConfigurationSchema);

/**
 * Whether a stored route configuration is this bootstrap's own earlier configuration of the same route: identical but
 * for effects the planned configuration appends to its items, each existing effect keeping its key and operation. Such
 * a route is brought to the planned configuration; any other difference is an operator's and is never replaced.
 */
export const symmyDemoRouteConfigurationExtends = (
  stored: StoredRouteConfiguration,
  planned: StoredRouteConfiguration,
): boolean => {
  const { items: storedItems, ...storedRest } = stored;
  const { items: plannedItems, ...plannedRest } = planned;
  return (
    isDeepStrictEqual(storedRest, plannedRest) &&
    storedItems.length === plannedItems.length &&
    storedItems.every((storedItem, index) => {
      const plannedItem = plannedItems[index];
      if (plannedItem === undefined) {
        return false;
      }
      const { effects: storedEffects, ...storedItemRest } = storedItem;
      const { effects: plannedEffects, ...plannedItemRest } = plannedItem;
      return (
        isDeepStrictEqual(storedItemRest, plannedItemRest) &&
        storedEffects.length <= plannedEffects.length &&
        storedEffects.every((effect, position) => isDeepStrictEqual(effect, plannedEffects[position]))
      );
    })
  );
};

const membershipWrite = operation(commerceModule, 'commerce.customer-context.apply-customer-group-membership-source');
const membershipSelector = ({ groupId, recordId }: Pick<Group, 'groupId' | 'recordId'>) => ({
  kind: 'CUSTOMER_GROUP',
  source: {
    entityKind: 'CUSTOMER_GROUP',
    issuerId: issuer,
    route: { integrationRouteId: SYMMY_DEMO_GROUPS_SOURCE_ROUTE, tenantId },
    sourceNamespace: namespace,
    sourceRecordId: recordId,
  },
  target: {
    moduleId: commerceModule,
    resourceId: groupId,
    resourceType: 'commerce.customer-context.customer-group',
    tenantId,
  },
});

/**
 * The ERP membership route of one AKROS group, as the route template enables one (`symmyManagedRouteConfiguration`):
 * the membership record kind in the reserved namespace, the current customer read the Shell makes of each customer id
 * and the membership write. The selector names the group by its own `akros-erp` source. The database materializes the
 * same configuration for a group created later (`materialize_demo_group_membership_route`).
 */
export const symmyDemoMembershipConfiguration = (group: Pick<Group, 'groupId' | 'recordId'>) => ({
  ...configuration(
    SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
    'CUSTOMER_GROUP_MEMBERSHIP',
    [operation(commerceModule, 'commerce.customer-context.api.customer-profile-source'), membershipWrite],
    SYMMY_DEMO_MEMBERSHIP_NAMESPACE,
  ),
  selector: membershipSelector(group),
});

/**
 * The membership route an earlier release enrolled (and the database materialized) for a group: the internal membership
 * write of the group's own source, which admits no public membership body. Such a route is brought to the ERP route.
 */
export const symmyDemoLegacyMembershipConfiguration = (group: Pick<Group, 'groupId' | 'recordId'>) => ({
  ...configuration(SYMMY_DEMO_GROUPS_SOURCE_ROUTE, 'CUSTOMER_GROUP', [membershipWrite]),
  selector: membershipSelector(group),
});

const DEMO_RETENTION_MS = 2_592_000_000;

/**
 * The retention route data the customer routes pin, kept 30 days in the AKROS company: the customers route's own, and
 * the membership family policy on the group route, which every selected membership route resolves to.
 */
export const symmyDemoCustomerRetentionPolicies = () => [
  {
    governanceLegalEntityId: legalEntityId,
    policyId: 'akros-symmy-customers',
    retentionMs: DEMO_RETENTION_MS,
    revision,
    routeFamily: null,
    routeId: SYMMY_DEMO_CUSTOMERS_ROUTE,
    targetLegalEntityId: legalEntityId,
    tenantId,
  },
  {
    governanceLegalEntityId: legalEntityId,
    policyId: SYMMY_DEMO_MEMBERSHIP_POLICY_ID,
    retentionMs: DEMO_RETENTION_MS,
    revision,
    routeFamily: 'DEMO_GROUP_MEMBERSHIP' as const,
    routeId: SYMMY_DEMO_GROUPS_ROUTE,
    targetLegalEntityId: legalEntityId,
    tenantId,
  },
];

/** Retention IDs are stable route data, not generated per boot. */
export const symmyDemoCustomerRetentionRefs = () =>
  symmyDemoCustomerRetentionPolicies().map(({ policyId, revision: policyRevision, routeId }) => ({
    policyId,
    revision: policyRevision,
    routeId,
  }));

export const buildSymmyDemoCustomerRoutes = (principalId: string, groups: readonly Group[]) =>
  Effect.gen(function* buildRoutes() {
    yield* Schema.decodeUnknownEffect(PrincipalIdSchema)(principalId);
    const { SymmyRouteEnrollmentRequestSchema } = yield* Effect.tryPromise({
      catch: () => fail('The production Symmy enrollment contract could not be loaded'),
      try: async () => await import('../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts'),
    });
    return yield* Schema.decodeUnknownEffect(Schema.Array(SymmyRouteEnrollmentRequestSchema))([
      {
        configuration: configuration(SYMMY_DEMO_CUSTOMERS_ROUTE, recordType, symmyDemoCustomerOperations),
        legalEntityId,
        lifecyclePolicy: { policyId: 'akros-symmy-customers', revision },
        mappingVersion: revision,
        principalId,
        routeId: SYMMY_DEMO_CUSTOMERS_ROUTE,
        routeKey: 'customersBatch',
        routeRevision: revision,
        tenantId,
      },
      {
        configuration: configuration(SYMMY_DEMO_CUSTOMERS_ROUTE, recordType, customerReadOperations),
        legalEntityId,
        mappingVersion: revision,
        principalId,
        routeId: SYMMY_DEMO_CUSTOMERS_READ_ROUTE,
        routeKey: 'adminCustomers',
        routeRevision: revision,
        tenantId,
      },
      ...groups.map(({ code, groupId, recordId }) => ({
        configuration: symmyDemoMembershipConfiguration({ groupId, recordId }),
        legalEntityId,
        lifecyclePolicy: { policyId: SYMMY_DEMO_MEMBERSHIP_POLICY_ID, revision },
        mappingVersion: revision,
        principalId,
        routeCode: code,
        routeId: symmyDemoMembershipRouteId(groupId),
        routeKey: 'customerGroupCustomersBatch',
        routeRevision: revision,
        tenantId,
      })),
    ]);
  });

const PartyBindingSchema = Schema.Struct({
  authMethod: Schema.Literals(['api_key', 'system']),
  issuer: Schema.String,
  namespace: Schema.String,
  principalId: PrincipalIdSchema,
  recordType: Schema.String,
  routeRef: DemoRouteIdSchema,
  tenantId: TenantIdSchema,
});

const PartyBindingKeySchema = Schema.fromJsonString(
  Schema.Tuple([
    TenantIdSchema,
    PrincipalIdSchema,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    DemoRouteIdSchema,
  ]),
);
const RegisterEnrollmentJsonSchema = Schema.fromJsonString(
  Schema.Struct({ legalEntityId: LegalEntityIdSchema, tenantId: TenantIdSchema }),
);
const PartyBindingsJsonSchema = Schema.fromJsonString(Schema.Array(PartyBindingSchema));

/** Additive owner configuration. The parent publishes this to Party, never to another Tenant's owner scope. */
export const symmyDemoCustomerEnvironment = (
  identities: EnvironmentIdentities,
  erpMembershipDecisionKey: string,
  existing: readonly (typeof PartyBindingSchema.Encoded)[] = [],
) => {
  const additions = [
    { authMethod: 'api_key' as const, principalId: identities.integrationPrincipalId },
    { authMethod: 'system' as const, principalId: identities.partyWriterId },
    { authMethod: 'system' as const, principalId: identities.commerceWriterId },
    { authMethod: 'system' as const, principalId: identities.partyReaderId },
  ].map((identity) => ({
    ...identity,
    issuer,
    namespace,
    recordType,
    routeRef: SYMMY_DEMO_CUSTOMERS_ROUTE,
    tenantId,
  }));
  const bindings = Result.getOrThrow(
    Schema.decodeUnknownResult(Schema.Array(PartyBindingSchema))([...existing, ...additions]),
  );
  const entries = new Map<string, typeof PartyBindingSchema.Type>();
  for (const entry of bindings) {
    const key = Result.getOrThrow(
      Schema.encodeResult(PartyBindingKeySchema)([
        entry.tenantId,
        entry.principalId,
        entry.authMethod,
        entry.issuer,
        entry.namespace,
        entry.recordType,
        entry.routeRef,
      ]),
    );
    entries.set(key, entry);
  }
  const encodedBindings = Result.getOrThrow(Schema.encodeResult(PartyBindingsJsonSchema)([...entries.values()]));
  return {
    ONTOS_COMMERCE_ERP_MEMBERSHIP_DECISION_KEY: erpMembershipDecisionKey,
    ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: encodedBindings,
    ONTOS_PARTY_REGISTER_ENRICHMENT: Result.getOrThrow(
      Schema.encodeResult(RegisterEnrollmentJsonSchema)({ legalEntityId, tenantId }),
    ),
    ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: 'true' as const,
  };
};

/**
 * Commerce signs each ERP membership decision with a key only the database and the Commerce receiver hold; the
 * membership write refuses a decision it cannot verify. The key is derived from the database's own trust secret.
 */
export const readSymmyDemoErpMembershipDecisionKey = Effect.gen(function* readDecisionKey() {
  const sql = yield* PgClient.PgClient;
  const [row] = yield* sql`select trust.scope_mac(${erpMembershipDecisionScope}) as key`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ key: Schema.NonEmptyString })]))),
    Effect.mapError(symmyDemoDiscoveryFailure('membership-decision-key')),
  );
  return row.key;
});

/** The administrator connection the pre-migration discovery reads through; it builds none of Core's writers. */
export const SymmyDemoCustomerDiscoveryLive = Layer.unwrap(
  Effect.gen(function* adminLayer() {
    const environment = yield* Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT');
    if (environment !== 'stage') {
      return yield* fail(stageOnlyReason);
    }
    const [runtime, admin] = yield* Effect.all([
      Config.Redacted('DATABASE_URL'),
      Config.Redacted('DATABASE_ADMIN_URL'),
    ]);
    const connections = yield* parseDatabaseConnectionPair({
      DATABASE_ADMIN_URL: Redacted.value(admin),
      DATABASE_URL: Redacted.value(runtime),
    });
    return PgClient.layer({ maxConnections: 1, url: Redacted.make(connections.admin.connectionString) });
  }),
).pipe(Layer.provide(Reactivity.layer));

const EnrollmentLive = Layer.unwrap(
  Effect.gen(function* enrollmentLayer() {
    const runtime = yield* Config.Redacted('DATABASE_URL').pipe(Effect.mapError(() => fail(enrollmentDatabaseConfig)));
    const admin = yield* Config.Redacted('DATABASE_ADMIN_URL').pipe(
      Effect.mapError(() => fail(enrollmentDatabaseConfig)),
    );
    const connections = yield* parseDatabaseConnectionPair({
      DATABASE_ADMIN_URL: Redacted.value(admin),
      DATABASE_URL: Redacted.value(runtime),
    }).pipe(Effect.mapError(() => fail(enrollmentDatabaseConfig)));
    const database = Layer.mergeAll(
      CoreDatabaseLive.pipe(
        Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
        Layer.provide(Layer.succeed(DatabaseConfig, connections.runtime)),
      ),
      Layer.succeed(DatabaseIdentityEnrollmentContext, APP_DATABASE_IDENTITY_ENROLLMENT),
    );
    const authority = Layer.mergeAll(
      database,
      Layer.mergeAll(AccessWorkloadBindingStoreLive, AccessWorkloadCompanyBindingStoreLive).pipe(
        Layer.provide(database),
      ),
    );
    // Neither enrollment's runtime database nor its stores may come from the host's admin graph.
    return Layer.effectContext(
      Effect.gen(function* acquireCustomerEnrollment() {
        return yield* Layer.buildWithMemoMap(authority, yield* Layer.makeMemoMap, yield* Effect.scope).pipe(
          Effect.mapError(() => fail('enrollment-core-client')),
        );
      }),
    );
  }),
);
export const SymmyDemoCustomerAuthorityLive = Layer.mergeAll(SymmyDemoCustomerDiscoveryLive, EnrollmentLive);

const safeEnrollmentCodes: ReadonlySet<string> = new Set([
  enrollmentDatabaseConfig,
  'enrollment-core-client',
  'enrollment-catalog-read',
  'enrollment-catalog-declaration',
  'enrollment-source-read',
  'enrollment-legacy-ambiguity',
  'additive-read-tenant',
  'additive-company-inactive',
  'additive-module-inactive',
  'additive-release-scope',
  'additive-step-create-principal',
  'additive-step-bind-workload',
  'additive-step-bind-company',
  'additive-step-reactivate-principal',
  'additive-step-rename-principal',
  'additive-step-revoke-company',
  'additive-step-revoke-workload',
  'additive-step-disable-principal',
]);
/**
 * An enrollment failure reason is a fixed code, plus PostgreSQL's SQLSTATE and constraint name for a Core write.
 * Neither carries a value, so the host may print it.
 */
export const isSafeSymmyDemoEnrollmentReason = (reason: string) => {
  const [code = '', ...detail] = reason.split(':');
  return (
    (code === 'customer-workload-enrollment' || safeEnrollmentCodes.has(code)) &&
    (detail.length === 0 || (detail.length === 2 && detail.every((part) => /^[A-Za-z0-9_-]{1,63}$/u.test(part))))
  );
};
export const safeSymmyDemoEnrollmentFailure = (cause: unknown) => {
  if (
    !(Schema.is(SymmyDemoCustomerAuthorityError)(cause) || Schema.is(ReleaseInternalWorkloadError)(cause)) ||
    !safeEnrollmentCodes.has(cause.reason)
  ) {
    return fail('customer-workload-enrollment');
  }
  const detail = Schema.is(ReleaseInternalWorkloadError)(cause)
    ? `:${cause.sqlState ?? 'no-sqlstate'}:${cause.databaseConstraint ?? 'unclassified-constraint'}`
    : '';
  return fail(`${cause.reason}${detail}`);
};

/** Explicit additive administrative operation, restricted to the standing-approved AKROS stage source. */
export const ensureSymmyDemoCustomerInternalWorkloads = Effect.gen(function* ensureWorkloads() {
  if ((yield* Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT')) !== 'stage') {
    return yield* fail('Customer workload enrollment is restricted to stage');
  }
  const fs = yield* FileSystem.FileSystem;
  const catalog = yield* fs
    .readFileString(fileURLToPath(new URL('../../topology/authorization-catalog.json', import.meta.url)))
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ declaredWorkloadKeys: Schema.Array(WorkloadKeySchema) })),
        ),
      ),
      Effect.mapError(() => fail('enrollment-catalog-read')),
    );
  const declarations = [];
  for (const declaration of symmyDemoCustomerInternalWorkloadDeclarations) {
    if (!catalog.declaredWorkloadKeys.some((key) => key === declaration.workloadKey)) {
      return yield* fail('enrollment-catalog-declaration');
    }
    const candidates = yield* readSymmyDemoSourceWriterCandidates(declaration.workloadKey).pipe(
      Effect.mapError(() => fail('enrollment-source-read')),
    );
    const systems = candidates.filter(({ kind }) => kind === 'system');
    if (systems.length > 1) {
      return yield* fail('enrollment-legacy-ambiguity');
    }
    if (systems.length === 0) {
      declarations.push(declaration);
    }
  }
  const { executor } = yield* CoreDatabase;
  return yield* registerAdditiveCompanyInternalWorkloads(
    { enrollment: APP_DATABASE_IDENTITY_ENROLLMENT, executor },
    { declarations, legalEntityId, runReference: 'akros-stage-customer-enrollment', tenantId },
  );
}).pipe(Effect.mapError(safeSymmyDemoEnrollmentFailure));

/** Core scoped writers use the enrolled runtime connection; raw administrator SQL is a separate capability. */
export const symmyDemoCustomerBindingDatabase = CoreDatabase.pipe(
  Effect.map(({ executor }) => ({ enrollment: APP_DATABASE_IDENTITY_ENROLLMENT, executor })),
);

/** Native registrations need not use stage bootstrap ids. Reuse the exact live company epoch, never replace it. */
export const symmyDemoCompanyBindingNeedsCreate = (active: readonly { readonly legalEntityId: string }[]) =>
  active.length > 1 || active.some((binding) => binding.legalEntityId !== legalEntityId)
    ? Effect.fail(fail('Existing workload company registration is ambiguous or names another company'))
    : Effect.succeed(active.length === 0);

const ExternalReceiverAliasSchema = Schema.Struct({
  bindingId: AccessWorkloadBindingIdSchema,
  foreignCompany: Schema.Boolean,
  incarnation: AccessWorkloadBindingIdSchema,
  kind: Schema.String,
  principalId: PrincipalIdSchema,
  status: Schema.String,
  tenantId: TenantIdSchema,
  workloadKey: WorkloadKeySchema,
});
const ExternalReceiverAliasesSchema = Schema.Array(ExternalReceiverAliasSchema);
const selectObsoleteExternalReceiverBindings = (
  integrationPrincipalId: string,
  rows: typeof ExternalReceiverAliasesSchema.Type,
) => {
  const owned = rows.filter((row) => {
    const ids = stageWorkloadBindingIds(tenantId, integrationPrincipalId, row.workloadKey);
    return (
      row.tenantId === tenantId &&
      row.principalId === integrationPrincipalId &&
      row.kind === 'integration' &&
      row.status === 'active' &&
      obsoleteExternalExecutorWorkloads.some((key) => key === row.workloadKey) &&
      // The platform-internal Privacy check must never remain on an external integration, even when an earlier
      // bootstrap release repaired its revoked deterministic row with a fresh binding id.
      (row.workloadKey === privacySourceCheck ||
        (row.bindingId === ids.bindingId && row.incarnation === ids.bindingIncarnation))
    );
  });
  return owned.some(({ foreignCompany }) => foreignCompany)
    ? Effect.fail(
        fail('Bootstrap-owned receiver alias unexpectedly names another company; no registration was revoked'),
      )
    : Effect.succeed(owned.map(({ bindingId }) => bindingId));
};

export const symmyDemoExternalReceiverBindingsToRevoke = (
  integrationPrincipalId: string,
  input: typeof ExternalReceiverAliasesSchema.Encoded,
) =>
  Schema.decodeUnknownEffect(ExternalReceiverAliasesSchema)(input).pipe(
    Effect.flatMap((rows) => selectObsoleteExternalReceiverBindings(integrationPrincipalId, rows)),
  );

/**
 * Read this before starting Party. No composition, operator session, new identity or write is needed. The host runs it
 * before the release's migrations, against the previous release's schema, so it only reads columns every schema has;
 * enrollment writes through Core's current writers and runs in the post-migration `apply` bootstrap.
 */
export const readSymmyDemoCustomerEnvironment = Effect.gen(function* readEnvironment() {
  if ((yield* Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT')) !== 'stage') {
    return yield* fail(stageOnlyReason);
  }
  const sql = yield* PgClient.PgClient;
  const [integration] = yield* sql`select principal_id as "principalId" from symmy_integration.job_routes
    where tenant_id=${tenantId} and legal_entity_id=${legalEntityId}
      and route_id=${SYMMY_DEMO_GROUPS_ROUTE} and route_key='customerGroupsBatch' and active=true`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ principalId: PrincipalIdSchema })]))),
    Effect.mapError(symmyDemoDiscoveryFailure('integration-route')),
  );
  const party = yield* resolveSymmyDemoSourceWriter(partyWriter).pipe(
    Effect.mapError(symmyDemoDiscoveryFailure('party-writer')),
  );
  const commerce = yield* resolveSymmyDemoSourceWriter(sourceWriter).pipe(
    Effect.mapError(symmyDemoDiscoveryFailure('commerce-writer')),
  );
  const reader = yield* resolveSymmyDemoSourceWriter(
    partyReaderWorkload,
    symmyDemoObsoleteReceiverBindingIds(party.principalId, commerce.principalId, partyReaderWorkload),
  ).pipe(Effect.mapError(symmyDemoDiscoveryFailure('party-reader')));
  const identities = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      commerceWriterId: PrincipalIdSchema,
      integrationPrincipalId: PrincipalIdSchema,
      partyReaderId: PrincipalIdSchema,
      partyWriterId: PrincipalIdSchema,
    }),
  )({
    commerceWriterId: commerce.principalId,
    integrationPrincipalId: integration.principalId,
    partyReaderId: reader.principalId,
    partyWriterId: party.principalId,
  });
  const configuredBindings = yield* Config.schema(
    Schema.fromJsonString(Schema.Array(PartyBindingSchema)),
    'ONTOS_PARTY_CLIENT_SOURCE_BINDINGS',
  ).pipe(Config.withDefault([]));
  const decisionKey = yield* readSymmyDemoErpMembershipDecisionKey;
  return { environment: symmyDemoCustomerEnvironment(identities, decisionKey, configuredBindings), identities };
});

/** Admin bootstrap only; authentic principal IDs come from Core's actual enrolled system workloads. */
export const bootstrapSymmyDemoCustomerAuthority = Effect.fn('SymmyDemoCustomerAuthority.bootstrap')(
  function* bootstrap(mode: 'apply' | 'verify') {
    if ((yield* Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT')) !== 'stage') {
      return yield* fail(stageOnlyReason);
    }
    if (mode === 'apply') {
      yield* ensureSymmyDemoCustomerInternalWorkloads;
    }
    const { SymmyJobRetentionPolicySchema, SymmyRouteExecutionConfigurationSchema } = yield* Effect.tryPromise({
      catch: () => fail('The production Symmy source contracts could not be loaded'),
      try: async () => await import('@app/symmy-integration/symmy-internal-contracts'),
    });
    const {
      symmyPlannedRouteRow,
      symmyRetentionRefusals,
      symmyRouteEnrollmentLockKey,
      symmyRouteInventoryOf,
      symmyRouteRequestRefusals,
    } = yield* Effect.tryPromise({
      catch: () => fail('The production Symmy enrollment contract could not be loaded'),
      try: async () => await import('../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts'),
    });
    const sql = yield* PgClient.PgClient;
    const executor = yield* makeWithDefaults({ relations: coreRelations });
    const rows = yield* sql`
      select principal_id as "principalId", fixture_plan as configuration,
        route_revision as "routeRevision", mapping_version as "mappingVersion"
      from symmy_integration.job_routes
      where tenant_id=${tenantId} and legal_entity_id=${legalEntityId}
        and route_id=${SYMMY_DEMO_GROUPS_ROUTE} and route_key='customerGroupsBatch' and active=true`;
    const [existing] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({
          configuration: SymmyRouteExecutionConfigurationSchema,
          mappingVersion: Schema.Literal(revision),
          principalId: PrincipalIdSchema,
          routeRevision: Schema.Literal(revision),
        }),
      ]),
    )(rows);
    if (
      existing.configuration.sourceRouteId !== SYMMY_DEMO_GROUPS_SOURCE_ROUTE ||
      existing.configuration.sourceRouteRevision !== revision ||
      existing.configuration.sourceMappingVersion !== revision ||
      existing.configuration.items.some(
        ({ source }) => source.issuerId !== issuer || source.sourceNamespace !== namespace,
      )
    ) {
      return yield* fail('The existing AKROS group route does not name the declared Symmy source');
    }
    const [party, commerce] = yield* Effect.all(
      [resolveSymmyDemoSourceWriter(partyWriter), resolveSymmyDemoSourceWriter(sourceWriter)],
      { concurrency: 1 },
    );
    const owners = yield* sql`
      select m.principal_id as "principalId"
      from core.access_memberships m join core.access_scopes s using(tenant_id,scope_id)
      join core.principals p on p.tenant_id=m.tenant_id and p.principal_id=m.principal_id
      where m.tenant_id=${tenantId} and s.legal_entity_id is null
        and m.kind='owner' and m.status='active' and p.kind='human' and p.status='active'
        and m.valid_from<=clock_timestamp() and (m.valid_until is null or m.valid_until>clock_timestamp())`;
    const [owner] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ principalId: PrincipalIdSchema })]),
    )(owners);
    const scope = yield* stageScopeOf({ principalId: owner.principalId, tenantId });
    const database = yield* symmyDemoCustomerBindingDatabase;
    const bindingStore = yield* AccessWorkloadBindingStore;
    const externalAliases = yield* sql`select b.binding_id as "bindingId", b.incarnation,
      b.principal_id as "principalId", b.tenant_id as "tenantId", b.workload_key as "workloadKey",
      p.kind, b.status, exists(
        select 1 from core.access_workload_company_bindings cb where cb.tenant_id=b.tenant_id
          and cb.workload_binding_id=b.binding_id and cb.legal_entity_id<>${legalEntityId}
      ) as "foreignCompany"
      from core.access_workload_bindings b join core.principals p
        on p.tenant_id=b.tenant_id and p.principal_id=b.principal_id
      where b.tenant_id=${tenantId} and b.principal_id=${existing.principalId} and b.status='active'`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ExternalReceiverAliasesSchema)),
    );
    const obsoleteExternalBindings = yield* selectObsoleteExternalReceiverBindings(
      existing.principalId,
      externalAliases,
    );
    if (mode === 'verify' && obsoleteExternalBindings.length > 0) {
      return yield* fail('Bootstrap-owned receiver aliases remain on the external integration; run apply');
    }
    const retireObsoleteReceiverBindings = Effect.gen(function* retireObsoleteBindings() {
      for (const bindingId of obsoleteExternalBindings) {
        yield* bindingStore.revokeBinding(scope, { bindingId, revokedAt: yield* DateTime.nowAsDate });
      }
      // Remove only duplicate executor aliases this bootstrap previously created. Unique legacy SYSTEM stays.
      for (const key of customerReceiverWorkloads) {
        const systems = yield* sql`select b.binding_id as "bindingId" from core.access_workload_bindings b
        join core.principals p on p.tenant_id=b.tenant_id and p.principal_id=b.principal_id
        where b.tenant_id=${tenantId} and b.workload_key=${key} and b.status='active'
          and p.kind='system' and p.status='active'`;
        if (systems.length <= 1) {
          continue;
        }
        for (const principalId of [party.principalId, commerce.principalId]) {
          const ids = stageWorkloadBindingIds(tenantId, principalId, key);
          if (!systems.some((row) => row['bindingId'] === ids.bindingId)) {
            continue;
          }
          if (mode === 'apply') {
            yield* bindingStore.revokeBinding(scope, {
              bindingId: AccessWorkloadBindingIdSchema.make(ids.bindingId),
              revokedAt: yield* DateTime.nowAsDate,
            });
          } else {
            return yield* fail(`Duplicate obsolete bootstrap receiver binding remains for ${key}; run apply`);
          }
        }
      }
      return yield* Effect.void;
    });
    yield* retireObsoleteReceiverBindings;
    const receiverIdentities = yield* resolveSymmyDemoCustomerReceivers(
      party.principalId,
      commerce.principalId,
      'post-registration',
    );
    const identities = yield* Schema.decodeUnknownEffect(IdentitySchema)({
      ...receiverIdentities,
      commerceWriterId: commerce.principalId,
      integrationPrincipalId: existing.principalId,
      partyWriterId: party.principalId,
    });
    const grants = [
      ...integrationWorkloads.map((key) => ({ key, principalId: existing.principalId })),
      { key: partyWriter, principalId: party.principalId },
      { key: sourceWriter, principalId: commerce.principalId },
      ...receiverIdentities.receivers,
    ];
    const enrollCustomerWorkloadBindings = Effect.fn('SymmyDemo.enrollCustomerBindings')(
      function* enrollCustomerBindings(bindingsToEnroll: readonly (typeof grants)[number][]) {
        for (const { key, principalId } of bindingsToEnroll) {
          const workloadKey = yield* Schema.decodeUnknownEffect(WorkloadKeySchema)(key);
          const [live] = yield* executor
            .select()
            .from(accessWorkloadBindings)
            .where(
              and(
                eq(accessWorkloadBindings.tenantId, tenantId),
                eq(accessWorkloadBindings.principalId, principalId),
                eq(accessWorkloadBindings.workloadKey, workloadKey),
                eq(accessWorkloadBindings.status, 'active'),
              ),
            );
          const ids = stageWorkloadBindingIds(tenantId, principalId, key);
          const bindingId = AccessWorkloadBindingIdSchema.make(live?.bindingId ?? ids.bindingId);
          const bindingIncarnation = AccessWorkloadBindingIdSchema.make(ids.bindingIncarnation);
          const companyIds = stageWorkloadCompanyIds(tenantId, bindingId, legalEntityId);
          const activeCompanies = yield* executor
            .select({ legalEntityId: accessWorkloadCompanyBindings.legalEntityId })
            .from(accessWorkloadCompanyBindings)
            .where(
              and(
                eq(accessWorkloadCompanyBindings.tenantId, tenantId),
                eq(accessWorkloadCompanyBindings.workloadBindingId, bindingId),
                eq(accessWorkloadCompanyBindings.status, 'active'),
              ),
            );
          const createCompanyBinding = yield* symmyDemoCompanyBindingNeedsCreate(activeCompanies);
          if (mode === 'apply') {
            if (live === undefined) {
              yield* writeWorkloadBindings(database, scope, {
                bindings: [
                  {
                    bindingId,
                    createdAt: yield* DateTime.nowAsDate,
                    incarnation: bindingIncarnation,
                    principalId: yield* Schema.decodeUnknownEffect(PrincipalIdSchema)(principalId),
                    tenantId,
                    workloadKey,
                  },
                ],
              });
            }
            if (createCompanyBinding) {
              yield* writeWorkloadCompanyBindings(database, scope, {
                bindings: [
                  {
                    companyBindingId: AccessWorkloadCompanyBindingIdSchema.make(companyIds.companyBindingId),
                    createdAt: yield* DateTime.nowAsDate,
                    incarnation: AccessWorkloadCompanyBindingIdSchema.make(companyIds.companyIncarnation),
                    legalEntityId,
                    tenantId,
                    workloadBindingId: bindingId,
                  },
                ],
              });
            }
          }
          const bindings = yield* executor
            .select()
            .from(accessWorkloadCompanyBindings)
            .innerJoin(
              accessWorkloadBindings,
              and(
                eq(accessWorkloadBindings.tenantId, accessWorkloadCompanyBindings.tenantId),
                eq(accessWorkloadBindings.bindingId, accessWorkloadCompanyBindings.workloadBindingId),
                eq(accessWorkloadBindings.status, 'active'),
              ),
            )
            .where(
              and(
                eq(accessWorkloadCompanyBindings.tenantId, tenantId),
                eq(accessWorkloadCompanyBindings.workloadBindingId, bindingId),
                eq(accessWorkloadCompanyBindings.legalEntityId, legalEntityId),
                eq(accessWorkloadCompanyBindings.status, 'active'),
              ),
            );
          if (bindings.length !== 1) {
            return yield* fail(`No active AKROS company registration for ${key}; revoked policy is never revived`);
          }
        }
        return yield* Effect.void;
      },
    );
    yield* enrollCustomerWorkloadBindings(grants);
    const sourceSyncPolicyLock = `${tenantId}:${legalEntityId}:source-sync-processing-policy`;
    const ownerSourcesLock = `${tenantId}:symmy-demo-customer-authority`;
    const sourceSyncPolicy = yield* buildSymmySourceSyncProcessingPolicy(identities);
    const encodedSourceSyncPolicy = yield* Schema.encodeEffect(SourceSyncProcessingPolicySchema)(sourceSyncPolicy);
    if (mode === 'apply') {
      yield* sql.withTransaction(
        Effect.gen(function* installSourceSyncPolicy() {
          yield* sql`select pg_advisory_xact_lock(hashtextextended(
            ${sourceSyncPolicyLock},0))`;
          yield* sql`insert into privacy.demo_source_processing_policies
          (tenant_id,legal_entity_id,policy_id,policy_record)
          values(${tenantId},${legalEntityId},${sourceSyncPolicy.policyId},${sql.json(encodedSourceSyncPolicy)})
          on conflict (tenant_id,legal_entity_id,policy_id) do update
          set policy_record=jsonb_set(privacy.demo_source_processing_policies.policy_record,'{callers}',
            excluded.policy_record->'callers')
          where privacy.demo_source_processing_policies.policy_record-'callers'=excluded.policy_record-'callers'`;
          return yield* Effect.void;
        }),
      );
    }
    const verifiedPolicy = yield* sql`select policy_id from privacy.demo_source_processing_policies
      where tenant_id=${tenantId} and legal_entity_id=${legalEntityId}
        and policy_id=${sourceSyncPolicy.policyId} and policy_record=${sql.json(encodedSourceSyncPolicy)}::jsonb`;
    if (verifiedPolicy.length !== 1) {
      return yield* fail('Existing source sync policy differs; no policy was overwritten or reactivated');
    }

    // Bootstrap inserts are not Action invocations and deliberately manufacture no Action history/receipt.
    // Only the exact bootstrap-owned read grant can grow. Never overwrite an operator-managed route.
    yield* sql.withTransaction(
      Effect.gen(function* ownerSources() {
        yield* sql`select pg_advisory_xact_lock(hashtextextended(${ownerSourcesLock},0))`;
        if (mode === 'apply') {
          yield* sql`insert into commerce_customer_context.customer_profile_source_routes
          (tenant_id,legal_entity_id,route_id,route_revision,mapping_revision,issuer,namespace,record_type,
            principal_id,active,source_reader_principal_ids)
          values(${tenantId},${legalEntityId},${SYMMY_DEMO_CUSTOMERS_ROUTE},${revision},${revision},
            ${issuer},${namespace},${recordType},${commerce.principalId},true,ARRAY[${receiverIdentities.commerceReaderId}]::uuid[])
          on conflict do nothing`;
          yield* sql`insert into commerce_customer_context.saved_address_source_routes
          (tenant_id,legal_entity_id,route_ref,route_revision,mapping_revision,issuer,namespace,record_type,principal_id,active)
          values(${tenantId},${legalEntityId},${SYMMY_DEMO_CUSTOMERS_ROUTE},${revision},${revision},
            ${issuer},${namespace},${recordType},${commerce.principalId},true) on conflict do nothing`;
          yield* sql`insert into commerce_customer_context.customer_group_definition_source_routes
          (tenant_id,legal_entity_id,route_id,route_revision,mapping_revision,issuer,namespace,
            principal_id,active,source_reader_principal_ids)
          values(${tenantId},${legalEntityId},${SYMMY_DEMO_GROUPS_SOURCE_ROUTE},${revision},${revision},
            ${issuer},${namespace},${commerce.principalId},true,
            ARRAY[${existing.principalId},${receiverIdentities.commerceReaderId}]::uuid[])
          on conflict do nothing`;
          // The membership source is the ERP's: its manager is the reserved membership namespace. The membership source
          // an earlier release recorded for the group's own namespace, which no public body could use, is brought to it
          // in place; one an operator changed through the Commerce route Action (a history row) is never touched.
          yield* sql`update commerce_customer_context.customer_group_membership_source_routes
            set source_namespace=${SYMMY_DEMO_MEMBERSHIP_NAMESPACE}, generation=generation+1
            where tenant_id=${tenantId} and legal_entity_id=${legalEntityId}
              and route_id=${SYMMY_DEMO_GROUPS_SOURCE_ROUTE} and route_revision=${revision} and issuer=${issuer}
              and source_namespace=${namespace} and principal_id=${commerce.principalId} and active
              and allow_complete=false and completeness_contract_ref is null
              and completeness_contract_revision is null and completeness_contract_coverage is null
              and not exists(select 1 from commerce_customer_context.customer_source_route_history h
                where h.tenant_id=${tenantId} and h.legal_entity_id=${legalEntityId} and h.route_kind='MEMBERSHIP'
                  and h.route_id=${SYMMY_DEMO_GROUPS_SOURCE_ROUTE})`;
          yield* sql`insert into commerce_customer_context.customer_group_membership_source_routes
          (tenant_id,legal_entity_id,route_id,route_revision,issuer,source_namespace,principal_id,active,allow_complete)
          values(${tenantId},${legalEntityId},${SYMMY_DEMO_GROUPS_SOURCE_ROUTE},${revision},
            ${issuer},${SYMMY_DEMO_MEMBERSHIP_NAMESPACE},${commerce.principalId},true,false) on conflict do nothing`;
        }
        for (const [kind, id, table] of [
          ['PROFILE', SYMMY_DEMO_CUSTOMERS_ROUTE, sql`commerce_customer_context.customer_profile_source_routes`],
          [
            'GROUP_DEFINITION',
            SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
            sql`commerce_customer_context.customer_group_definition_source_routes`,
          ],
        ] as const) {
          const record = kind === 'PROFILE' ? sql`and record_type=${recordType}` : sql``;
          const where = sql`tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${id}
            and route_revision=${revision} and mapping_revision=${revision} and issuer=${issuer} and namespace=${namespace}
            and principal_id=${commerce.principalId} and active ${record}`;
          const [route] = yield* sql`select source_reader_principal_ids as readers, exists(select 1 from
            commerce_customer_context.customer_source_route_history h where h.tenant_id=${tenantId} and
            h.legal_entity_id=${legalEntityId} and h.route_kind=${kind} and h.route_id=${id}) as managed
            from ${table} where ${where} for update`.pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Tuple([Schema.Struct({ managed: Schema.Boolean, readers: Schema.Array(PrincipalIdSchema) })]),
              ),
            ),
            Effect.mapError(() => fail(`Exact active AKROS ${kind} source route is absent`)),
          );
          if (
            yield* symmyDemoNativeReaderNeedsEnrollment(
              route,
              existing.principalId,
              receiverIdentities.commerceReaderId,
            )
          ) {
            if (mode !== 'apply') {
              return yield* fail(`Native Commerce reader not enrolled on ${kind}`);
            }
            yield* sql`update ${table} set source_reader_principal_ids=array_append(source_reader_principal_ids,
              ${receiverIdentities.commerceReaderId}::uuid), generation=generation+1 where ${where}
              returning ${receiverIdentities.commerceReaderId}::uuid=any(source_reader_principal_ids) as enrolled`.pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ enrolled: Schema.Literal(true) })])),
              ),
              Effect.mapError(() => fail(`Native Commerce reader was not enrolled on ${kind}`)),
            );
          }
        }
        const checks = yield* sql`select
        exists(select 1 from commerce_customer_context.customer_profile_source_routes
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${SYMMY_DEMO_CUSTOMERS_ROUTE}
          and route_revision=${revision} and mapping_revision=${revision} and issuer=${issuer} and namespace=${namespace}
          and record_type=${recordType} and principal_id=${commerce.principalId} and active=true
          and ${receiverIdentities.commerceReaderId}::uuid=any(source_reader_principal_ids)) as profile,
        exists(select 1 from commerce_customer_context.saved_address_source_routes
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_ref=${SYMMY_DEMO_CUSTOMERS_ROUTE}
          and route_revision=${revision} and mapping_revision=${revision} and issuer=${issuer} and namespace=${namespace}
          and record_type=${recordType} and principal_id=${commerce.principalId} and active=true) as address,
        exists(select 1 from commerce_customer_context.customer_group_membership_source_routes
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${SYMMY_DEMO_GROUPS_SOURCE_ROUTE}
          and route_revision=${revision} and issuer=${issuer} and source_namespace=${SYMMY_DEMO_MEMBERSHIP_NAMESPACE}
          and principal_id=${commerce.principalId} and active=true and allow_complete=false) as membership`;
        yield* Schema.decodeUnknownEffect(
          Schema.Tuple([
            Schema.Struct({
              address: Schema.Literal(true),
              membership: Schema.Literal(true),
              profile: Schema.Literal(true),
            }),
          ]),
        )(checks).pipe(
          Effect.mapError(() => fail('Existing owner source authority differs; no policy was overwritten')),
        );
        return yield* Effect.void;
      }),
    );
    // The selector must come from an actual owner binding, never a UUID guessed from the group code.
    const groupRows = yield* sql`select source_code as code, customer_group_id as "groupId", record_id as "recordId"
      from commerce_customer_context.customer_group_definition_source_bindings
      where tenant_id=${tenantId} and legal_entity_id=${legalEntityId}
        and issuer=${issuer} and namespace=${namespace}
        and source_intent #>> '{payload,source,route,id}'=${SYMMY_DEMO_GROUPS_SOURCE_ROUTE}`;
    const groups = yield* Schema.decodeUnknownEffect(Schema.Array(GroupSchema))(groupRows);
    const routes = yield* buildSymmyDemoCustomerRoutes(existing.principalId, groups);
    const StoredRetentionSchema = Schema.Array(Schema.Struct({ policy: SymmyJobRetentionPolicySchema }));
    // The policies a route can resolve to: its own and the standing family policy, as the Symmy owner reads them.
    const storedRetention = (routeId: string) =>
      sql`select jsonb_build_object('tenantId',tenant_id,'routeId',route_id,'policyId',policy_id,'revision',revision,
            'governanceLegalEntityId',governance_legal_entity_id,'targetLegalEntityId',target_legal_entity_id,
            'retentionMs',retention_ms)
          || case when route_family is null then '{}'::jsonb else jsonb_build_object('routeFamily',route_family) end
          as policy
        from symmy_integration.route_retention_policies
        where tenant_id=${tenantId} and (route_id=${routeId} or route_family is not null)
        order by route_id, policy_id, revision`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(StoredRetentionSchema)),
        Effect.map((stored) => stored.map(({ policy }) => policy)),
      );
    // A replaced execution epoch refuses every effect admitted under the old one. Check after locking the route so no
    // admission can slip between this read and the commit; an unchanged boot never needs to drain work.
    const requireIdleRoute = (routeId: string) =>
      Effect.gen(function* checkCustomerWork() {
        const work = yield* sql`select 1 from symmy_integration.import_jobs j
          join symmy_integration.job_effects e on e.tenant_id=j.tenant_id and e.job_id=j.job_id
          where j.tenant_id=${tenantId} and j.route_id=${routeId} and e.state<>'settled'
            and not exists(select 1 from symmy_integration.job_retention_tombstones t
              where t.tenant_id=j.tenant_id and t.job_id=j.job_id)
          union all select 1 from symmy_integration.sync_admissions a
          where a.tenant_id=${tenantId} and a.route_id=${routeId} and a.retention_receipt is null limit 1`;
        if (work.length > 0) {
          return yield* fail(`Customer route ${routeId} has outstanding work; cannot replace its execution epoch`);
        }
        return yield* Effect.void;
      });
    /** The live execution gate of a route: its epoch, or none while the gate is missing or stopped. */
    const readLiveEpoch = (routeId: string) =>
      sql`select epoch::text as epoch from core.source_execution_gates
        where tenant_id=${tenantId} and gate_id=${routeId} and active`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ epoch: Schema.String })))),
        Effect.map(([gate]) => Option.fromUndefinedOr(gate?.epoch)),
      );
    /** Whether this boot changes the stored customers route, which Symmy's import may be using right now. */
    const changesCustomersRoute = (
      { routeId, routeKey }: { readonly routeId: string; readonly routeKey: string },
      encoded: typeof SymmyRouteExecutionConfigurationSchema.Encoded,
    ) =>
      mode === 'apply' && routeKey === 'customersBatch'
        ? sql`select 1 from symmy_integration.job_routes
            where tenant_id=${tenantId} and route_id=${routeId} and fixture_plan<>${sql.json(encoded)}::jsonb`.pipe(
            Effect.map((changed) => changed.length > 0),
          )
        : Effect.succeed(false);
    /**
     * Appends this release's operations to a locked route, in place at its stored change token, with a replace record.
     * The database decides whether the change keeps the execution epoch. Admitted jobs then run on, each from its own
     * pinned plan; a replaced epoch over outstanding work fails here and rolls the change back.
     */
    const extendRoute = Effect.fn('SymmyDemoCustomerAuthority.extendRoute')(function* extendRoute(
      { routeId, routeKey }: { readonly routeId: string; readonly routeKey: string },
      changeToken: number,
      encoded: typeof SymmyRouteExecutionConfigurationSchema.Encoded,
    ) {
      const epoch = yield* readLiveEpoch(routeId);
      const updated = yield* sql`update symmy_integration.job_routes set fixture_plan=${sql.json(encoded)}
        where tenant_id=${tenantId} and route_id=${routeId} and change_token=${changeToken} and active=true
        returning change_token as "changeToken"`;
      const [written] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ changeToken: Schema.Int })]))(
        updated,
      ).pipe(Effect.mapError(() => fail(`The ${routeKey} route was not brought current`)));
      if (written.changeToken === changeToken) {
        return yield* fail(`The ${routeKey} route change token did not advance`);
      }
      const kept = yield* readLiveEpoch(routeId);
      if (Option.isNone(epoch) || Option.isNone(kept) || epoch.value !== kept.value) {
        yield* requireIdleRoute(routeId);
      }
      yield* sql`insert into symmy_integration.route_enrollment_records
        (tenant_id,legal_entity_id,route_id,route_key,route_revision,change_token,change,
          previous_change_token,previous_revision,stated_operator_ref,reason)
        select tenant_id,legal_entity_id,route_id,route_key,route_revision,change_token,'replace',
          ${changeToken},route_revision,${routeAttribution},${routeReason}
        from symmy_integration.job_routes where tenant_id=${tenantId} and route_id=${routeId}`;
      return yield* Effect.void;
    });
    /**
     * Brings one group's internal-only membership route (enrolled by an earlier release of this bootstrap or
     * materialized by the database for a new group, with exactly that configuration) to its ERP membership route, in
     * place at the stored change token, with a replace record. A route any operator enrolled or changed is never touched.
     */
    const upgradeLegacyMembershipRoute = Effect.fn('SymmyDemoCustomerAuthority.upgradeLegacyMembershipRoute')(
      function* upgradeLegacyMembershipRoute(
        routeId: string,
        route: {
          readonly encoded: unknown;
          readonly fixtureIds: readonly string[];
          readonly legacy: unknown;
          readonly policy: unknown;
          readonly routeCode: string | null;
        },
      ) {
        const storedRows = yield* sql`select change_token as "changeToken" from symmy_integration.job_routes
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and principal_id=${existing.principalId}
            and route_id=${routeId} and route_key='customerGroupCustomersBatch'
            and route_code is not distinct from ${route.routeCode}::text
            and route_revision=${revision} and mapping_version=${revision} and active=true
            and fixture_ids=array['INTERNAL_C14']::text[] and fixture_plan=${sql.json(route.legacy)}::jsonb
            and lifecycle_policy is not distinct from ${route.policy === null ? null : sql.json(route.policy)}::jsonb
            and not exists(select 1 from symmy_integration.route_enrollment_records r
              where r.tenant_id=job_routes.tenant_id and r.route_id=job_routes.route_id
                and r.stated_operator_ref not in (${routeAttribution},${membershipRouteAttribution}))
          for update`;
        const [stored] = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ changeToken: Schema.Int })))(
          storedRows,
        );
        if (stored === undefined) {
          return yield* Effect.void;
        }
        yield* requireIdleRoute(routeId);
        const updated = yield* sql`update symmy_integration.job_routes
          set fixture_ids=${route.fixtureIds}::text[], fixture_plan=${sql.json(route.encoded)}
          where tenant_id=${tenantId} and route_id=${routeId} and change_token=${stored.changeToken} and active=true
          returning change_token as "changeToken"`;
        const [written] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ changeToken: Schema.Int })]))(
          updated,
        ).pipe(Effect.mapError(() => fail('A customer group membership route was not brought to its ERP route')));
        if (written.changeToken === stored.changeToken) {
          return yield* fail('The customer group membership route change token did not advance');
        }
        yield* sql`insert into symmy_integration.route_enrollment_records
          (tenant_id,legal_entity_id,route_id,route_key,route_revision,change_token,change,
            previous_change_token,previous_revision,stated_operator_ref,reason)
          select tenant_id,legal_entity_id,route_id,route_key,route_revision,change_token,'replace',
            ${stored.changeToken},route_revision,${routeAttribution},${membershipRouteReason}
          from symmy_integration.job_routes where tenant_id=${tenantId} and route_id=${routeId}`;
        return yield* Effect.void;
      },
    );
    const receipts: { outcome: string; routeId: string; routeKey: string }[] = [];
    for (const request of routes) {
      const inventory = symmyRouteInventoryOf(request.routeKey);
      if (Option.isNone(inventory)) {
        return yield* fail(`No production inventory for ${request.routeKey}`);
      }
      const refusals = symmyRouteRequestRefusals(request, inventory.value);
      if (refusals.length > 0) {
        return yield* fail(refusals.map(({ code, detail }) => `${code}: ${detail}`).join('; '));
      }
      // Initialize, or bring this bootstrap's own earlier route to an extended configuration; nothing else is updated.
      // These are administrator enrollment records, never forged owner Action receipts.
      const planned = symmyPlannedRouteRow(request);
      const encoded = yield* Schema.encodeEffect(SymmyRouteExecutionConfigurationSchema)(request.configuration);
      const policy = request.lifecyclePolicy ?? null;
      const { selector } = request.configuration;
      // The internal-only membership route an earlier release enrolled, or the database materialized, for this group.
      const legacyMembership =
        request.routeKey === 'customerGroupCustomersBatch' && selector?.target !== undefined
          ? yield* Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)(
              symmyDemoLegacyMembershipConfiguration({
                groupId: selector.target.resourceId,
                recordId: selector.source.sourceRecordId,
              }),
            ).pipe(Effect.flatMap(Schema.encodeEffect(SymmyRouteExecutionConfigurationSchema)))
          : undefined;
      const changes = yield* changesCustomersRoute(request, encoded);
      yield* sql.withTransaction(
        Effect.gen(function* initializeRoute() {
          if (changes) {
            // An admission that reads the route before its change and locks it after is refused. An Action admits under
            // the Tenant lock until it commits, so the change takes that lock first: an admission runs wholly before or
            // after it. An unchanged boot holds nothing up.
            yield* sql`select 1 from core.tenants where tenant_id=${tenantId} for no key update`;
          }
          if (request.routeKey === 'customersBatch') {
            const lock = `integration.symmy.executor-workloads:${tenantId}`;
            yield* sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`;
          }
          yield* sql`select pg_advisory_xact_lock(hashtextextended(
          ${symmyRouteEnrollmentLockKey(request)},0))`;
          const peers = yield* sql`select route_id from symmy_integration.job_routes
          where tenant_id=${tenantId} and principal_id=${existing.principalId}
            and route_key=${request.routeKey} and route_code is not distinct from ${planned.routeCode}::text
            and route_id<>${request.routeId} and active=true`;
          if (peers.length > 0) {
            return yield* fail(
              `An existing ${request.routeKey} already holds this source selector; no second company route was created`,
            );
          }
          if (mode === 'apply') {
            yield* sql`insert into symmy_integration.job_routes
          (tenant_id,legal_entity_id,principal_id,route_id,route_key,route_code,route_revision,
            mapping_version,fixture_ids,fixture_plan,lifecycle_policy,active)
          values(${tenantId},${legalEntityId},${existing.principalId},${request.routeId},${request.routeKey},
            ${planned.routeCode},${revision},${revision},${planned.fixtureIds},
            ${sql.json(encoded)},${policy === null ? null : sql.json(policy)},true) on conflict do nothing`;
            // The retention the route pins is recorded with it; a recorded policy revision is never rewritten.
            for (const retention of symmyDemoCustomerRetentionPolicies()) {
              yield* sql`insert into symmy_integration.route_retention_policies
            (tenant_id,route_id,policy_id,revision,governance_legal_entity_id,target_legal_entity_id,retention_ms,
              route_family)
            select tenant_id,route_id,${retention.policyId}::text,${retention.revision}::text,
              ${retention.governanceLegalEntityId}::uuid,${retention.targetLegalEntityId}::uuid,
              ${retention.retentionMs}::bigint,${retention.routeFamily}::text
            from symmy_integration.job_routes where tenant_id=${retention.tenantId} and route_id=${retention.routeId}
            on conflict do nothing`;
            }
            // A route this bootstrap enrolled before the configuration gained operations is brought to it, as the
            // exchange authority appends its operations: in place, at the stored change token, with a replace record.
            // A route an operator enrolled or changed (any enrollment record not this bootstrap's) is never replaced.
            const storedRows = yield* sql`select change_token as "changeToken", fixture_plan as "configuration"
            from symmy_integration.job_routes
            where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and principal_id=${existing.principalId}
              and route_id=${request.routeId} and route_key=${request.routeKey}
              and route_code is not distinct from ${planned.routeCode}::text
              and route_revision=${revision} and mapping_version=${revision} and active=true
              and fixture_ids=${planned.fixtureIds}::text[]
              and lifecycle_policy is not distinct from ${policy === null ? null : sql.json(policy)}::jsonb
              and fixture_plan<>${sql.json(encoded)}::jsonb
              and not exists(select 1 from symmy_integration.route_enrollment_records r
                where r.tenant_id=job_routes.tenant_id and r.route_id=job_routes.route_id
                  and r.stated_operator_ref<>${routeAttribution})
            for update`;
            const [stored] = yield* Schema.decodeUnknownEffect(
              Schema.Array(Schema.Struct({ changeToken: Schema.Int, configuration: Schema.Unknown })),
            )(storedRows);
            const storedConfiguration = decodeSymmyDemoRouteConfiguration(stored?.configuration);
            const plannedConfiguration = decodeSymmyDemoRouteConfiguration(encoded);
            if (
              stored !== undefined &&
              Option.isSome(storedConfiguration) &&
              Option.isSome(plannedConfiguration) &&
              symmyDemoRouteConfigurationExtends(storedConfiguration.value, plannedConfiguration.value)
            ) {
              yield* extendRoute(request, stored.changeToken, encoded);
            }
            if (legacyMembership !== undefined) {
              yield* upgradeLegacyMembershipRoute(request.routeId, {
                encoded,
                fixtureIds: planned.fixtureIds,
                legacy: legacyMembership,
                policy,
                routeCode: planned.routeCode,
              });
            }
          }
          const retentionRefusals = symmyRetentionRefusals(request, yield* storedRetention(request.routeId));
          if (retentionRefusals.length > 0) {
            return yield* fail(retentionRefusals.map(({ code, detail }) => `${code}: ${detail}`).join('; '));
          }
          const observed = yield* sql`select route_id as "routeId" from symmy_integration.job_routes
        where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and principal_id=${existing.principalId}
          and route_id=${request.routeId} and route_key=${request.routeKey}
          and route_code is not distinct from ${planned.routeCode}::text
          and route_revision=${revision} and mapping_version=${revision} and active=true
          and fixture_ids=${planned.fixtureIds}::text[] and fixture_plan=${sql.json(encoded)}::jsonb
          and lifecycle_policy is not distinct from ${policy === null ? null : sql.json(policy)}::jsonb`;
          yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ routeId: DemoRouteIdSchema })]))(
            observed,
          ).pipe(
            Effect.mapError(() =>
              fail(`Existing ${request.routeKey} enrollment differs; no route or epoch was replaced`),
            ),
          );
          if (request.routeKey === 'customersBatch') {
            const workers = yield* executor.transaction((transaction) =>
              selectWorkloadExecutors(transaction, {
                enrollmentMode: 'system',
                executorJobKey: symmyWorker,
                legalEntityId,
                tenantId,
                workloadKey: symmyWorker,
              }),
            );
            const [worker] = workers;
            if (worker === undefined || workers.length !== 1) {
              return yield* fail('Buyer VAT requires exactly one active Symmy job executor');
            }
            const revoked = yield* sql`select 1 from core.access_workload_bindings b
              left join core.access_workload_company_bindings c
                on c.tenant_id=b.tenant_id and c.workload_binding_id=b.binding_id and c.legal_entity_id=${legalEntityId}
              where b.tenant_id=${tenantId} and b.principal_id=${worker.principalId} and b.workload_key=${buyerVatWorkload}
                and (b.status<>'active' or c.status<>'active') limit 1`;
            if (revoked.length > 0) {
              return yield* fail('Buyer VAT executor enrollment was revoked; bootstrap cannot restore it');
            }
            yield* enrollCustomerWorkloadBindings([{ key: buyerVatWorkload, principalId: worker.principalId }]);
          }
          return yield* Effect.void;
        }),
      );
      receipts.push({ outcome: 'verified', routeId: request.routeId, routeKey: request.routeKey });
    }
    const configuredBindings = yield* Config.schema(
      Schema.fromJsonString(Schema.Array(PartyBindingSchema)),
      'ONTOS_PARTY_CLIENT_SOURCE_BINDINGS',
    ).pipe(Config.withDefault([]));
    const environment = symmyDemoCustomerEnvironment(
      identities,
      yield* readSymmyDemoErpMembershipDecisionKey,
      configuredBindings,
    );
    const contexts = yield* Config.schema(
      Schema.fromJsonString(Schema.Array(SourceProcessingContextSchema)),
      'ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS',
    ).pipe(Config.withDefault([]));
    const personalContexts = contexts.filter(
      (context) =>
        context.tenantId === tenantId &&
        context.legalEntityId === legalEntityId &&
        context.request.source?.routeRef === SYMMY_DEMO_CUSTOMERS_ROUTE,
    );
    // A person (and a contact or address of any customer) is admitted only as a Privacy subject under a standing
    // source-processing authorization of the customers route, and a group member under one of the membership source.
    // The owner decided this processing is authorized on every environment (2026-12-17), so the bootstrap records both
    // authorizations; a boot that cannot fails.
    const [tenantOwner] = yield* sql`select principal_id as "principalId" from core.access_memberships
      where tenant_id=${tenantId} and kind='owner' and status='active'
      order by valid_from, principal_id limit 1`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ principalId: PrincipalIdSchema })))),
    );
    if (tenantOwner === undefined) {
      return yield* fail('The AKROS tenant has no active owner to record the customer Privacy authorization');
    }
    const privacyInput = {
      commerceWriterPrincipalId: commerce.principalId,
      governancePrincipalId: tenantOwner.principalId,
      integrationPrincipalId: existing.principalId,
      legalEntityId,
      privacyReceiverPrincipalId: identities.privacyReceiverId,
      tenantId,
    };
    const ensurePrivacy = (spec: Parameters<typeof ensureSymmyDemoPrivacyAuthority>[1]) =>
      ensureSymmyDemoPrivacyAuthority(privacyInput, spec, mode).pipe(
        Effect.mapError((failure) =>
          Schema.is(SymmyDemoPrivacyAuthorityError)(failure) ? fail(failure.reason) : failure,
        ),
      );
    const privacyAuthority = yield* ensurePrivacy(
      symmyDemoCustomerPrivacyAuthority({ ...privacyInput, issuer, namespace, routeId: SYMMY_DEMO_CUSTOMERS_ROUTE }),
    );
    const membershipPrivacyAuthority = yield* ensurePrivacy(
      symmyDemoMembershipPrivacyAuthority({
        ...privacyInput,
        issuer,
        namespace: SYMMY_DEMO_MEMBERSHIP_NAMESPACE,
        routeId: SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
      }),
    );
    // The boot self-check: the questions the runtime asks of every documented customer, through its own rules. Any
    // answer that would refuse one fails this stage by its gate, and the release with it (`app-boot-stages.sh verify`).
    const [customerRoute] = yield* sql`select fixture_plan as configuration from symmy_integration.job_routes
      where tenant_id=${tenantId} and route_id=${SYMMY_DEMO_CUSTOMERS_ROUTE} and active=true`;
    const activeAuthorizations = yield* sql`select authorization_record as record
      from privacy.source_processing_authorizations
      where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and lifecycle='ACTIVE'
        and source_issuer=${issuer} and source_namespace=${namespace}
        and source_route_ref=${SYMMY_DEMO_CUSTOMERS_ROUTE}`;
    const sourceSyncPolicies = yield* sql`select policy_record as record from privacy.demo_source_processing_policies
      where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and policy_id=${sourceSyncPolicy.policyId}`;
    const authorizationRecords = activeAuthorizations.map((row) => row['record']);
    const dated = yield* readSymmyDemoAuthorityDates(sql, {
      activeAuthorizations: authorizationRecords,
      integrationPrincipalId: existing.principalId,
      legalEntityId,
      tenantId,
    });
    const now = yield* DateTime.now;
    const core = yield* CoreDatabase;
    const readiness = yield* core.executor.transaction((transaction) =>
      checkSymmyDemoCustomerImportReadiness(transaction, {
        activeAuthorizations: authorizationRecords,
        dated,
        integrationPrincipalId: existing.principalId,
        legalEntityId,
        now,
        privacyReceiverPrincipalId: identities.privacyReceiverId,
        route: {
          configuration: customerRoute?.['configuration'],
          issuer,
          namespace,
          routeId: SYMMY_DEMO_CUSTOMERS_ROUTE,
        },
        sourceSyncPolicies: sourceSyncPolicies.map((row) => row['record']),
        tenantId,
      }),
    );
    if (readiness.length > 0) {
      return yield* fail(`customer-import-readiness: ${readiness.join('; ')}`);
    }
    return {
      environment,
      exactPersonalDataContexts: personalContexts.length,
      identities,
      membershipPrivacyAuthority,
      privacyAuthority,
      readyForSourceSync: true,
      receipts,
      retention: symmyDemoCustomerRetentionRefs(),
      sourceProcessingAuthority: 'SOURCE_SYNC_PROCESSING_POLICY' as const,
    };
  },
);

const EnrollmentOutputSchema = Schema.fromJsonString(
  Schema.Struct({
    mode: Schema.Literal('enroll'),
    registered: Schema.Number,
    unchanged: Schema.Number,
  }),
);
const EnvironmentOutputSchema = Schema.fromJsonString(
  Schema.Struct({
    ONTOS_COMMERCE_ERP_MEMBERSHIP_DECISION_KEY: Schema.String,
    ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: Schema.String,
    ONTOS_PARTY_REGISTER_ENRICHMENT: Schema.String,
    ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: Schema.Literal('true'),
  }),
);
const command = Command.make(
  'symmy-demo-customer-authority',
  { mode: Flag.Literals('mode', ['apply', 'verify', 'environment', 'enroll']).pipe(Flag.withDefault('verify')) },
  ({ mode }) => {
    if (mode === 'enroll') {
      return ensureSymmyDemoCustomerInternalWorkloads.pipe(
        Effect.flatMap((counts) => Schema.encodeEffect(EnrollmentOutputSchema)({ mode: 'enroll', ...counts })),
        Effect.flatMap(Console.log),
      );
    }
    if (mode === 'environment') {
      return readSymmyDemoCustomerEnvironment.pipe(
        Effect.flatMap(({ environment }) => Schema.encodeEffect(EnvironmentOutputSchema)(environment)),
        Effect.flatMap(Console.log),
      );
    }
    return bootstrapSymmyDemoCustomerAuthority(mode).pipe(
      Effect.flatMap((result) =>
        Console.log({
          membershipPrivacyAuthority: result.membershipPrivacyAuthority,
          mode,
          privacyAuthority: result.privacyAuthority,
          routes: result.receipts.map(({ outcome, routeId, routeKey }) => ({ outcome, routeId, routeKey })),
          sourceProcessingAuthority: result.sourceProcessingAuthority,
        }),
      ),
      // A refusal of this bootstrap names its own reason; anything else (SQL, owner calls) stays unnamed.
      Effect.mapError((failure) =>
        Schema.is(SymmyDemoCustomerAuthorityError)(failure)
          ? failure
          : fail(
              'AKROS customer authority bootstrap did not converge; inspect retention, workloads and existing owner policy',
            ),
      ),
    );
  },
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(command.pipe(Command.provide(SymmyDemoCustomerAuthorityLive)), { version: '1.0.0' }).pipe(
      Effect.tapError((failure) =>
        Console.error(
          `[symmy-demo-customer-authority] failed: ${
            Schema.is(SymmyDemoCustomerAuthorityError)(failure)
              ? failure.reason
              : 'AKROS customer authority unavailable'
          }`,
        ),
      ),
      Effect.provide(NodeServices.layer),
    ),
  );
}
