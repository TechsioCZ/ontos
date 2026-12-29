import { ApplyCustomerGroupMembershipSourcePayloadSchema } from '@app/commerce-customer-context/api/apply-customer-group-membership-source-action';
import {
  CustomerGroupMembershipSourceReceiptNotFoundProblemSchema,
  CustomerGroupMembershipSourceReceiptRequestSchema,
} from '@app/commerce-customer-context/api/customer-group-membership-source-receipt';
import { executeCustomerGroupMembershipSourceReceiptWithAuthorization } from '@app/commerce-customer-context/api/customer-group-membership-source-receipt/client';
import { enrollCustomerProfileSourceReaderNativeFixture } from '@app/commerce-customer-context/testing/customer-profile-source-reader';
import { seedCustomerGroupMembershipSourceAuthority } from '@app/commerce-customer-context/testing/customer-group-membership-source-authority';
import { seedCustomerGroupSourceAuthority } from '@app/commerce-customer-context/testing/customer-group-source-authority';
import { observeCustomerGroupSourceNativeFixture } from '@app/commerce-customer-context/testing/customer-group-source-observation';
import { applyCustomerGroupMembershipSourceRequestIdentity } from '@app/commerce-customer-context/domain/native-action-request-identity';
import { isDatabaseGuardRefusal, registerSystemWorkload } from '@app/core-runtime';
import { computeActionRequestHash } from '@app/core-runtime/actions/canonical-value-hash';
import { OutboxWake, OutboxWakeLive } from '@app/core-runtime/outbox/worker';
import {
  awaitTestCoreOutboxMessageLock,
  CoreDatabase,
  matchTestCoreOutbox,
  testCoreDatabase,
} from '@app/core-runtime/testing/owner-evidence';
import { makeOwnedSymmySubmitWorkloadControlNative } from '@app/core-runtime/testing/workload-binding-native';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { ProcessingPurposeRefSchema } from '@app/privacy/resources/processing-purpose';
import {
  endSourceProcessingNativeGrant,
  retireSourceProcessingNativePurpose,
} from '@app/privacy/testing/source-processing-governance-native';
import { seedSourceProcessingNativeFixture } from '@app/privacy/testing/source-processing-native';
import { SymmyEffectIdSchema } from '@app/shared-contracts/symmy';
import { SystemWorkloadEnrollmentResponseSchema } from '@app/shell-super-app/api';
import { ManageSymmyRoutesActionIneligibleProblemSchema } from '@app/symmy-integration/api/manage-symmy-routes-action';
import { outboxTopic } from '@app/symmy-integration/outbox/integration-symmy-job-admitted-v1';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { encodeSymmySourceSelector } from '@app/symmy-integration/symmy-source-selector';
import {
  SymmyInternalExecutionPlanSchema,
  SymmyJobLifecyclePolicyRefSchema,
  SymmyRouteExecutionConfigurationSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { assert, expect, it } from 'effect-rstest';
import { PgClient } from '@effect/sql-pg';
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Match,
  Option,
  Redacted,
  Ref,
  Schema,
  Semaphore,
} from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  customerFixtureServices,
  makeSymmyC14CustomerFixture,
  observeCustomerFixtureUntil,
} from './support/symmy-c14-customer-assignment-fixture.mts';
import { customerFixtureUuid as uuid } from './support/symmy-c14-customer-native-authority.mts';
import { groupMembershipOccurrenceId, groupMembershipRecordId } from './support/symmy-c14-customer-public.mts';
import { customerWorkerKey, customerIntakeContext } from './support/symmy-c14-customer-rules.mts';
import { copyCustomersToForeignTenant } from './support/symmy-c14-foreign-tenant.mts';
import { nameGroupDefinitionRouteReader } from './support/symmy-c14-group-definition-reader.mts';
import { makeInternalMembershipPlan } from './support/symmy-c14-membership-plan.mts';
import { prepareManualMembershipNativeFixture } from './support/symmy-c14-membership-manual.mts';
import {
  issueMembershipFixtureRecovery,
  MembershipNativeInvocationSchema,
} from './support/symmy-c14-membership-recovery.mts';
import { membershipActionKey, membershipReceiptKey } from './support/symmy-c14-membership-rules.mts';
import { startProductWorker, SymmyC14ProductFixtureUnavailable } from './support/symmy-c14-product-runtime.mts';
import { makeMembershipOperator } from './support/symmy-membership-operator.mts';
import { internalSyncSource } from './support/symmy-c14-sync-plans.mts';

const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const governancePurpose = 'implementation-1096-registered-workload-gateway';
const commerceModuleId = 'commerce.customer-context' as const;
const receiptSchema = Schema.Struct({
  jobId: SymmyJobStatusResponseSchema.members[0].fields.jobId,
  status: Schema.Literal('queued'),
});
const uuidText = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('MembershipNativeReference'),
  Schema.decodeTo(Schema.String),
);
const effectSchema = Schema.Struct({
  effectId: Schema.toEncoded(SymmyEffectIdSchema),
  invocationId: Schema.OptionFromNullOr(uuidText),
  state: Schema.String,
});
const [membershipAssignmentSchema] = ApplyCustomerGroupMembershipSourcePayloadSchema.members;
const pinnedMembershipSchema = Schema.Struct({
  effectId: Schema.toEncoded(SymmyEffectIdSchema),
  payload: membershipAssignmentSchema,
});
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });
const symmyModuleKey = 'integration.symmy' as const;
const symmyAppId = 'symmy-integration';
const markPhase = (phase: string, since?: number) =>
  Effect.gen(function* markFixturePhase() {
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.logInfo({ elapsedMs: since === undefined ? 0 : now - since, phase });
    return now;
  });

// Two independent connections: the transaction holds its lock until the test releases the barrier.
const holdLock = Effect.fn('SymmyC14Membership.holdLock')(function* holdLock<E>(
  admin: PgClient.PgClient,
  lock: Effect.Effect<unknown, E>,
) {
  const acquired = yield* Deferred.make<number>();
  const release = yield* Deferred.make<boolean>();
  const held = yield* Effect.forkScoped(
    admin.withTransaction(
      Effect.gen(function* barrierTransaction() {
        yield* lock;
        const [holder] = yield* admin<{ pid: number }>`select pg_backend_pid() as pid`;
        assert.isDefined(holder);
        yield* Deferred.succeed(acquired, holder.pid);
        yield* Deferred.await(release);
      }),
    ),
  );
  const pid = yield* Effect.raceFirst(
    Deferred.await(acquired),
    Fiber.join(held).pipe(Effect.andThen(Effect.fail(unavailable('Barrier ended before taking lock')))),
  );
  return {
    pid,
    release: Deferred.succeed(release, true).pipe(Effect.andThen(Fiber.join(held))),
  };
});

