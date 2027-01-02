/**
 * The boot self-check of the AKROS customer import: after the customer authority bootstrap provisioned the route, the
 * executors and the Privacy authorization, it asks the questions the runtime asks of a customer import, through the
 * same rules, and fails the boot stage naming every answer that would refuse one. It writes nothing.
 *
 * - Route coverage: the operations every documented customer shape plans (a person and an organization, each with a
 *   contact and an address) are enrolled on the route's stored configuration, decided by the admission's own
 *   `enrolledCustomerSource`; a missing one refuses every such customer (`route_operation_not_enrolled`).
 * - Executors: every owner call the job worker makes for those operations and their reads selects exactly one executor
 *   by the gateway's own selection (`selectWorkloadExecutors`, in the mode the receiver enrolls for admission); a
 *   selected system executor of a company call is registered for the company, as the receiving gate requires. Zero or
 *   two refuse the call (`workload_binding_not_active`) and leave the job without its step.
 * - Privacy: the route has one ACTIVE source-processing authorization; it admits the customer record and its child
 *   records as the integration's subject (`sourceIntakeAdmissionAllows`, the subject admission Action's rule) and grants
 *   the intake use to both identities the eligibility Read checks (`sourceProcessingGrantFor` for the native receiver
 *   and the integration's key). Without the receiver every contact and address is AUTHORITY_NOT_CURRENT.
 * - Time: everything above is evaluated at the boot's `now`, and every dated record the import depends on (the source
 *   sync policy when it is active, the authorization's purpose version, legal basis, controller assignment and
 *   applicability policies, the integration's access assignments) must be in force now and must not end within
 *   {@link symmyDemoAuthorityHorizonDays} days. One that does fails the boot naming it and its end
 *   (`authority_not_current`, `authority_ending_soon`), so an authority never lapses silently between two releases.
 */