it.live(
  'INTERNAL_C14 selected Group Membership route assigns the actual Retail profile and recovers its original native receipt',
  () =>
    Effect.scoped(
      Effect.gen(function* membershipConformance() {
        const fixture = yield* makeSymmyC14CustomerFixture({
          includeErpMembership: true,
          initializeScopes: ({ legalEntityId, principalId, runtime, tenantId }) =>
            testCoreDatabase.pipe(
              Effect.provideService(PgClient.PgClient, runtime),
              Effect.flatMap((core) =>
                writeTestTenantScopes(core, { legalEntityIds: [legalEntityId], principalId, tenantId }),
              ),
            ),
          recordId: 'symmy-customer:INTERNAL_C14_NAMED_PERSON',
        });
        const { admin, integration, isolated, legalEntityId, shell, systemId, tenantId } = fixture;
        const { environment } = fixture;
        const files = yield* FileSystem.FileSystem;
        const pinModes = [
          'customer_grant',
          'group_route',
          'membership_route',
          'first_group_route',
          'operator_release',
          'unpinned_release',
        ] as const;
        const startsWithRelease = (mode: (typeof pinModes)[number]) =>
          mode === 'operator_release' || mode === 'unpinned_release';
        const primaryWorkerSpecs = [
          { key: 'initial', label: 'INTERNAL_C14_SELECTED_MEMBERSHIP' },
          { key: 'denied', label: 'INTERNAL_C14_MEMBERSHIP_CURRENT_PRIVACY_DENIED' },
          ...pinModes.flatMap((mode) =>
            startsWithRelease(mode)
              ? [
                  { key: `exhausted:${mode}`, label: 'ERP_EXHAUSTED' },
                  { key: `recover:${mode}`, label: `ERP_PIN_ONLY_${mode}` },
                ]
              : [{ key: `pin:${mode}`, label: `ERP_PIN_ONLY_${mode}` }],
          ),
          { key: 'wrong', label: 'ERP_WRONG_KEY' },
        ] as const;
        const secondaryWorkerSpecs = [
          { key: 'fence', label: 'ERP_FENCE_SUCCESS', order: 0 },
          { key: 'original', label: 'ERP_ORIGINAL', order: 1 },
          { key: 'retry', label: 'ERP_RECLAIMED', order: 2 },
          { key: 'replacement', label: 'ERP_NEW_EXECUTOR', order: 3 },
        ] as const;
        const workerSpecs = [...primaryWorkerSpecs, ...secondaryWorkerSpecs] as const;
        const workerPermits = yield* Semaphore.make(1);
        const startSecondaryQueue = yield* Deferred.make<boolean>();
        const fenceTurn = yield* Deferred.make<boolean>();
        const originalTurn = yield* Deferred.make<boolean>();
        const retryTurn = yield* Deferred.make<boolean>();
        const replacementTurn = yield* Deferred.make<boolean>();
        const secondaryTurns = [fenceTurn, originalTurn, retryTurn, replacementTurn] as const;
        const warmWorker = (label: string) =>
          Effect.gen(function* warmProductWorker() {
            const gate = `${yield* files.makeTempDirectoryScoped({ prefix: 'INTERNAL_C14_MEMBERSHIP_WORKER_' })}/start`;
            const running = yield* Effect.forkScoped(
              startProductWorker(
                fixture.workerArtifact,
                {
                  ...environment,
                  ONTOS_C14_WORKER_CLAIM_OWNER: label,
                  ONTOS_C14_WORKER_START_GATE: gate,
                },
                fixture.moduleKey,
              ),
              { startImmediately: true },
            );
            return { gate, worker: yield* Fiber.join(running) };
          });
        const workerFibers = yield* Effect.all(
          workerSpecs.map((spec) =>
            Effect.forkScoped(
              Effect.gen(function* queueProductWorker() {
                if ('order' in spec) {
                  yield* Deferred.await(startSecondaryQueue);
                  const previous = secondaryTurns[spec.order - 1];
                  if (previous !== undefined) {
                    yield* Deferred.await(previous);
                  }
                  const result = yield* workerPermits.withPermits(1)(warmWorker(spec.label));
                  const turn = secondaryTurns[spec.order];
                  if (turn !== undefined) {
                    yield* Deferred.succeed(turn, true);
                  }
                  return result;
                }
                return yield* workerPermits.withPermits(1)(warmWorker(spec.label));
              }),
              { startImmediately: true },
            ),
          ),
        );
        const activateWorker = (key: (typeof workerSpecs)[number]['key']) =>
          Effect.gen(function* activateProductWorker() {
            const index = workerSpecs.findIndex((spec) => spec.key === key);
            const fiber = workerFibers[index];
            if (fiber === undefined) {
              return yield* Effect.die(`Unknown Membership worker ${key}`);
            }
            const { gate, worker } = yield* Fiber.join(fiber);
            yield* files.writeFileString(gate, 'release\n');
            return worker;
          });
        const manual = yield* prepareManualMembershipNativeFixture(fixture);
        expect(manual.membership.management).toEqual({ kind: 'MANUAL' });
        const operator = yield* makeMembershipOperator(fixture).pipe(Effect.provideService(PgClient.PgClient, admin));
        const groupRecordId = 'INTERNAL_C14_GROUP/source key:Žluťoučký';
        const selectedRouteCode = 'INTERNAL_C14_SELECTED_GROUP_ROUTE';
        // Both routes must share the logical source the registered Action chose for this company and integration.
        const groupRoute = yield* operator.manage({
          kind: 'enable',
          routeKey: 'customerGroupsBatch',
          settings: {
            retentionDays: 1,
            source: { issuerId: internalSyncSource.issuerId, sourceNamespace: internalSyncSource.namespace },
          },
        });
        expect(groupRoute.outcome).toBe('enrolled');
        const [groupConfiguration] = yield* admin`select fixture_plan from symmy_integration.job_routes
          where tenant_id=${tenantId} and route_id=${groupRoute.routeId} and active`.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Tuple([Schema.Struct({ fixture_plan: SymmyRouteExecutionConfigurationSchema })]),
            ),
          ),
        );
        const { sourceMappingVersion, sourceRouteId, sourceRouteRevision } = groupConfiguration.fixture_plan;
        assert.isDefined(sourceRouteId);
        assert.isDefined(sourceMappingVersion);
        assert.isDefined(sourceRouteRevision);
        const groupSource = {
          issuer: internalSyncSource.issuerId,
          mappingRevision: sourceMappingVersion,
          namespace: internalSyncSource.namespace,
          route: { id: sourceRouteId, revision: sourceRouteRevision },
        };
        // The memberships are managed by the source that sent the customers, so its customer ids name them.
        // A namespace reserved for ERP memberships: the Symmy ledger alone issues the orders of this source.
        const membershipSource = {
          issuer: fixture.sourceIdentity.issuer,
          namespace: 'erp-membership-v1:internal-membership-authority',
        };
        const manager = {
          factFamily: 'CUSTOMER_GROUP_MEMBERSHIP' as const,
          issuer: membershipSource.issuer,
          sourceNamespace: membershipSource.namespace,
          tenantId,
        };
        const groupDefinitionRoute = {
          active: true,
          issuer: groupSource.issuer,
          legalEntityId,
          mappingRevision: groupSource.mappingRevision,
          namespace: groupSource.namespace,
          principalId: systemId,
          routeId: sourceRouteId,
          routeRevision: groupSource.route.revision,
          tenantId,
        };
        yield* seedCustomerGroupSourceAuthority({
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          fixture: isolated,
          operatorPrincipalId: integration.issuerPrincipalId,
          operatorProviderUserId: shell.providerUserId,
          route: groupDefinitionRoute,
        });
        yield* seedCustomerGroupMembershipSourceAuthority({
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          fixture: isolated,
          operatorPrincipalId: integration.issuerPrincipalId,
          operatorProviderUserId: shell.providerUserId,
          route: {
            active: true,
            allowComplete: false,
            completenessContract: null,
            issuer: membershipSource.issuer,
            legalEntityId,
            principalId: systemId,
            routeId: sourceRouteId,
            routeRevision: groupSource.route.revision,
            sourceNamespace: membershipSource.namespace,
            tenantId,
          },
          worker: registerSystemWorkload({ jobKey: customerWorkerKey }),
        });
        // The same administrator names the API-key principal that reads definitions before admission.
        const commerce = fixture.ownerRuntimes.get('commerce-customer-context');
        assert.isDefined(commerce);
        yield* nameGroupDefinitionRouteReader({
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          administratorPrincipalId: integration.issuerPrincipalId,
          commerceBaseUrl: `http://127.0.0.1:${commerce.port}/commerce-customer-context-api`,
          compositionRevision: fixture.snapshot.composition.revision,
          readerPrincipalId: integration.principalId,
          route: groupDefinitionRoute,
          shell,
          writerConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
        });
        const client = yield* HttpClient.HttpClient;
        const headers = { 'x-api-key': Redacted.value(fixture.providerKey.secret) };
        const groupResponse = yield* client.post(`${shell.baseUrl}/api/symmy/v1/customer-groups/batch`, {
          body: yield* HttpBody.json({
            customerGroups: [
              {
                businessCode: 'INTERNAL_C14_MEMBERSHIP_GROUP',
                code: groupRecordId,
                description: 'Explicit internal native Membership classification',
                meaningKey: 'internal-c14.membership-classification',
                membershipCriteria: 'Explicitly named internal native customer profiles',
                name: 'Internal native Membership Group',
                purpose: 'Internal selected source classification',
              },
            ],
          }),
          headers: { ...headers, 'idempotency-key': 'INTERNAL_C14_MEMBERSHIP_GROUP_CREATE' },
        });
        if (groupResponse.status !== 200) {
          return yield* unavailable(
            `Actual native Group producer returned ${groupResponse.status}: ${yield* groupResponse.text}`,
          );
        }
        const groupResult = yield* groupResponse.json;
        expect(groupResult).toMatchObject({
          items: [{ code: groupRecordId, effects: [{ status: 'accepted_change' }], outcome: 'accepted' }],
        });
        const observationInput = {
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          legalEntityId,
          operatorPrincipalId: integration.issuerPrincipalId,
          operatorProviderUserId: shell.providerUserId,
          ownedDatabase: isolated,
          source: {
            issuer: groupSource.issuer,
            mappingRevision: groupSource.mappingRevision,
            namespace: groupSource.namespace,
            recordId: groupRecordId,
            route: groupSource.route,
          },
          tenantId,
        };
        const group = yield* observeCustomerGroupSourceNativeFixture(observationInput);
        if (Option.isNone(group)) {
          return yield* unavailable('The actual Group producer has no exact native source binding');
        }
        expect(group.value).toMatchObject({ revision: 1, state: 'ACTIVE' });
        for (const source of [
          { ...observationInput.source, namespace: 'INTERNAL_C14_DIFFERENT_NAMESPACE' },
          { ...observationInput.source, recordId: 'INTERNAL_C14_ABSENT_GROUP' },
          { ...observationInput.source, mappingRevision: 'INTERNAL_C14_WRONG_MAPPING' },
          { ...observationInput.source, route: { ...groupSource.route, revision: 'INTERNAL_C14_WRONG_REVISION' } },
        ]) {
          expect(Option.isNone(yield* observeCustomerGroupSourceNativeFixture({ ...observationInput, source }))).toBe(
            true,
          );
        }
        for (const invalid of [
          { ...observationInput, ownedDatabase: { ...isolated } },
          { ...observationInput, operatorPrincipalId: systemId },
        ]) {
          expect(yield* observeCustomerGroupSourceNativeFixture(invalid).pipe(Effect.isFailure)).toBe(true);
        }
        const removalOccurrenceId = yield* uuid;
        const effectiveAdmissions = admin<{ record_id: string; role: string; subject_id: string }>`select distinct
          a.source_record->>'recordId' as record_id, a.role, a.privacy_subject_id as subject_id
          from privacy.source_processing_admissions a
          where a.tenant_id=${tenantId} and a.legal_entity_id=${legalEntityId}
            and (a.symmy_invocation_id is null or exists (
              select 1 from core.action_invocations i
              join core.source_execution_fences f
                on f.tenant_id=i.tenant_id and f.admission_invocation_id=i.action_invocation_id
              where i.tenant_id=a.tenant_id and i.legal_entity_id=a.legal_entity_id
                and i.principal_id=a.symmy_principal_id and i.action_invocation_id=a.symmy_invocation_id
                and i.status='succeeded' and i.action_key='integration.symmy.admit-symmy-job'
                and i.committed_reply_json->>'kind'='result'
                and i.committed_reply_json->'encoded'->>'sourcePreparationId'=a.symmy_preparation_id::text
            ))
          order by role`;
        const subjectKinds = admin`select subject_kind from privacy.privacy_subjects
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId}`;
        const initialAdmissions = yield* effectiveAdmissions;
        expect(initialAdmissions).toHaveLength(1);
        const [rootCustomer] = initialAdmissions;
        assert.isDefined(rootCustomer);
        expect(rootCustomer).toMatchObject({ record_id: fixture.recordId, role: 'SUBJECT' });
        expect(Schema.is(Schema.String.check(Schema.isUUID()))(rootCustomer.subject_id)).toBe(true);
        const selector = {
          kind: 'CUSTOMER_GROUP' as const,
          source: {
            entityKind: 'CUSTOMER_GROUP',
            issuerId: groupSource.issuer,
            route: { integrationRouteId: sourceRouteId, tenantId },
            sourceNamespace: groupSource.namespace,
            sourceRecordId: groupRecordId,
          },
          target: group.value.groupRef,
        };
        const memberRoute = { routeCode: selectedRouteCode, routeKey: 'customerGroupCustomersBatch' } as const;
        const enable = {
          ...memberRoute,
          kind: 'enable',
          settings: {
            retentionDays: 1,
            selector,
            source: { issuerId: membershipSource.issuer, sourceNamespace: membershipSource.namespace },
          },
        } as const;
        const enrollment = yield* operator.manage(enable);
        expect(enrollment).toMatchObject({ ...memberRoute, outcome: 'enrolled' });
        const memberRouteId = enrollment.routeId;
        const [member] = yield* admin`select lifecycle_policy from symmy_integration.job_routes
          where tenant_id=${tenantId} and route_id=${memberRouteId} and active and fixture_ids=array['ERP_MEMBERSHIP_V1']`.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Tuple([Schema.Struct({ lifecycle_policy: SymmyJobLifecyclePolicyRefSchema })]),
            ),
          ),
        );
        const memberPolicy = member.lifecycle_policy;
        // The first pinned plan checks this occurrence before it is relied on for recovery.
        const membershipOccurrenceId = (idempotencyKey: string) =>
          groupMembershipOccurrenceId({
            groupId: group.value.groupRef.resourceId,
            idempotencyKey,
            itemKey: 'membership-0',
            routeId: memberRouteId,
          });
        const selectorScope = {
          issuerId: groupSource.issuer,
          routeId: sourceRouteId,
          selectorKind: 'CUSTOMER_GROUP' as const,
          sourceNamespace: groupSource.namespace,
          tenantId,
        };
        const selectedCode = encodeSymmySourceSelector(selectorScope, groupRecordId, group.value.groupRef.resourceId);
        // The customer exactly as the source sent it to POST /customers/batch: by its own customer id.
        const customer = { customerId: fixture.recordId };
        const membershipKey = 'INTERNAL_C14_SELECTED_MEMBERSHIP';
        const deniedKey = 'INTERNAL_C14_MEMBERSHIP_CURRENT_PRIVACY_DENIED';
        // The membership source the admission derives for the first customer of this request; the grant names a sample.
        const source = {
          issuer: membershipSource.issuer,
          namespace: membershipSource.namespace,
          occurrenceId: membershipOccurrenceId(membershipKey),
          recordId: groupMembershipRecordId(groupRecordId, fixture.recordId),
          recordType: 'CUSTOMER_GROUP_MEMBERSHIP',
          routeRef: sourceRouteId,
        };
        yield* enrollCustomerProfileSourceReaderNativeFixture({
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          authority: {
            issuer: fixture.sourceIdentity.issuer,
            mappingRevision: fixture.proofTransport.request.mappingRevision,
            namespace: fixture.sourceIdentity.namespace,
            recordType: fixture.sourceIdentity.recordType,
            route: fixture.proofTransport.request.route,
          },
          legalEntityId,
          operatorPrincipalId: integration.issuerPrincipalId,
          operatorProviderUserId: shell.providerUserId,
          ownedDatabase: isolated,
          readerPrincipalId: integration.principalId,
          tenantId,
        });
        const unknownKey = 'INTERNAL_C14_MEMBERSHIP_UNKNOWN_CUSTOMER';
        const unknownId = 'INTERNAL_C14_NEVER_SENT_CUSTOMER';
        // An ERP membership names its customer by the customer id, so the customer route's standing authorization also
        // covers the current customer read: Shell's at admission and Commerce's again inside the membership write.
        // Renewing the route keeps its principals and grants; the read grant names a target kind, not a customer.
        const enrollCustomerGrant = () =>
          seedSourceProcessingNativeFixture({
            connections: isolated.connections,
            contexts: [
              ...fixture.customerPrivacyContexts,
              {
                ...customerIntakeContext(integration.principalId, fixture.flatSource, null),
                authMethod: 'system',
                principalId: systemId,
              },
            ],
            contractEvidenceRef: 'INTERNAL_C14_CUSTOMER_READ_CONTRACT',
            controllerRef: 'internal:customer-conformance',
            dataCategoryRefs: ['INTERNAL_C14_CUSTOMER_RECORD'],
            governancePrincipalId: fixture.governancePrincipalId,
            grants: [
              {
                allowTargetless: false,
                consumerModuleId: commerceModuleId,
                operation: 'customer-profile-source.read',
                targetKinds: ['RETAIL_CUSTOMER_PROFILE'],
              },
            ],
            legalEntityId,
            meaning: 'Current customer read for the ERP membership admission and its Commerce write',
            tenantId,
          });
        const customerPrivacy = yield* enrollCustomerGrant();
        // The membership route has its own standing policy, as the customer route has the one the customer fixture
        // seeds for the customer read. No membership, person or profile binding is seeded.
        const intakeContext = customerIntakeContext(integration.principalId, source, null);
        const dataPrivacy = yield* seedSourceProcessingNativeFixture({
          connections: isolated.connections,
          contexts: [intakeContext, { ...intakeContext, authMethod: 'system', principalId: systemId }],
          contractEvidenceRef: 'INTERNAL_C14_MEMBERSHIP_ROUTE_CONTRACT',
          controllerRef: 'internal:membership-conformance',
          dataCategoryRefs: ['INTERNAL_C14_CUSTOMER_RECORD'],
          governancePrincipalId: fixture.governancePrincipalId,
          grants: [
            {
              allowTargetless: false,
              consumerModuleId: 'integration.symmy',
              operation: 'CUSTOMER_SOURCE_INTAKE',
              targetKinds: ['RETAIL_CUSTOMER_PROFILE'],
            },
            ...(['customer-group-membership.write', 'customer-group-membership.recover'] as const).map((operation) => ({
              allowTargetless: false,
              consumerModuleId: commerceModuleId,
              operation,
              targetKinds: ['RETAIL_CUSTOMER_PROFILE'] as const,
            })),
          ],
          legalEntityId,
          meaning: 'Standing membership processing for the customer that Commerce proves owns the profile',
          tenantId,
        });
        expect(dataPrivacy.plans).toEqual([]);
        expect(dataPrivacy.subjectRefs).toEqual([]);
        const customersBody = HttpBody.jsonUnsafe({ customers: [customer, { customerId: unknownId }] });
        const submit = (code = selectedCode, idempotencyKey = membershipKey, body: HttpBody.HttpBody = customersBody) =>
          client.post(`${shell.baseUrl}/api/symmy/v1/customer-groups/${code}/customers/batch`, {
            body,
            headers: { ...headers, 'idempotency-key': idempotencyKey },
          });
        // Another Tenant whose owners hold the same external ids: the same source, group, customer and route codes, each
        // under its own resource ids.
        const foreignTenantId = yield* uuid;
        const foreignSlug = `internal-c14-foreign-${foreignTenantId}`;
        const foreignLegalEntityId = yield* uuid;
        const foreignPrincipalId = yield* uuid;
        // Another company of this Tenant, which enrolls nothing of the source.
        const foreignCompanyId = yield* uuid;
        yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
          values(${foreignTenantId},'INTERNAL_C14 foreign tenant',${foreignSlug},'active','en')`;
        yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
          values(${foreignLegalEntityId},${foreignTenantId},'INTERNAL_C14 foreign tenant company','CZ','INTERNAL_C14_FOREIGN','active'),
          (${foreignCompanyId},${tenantId},'INTERNAL_C14 foreign company','CZ','INTERNAL_C14_OTHER','active')`;
        yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name)
          values(${foreignPrincipalId},${foreignTenantId},'integration','active','INTERNAL_C14 foreign integration')`;
        const foreignIdOf = yield* copyCustomersToForeignTenant(admin, {
          ids: new Map([
            [tenantId, foreignTenantId],
            [legalEntityId, foreignLegalEntityId],
            [integration.principalId, foreignPrincipalId],
            // Both Tenants name the source's route by the same id.
            [sourceRouteId, sourceRouteId],
            [fixture.proofTransport.request.route.id, fixture.proofTransport.request.route.id],
          ]),
          tenantId,
        });
        const foreignProfileId = foreignIdOf(fixture.profileReceipt.profileRef.resourceId);
        const foreignGroupId = foreignIdOf(group.value.groupRef.resourceId);
        const foreignOwnerRows = admin`select
          (select jsonb_agg(to_jsonb(b) order by to_jsonb(b)) from commerce_customer_context.customer_profile_source_bindings b where b.tenant_id=${foreignTenantId}) as bindings,
          (select jsonb_agg(to_jsonb(g) order by to_jsonb(g)) from commerce_customer_context.customer_groups g where g.tenant_id=${foreignTenantId}) as groups,
          (select jsonb_agg(to_jsonb(p) order by to_jsonb(p)) from party.parties p where p.tenant_id=${foreignTenantId}) as parties,
          (select jsonb_agg(to_jsonb(c) order by to_jsonb(c)) from commerce_customer_context.customer_profiles c where c.tenant_id=${foreignTenantId}) as profiles,
          (select jsonb_agg(to_jsonb(r) order by to_jsonb(r)) from commerce_customer_context.customer_profile_source_receipts r where r.tenant_id=${foreignTenantId}) as profile_receipts,
          (select jsonb_agg(to_jsonb(r) order by to_jsonb(r)) from commerce_customer_context.customer_group_membership_source_receipts r where r.tenant_id=${foreignTenantId}) as membership_receipts,
          (select jsonb_agg(to_jsonb(m) order by to_jsonb(m)) from commerce_customer_context.customer_group_memberships m where m.tenant_id=${foreignTenantId}) as memberships`;
        const beforeForeignRows = yield* foreignOwnerRows;
        // The customer id and the group code of this Tenant name a customer and a group there too.
        expect(
          yield* admin`select customer_profile_id::text as profile from commerce_customer_context.customer_profile_source_bindings
            where tenant_id=${foreignTenantId} and issuer=${fixture.sourceIdentity.issuer}
              and namespace=${fixture.sourceIdentity.namespace} and record_id=${fixture.recordId}`,
        ).toEqual([{ profile: foreignProfileId }]);
        expect(
          yield* admin`select customer_group_id::text as group_id from commerce_customer_context.customer_groups
            where tenant_id=${foreignTenantId} and customer_group_id=${foreignGroupId}`,
        ).toEqual([{ group_id: foreignGroupId }]);
        expect(
          yield* admin`select route_key from symmy_integration.job_routes where tenant_id=${foreignTenantId} order by route_key`,
        ).toEqual([
          { route_key: 'customerGroupCustomersBatch' },
          { route_key: 'customerGroupsBatch' },
          { route_key: 'customersBatch' },
        ]);
        const companyScopeId = yield* uuid;
        yield* admin`insert into core.access_scopes(scope_id,tenant_id,legal_entity_id) values(${companyScopeId},${tenantId},${foreignCompanyId})`;
        yield* admin`insert into core.access_scope_fences(scope_id,tenant_id,state,revision) values(${companyScopeId},${tenantId},'Ready',1)`;
        const membershipRows = admin`select
          (select count(*)::integer from symmy_integration.import_jobs where tenant_id in (${tenantId},${foreignTenantId})) as jobs,
          (select count(*)::integer from symmy_integration.membership_source_orders where tenant_id in (${tenantId},${foreignTenantId})) as orders,
          (select count(*)::integer from privacy.source_processing_admissions where tenant_id in (${tenantId},${foreignTenantId})) as admissions`;
        const beforeForeign = yield* membershipRows;
        // The answers name no customer and no group of either Tenant.
        const expectNoIds = (problem: string) => {
          for (const id of [
            fixture.recordId,
            groupRecordId,
            fixture.profileReceipt.profileRef.resourceId,
            group.value.groupRef.resourceId,
            foreignProfileId,
            foreignGroupId,
          ]) {
            expect(problem).not.toContain(id);
          }
        };
        for (const [scope, targetId] of [
          [{ ...selectorScope, tenantId: foreignTenantId }, foreignGroupId],
          [{ ...selectorScope, tenantId: foreignTenantId }, group.value.groupRef.resourceId],
          [selectorScope, foreignGroupId],
        ] as const) {
          const rejected = yield* submit(encodeSymmySourceSelector(scope, groupRecordId, targetId), yield* uuid);
          const problem = yield* rejected.text;
          expect(rejected.status, problem).toBe(403);
          expectNoIds(problem);
        }
        for (const wrongScope of [
          { ...selectorScope, issuerId: 'INTERNAL_C14_FOREIGN_ISSUER' },
          { ...selectorScope, sourceNamespace: 'INTERNAL_C14_FOREIGN_NAMESPACE' },
          { ...selectorScope, routeId: yield* uuid },
        ]) {
          const rejected = yield* submit(
            encodeSymmySourceSelector(wrongScope, groupRecordId, group.value.groupRef.resourceId),
            yield* uuid,
          );
          if (rejected.status !== 403) {
            const symmyDiagnostic = fixture.ownerDiagnostics.get(symmyAppId);
            return yield* unavailable(
              `Qualified Membership refusal returned ${rejected.status}: ${yield* rejected.text}; gateway ${JSON.stringify(yield* shell.gatewayDiagnostics())}; Symmy ${symmyDiagnostic === undefined ? 'diagnostic unavailable' : yield* symmyDiagnostic}`,
            );
          }
        }
        // The key's routes moved to the other company reach no customer of the source there. Alone, the membership route
        // has no customers route beside it; with that one beside it, the owner of the customers refuses the company.
        const moveRoutes = (from: string, to: string, routeIds: readonly string[]) =>
          admin`update symmy_integration.job_routes set legal_entity_id=${to}
            where tenant_id=${tenantId} and legal_entity_id=${from} and ${admin.in('route_id', routeIds)}`;
        for (const [routeIds, status] of [
          [[memberRouteId], 503],
          [[memberRouteId, fixture.routeId], 403],
        ] as const) {
          yield* moveRoutes(legalEntityId, foreignCompanyId, routeIds);
          const rejected = yield* submit(selectedCode, `INTERNAL_C14_FOREIGN_COMPANY_${status}`);
          const problem = yield* rejected.text;
          expect(rejected.status, problem).toBe(status);
          expectNoIds(problem);
          yield* moveRoutes(foreignCompanyId, legalEntityId, routeIds);
        }
        // Restoring the company advances the token too. Capture it once, before testing operator changes.
        const [restoredRoute] = yield* admin<{
          token: number;
        }>`select change_token as token from symmy_integration.job_routes
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${memberRouteId}`;
        assert.isDefined(restoredRoute);
        expect(restoredRoute.token).not.toBe(enrollment.changeToken);
        expect(yield* membershipRows).toEqual(beforeForeign);
        expect(yield* foreignOwnerRows).toEqual(beforeForeignRows);
        // The route is an ERP membership route: it enrolls that contract alone, for the reserved membership source,
        // and the database refuses it any other contract beside it.
        const mixed =
          yield* admin`update symmy_integration.job_routes set fixture_ids=array['INTERNAL_C14','ERP_MEMBERSHIP_V1'] where tenant_id=${tenantId} and route_id=${memberRouteId}`.pipe(
            Effect.flip,
          );
        expect(mixed).toBeDefined();
        const response = yield* submit();
        if (response.status !== 202) {
          // Name which owner refused or failed: the gateway's own answers and each owner's diagnostics.
          const owners = yield* Effect.forEach([symmyAppId, 'commerce-customer-context', 'privacy'], (appId) => {
            const diagnostic = fixture.ownerDiagnostics.get(appId);
            return diagnostic === undefined
              ? Effect.succeed(`${appId}: diagnostic unavailable`)
              : diagnostic.pipe(Effect.map((text) => `${appId}: ${text}`));
          });
          return yield* unavailable(
            `Actual Membership route admission returned ${response.status}: ${yield* response.text}; gateway ${JSON.stringify(yield* shell.gatewayDiagnostics())}; ${owners.join('; ')}`,
          );
        }
        const admitted = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
        expect(yield* effectiveAdmissions).toEqual([
          { record_id: source.recordId, role: 'CHILD', subject_id: rootCustomer.subject_id },
          rootCustomer,
        ]);
        expect(yield* subjectKinds).toEqual([{ subject_kind: 'SOURCE_ASSERTED' }]);
        const replay = yield* submit();
        expect(replay.status).toBe(202);
        expect(yield* replay.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)))).toEqual(admitted);
        const effects =
          admin`select effect_id as "effectId",owner_invocation_id as "invocationId",state from symmy_integration.job_effects where tenant_id=${tenantId} and job_id=${admitted.jobId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(effectSchema))),
          );
        const beforeWorker = yield* effects;
        expect(beforeWorker).toHaveLength(1);
        expect(beforeWorker.every(({ invocationId }) => Option.isNone(invocationId))).toBe(true);
        const pinnedMemberships = (jobId: string) =>
          admin`select effect_id as "effectId",effect #> '{intent,payload}' as payload from symmy_integration.job_effects where tenant_id=${tenantId} and job_id=${jobId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(pinnedMembershipSchema))),
          );
        // The admission resolved the customer id to the profile the customers job created for that source record and
        // pinned one source ASSIGN of it to the group the route binds, under lineage order 1.
        const pinnedRows = yield* pinnedMemberships(admitted.jobId);
        expect(pinnedRows).toHaveLength(1);
        const [pinned] = pinnedRows;
        assert.isDefined(pinned);
        expect(pinned.payload).toMatchObject({
          // The exact customer record the owner resolved, which Commerce reads again inside the membership write.
          customerSource: {
            issuer: fixture.sourceIdentity.issuer,
            namespace: fixture.sourceIdentity.namespace,
            recordType: fixture.sourceIdentity.recordType,
            route: fixture.proofTransport.request.route,
          },
          groupRef: group.value.groupRef,
          groupSource: { ...groupSource, recordId: groupRecordId },
          manager,
          operation: 'ASSIGN',
          profile: { profileKind: 'RETAIL', profileRef: fixture.profileReceipt.profileRef },
          route: groupSource.route,
          source: { assertionId: membershipOccurrenceId(membershipKey), effectId: pinned.effectId, order: 1 },
        });
        expect(
          yield* admin`select source_order from symmy_integration.membership_source_orders where tenant_id=${tenantId} and effect_id=${pinned.effectId}`,
        ).toEqual([{ source_order: 1 }]);
        const worker = yield* activateWorker('initial');
        const settled = yield* observeCustomerFixtureUntil(
          effects,
          (rows) => rows.length === 1 && rows.every(({ state }) => state === 'settled'),
        ).pipe(
          Effect.tapError(() =>
            Effect.all([
              worker.diagnostic.pipe(Effect.flatMap(Effect.logError)),
              shell.gatewayDiagnostics().pipe(Effect.flatMap(Effect.logError)),
              ...[...fixture.ownerDiagnostics.values()].map((diagnostic) =>
                diagnostic.pipe(Effect.flatMap(Effect.logError)),
              ),
            ]),
          ),
        );
        const [effect] = settled;
        assert.isDefined(effect);
        assert.isTrue(Option.isSome(effect.invocationId));
        // The same customer id and group code resolved in this Tenant alone.
        expect(yield* foreignOwnerRows).toEqual(beforeForeignRows);
        const originalInvocation = Effect.fn('SymmyC14Membership.originalInvocation')(function* originalInvocation(
          effectId: string,
        ) {
          const nativeRows =
            yield* admin`select a.action_invocation_id as "actionInvocationId",a.action_key as "actionKey",a.auth_context_ref as "authContextRef",a.idempotency_key as "idempotencyKey",a.principal_id as "principalId",a.request_hash as "requestHash"
    from core.action_invocations a join symmy_integration.job_effects e on e.tenant_id=a.tenant_id and e.owner_invocation_id=a.action_invocation_id
    and e.owner_executor_principal_id=a.principal_id and e.owner_auth_context_ref=a.auth_context_ref and e.owner_request_hash=a.request_hash and e.effect_id::text=a.idempotency_key
    where a.tenant_id=${tenantId} and a.legal_entity_id=${legalEntityId} and e.effect_id=${effectId} and a.status='succeeded'`;
          expect(nativeRows).toHaveLength(1);
          return yield* Schema.decodeUnknownEffect(MembershipNativeInvocationSchema)(nativeRows.at(0));
        });
        const native = yield* originalInvocation(effect.effectId);
        expect(native.actionInvocationId).toBe(Option.getOrUndefined(effect.invocationId));
        expect(native.idempotencyKey).toBe(effect.effectId);
        expect(native.principalId).toBe(systemId);
        const prefix = `job:${customerWorkerKey}:run:`;
        if (!native.authContextRef.startsWith(prefix)) {
          return yield* unavailable('Actual Membership write has no original native worker delivery');
        }
        const deliveryId = yield* Schema.decodeUnknownEffect(uuidText)(native.authContextRef.slice(prefix.length));
        yield* observeCustomerFixtureUntil(
          admin<{ status: string }>`select status from core.outbox_deliveries where outbox_delivery_id=${deliveryId}`,
          (rows) => rows.some(({ status }) => status === 'done'),
        );
        yield* worker.child.kill();
        yield* worker.child.exitCode;
        const [requirement] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ key: Schema.String })]))(
          (fixture.symmy.manifest.requirements?.operations ?? []).filter(
            (operation) =>
              operation.entrypointKey === customerWorkerKey &&
              operation.provider.entrypointKey === membershipReceiptKey,
          ),
        );
        const readOriginalReceipt = Effect.fn('SymmyC14Membership.readOriginalReceipt')(function* readOriginalReceipt(
          nativeAction: typeof MembershipNativeInvocationSchema.Type,
        ) {
          const request = yield* Schema.decodeUnknownEffect(CustomerGroupMembershipSourceReceiptRequestSchema)({
            effectId: nativeAction.idempotencyKey,
            manager,
            profile: { profileKind: 'RETAIL', profileRef: fixture.profileReceipt.profileRef },
            route: groupSource.route,
          });

          const transport = yield* issueMembershipFixtureRecovery({
            compositionRevision: fixture.snapshot.composition.revision,
            deliveryId: yield* Schema.decodeUnknownEffect(uuidText)(nativeAction.authContextRef.slice(prefix.length)),
            expectedReadPrincipalId: systemId,
            legalEntityId,
            moduleApiKey: fixture.moduleKey,
            nativeAction,
            operationRequirementKey: requirement.key,
            request,
            shellGatewayBaseUrl: environment.ONTOS_SHELL_GATEWAY_BASE_URL,
            tenantId,
          });
          return yield* executeCustomerGroupMembershipSourceReceiptWithAuthorization(
            transport.request,
            Redacted.value(transport.authorization),
            transport.requestCorrelation,
            { baseUrl: transport.baseUrl, compositionRevision: transport.compositionRevision },
          );
        });
        const readReceipt = readOriginalReceipt(native);
        const receipt = yield* readReceipt;
        expect(receipt).toMatchObject({
          items: [
            {
              membership: {
                groupRef: group.value.groupRef,
                management: { kind: 'EXTERNAL_SOURCE', manager },
                profile: { profileKind: 'RETAIL', profileRef: fixture.profileReceipt.profileRef },
              },
              outcome: 'ASSIGNED',
            },
          ],
          source: {
            assertionId: source.occurrenceId,
            effectId: effect.effectId,
            order: 1,
            sourceRecordId: source.recordId,
          },
        });
        expect(yield* readReceipt).toEqual(receipt);
        const currentMemberships = yield* manual.read;
        expect(currentMemberships.memberships).toHaveLength(2);
        const preservedManual = currentMemberships.memberships.find(
          (membership) => membership.membershipRef.resourceId === manual.membership.membershipRef.resourceId,
        );
        expect(preservedManual).toMatchObject({
          management: { kind: 'MANUAL' },
          revision: manual.membership.revision,
          state: manual.membership.state,
        });
        const assigned = receipt.items.find((item) => item.outcome === 'ASSIGNED' && 'membership' in item);
        assert(assigned !== undefined && 'membership' in assigned);
        const removalPlan = yield* makeInternalMembershipPlan({
          effectiveAt: DateTime.formatIso(yield* DateTime.now),
          expectedRevision: assigned.membership.revision,
          groupRef: group.value.groupRef,
          manager,
          membershipRef: assigned.membership.membershipRef,
          operation: 'REMOVE',
          profile: { profileKind: 'RETAIL', profileRef: fixture.profileReceipt.profileRef },
          reason: 'INTERNAL_C14 explicit removal on the assignment-only route',
          route: groupSource.route,
          source: {
            assertionId: removalOccurrenceId,
            effectId: 'INTERNAL_C14_REMOVE_AT_ADMISSION',
            order: 2,
            sourceRecordId: source.recordId,
          },
        });
        const membershipInvocations = admin`select action_invocation_id from core.action_invocations where tenant_id=${tenantId} and action_key=${membershipActionKey} order by action_invocation_id`;
        const admittedJobs = admin`select job_id from symmy_integration.import_jobs where tenant_id=${tenantId} and route_id=${memberRouteId} order by job_id`;
        const ledgerOrders = admin`select effect_id from symmy_integration.membership_source_orders where tenant_id=${tenantId} order by source_order`;
        const ordersBeforeRemoval = yield* ledgerOrders;
        const beforeRemoval = yield* membershipInvocations;
        const jobsBeforeRemoval = yield* admittedJobs;
        // The public body has no removal: a customer that asks for one is refused before admission.
        const removalBody = yield* submit(
          selectedCode,
          'INTERNAL_C14_SELECTED_MEMBERSHIP_REMOVE_BODY',
          HttpBody.jsonUnsafe({ customers: [{ ...customer, operation: 'REMOVE' }] }),
        );
        expect(removalBody.status).toBe(400);
        // The route admits the ERP's customers and nothing else: an internal plan, here one that removes the assigned
        // membership, is refused as the caller's request, with no job, no ledger order and no owner call.
        const rejectedRemoval = yield* submit(
          selectedCode,
          'INTERNAL_C14_SELECTED_MEMBERSHIP_REMOVE',
          HttpBody.jsonUnsafe({
            contractVersion: 'INTERNAL_C14',
            plan: Schema.encodeSync(SymmyInternalExecutionPlanSchema)(removalPlan),
          }),
        );
        expect([400, 403]).toContain(rejectedRemoval.status);
        expect(yield* ledgerOrders).toEqual(ordersBeforeRemoval);
        expect(yield* membershipInvocations).toEqual(beforeRemoval);
        expect(yield* admittedJobs).toEqual(jobsBeforeRemoval);
        expect((yield* manual.read).memberships).toEqual(currentMemberships.memberships);
        // A customer the source never sent is refused for its item alone: the job pins no owner effect and no
        // ledger order, and its item answers unsupported for missing context, as the job status shows at once.
        const unknownResponse = yield* submit(
          selectedCode,
          unknownKey,
          HttpBody.jsonUnsafe({ customers: [{ customerId: unknownId }] }),
        );
        expect(unknownResponse.status).toBe(202);
        const unknownJob = yield* unknownResponse.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
        expect(yield* pinnedMemberships(unknownJob.jobId)).toEqual([]);
        expect(yield* ledgerOrders).toEqual(ordersBeforeRemoval);
        const unknownStatus = yield* client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${unknownJob.jobId}`, { headers });
        expect(unknownStatus.status).toBe(200);
        expect(yield* unknownStatus.json).toMatchObject({
          items: [
            {
              effects: [
                {
                  branchKind: 'CustomerHint',
                  owner: commerceModuleId,
                  reason: 'missing_context',
                  status: 'unsupported',
                },
              ],
              outcome: 'not_accepted',
            },
          ],
          jobId: unknownJob.jobId,
          status: 'completed_none',
        });
        const deniedResponse = yield* submit(selectedCode, deniedKey);
        expect(deniedResponse.status).toBe(202);
        const deniedJob = yield* deniedResponse.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
        // The new assertion is the one Privacy was seeded for: the same record, the next order of the lineage.
        const deniedPinnedRows = yield* pinnedMemberships(deniedJob.jobId);
        expect(deniedPinnedRows).toHaveLength(1);
        const [deniedPinned] = deniedPinnedRows;
        assert.isDefined(deniedPinned);
        expect(deniedPinned.payload.source).toMatchObject({
          assertionId: membershipOccurrenceId(deniedKey),
          order: 2,
          sourceRecordId: source.recordId,
        });
        const receiptsFor = (id: string) =>
          admin`select effect_id from commerce_customer_context.customer_group_membership_source_receipts where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and effect_id=${id}`;
        // Invoke the native retention transition, scoped to this disposable database and exact job. The
        // separate Privacy dispatch journey covers generation and rechecking of the signed authority.
        const purge = (jobId: string) =>
          admin.withTransaction(
            Effect.gen(function* purgeExactJob() {
              yield* admin`select set_config('ontos.tenant_id',${tenantId},true),set_config('ontos.legal_entity_id',${legalEntityId},true)`;
              const resourceRef = `integration.symmy.job:${jobId}`;
              const policy = yield* json({
                ...memberPolicy,
                governanceLegalEntityId: legalEntityId,
                retentionMs: 1,
                routeId: memberRouteId,
                targetLegalEntityId: legalEntityId,
              });
              const approval = yield* json({
                authorityReceiptRef: 'native-approval',
                authorityRevision: '1',
                contentScopeRef: `${resourceRef}#integration.symmy.job-intent`,
                resourceRef,
                status: 'CURRENT_APPROVED',
              });
              return yield* admin`select status from symmy_integration.purge_symmy_job_intents(${tenantId},${jobId},${policy}::jsonb,${approval}::jsonb)`;
            }),
          );
        // The worker can read the customer successfully. Hold the mutation side while it reaches Commerce,
        // commit the customer grant end, then let Commerce re-evaluate. The membership grant remains active.
        // Only bounded state and counts from this fixture's ERP orders. Never print customer input or owner replies.
        const recoveryState = admin`select e.state,e.version,e.owner_request_hash is not null as dispatched,
            e.lease_until < clock_timestamp() as expired, o.waiting_since is not null as waiting,
            d.status as delivery_status, d.attempts_count, i.status as invocation_status,
            i.committed_reply_json->>'kind' as reply_kind
          from symmy_integration.membership_source_orders o
          join symmy_integration.job_effects e using (tenant_id,effect_id)
          left join core.outbox_messages m on m.tenant_id=o.tenant_id and m.topic=${outboxTopic} and m.payload_json->>'jobId'=e.job_id::text
          left join core.outbox_deliveries d on d.outbox_message_id=m.outbox_message_id and d.worker_key=${customerWorkerKey}
          left join core.action_invocations i on i.tenant_id=o.tenant_id and i.action_key=${membershipActionKey}
            and i.principal_id=e.owner_executor_principal_id and i.idempotency_key=e.effect_id::text
          where o.tenant_id=${tenantId} and o.route_id=${memberRouteId}
          order by o.source_order desc limit 3`;
        yield* Effect.addFinalizer((exit) =>
          Exit.isFailure(exit)
            ? recoveryState.pipe(
                Effect.flatMap((rows) => Effect.logError({ membershipRecovery: rows })),
                Effect.ignore,
              )
            : Effect.void,
        );
        const deliveryFor = (jobId: string) =>
          admin<{ attempts: number; reclaimed: boolean; status: string }>`select d.status, d.attempts_count as attempts,
            coalesce(starts_with(d.claimed_by, 'ERP_RECLAIMED:'),false) as reclaimed
            from core.outbox_deliveries d join core.outbox_messages m using(outbox_message_id)
            where m.tenant_id=${tenantId} and m.payload_json->>'jobId'=${jobId} and d.worker_key=${customerWorkerKey}`;
        const effectState = admin<{
          dispatched: boolean;
          owner_status: string | null;
          state: string;
        }>`select e.state,e.owner_request_hash is not null as dispatched,(select a.status from core.action_invocations a where a.action_key=${membershipActionKey} and a.tenant_id=e.tenant_id and a.idempotency_key=e.effect_id::text limit 1) as owner_status from symmy_integration.job_effects e where e.job_id=${deniedJob.jobId} and e.tenant_id=${tenantId}`;
        yield* Effect.logInfo(
          'Original ERP assignment and receipt recovered; starting independent customer grant race',
        );
        const barrierReady = yield* Deferred.make<number>();
        const allowCommit = yield* Deferred.make<boolean>();
        const race = yield* Effect.forkScoped(
          endSourceProcessingNativeGrant({
            beforeCommit: (backend) =>
              Deferred.succeed(barrierReady, backend).pipe(Effect.andThen(Deferred.await(allowCommit)), Effect.asVoid),
            connections: isolated.connections,
            governancePrincipalId: fixture.governancePrincipalId,
            issuer: fixture.sourceIdentity.issuer,
            legalEntityId,
            namespace: fixture.sourceIdentity.namespace,
            ownedDatabase: isolated,
            purpose: governancePurpose,
            purposeRef: yield* Schema.decodeUnknownEffect(ProcessingPurposeRefSchema)(customerPrivacy.purposeRef),
            routeRef: fixture.proofTransport.request.route.id,
            tenantId,
          }),
        );
        const holder = yield* Effect.raceFirst(
          Deferred.await(barrierReady),
          Fiber.join(race).pipe(
            Effect.andThen(Effect.fail(unavailable('Revocation did not enter its commit barrier'))),
          ),
        );
        const deniedWorker = yield* activateWorker('denied');
        const wait = admin<{
          waiting: boolean;
        }>`select exists(select from pg_locks l where l.locktype='advisory' and not l.granted and l.mode='ExclusiveLock' and ${holder}=any(pg_blocking_pids(l.pid))) as waiting`;
        yield* observeCustomerFixtureUntil(wait, ([row]) => row?.waiting ?? false).pipe(
          Effect.tapError(() =>
            effectState.pipe(
              Effect.flatMap((state) => Effect.logError({ stage: 'waiting-for-erp-owner-interlock', state })),
            ),
          ),
        );
        // Lose the first private acknowledgement: the in-flight owner transaction still has its exact
        // key, but this claim can no longer settle it. Recovery must use the committed refusal.
        expect(
          yield* admin`update symmy_integration.job_effects set lease_until=clock_timestamp()-interval '1 second' where effect_id=${deniedPinned.effectId} and state='attempting' and owner_request_hash is not null returning effect_id`,
        ).toHaveLength(1);
        expect(yield* purge(deniedJob.jobId)).toEqual([{ status: 'BLOCKED' }]);
        yield* Deferred.succeed(allowCommit, true);
        yield* Fiber.join(race);
        yield* Effect.logInfo(
          'Customer grant revoked after worker resolution and before Commerce acquired its write interlock',
        );
        const deniedReply = admin<{
          kind: string | null;
        }>`select committed_reply_json->>'kind' as kind from core.action_invocations
          where tenant_id=${tenantId} and principal_id=${systemId} and action_key=${membershipActionKey} and idempotency_key=${deniedPinned.effectId}`;
        yield* observeCustomerFixtureUntil(
          deniedReply,
          ([row]) => row?.kind === 'rejection',
          'revoked customer owner refusal',
        );
        const deniedEffects = yield* observeCustomerFixtureUntil(
          admin<{
            state: string;
            status: string;
          }>`select state,outcome->>'status' as status from symmy_integration.job_effects where tenant_id=${tenantId} and job_id=${deniedJob.jobId}`,
          (rows) => rows.length === 1 && rows.every(({ state }) => state === 'settled'),
        ).pipe(
          Effect.tapError(() =>
            effectState.pipe(
              Effect.flatMap((state) => Effect.logError({ stage: 'awaiting-revoked-erp-settlement', state })),
            ),
          ),
        );
        expect(deniedEffects).toEqual([{ state: 'settled', status: 'denied' }]);
        expect(yield* deniedReply).toEqual([{ kind: 'rejection' }]);
        const [recovered] = yield* observeCustomerFixtureUntil(
          deliveryFor(deniedJob.jobId),
          ([row]) => row?.status === 'done',
          'revoked customer delivery',
        );
        expect(recovered?.attempts).toBeGreaterThan(1);
        expect(yield* receiptsFor(deniedPinned.effectId)).toEqual([]);
        expect(yield* purge(deniedJob.jobId)).toEqual([{ status: 'PURGED' }]);
        yield* deniedWorker.child.kill();
        yield* deniedWorker.child.exitCode;
        expect((yield* manual.read).memberships).toEqual(currentMemberships.memberships);
        // Independent later scenarios explicitly seed another grant. An ended authorization stays ended.
        const endedCustomerGrants = admin`select authorization_id,revision,ended_at from privacy.source_processing_authorizations
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and source_issuer=${fixture.sourceIdentity.issuer}
          and source_namespace=${fixture.sourceIdentity.namespace} and source_route_ref=${fixture.sourceRouteId} and lifecycle='ENDED'
          order by authorization_id`;
        const history = yield* endedCustomerGrants;
        expect(history.length).toBeGreaterThan(0);
        const endedProbe = yield* submit(selectedCode, 'ERP_CUSTOMER_GRANT_STILL_ENDED');
        expect(endedProbe.status).toBe(403);
        expect((yield* manual.read).memberships).toEqual(currentMemberships.memberships);
        const runtimeClient = yield* PgClient.make({
          url: Redacted.make(isolated.connections.runtime.connectionString),
        });
        const settledStatus = (effectId: string) =>
          admin<{
            status: string;
          }>`select outcome->>'status' as status from symmy_integration.job_effects where tenant_id=${tenantId} and effect_id=${effectId} and state='settled'`;
        const refusalFor = (effectId: string) =>
          admin`select committed_reply_json->>'kind' as kind from core.action_invocations where tenant_id=${tenantId} and action_key=${membershipActionKey} and idempotency_key=${effectId}`;
        // Only a committed change advances the token. A refused replacement must leave it usable for disable.
        const routeToken = yield* Ref.make(restoredRoute.token);
        const changeRoute = Effect.fn('SymmyC14Membership.changeRoute')(function* changeRoute(
          kind: 'enable' | 'disable',
        ) {
          const expectedChangeToken = yield* Ref.get(routeToken);
          const answer = yield* operator.manage(
            kind === 'enable' ? { ...enable, expectedChangeToken } : { ...memberRoute, expectedChangeToken, kind },
          );
          expect(answer).toMatchObject({
            ...memberRoute,
            outcome: kind === 'enable' ? 'replaced' : 'deactivated',
            routeId: memberRouteId,
          });
          expect(answer.changeToken).not.toBe(expectedChangeToken);
          yield* Ref.set(routeToken, answer.changeToken);
        });
        const deactivate = changeRoute('disable');
        const replaceRoute = changeRoute('enable');
        const pinOnlyGrant = yield* enrollCustomerGrant();
        expect(yield* endedCustomerGrants).toEqual(history);
        const pinModesStart = yield* Clock.currentTimeMillis;
        const provePinnedRecovery = Effect.fn('SymmyC14Membership.provePinnedRecovery')(function* provePinnedRecovery(
          mode: (typeof pinModes)[number],
        ) {
          const modeStart = yield* Clock.currentTimeMillis;
          const pinOnlyResponse = yield* submit(selectedCode, `INTERNAL_ERP_PIN_BEFORE_SEND_${mode}`);
          expect(pinOnlyResponse.status).toBe(202);
          const pinOnlyJob = yield* pinOnlyResponse.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)),
          );
          const [unsent] = yield* pinnedMemberships(pinOnlyJob.jobId);
          assert.isDefined(unsent);
          const releaseCase = mode === 'operator_release' || mode === 'unpinned_release';
          if (mode !== 'first_group_route') {
            yield* matchTestCoreOutbox(fixture.snapshot.composition.revision).pipe(
              Effect.andThen(
                awaitTestCoreOutboxMessageLock({
                  jobId: pinOnlyJob.jobId,
                  tenantId,
                  topic: outboxTopic,
                }),
              ),
              Effect.provideService(PgClient.PgClient, runtimeClient),
            );
          }
          if (mode !== 'first_group_route' && mode !== 'unpinned_release') {
            // Stop at the native claim/dispatch boundary: use the actual delivery and public request
            // identity, then make no Commerce call. No invocation, receipt or outcome is seeded.
            const [delivery] = yield* admin<{
              id: string;
            }>`select d.outbox_delivery_id as id from core.outbox_deliveries d join core.outbox_messages m using(outbox_message_id) where m.tenant_id=${tenantId} and m.payload_json->>'jobId'=${pinOnlyJob.jobId} and d.worker_key=${customerWorkerKey}`;
            assert.isDefined(delivery);
            const identity = yield* applyCustomerGroupMembershipSourceRequestIdentity(
              yield* Schema.encodeEffect(membershipAssignmentSchema)(unsent.payload),
            );
            const requestHash = computeActionRequestHash({
              ...identity,
              principal: { legalEntityId, principalId: systemId, tenantId },
            });
            yield* admin.withTransaction(
              Effect.gen(function* pinWithoutSending() {
                yield* admin`select set_config('ontos.tenant_id',${tenantId},true),set_config('ontos.legal_entity_id',${legalEntityId},true)`;
                const token = yield* uuid;
                const [claim] = yield* admin<{
                  mode: string;
                  version: number;
                }>`select mode,version from symmy_integration.claim_symmy_job_effect(${tenantId},${pinOnlyJob.jobId},${unsent.effectId},${token},1)`;
                assert.isDefined(claim);
                expect(claim.mode).toBe('execute');
                expect(
                  yield* admin`select applied from symmy_integration.record_symmy_owner_executor(${tenantId},${pinOnlyJob.jobId},${unsent.effectId},${token},${claim.version},${systemId})`,
                ).toEqual([{ applied: true }]);
                expect(
                  yield* admin`select applied from symmy_integration.record_symmy_owner_request(${tenantId},${pinOnlyJob.jobId},${unsent.effectId},${token},${claim.version},${yield* json({ authContextRef: prefix + delivery.id, requestHash })}::jsonb)`,
                ).toEqual([{ applied: true }]);
                yield* admin`update symmy_integration.job_effects set lease_until=clock_timestamp()-interval '1 second' where tenant_id=${tenantId} and effect_id=${unsent.effectId}`;
              }),
            );
            expect(
              yield* admin`select 1 from core.action_invocations where tenant_id=${tenantId} and action_key=${membershipActionKey} and idempotency_key=${unsent.effectId}`,
            ).toEqual([]);
            expect(yield* purge(pinOnlyJob.jobId)).toEqual([{ status: 'BLOCKED' }]);
          }
          const setRouteActive = (active: boolean) =>
            mode === 'group_route' || mode === 'first_group_route'
              ? admin`update commerce_customer_context.customer_group_definition_source_routes set active=${active} where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${sourceRouteId} and active<>${active} returning route_id`
              : admin`update commerce_customer_context.customer_group_membership_source_routes set active=${active} where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${sourceRouteId} and active<>${active} returning route_id`;
          if (mode === 'customer_grant') {
            yield* endSourceProcessingNativeGrant({
              beforeCommit: () => Effect.void,
              connections: isolated.connections,
              governancePrincipalId: fixture.governancePrincipalId,
              issuer: fixture.sourceIdentity.issuer,
              legalEntityId,
              namespace: fixture.sourceIdentity.namespace,
              ownedDatabase: isolated,
              purpose: governancePurpose,
              purposeRef: yield* Schema.decodeUnknownEffect(ProcessingPurposeRefSchema)(pinOnlyGrant.purposeRef),
              routeRef: fixture.proofTransport.request.route.id,
              tenantId,
            });
            // The admitted payload, customer and group routes are unchanged. Invoke as the real request login,
            // not the admin. Neither knowing the exact request nor holding the Privacy lock is a positive decision.
            const [job] = yield* admin<{
              admission: string;
            }>`select admission_invocation_id as admission from symmy_integration.import_jobs where job_id=${pinOnlyJob.jobId} and tenant_id=${tenantId}`;
            assert.isDefined(job);
            const encoded = yield* Schema.encodeEffect(membershipAssignmentSchema)(unsent.payload);
            yield* admin.withTransaction(
              Effect.gen(function* verifyOriginalAdmission() {
                yield* admin`select set_config('ontos.tenant_id',${tenantId},true),set_config('ontos.legal_entity_id',${legalEntityId},true)`;
                expect(
                  yield* admin`select trust.hold_admitted_source_effect(${tenantId},${legalEntityId},${job.admission},'integration.symmy.admit-symmy-job',${membershipActionKey},${yield* json(encoded)}::jsonb) as exact`,
                ).toEqual([{ exact: true }]);
              }),
            );
            yield* runtimeClient.withTransaction(
              Effect.gen(function* nativeWithoutDecisions() {
                expect(yield* runtimeClient`select current_user as role`).toEqual([{ role: 'ontos_runtime' }]);
                yield* runtimeClient`select set_config('ontos.tenant_id',${tenantId},true),set_config('ontos.legal_entity_id',${legalEntityId},true)`;
                expect(
                  yield* runtimeClient`select held from privacy.hold_source_eligibility_stable(${tenantId},${legalEntityId})`,
                ).toEqual([{ held: true }]);
                expect(
                  yield* runtimeClient`select outcome from commerce_customer_context.apply_customer_group_membership_source(${tenantId},${legalEntityId},${systemId},gen_random_uuid(),clock_timestamp(),${yield* json({ ...encoded, _sourceAdmission: job.admission })}::jsonb)`,
                ).toEqual([{ outcome: 'SOURCE_AUTHORITY_DENIED' }]);
              }),
            );
          } else if (releaseCase) {
            const [delivery] = yield* admin<{
              id: string;
              message: string;
            }>`select d.outbox_delivery_id as id,m.outbox_message_id as message from core.outbox_deliveries d join core.outbox_messages m using(outbox_message_id) where m.tenant_id=${tenantId} and m.payload_json->>'jobId'=${pinOnlyJob.jobId} and d.worker_key=${customerWorkerKey}`;
            assert.isDefined(delivery);
            // Fast-forward the retry budget; Core's real claimer dead-letters, the fixture does not release it.
            yield* admin`update core.outbox_deliveries set attempts_count=60 where outbox_delivery_id=${delivery.id}`;
            const exhausted = yield* activateWorker(`exhausted:${mode}`);
            yield* observeCustomerFixtureUntil(
              admin<{
                status: string;
              }>`select status from core.outbox_deliveries where outbox_delivery_id=${delivery.id}`,
              ([row]) => row?.status === 'dead',
              `ERP ${mode} delivery exhaustion`,
            );
            yield* exhausted.child.kill();
            yield* exhausted.child.exitCode;
            if (mode === 'unpinned_release') {
              expect(
                yield* admin`select state,owner_executor_principal_id,owner_request_hash from symmy_integration.job_effects where effect_id=${unsent.effectId}`,
              ).toEqual([{ owner_executor_principal_id: null, owner_request_hash: null, state: 'planned' }]);
            }
            const release = operator.release(delivery.message);
            expect(isDatabaseGuardRefusal(yield* release.pipe(Effect.flip))).toBe(true);
            const resolutions = admin`select action, operator_name from core.outbox_delivery_resolutions
              where tenant_id=${tenantId} and outbox_delivery_id=${delivery.id}`;
            expect(yield* resolutions).toEqual([]);
            const refusal = yield* replaceRoute.pipe(
              Effect.flip,
              Effect.filterOrFail(Schema.is(ManageSymmyRoutesActionIneligibleProblemSchema), () =>
                unavailable('Expected a governed route replacement refusal'),
              ),
            );
            expect(refusal.code).toBe('route_enrollment_refused');
            expect(refusal.refusals?.map(({ code }) => code)).toEqual(['outstanding_work']);
            expect(refusal.refusals?.[0]?.detail).toContain(pinOnlyJob.jobId);
            yield* deactivate;
            // No original delivery is running: the audited operator transition settled the pin itself.
            expect(yield* settledStatus(unsent.effectId)).toEqual([{ status: 'denied' }]);
            expect(yield* release).toMatchObject({
              action: 'release',
              deliveryStatus: 'released',
              outboxDeliveryId: delivery.id,
              recordedBy: isolated.connections.admin.user,
            });
            expect(yield* resolutions).toEqual([{ action: 'release', operator_name: integration.issuerPrincipalId }]);
          } else {
            // Pause exactly one native Commerce route; both Privacy grants are positive.
            expect(yield* setRouteActive(false)).toHaveLength(1);
          }
          const preparedAt = yield* Clock.currentTimeMillis;
          const recoveringPin = yield* activateWorker(releaseCase ? `recover:${mode}` : `pin:${mode}`);
          yield* markPhase(`membership-pin-${mode}-worker-ready`, preparedAt);
          if (!releaseCase) {
            expect(
              yield* observeCustomerFixtureUntil(
                settledStatus(unsent.effectId),
                (rows) => rows.length === 1,
                `ERP ${mode} denial`,
              ),
            ).toEqual([{ status: 'denied' }]);
          }
          expect(yield* refusalFor(unsent.effectId)).toEqual(releaseCase ? [] : [{ kind: 'rejection' }]);
          expect(yield* receiptsFor(unsent.effectId)).toEqual([]);
          if (!releaseCase) {
            yield* observeCustomerFixtureUntil(
              deliveryFor(pinOnlyJob.jobId),
              ([row]) => row?.status === 'done',
              `ERP ${mode} delivery`,
            );
          }
          expect(yield* purge(pinOnlyJob.jobId)).toEqual([{ status: 'PURGED' }]);
          if (releaseCase) {
            yield* replaceRoute;
            const followingResponse = yield* submit(selectedCode, `ERP_SUCCESSOR_AFTER_${mode}`);
            expect(followingResponse.status).toBe(202);
            const job = yield* followingResponse.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
            const [following] = yield* pinnedMemberships(job.jobId);
            assert.isDefined(following);
            expect(following.payload.source.order).toBe(unsent.payload.source.order + 1);
            expect(
              yield* observeCustomerFixtureUntil(
                settledStatus(following.effectId),
                (rows) => rows.length === 1,
                `ERP ${mode} successor`,
              ),
            ).toEqual([{ status: 'accepted_no_change' }]);
            expect(yield* receiptsFor(following.effectId)).toHaveLength(1);
            yield* observeCustomerFixtureUntil(
              deliveryFor(job.jobId),
              ([row]) => row?.status === 'done',
              `ERP ${mode} successor delivery`,
            );
          }
          yield* recoveringPin.child.kill();
          yield* recoveringPin.child.exitCode;
          if (mode === 'customer_grant') {
            const prior = yield* endedCustomerGrants;
            expect(prior).toHaveLength(history.length + 1);
            yield* enrollCustomerGrant();
            expect(yield* endedCustomerGrants).toEqual(prior);
          } else if (!releaseCase) {
            expect(yield* setRouteActive(true)).toHaveLength(1);
          }
          yield* markPhase(`membership-pin-${mode}-done`, modeStart);
        });
        for (const mode of pinModes) {
          yield* Effect.scoped(provePinnedRecovery(mode));
        }
        const wrongStart = yield* markPhase('membership-pin-loop-done', pinModesStart);
        yield* Deferred.succeed(startSecondaryQueue, true);
        // Let the genuine owner path run with positive eligibility and a different persisted Core key.
        // Only the key changes in this disposable database, not the admission, attestation, receipt or outcome.
        const wrongResponse = yield* submit(selectedCode, 'ERP_WRONG_NATIVE_KEY');
        expect(wrongResponse.status).toBe(202);
        const wrongJob = yield* wrongResponse.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
        const [wrong] = yield* pinnedMemberships(wrongJob.jobId);
        assert.isDefined(wrong);
        yield* admin`create function public.erp_fixture_wrong_key() returns trigger language plpgsql as $$ begin new.idempotency_key := 'fixture-wrong-' || new.idempotency_key; return new; end $$`;
        yield* admin`create trigger erp_fixture_wrong_key before insert on core.action_invocations for each row when (new.action_key='commerce.customer-context.apply-customer-group-membership-source') execute function public.erp_fixture_wrong_key()`;
        const wrongWorker = yield* activateWorker('wrong');
        const wrongIdempotencyKey = `fixture-wrong-${wrong.effectId}`;
        yield* observeCustomerFixtureUntil(
          admin<{
            kind: string;
          }>`select committed_reply_json->>'kind' as kind from core.action_invocations where tenant_id=${tenantId} and action_key=${membershipActionKey} and principal_id=${systemId} and idempotency_key=${wrongIdempotencyKey}`,
          ([row]) => row?.kind === 'rejection',
          'wrong-key rejection',
        );
        yield* wrongWorker.child.kill();
        yield* wrongWorker.child.exitCode;
        yield* markPhase('membership-wrong-worker-done', wrongStart);
        expect(yield* receiptsFor(wrong.effectId)).toEqual([]);
        yield* admin`drop trigger erp_fixture_wrong_key on core.action_invocations`;
        yield* deactivate;
        expect(yield* settledStatus(wrong.effectId)).toEqual([{ status: 'denied' }]);
        yield* replaceRoute;
        const fenceStart = yield* markPhase('membership-wrong-flow-done', wrongStart);

        const inFlightResponse = yield* submit(selectedCode, 'ERP_SUCCESS_AT_FENCE');
        expect(inFlightResponse.status).toBe(202);
        const inFlightJob = yield* inFlightResponse.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)),
        );
        const [inFlight] = yield* pinnedMemberships(inFlightJob.jobId);
        assert.isDefined(inFlight);
        // A table lock also stops unrelated attempts. Pause only the exact receipt INSERT, after the
        // real Commerce receiver has acquired the admission and gate; never change the receipt itself.
        yield* admin`create function public.erp_fixture_hold_receipt() returns trigger language plpgsql as $$
          begin perform pg_advisory_xact_lock(1599,hashtext(new.effect_id)); return new; end $$`;
        yield* admin`create trigger erp_fixture_hold_receipt before insert on commerce_customer_context.customer_group_membership_source_receipts
          for each row execute function public.erp_fixture_hold_receipt()`;
        const pauseReceipt = Effect.fn('SymmyC14Membership.pauseReceipt')(function* pauseReceipt(
          effectId: string,
          jobId: string,
          label: 'ERP_FENCE_SUCCESS' | 'ERP_ORIGINAL',
        ) {
          const barrier = yield* holdLock(admin, admin`select pg_advisory_xact_lock(1599,hashtext(${effectId}))`);
          const receiptWorker = yield* activateWorker(label === 'ERP_FENCE_SUCCESS' ? 'fence' : 'original');
          const claimPrefix = `${label}:`;
          const [writer] = yield* observeCustomerFixtureUntil(
            admin<{ pid: number }>`select l.pid from pg_locks l
              where l.locktype='advisory' and not l.granted and l.mode='ExclusiveLock'
                and l.classid=1599 and l.objsubid=2 and l.objid=hashtext(${effectId})::oid
                and ${barrier.pid}=any(pg_blocking_pids(l.pid))
                and exists (select from core.outbox_deliveries d join core.outbox_messages m using(outbox_message_id)
                  where m.tenant_id=${tenantId} and m.topic=${outboxTopic} and m.payload_json->>'jobId'=${jobId}
                    and d.worker_key=${customerWorkerKey} and d.status='processing' and starts_with(d.claimed_by,${claimPrefix}))`,
            (rows) => rows.length === 1,
            `${label} receipt insertion`,
          );
          assert.isDefined(writer);
          return { ...barrier, worker: receiptWorker, writer: writer.pid };
        });
        // An unrelated principal owns a separate Core key. Its invocation is not evidence of an owner write.
        yield* admin`insert into core.action_invocations(tenant_id,legal_entity_id,principal_id,action_key,idempotency_key,status,request_hash) values(${tenantId},${legalEntityId},${integration.principalId},${membershipActionKey},${inFlight.effectId},'received',repeat('0',64))`;
        const beforeReceipt = yield* pauseReceipt(inFlight.effectId, inFlightJob.jobId, 'ERP_FENCE_SUCCESS');
        // The original claim can no longer acknowledge; only the audited operator can consume this commit.
        expect(
          yield* admin`update symmy_integration.job_effects set lease_until=clock_timestamp()-interval '1 second' where effect_id=${inFlight.effectId} and state='attempting' and owner_request_hash is not null returning effect_id`,
        ).toHaveLength(1);
        // Only the operator starts after this cut in the isolated database. Its first conflict with
        // this writer can be before job_routes. Observe both blocking edges, not SQL text or a table name.
        const blockedByWriter = admin<{ waiting: boolean }>`select exists(
          select from pg_stat_activity closer where closer.datname=current_database()
            and ${beforeReceipt.writer}=any(pg_blocking_pids(closer.pid))
            and ${beforeReceipt.pid}=any(pg_blocking_pids(${beforeReceipt.writer}))
        ) as waiting`;
        expect(yield* blockedByWriter).toEqual([{ waiting: false }]);
        const closing = yield* Effect.forkScoped(deactivate);
        yield* Effect.raceFirst(
          observeCustomerFixtureUntil(
            blockedByWriter,
            ([row]) => row?.waiting === true,
            'route deactivation behind the in-flight Commerce receipt',
          ),
          Fiber.join(closing).pipe(
            Effect.andThen(Effect.fail(unavailable('Route closed before the Commerce receipt committed'))),
          ),
        );
        yield* beforeReceipt.release;
        yield* Fiber.join(closing);
        expect(yield* settledStatus(inFlight.effectId)).toEqual([{ status: 'accepted_no_change' }]);
        expect((yield* originalInvocation(inFlight.effectId)).principalId).toBe(systemId);
        expect(yield* receiptsFor(inFlight.effectId)).toHaveLength(1);
        yield* beforeReceipt.worker.child.kill();
        yield* beforeReceipt.worker.child.exitCode;
        yield* markPhase('membership-fence-worker-done', fenceStart);
        yield* replaceRoute;
        const probe = yield* submit(selectedCode, 'INTERNAL_VERIFIED_CUSTOMER_BEFORE_RETIREMENT');
        expect(probe.status).toBe(202);
        const prepared = yield* probe.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
        const [pinnedCommand] = yield* pinnedMemberships(prepared.jobId);
        assert.isDefined(pinnedCommand);
        // The following order repeats the assignment (no change). Hold its real Commerce transaction before receipt
        // insertion. No invocation, status, result or receipt is injected. The expired claim and its
        // successor cannot settle until the receipt commits and the membership purpose is retired.
        const nextResponse = yield* submit(selectedCode, 'INTERNAL_ERP_FOLLOWING_LOST_ACK');
        expect(nextResponse.status).toBe(202);
        const next = yield* nextResponse.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
        const [nextCommand] = yield* pinnedMemberships(next.jobId);
        assert.isDefined(nextCommand);
        const successorResponse = yield* submit(selectedCode, 'INTERNAL_ERP_AFTER_MEMBERSHIP_REFUSAL');
        expect(successorResponse.status).toBe(202);
        const successor = yield* successorResponse.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
        // Fault the private acknowledgement only, never the owner call or its facts. nextval survives
        // the rolled-back settlement so the test observes a lost acknowledgement, not just an eventual denial.
        yield* admin`create sequence public.erp_fixture_lost_ack`;
        yield* admin`create table public.erp_fixture_ack_gate(effect_id uuid primary key)`;
        yield* admin`insert into public.erp_fixture_ack_gate values (${nextCommand.effectId})`;
        yield* admin`create function public.erp_fixture_lose_settlement() returns trigger language plpgsql as $$ begin if new.state='settled' and exists(select from public.erp_fixture_ack_gate where effect_id=new.effect_id) then perform nextval('public.erp_fixture_lost_ack'); raise exception 'Disposable fixture lost acknowledgement' using errcode='40001'; end if; return new; end $$`;
        yield* admin`grant select on public.erp_fixture_ack_gate to ontos_runtime`;
        yield* admin`grant usage on sequence public.erp_fixture_lost_ack to ontos_runtime`;
        yield* admin`create trigger erp_fixture_lose_settlement before update of state on symmy_integration.job_effects for each row execute function public.erp_fixture_lose_settlement()`;
        const receiptLock = yield* pauseReceipt(pinnedCommand.effectId, prepared.jobId, 'ERP_ORIGINAL');
        const { worker: first } = receiptLock;
        const ownerState = admin<{
          kind: string | null;
          status: string;
        }>`select status,committed_reply_json->>'kind' as kind from core.action_invocations where tenant_id=${tenantId} and action_key=${membershipActionKey} and idempotency_key=${pinnedCommand.effectId}`;
        expect(['received', 'running']).toContain((yield* ownerState)[0]?.status);
        expect(
          yield* admin`update symmy_integration.job_effects set lease_until=clock_timestamp()-interval '1 second' where effect_id=${pinnedCommand.effectId} and state='attempting' and owner_request_hash is not null returning effect_id`,
        ).toHaveLength(1);
        expect(yield* purge(prepared.jobId)).toEqual([{ status: 'BLOCKED' }]);
        expect(
          yield* admin`update core.outbox_deliveries d set claim_expires_at=clock_timestamp()-interval '1 second' from core.outbox_messages m where m.outbox_message_id=d.outbox_message_id and m.tenant_id=${tenantId} and d.worker_key=${customerWorkerKey} and m.payload_json->>'jobId'=${prepared.jobId} and d.status='processing' returning d.outbox_delivery_id`,
        ).toHaveLength(1);
        // Hold acknowledgement and new claims at Symmy, not a Commerce read that pinned recovery no longer needs.
        const settlementBarrier = yield* holdLock(
          admin,
          admin`select effect_id from symmy_integration.job_effects where tenant_id=${tenantId} and job_id in (${prepared.jobId},${next.jobId},${successor.jobId}) for update`,
        );
        const retry = yield* activateWorker('retry');
        yield* observeCustomerFixtureUntil(
          deliveryFor(prepared.jobId),
          ([row]) => row?.status === 'processing' && row.reclaimed,
          'original delivery reclaim',
        );
        yield* receiptLock.release;
        yield* observeCustomerFixtureUntil(ownerState, (rows) => rows[0]?.kind === 'result', 'original owner commit');
        expect(yield* receiptsFor(pinnedCommand.effectId)).toHaveLength(1);
        yield* observeCustomerFixtureUntil(
          admin<{
            waiting: boolean;
          }>`select exists(select from pg_stat_activity where ${settlementBarrier.pid}=any(pg_blocking_pids(pid))) as waiting`,
          ([row]) => row?.waiting === true,
          'reclaimed effect settlement',
        );
        const retired = yield* retireSourceProcessingNativePurpose({
          connections: isolated.connections,
          governancePrincipalId: fixture.governancePrincipalId,
          legalEntityId,
          ownedDatabase: isolated,
          purpose: governancePurpose,
          purposeRef: yield* Schema.decodeUnknownEffect(ProcessingPurposeRefSchema)(dataPrivacy.purposeRef),
          tenantId,
        });
        expect(retired.lifecycle).toBe('RETIRED');
        // Customer processing is still current; the next refusal can only come from membership authority.
        yield* settlementBarrier.release;
        const settlement = (id: string) =>
          admin<{
            state: string;
            status: string;
          }>`select state,outcome->>'status' as status from symmy_integration.job_effects where tenant_id=${tenantId} and job_id=${id}`;
        expect(
          yield* observeCustomerFixtureUntil(
            settlement(prepared.jobId),
            (rows) => rows[0]?.state === 'settled',
            'reclaimed owner settlement',
          ),
        ).toEqual([{ state: 'settled', status: 'accepted_no_change' }]);
        const reclaimedNative = yield* originalInvocation(pinnedCommand.effectId);
        const reclaimedDelivery = yield* Schema.decodeUnknownEffect(uuidText)(
          reclaimedNative.authContextRef.slice(prefix.length),
        );
        yield* observeCustomerFixtureUntil(
          admin<{
            status: string;
          }>`select status from core.outbox_deliveries where outbox_delivery_id=${reclaimedDelivery}`,
          (rows) => rows[0]?.status === 'done',
          'reclaimed delivery acknowledgement',
        );
        const deniedReceipt = yield* readOriginalReceipt(reclaimedNative).pipe(Effect.flip);
        expect(Schema.is(CustomerGroupMembershipSourceReceiptNotFoundProblemSchema)(deniedReceipt)).toBe(true);
        expect(yield* purge(prepared.jobId)).toEqual([{ status: 'PURGED' }]);
        yield* observeCustomerFixtureUntil(
          admin<{ is_called: boolean }>`select is_called from public.erp_fixture_lost_ack`,
          (rows) => rows[0]?.is_called === true,
          'rolled-back refusal acknowledgement',
        );
        expect(yield* refusalFor(nextCommand.effectId)).toEqual([{ kind: 'rejection' }]);
        expect(yield* receiptsFor(nextCommand.effectId)).toEqual([]);
        expect(yield* purge(next.jobId)).toEqual([{ status: 'BLOCKED' }]);
        // A refused but unacknowledged predecessor still owns its turn: observe the real successor claim waiting,
        // not just a final denial that could also have been obtained by dispatching the successor too early.
        const [following] = yield* pinnedMemberships(successor.jobId);
        assert.isDefined(following);
        yield* observeCustomerFixtureUntil(
          admin<{
            waiting: boolean;
          }>`select waiting_since is not null as waiting from symmy_integration.membership_source_orders where tenant_id=${tenantId} and effect_id=${following.effectId}`,
          ([row]) => row?.waiting === true,
          'ordered successor waiting for the refused predecessor',
        );
        expect(yield* refusalFor(following.effectId)).toEqual([]);
        yield* retry.child.kill();
        yield* retry.child.exitCode;
        yield* first.child.kill();
        yield* first.child.exitCode;
        const replacementStart = yield* markPhase('membership-reclaim-done', fenceStart);
        // Even with the membership assertion authority retired, exact replay returns the original job;
        // a fresh request for the same customer cannot admit a job.
        const jobsBeforeDenial = yield* admittedJobs;
        const replayAfterRetirement = yield* submit();
        expect(replayAfterRetirement.status).toBe(202);
        expect(
          yield* replayAfterRetirement.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema))),
        ).toEqual(admitted);
        const refused = yield* submit(selectedCode, 'INTERNAL_C14_FRESH_AFTER_RETIREMENT');
        expect(refused.status).toBe(403);
        expect(yield* admittedJobs).toEqual(jobsBeforeDenial);
        // END cannot archive the executor while the lost acknowledgement is pinned, even though the
        // owner invocation already holds its rejection. No bindings or archive record may escape the rollback.
        const executorState = (principalId: string) =>
          admin`select p.status as principal, b.status as binding from core.principals p
            join core.access_workload_bindings b using (tenant_id, principal_id)
            where p.tenant_id=${tenantId} and p.principal_id=${principalId} and p.kind='system'
              and p.system_workload_key=${customerWorkerKey} and b.workload_key=p.system_workload_key`;
        const refusedEnd = yield* operator.workload('END', 'ERP_END_WITH_UNSETTLED_PIN');
        expect(refusedEnd.status).toBe(503);
        expect(yield* executorState(systemId)).toEqual([{ binding: 'active', principal: 'active' }]);
        const submitterControl = makeOwnedSymmySubmitWorkloadControlNative({
          integrationPrincipalId: integration.principalId,
          operatorPrincipalId: integration.issuerPrincipalId,
          operatorProviderUserId: shell.providerUserId,
          ownedDatabase: isolated,
          purpose: governancePurpose,
          tenantId,
        });
        const beforeFence = yield* submitterControl;
        expect((yield* beforeFence.revoke().pipe(Effect.flip)).stage).toBe('binding-revoke');
        expect(
          yield* admin`select status from core.access_workload_bindings where binding_id=${beforeFence.originalBinding.bindingId}`,
        ).toEqual([{ status: 'active' }]);
        yield* admin`drop trigger erp_fixture_lose_settlement on symmy_integration.job_effects`;
        yield* deactivate;
        expect(yield* settlement(next.jobId)).toEqual([{ state: 'settled', status: 'denied' }]);
        const afterFence = yield* submitterControl;
        yield* afterFence.revoke();
        expect(
          yield* admin`select status from core.access_workload_bindings where binding_id=${afterFence.originalBinding.bindingId}`,
        ).toEqual([{ status: 'revoked' }]);
        const end = yield* operator.workload('END', 'ERP_END_RECONCILED');
        expect(end.status).toBe(200);
        const decodeWorkload = Schema.decodeUnknownEffect(SystemWorkloadEnrollmentResponseSchema);
        const ended = yield* end.json.pipe(Effect.flatMap(decodeWorkload));
        expect(
          Match.value(ended).pipe(
            Match.tag('ENDED', (answer) => answer.principalId),
            Match.orElse((answer) => answer._tag),
          ),
        ).toBe(systemId);
        expect(yield* executorState(systemId)).toEqual([{ binding: 'revoked', principal: 'archived' }]);
        const enroll = yield* operator.workload('ENROLL', 'ERP_ENROLL_SUCCESSOR');
        expect(enroll.status).toBe(200);
        const enrolled = yield* enroll.json.pipe(Effect.flatMap(decodeWorkload));
        const successorExecutor = yield* Match.value(enrolled).pipe(
          Match.tag('ENROLLED', (answer) => Effect.succeed(answer.principalId)),
          Match.orElse(() => Effect.fail(unavailable('No successor enrollment'))),
        );
        expect(successorExecutor).not.toBe(systemId);
        expect(yield* executorState(successorExecutor)).toEqual([{ binding: 'active', principal: 'active' }]);
        expect(yield* purge(next.jobId)).toEqual([{ status: 'PURGED' }]);
        expect(yield* settlement(successor.jobId)).toEqual([{ state: 'settled', status: 'denied' }]);
        const adminCore = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
        const outboxWake = yield* OutboxWake.pipe(
          Effect.provide(OutboxWakeLive),
          Effect.provideService(CoreDatabase, { executor: adminCore }),
        );
        // The retry worker observed the successor waiting for its earlier, still-unacknowledged predecessor and
        // deferred the delivery for a lease-shaped fallback. Both orders are now settled by the route fence; using
        // Core's native wake removes only that stale pacing delay, leaving the replacement worker to claim and
        // acknowledge the real delivery.
        yield* outboxWake.advance({
          consumerModuleKey: symmyModuleKey,
          payloadEquals: { jobId: successor.jobId },
          producerModuleKey: symmyModuleKey,
          tenantId,
          topic: outboxTopic,
          wakeAt: DateTime.toDateUtc(yield* DateTime.now),
          workerKey: customerWorkerKey,
        });
        // The operator already settled the unpinned successor in the closed epoch. A new worker
        // observes that terminal refusal without impersonating either retired principal.
        const replacementWorker = yield* activateWorker('replacement');
        yield* observeCustomerFixtureUntil(
          deliveryFor(successor.jobId),
          ([row]) => row?.status === 'done',
          'successor delivery after executor replacement',
        );
        expect(yield* settlement(successor.jobId)).toEqual([{ state: 'settled', status: 'denied' }]);
        expect(yield* ownerState).toEqual([{ kind: 'result', status: 'succeeded' }]);
        yield* replacementWorker.child.kill();
        yield* replacementWorker.child.exitCode;
        yield* markPhase('membership-replacement-done', replacementStart);
        const [implicit] = yield* admin<{
          count: number;
        }>`select count(*)::integer as count from core.action_invocations where tenant_id=${tenantId} and (action_key like 'commerce.pricing.%' or action_key like 'commerce.assortment.%' or action_key like '%promotion%' or action_key in ('commerce.customer-context.assign-customer-price-group','commerce.customer-context.assign-counterparty-price-group'))`;
        expect(implicit?.count).toBe(0);
        const [writes] = yield* admin<{
          count: number;
        }>`select count(*)::integer as count from core.action_invocations where tenant_id=${tenantId} and action_key=${membershipActionKey} and status='succeeded' and committed_reply_json->>'kind'='result'`;
        expect(writes?.count).toBe(5);
        yield* Effect.logInfo(
          'INTERNAL_C14 selected Membership route settled one actual native ASSIGN with exact original receipt',
        );
        return yield* Effect.void;
      }),
    ).pipe(Effect.provide(customerFixtureServices)),
  360_000,
);