import type { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { DateTime, Duration, Effect, Option, Result, Schema } from 'effect';

import {
  SourceSyncProcessingPolicySchema,
  sourceSyncProcessingPolicyIsCurrent,
} from '@app/privacy-contracts/domain/source-sync-processing-policy';

import { selectWorkloadExecutors } from '../../packages/core-runtime/src/access/workloads/workload-executors.ts';
import type { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import {
  SymmyCustomerSourceIntakeConsumerModule,
  SymmyCustomerSourceIntakeOperation,
} from '@app/privacy-contracts/source-processing-eligibility';
import { commerceCustomerContextExecutorEnrollments } from '../../verticals/commerce-customer-context/src/registered-workload-calls.ts';
import { partyRegistryExecutorEnrollments } from '../../verticals/party-registry/src/registered-workload-calls.ts';
import { privacyExecutorEnrollments } from '../../verticals/privacy/src/registered-workload-calls.ts';
import { sourceSyncOperations } from '../../verticals/privacy/src/api/source-processing-eligibility.read.ts';
import {
  SourceProcessingAuthorizationSchema,
  sourceIntakeAdmissionAllows,
  sourceProcessingGrantFor,
} from '../../verticals/privacy/shared/domain/privacy-source-processing-authorization.ts';
import { SymmyCustomerRowsSchema } from '../../verticals/symmy-integration/shared/domain/symmy-customer-batch.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../verticals/symmy-integration/shared/domain/symmy-job-execution.ts';
import { symmyRouteInventoryOf } from '../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts';
import {
  enrolledCustomerSource,
  symmyCustomerPlannedOperations,
} from '../../verticals/symmy-integration/src/persistence/symmy-customer-plan.ts';
import { symmyIntegrationRegisteredWorkloadCalls } from '../../verticals/symmy-integration/src/registered-workload-calls.ts';

type Transaction = Parameters<Parameters<CoreDatabase['Service']['executor']['transaction']>[0]>[0];

const symmyWorker = 'integration.symmy.execute-symmy-job';

/** Every documented kind of customer at once: what a route must enroll so that no documented customer is refused. */
export const symmyDemoDocumentedCustomers = Schema.decodeUnknownEffect(SymmyCustomerRowsSchema)([
  {
    addresses: [
      {
        postalAddress: { addressLine1: 'Readiness 1', city: 'Readiness', countryCode: 'CZ', postalCode: '11000' },
        purposes: ['BILLING'],
      },
    ],
    contacts: [{ preferred: true, type: 'EMAIL', value: 'readiness@example.com' }],
    customerId: 'readiness-person',
    firstName: 'Readiness',
    kind: 'PERSON',
    lastName: 'Person',
    officialIdentifiers: [],
  },
  {
    addresses: [
      {
        postalAddress: { addressLine1: 'Readiness 2', city: 'Readiness', countryCode: 'CZ', postalCode: '11000' },
        purposes: ['DELIVERY'],
      },
    ],
    businessName: 'Readiness organization',
    contacts: [{ preferred: false, type: 'PHONE', value: '+420 555 000 000' }],
    customerId: 'readiness-organization',
    kind: 'ORGANIZATION',
    officialIdentifiers: [{ identifierType: 'ICO', value: '12345679' }],
    priceGroupCode: 'READINESS',
    vatPayer: false,
  },
]);
type DocumentedCustomers = Effect.Success<typeof symmyDemoDocumentedCustomers>;

interface ReceiverEnrollment {
  readonly uses: readonly string[];
  readonly workloadKey: string;
}
const receiverEnrollments = new Map<string, readonly ReceiverEnrollment[]>([
  ['commerce-customer-context', commerceCustomerContextExecutorEnrollments],
  ['party-registry', partyRegistryExecutorEnrollments],
  ['privacy', privacyExecutorEnrollments],
  // TAX accepts only the system executor of the Symmy job, never a company service.
  ['tax', []],
]);

/** The owner calls the job worker makes for a customer: each planned operation and the reads its adapter makes. */
export const symmyDemoCustomerWorkerCalls = (customers: DocumentedCustomers) => {
  const planned = symmyCustomerPlannedOperations(customers);
  const inventory = Option.getOrUndefined(symmyRouteInventoryOf('customersBatch'));
  const reads = (inventory?.operations ?? []).flatMap((operation) =>
    operation.caller === 'executor' &&
    planned.some(
      ({ entrypointKey, moduleId }) => entrypointKey === operation.entrypointKey && moduleId === operation.moduleId,
    )
      ? (operation.reads ?? []).map(({ entrypointKey }) => entrypointKey)
      : [],
  );
  const entrypoints = new Set([...planned.map(({ entrypointKey }) => entrypointKey), ...reads]);
  return symmyIntegrationRegisteredWorkloadCalls.flatMap((call) =>
    'workerKey' in call &&
    call.workerKey === symmyWorker &&
    !('recoveryOf' in call) &&
    !('allowRecoverySource' in call) &&
    entrypoints.has(call.entrypointKey)
      ? [
          {
            audience: call.audience,
            company: call.legalEntityScope !== 'forbidden',
            entrypointKey: call.entrypointKey,
            workloadKey: call.workloadKey,
          },
        ]
      : [],
  );
};

const enrollmentModeOf = (audience: string, workloadKey: string) =>
  Option.fromUndefinedOr(receiverEnrollments.get(audience)).pipe(
    Option.map((enrollments) =>
      enrollments.some((entry) => entry.workloadKey === workloadKey && entry.uses.includes('admission'))
        ? ('system-or-canonical-company-service' as const)
        : ('system' as const),
    ),
  );

/** Why one worker workload would be refused, as the gateway's selection and the receiving company gate answer. */
const executorRefusal = Effect.fn('SymmyDemoCustomerReadiness.executor')(function* executorRefusal(
  transaction: Transaction,
  input: { readonly legalEntityId: string; readonly tenantId: string },
  workload: { readonly audience: string; readonly company: boolean; readonly workloadKey: string },
) {
  const { audience, company, workloadKey } = workload;
  const enrollmentMode = enrollmentModeOf(audience, workloadKey);
  if (Option.isNone(enrollmentMode)) {
    return Option.some(`workload_binding_not_active: ${workloadKey} has no known receiver enrollment of ${audience}`);
  }
  const executors = yield* selectWorkloadExecutors(transaction, {
    enrollmentMode: enrollmentMode.value,
    executorJobKey: symmyWorker,
    legalEntityId: input.legalEntityId,
    tenantId: input.tenantId,
    workloadKey,
  });
  const [executor] = executors;
  if (executors.length !== 1 || executor === undefined) {
    return Option.some(
      `workload_binding_not_active: ${String(executors.length)} executors of ${workloadKey} (mode ${enrollmentMode.value})`,
    );
  }
  if (!company) {
    return Option.none<string>();
  }
  const registered = yield* transaction.execute(
    sql`select 1 from core.access_workload_bindings b
      join core.access_workload_company_bindings cb on cb.tenant_id=b.tenant_id
        and cb.workload_binding_id=b.binding_id and cb.status='active'
        and cb.legal_entity_id=${input.legalEntityId}::uuid
      where b.tenant_id=${input.tenantId}::uuid and b.principal_id=${executor.principalId}::uuid
        and b.workload_key=${workloadKey} and b.status='active' and b.incarnation=${executor.bindingIncarnation}::uuid`,
    'objects',
  );
  return registered.length === 1
    ? Option.none<string>()
    : Option.some(`workload_unbound: the executor of ${workloadKey} is not registered for the company`);
});

/** How far ahead the boot looks: an authority of the import that ends sooner fails the boot. */
export const symmyDemoAuthorityHorizonDays = 30;

/** One dated record the import depends on, by the name the boot failure reports. No `endsAt`: open-ended. */
export interface SymmyDemoDatedAuthority {
  readonly effectiveFrom: DateTime.Utc;
  readonly endsAt: Option.Option<DateTime.Utc>;
  readonly name: string;
}

/** Every dated record that is not in force at `now` or ends within the horizon, by name and date. */
export const symmyDemoAuthorityDateRefusals = (dated: readonly SymmyDemoDatedAuthority[], now: DateTime.Utc) => {
  const horizon = DateTime.addDuration(now, Duration.days(symmyDemoAuthorityHorizonDays));
  return dated.flatMap(({ effectiveFrom, endsAt, name }) => {
    if (DateTime.isGreaterThan(effectiveFrom, now)) {
      return [`authority_not_current: ${name} is effective only from ${DateTime.formatIso(effectiveFrom)}`];
    }
    if (Option.isNone(endsAt)) {
      return [];
    }
    const end = DateTime.formatIso(endsAt.value);
    if (!DateTime.isGreaterThan(endsAt.value, now)) {
      return [`authority_not_current: ${name} ended at ${end}`];
    }
    return DateTime.isGreaterThan(endsAt.value, horizon)
      ? []
      : [`authority_ending_soon: ${name} ends at ${end}, within ${String(symmyDemoAuthorityHorizonDays)} days`];
  });
};

/**
 * The source sync policy as Privacy loads it: a record that does not decode makes Privacy refuse every request of the
 * company, an active one is dated, an inactive one answers nothing (the authorization decides) and is not dated.
 */
export const symmyDemoSourceSyncPolicyDates = (records: readonly unknown[], now: DateTime.Utc) => {
  const refusals: string[] = [];
  const dated: SymmyDemoDatedAuthority[] = [];
  for (const record of records) {
    const policy = Schema.decodeUnknownOption(SourceSyncProcessingPolicySchema)(record);
    if (Option.isNone(policy)) {
      refusals.push('privacy_authority_not_current: the source sync policy does not decode, Privacy refuses with it');
    } else if (policy.value.active) {
      const name = `source sync policy ${policy.value.policyId}`;
      dated.push({
        effectiveFrom: DateTime.makeUnsafe(policy.value.effectiveFrom),
        endsAt: Option.fromNullOr(policy.value.validUntil).pipe(Option.map((end) => DateTime.makeUnsafe(end))),
        name,
      });
      if (!sourceSyncProcessingPolicyIsCurrent(policy.value, DateTime.formatIso(now))) {
        refusals.push(`privacy_authority_not_current: ${name} is not current`);
      }
    }
  }
  return { dated, refusals };
};

const partyRegistry = 'party.registry';
/** The source-privacy operation each Party write and the price class of the customer plan ask Privacy for. */
const privacyUseOf = new Map<string, readonly [consumer: keyof typeof sourceSyncOperations, operation: string]>([
  ['commerce.customer-context.assign-counterparty-price-group', ['commerce.customer-context', 'PRICE_GROUP_ASSIGN']],
  ['party.registry.add-contact-point', [partyRegistry, 'ADD_CONTACT_POINT']],
  ['party.registry.counterparty-customer-onboard', [partyRegistry, 'ONBOARD_COUNTERPARTY_CUSTOMER']],
  ['party.registry.create-party', [partyRegistry, 'CREATE']],
  ['party.registry.update-party', [partyRegistry, 'UPDATE']],
]);

/**
 * With an active source-sync policy every Party write and the price class of the import are decided by it: a write it
 * does not answer is refused (403, client_source_privacy_denied or customer_price_group_source_privacy_denied) and its
 * customer ends completed_partial. Each such write, by name.
 */
export const symmyDemoSourceSyncUncoveredWrites = (
  plannedEntrypointKeys: readonly string[],
  answered: Readonly<Record<keyof typeof sourceSyncOperations, readonly string[]>> = sourceSyncOperations,
) =>
  [...new Set(plannedEntrypointKeys)].flatMap((entrypointKey) => {
    const use = privacyUseOf.get(entrypointKey);
    if (use === undefined) {
      return [];
    }
    const [consumer, operation] = use;
    return answered[consumer].includes(operation)
      ? []
      : [`privacy_use_refused: the source sync policy does not answer ${entrypointKey} (${operation})`];
  });

const DatedRowsSchema = Schema.Array(
  Schema.Struct({
    effectiveFrom: Schema.DateTimeUtcFromDate,
    endsAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromDate),
    name: Schema.String,
  }),
);

/**
 * The dated records the import depends on, read as the runtime reads them: for each ACTIVE authorization of the route
 * its purpose version, legal basis, controller assignments and applicability policies, and the integration's ACTIVE
 * access assignments.
 */
export const readSymmyDemoAuthorityDates = Effect.fn('SymmyDemoCustomerReadiness.dates')(function* dates(
  client: PgClient.PgClient,
  input: {
    readonly activeAuthorizations: readonly unknown[];
    readonly integrationPrincipalId: string;
    readonly legalEntityId: string;
    readonly tenantId: string;
  },
) {
  const rows: unknown[] = [];
  for (const record of input.activeAuthorizations) {
    const authorization = Schema.decodeUnknownOption(SourceProcessingAuthorizationSchema)(record);
    if (Option.isNone(authorization)) {
      continue;
    }
    const { legalBasisAssignmentRef, responsibilityAssignmentRefs, scopeTemplate } = authorization.value;
    const { scopeId, scopeType } = scopeTemplate.processingScopeRef;
    const scopeKey = `${scopeType}:${scopeId}:${scopeTemplate.operation}`;
    const scoped = client`tenant_id=${input.tenantId} and legal_entity_id=${input.legalEntityId}`;
    rows.push(
      ...(yield* client`select 'purpose version '||purpose_version_id as name, effective_from as "effectiveFrom",
          effective_to as "endsAt" from privacy.purpose_versions
          where ${scoped} and purpose_version_id=${scopeTemplate.purposeVersionId}`),
      ...(yield* client`select 'legal basis '||assignment_ref as name, effective_from as "effectiveFrom",
          effective_to as "endsAt" from privacy.legal_basis_assignments
          where ${scoped} and assignment_ref=${legalBasisAssignmentRef.resourceId}`),
      ...(yield* client`select 'controller assignment '||assignment_ref as name, effective_from as "effectiveFrom",
          effective_to as "endsAt" from privacy.responsibility_assignments
          where ${scoped} and assignment_ref in ${client.in(responsibilityAssignmentRefs.map(({ resourceId }) => resourceId))}`),
      ...(yield* client`select 'applicability policy '||policy_key as name, effective_from as "effectiveFrom",
          effective_to as "endsAt" from privacy.applicability_policies
          where ${scoped} and scope_key=${scopeKey}`),
    );
  }
  rows.push(
    ...(yield* client`select 'access assignment '||incarnation_id||' of the integration' as name,
        valid_from as "effectiveFrom", valid_until as "endsAt" from core.access_assignments
        where tenant_id=${input.tenantId} and principal_id=${input.integrationPrincipalId} and status='active'`),
  );
  const dated: readonly SymmyDemoDatedAuthority[] = yield* Schema.decodeUnknownEffect(DatedRowsSchema)(rows);
  return dated;
});

/** What the self-check reads of the provisioned environment. */
export interface SymmyDemoCustomerReadinessInput {
  /** The ACTIVE source-processing authorization records of the customers route, as Privacy stores them. */
  readonly activeAuthorizations: readonly unknown[];
  /** The dated records the import depends on, other than the source sync policy (see {@link readSymmyDemoAuthorityDates}). */
  readonly dated: readonly SymmyDemoDatedAuthority[];
  readonly integrationPrincipalId: string;
  readonly legalEntityId: string;
  /** The instant the boot evaluates at: the runtime decides every customer at its own now. */
  readonly now: DateTime.Utc;
  readonly privacyReceiverPrincipalId: string;
  readonly route: {
    readonly configuration: unknown;
    readonly issuer: string;
    readonly namespace: string;
    readonly routeId: string;
  };
  /** The stored source sync policy records Privacy loads (zero or one). */
  readonly sourceSyncPolicies: readonly unknown[];
  readonly tenantId: string;
}

/** Every refusal the runtime would answer a documented customer with, by its gate; empty when none. */
export const checkSymmyDemoCustomerImportReadiness = Effect.fn('SymmyDemoCustomerReadiness.check')(function* check(
  transaction: Transaction,
  input: SymmyDemoCustomerReadinessInput,
) {
  const missing: string[] = [];
  yield* transaction.execute(
    sql`select set_config('ontos.tenant_id', ${input.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
    'objects',
  );

  const customers = yield* symmyDemoDocumentedCustomers;
  const template = Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)(input.route.configuration);
  if (Option.isNone(template)) {
    missing.push('route_operation_not_enrolled: the customers route configuration does not decode');
  } else {
    const enrolled = enrolledCustomerSource(customers, template.value);
    if (Result.isFailure(enrolled)) {
      missing.push(
        `route_operation_not_enrolled: ${enrolled.failure.map(({ entrypointKey }) => entrypointKey).join(', ')}`,
      );
    }
  }

  const workloads = new Map<string, { readonly audience: string; readonly company: boolean }>();
  for (const call of symmyDemoCustomerWorkerCalls(customers)) {
    const known = workloads.get(call.workloadKey);
    workloads.set(call.workloadKey, { audience: call.audience, company: (known?.company ?? false) || call.company });
  }
  for (const [workloadKey, workload] of workloads) {
    const refusal = yield* executorRefusal(transaction, input, { ...workload, workloadKey });
    if (Option.isSome(refusal)) {
      missing.push(refusal.value);
    }
  }

  const sync = symmyDemoSourceSyncPolicyDates(input.sourceSyncPolicies, input.now);
  missing.push(...sync.refusals, ...symmyDemoAuthorityDateRefusals([...sync.dated, ...input.dated], input.now));
  if (sync.dated.length > 0) {
    missing.push(
      ...symmyDemoSourceSyncUncoveredWrites(
        symmyCustomerPlannedOperations(customers).map(({ entrypointKey }) => entrypointKey),
      ),
    );
  }

  const [record] = input.activeAuthorizations;
  if (input.activeAuthorizations.length !== 1 || record === undefined) {
    missing.push(
      `privacy_authority_not_current: ${String(input.activeAuthorizations.length)} ACTIVE authorizations of the customers route`,
    );
    return missing;
  }
  const authorization = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)(record);
  const source = {
    issuer: input.route.issuer,
    namespace: input.route.namespace,
    recordType: 'CUSTOMER',
    routeRef: input.route.routeId,
  };
  if (
    !sourceIntakeAdmissionAllows(
      authorization,
      {
        authMethod: 'api_key',
        legalEntityId: input.legalEntityId,
        principalId: input.integrationPrincipalId,
        tenantId: input.tenantId,
      },
      {
        childSources: [source],
        consumerModuleId: SymmyCustomerSourceIntakeConsumerModule,
        operation: SymmyCustomerSourceIntakeOperation,
        source,
      },
    )
  ) {
    missing.push('privacy_subject_refused: the authorization does not admit a customer as the integration’s subject');
  }
  const use = {
    consumerModuleId: SymmyCustomerSourceIntakeConsumerModule,
    operation: SymmyCustomerSourceIntakeOperation,
    source,
    target: null,
  };
  for (const [identity, principal] of [
    ['native Privacy receiver', { authMethod: 'system', principalId: input.privacyReceiverPrincipalId }],
    ['integration key', { authMethod: 'api_key', principalId: input.integrationPrincipalId }],
  ] as const) {
    if (sourceProcessingGrantFor(authorization, use, principal) === undefined) {
      missing.push(`privacy_authority_not_current: the authorization grants the intake use to no ${identity}`);
    }
    // A customer group's membership batch reads each member's current profile, person or organization, as both.
    for (const kind of ['RETAIL_CUSTOMER_PROFILE', 'COUNTERPARTY_PURCHASING_PROFILE'] as const) {
      const memberRead = {
        consumerModuleId: 'commerce.customer-context',
        operation: 'customer-profile-source.read',
        partySourceReference: { source },
        source,
        target: { kind },
      };
      if (sourceProcessingGrantFor(authorization, memberRead, principal) === undefined) {
        missing.push(
          `privacy_authority_not_current: the authorization grants the ${kind} member read to no ${identity}`,
        );
      }
    }
  }
  return missing;
});
