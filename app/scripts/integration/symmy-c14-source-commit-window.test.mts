import { makeActiveApplicationCompositionService } from '@app/core-runtime';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { sourceProcessingEndOperationNative } from '@app/privacy/testing/source-processing-end-operation-native';
import { seedSourceProcessingNativeFixture } from '@app/privacy/testing/source-processing-native';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { PgClient } from '@effect/sql-pg';
import { assert, expect, it } from 'effect-rstest';
import { Deferred, Effect, Fiber, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { makeScriptedBoundAccessGate } from '../../packages/core-runtime/src/testing/access-gate.ts';
import { TrustedPrincipalContextSchema } from '../../packages/core-runtime/src/actions/principal-context.ts';
import { makeActionRepository } from '../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../packages/core-runtime/src/actions/runtime.ts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '../../packages/core-runtime/src/auth/staff-authentication-namespace.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { makeModuleEntrypointGateway } from '../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { makeModuleStateGate } from '../../packages/core-runtime/src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import { testOperationalScopeResolver } from '../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  customerFixtureServices,
  makeSymmyC14CustomerFixture,
  observeCustomerFixtureUntil,
} from './support/symmy-c14-customer-assignment-fixture.mts';
import { customerContexts } from './support/symmy-c14-customer-contexts.mts';
import { customerFixtureUuid as uuid } from './support/symmy-c14-customer-native-authority.mts';
import { contactRecordId, customersBody } from './support/symmy-c14-customer-public.mts';
import { startProductWorker, SymmyC14ProductFixtureUnavailable } from './support/symmy-c14-product-runtime.mts';

/*
 * #1782 characterization of the order between a standing grant end and a Symmy job admission that has passed its final
 * Privacy recheck. It asserts that order, what dispatch writes afterwards and what remains after a renewal. The owner
 * decision (D2) left the order unchanged: Core's Tenant lock decides it.
 *
 * REAL: the Shell gateway, the Symmy, Party, Commerce and Privacy BFFs with their preflight and governed calls, the
 * `admit-symmy-job` Action, the Symmy worker, owner persistence. The grant is ended by Privacy's own end Action on a
 * Core Action runtime with the real composition fence, module-state gate and Action repository.
 * SUBSTITUTED: for that end Action only, the access answer, scope revalidation and gateway authentication.
 * The window is held open by an EXCLUSIVE table lock on `symmy_integration.import_jobs`: reads pass, the insert waits.
 * Needs the module and Shell runtime contract files in `dist`, which their generators write from source.
 */

type CustomerFixture = Effect.Success<ReturnType<typeof makeSymmyC14CustomerFixture>>;
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });
const partyModule = 'party.registry';
const acceptedJob = Schema.Struct({ jobId: SymmyJobStatusResponseSchema.members[0].fields.jobId });
const jobKey = 'INTERNAL_C14_COMMIT_WINDOW_CONTACT';
const contact = { preferred: true, type: 'EMAIL', value: 'commit.window@example.test' } as const;

/** The standing grant a contact intake of the existing customer needs; a second call renews an ended route. */
const governContact = Effect.fn('SymmyC14CommitWindow.govern')(function* govern(fixture: CustomerFixture) {
  const contexts = customerContexts(
    {
      integrationPrincipalId: fixture.integration.principalId,
      partyId: fixture.partyReceipt.partyRef.resourceId,
      profileId: fixture.profileReceipt.profileRef.resourceId,
      source: fixture.sourceIdentity,
      systemId: fixture.systemId,
    },
    jobKey,
    [{ contacts: [contact], kind: 'existing', recordId: fixture.recordId }],
  );
  yield* seedSourceProcessingNativeFixture({
    connections: fixture.isolated.connections,
    contexts: contexts.filter(({ request }) => request.target === null),
    contractEvidenceRef: 'INTERNAL_C14_COMMIT_WINDOW_STANDING_GRANT',
    controllerRef: 'internal:customer-conformance',
    dataCategoryRefs: ['INTERNAL_C14_CUSTOMER_RECORD'],
    governancePrincipalId: fixture.governancePrincipalId,
    grants: [
      {
        allowTargetless: true,
        consumerModuleId: 'integration.symmy',
        operation: 'CUSTOMER_SOURCE_INTAKE',
        targetKinds: ['PARTY_CONTACT_POINT'],
      },
      { allowTargetless: true, consumerModuleId: partyModule, operation: 'CREATE', targetKinds: ['PARTY'] },
      { allowTargetless: true, consumerModuleId: partyModule, operation: 'EVIDENCE_READ', targetKinds: ['PARTY'] },
      { allowTargetless: false, consumerModuleId: partyModule, operation: 'ADD_CONTACT_POINT', targetKinds: ['PARTY'] },
      ...(['customer-profile-source.write', 'customer-profile-source.read'] as const).map(
        (operation) =>
          ({
            allowTargetless: false,
            consumerModuleId: 'commerce.customer-context',
            operation,
            targetKinds: ['RETAIL_CUSTOMER_PROFILE'],
          }) as const,
      ),
    ],
    legalEntityId: fixture.legalEntityId,
    meaning: 'Explicit internal standing grant for one contact of the existing fixture customer',
    tenantId: fixture.tenantId,
  });
});

/** Prepares Privacy's own end Action with the transaction locks a deployed runtime takes; the returned Effect runs it. */
const prepareEndGrant = Effect.fn('SymmyC14CommitWindow.prepareEndGrant')(function* prepareEndGrant(
  fixture: CustomerFixture,
) {
  const [grant] = yield* fixture.admin<{ id: string; revision: number }>`select authorization_id as id,revision
    from privacy.source_processing_authorizations where tenant_id=${fixture.tenantId} and lifecycle='ACTIVE'`;
  assert.isDefined(grant);
  const crypto = yield* SecureRandom.SecureRandom;
  const database = yield* makeCoreDatabase(fixture.isolated.connections.runtime, DATABASE_POOLS.ownerRequest);
  const moduleStateGate = makeModuleStateGate(makeTenantModuleStateService(database));
  const privacy = fixture.contracts.find(({ deployment }) => deployment.appId === 'privacy');
  assert.isDefined(privacy);
  const runtime = makeActionRuntime(
    database,
    makeActionRepository(crypto),
    { checkActionPermission: () => Effect.succeed('allowed' as const) },
    testOperationalScopeResolver,
    {
      accessDecision: makeScriptedBoundAccessGate('allowed').bound,
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(fixture.snapshot)),
      expectedDeployment: privacy.deployment,
      moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
      moduleStateGate,
      ownerRegistration: sourceProcessingEndOperationNative.registration,
    },
  );
  // The governance operator's own session binding, which the Action invocation names.
  const authBindingId = yield* uuid;
  yield* fixture.admin`insert into core.principal_auth_bindings
    (principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values (${authBindingId},${fixture.tenantId},${fixture.governancePrincipalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},
      'better_auth','user',${yield* uuid},'active')`;
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: 'fixture:commit-window-governance',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'session',
    legalEntityId: fixture.legalEntityId,
    principalId: fixture.governancePrincipalId,
    tenantId: fixture.tenantId,
  });
  return runtime.runAction({
    payload: { authorizationId: grant.id, expectedRevision: grant.revision, reason: 'fixture:ended-in-commit-window' },
    principal,
    registration: sourceProcessingEndOperationNative.action,
    transport: { correlationId: yield* uuid, idempotencyKey: yield* uuid, targetModuleKey: 'privacy.core' },
  });
});

/** Everything the Symmy admission and its Privacy candidate can leave behind, as the database holds it now. */
const observe = (fixture: CustomerFixture) => {
  const { admin, legalEntityId, tenantId } = fixture;
  const childRecord = contactRecordId(fixture.recordId, contact);
  return Effect.all(
    {
      // Candidate rows joined to the succeeded admission receipt and fence of their own job, by this test's own query.
      bindings: admin`select f.state as fence,i.status as receipt,z.lifecycle as grant_lifecycle
        from privacy.source_processing_admissions a
        join privacy.source_processing_authorizations z
          on z.tenant_id=a.tenant_id and z.authorization_id=a.authorization_id
        join core.action_invocations i on i.tenant_id=a.tenant_id and i.legal_entity_id=a.legal_entity_id
          and i.principal_id=a.symmy_principal_id and i.action_invocation_id=a.symmy_invocation_id
          and i.status='succeeded' and i.action_key='integration.symmy.admit-symmy-job'
          and i.committed_reply_json->>'kind'='result'
          and i.committed_reply_json->'encoded'->>'sourcePreparationId'=a.symmy_preparation_id::text
        join core.source_execution_fences f
          on f.tenant_id=i.tenant_id and f.admission_invocation_id=i.action_invocation_id
        where a.tenant_id=${tenantId} and a.legal_entity_id=${legalEntityId} and a.role='CHILD'
          and a.source_record->>'recordId'=${childRecord}`,
      candidates: admin`select count(*)::integer as count from privacy.source_processing_admissions
        where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and role='CHILD'
          and source_record->>'recordId'=${childRecord}`,
      grants: admin`select lifecycle,count(*)::integer as count from privacy.source_processing_authorizations
        where tenant_id=${tenantId} group by lifecycle order by lifecycle`,
      jobs: admin`select count(*)::integer as count from symmy_integration.import_jobs where tenant_id=${tenantId}`,
      // Owner writes of any module other than Symmy's own admission and Privacy's own Actions.
      ownerWrites: admin`select count(*)::integer as count from core.action_invocations
        where tenant_id=${tenantId} and status='succeeded'
          and (action_key like 'party.%' or action_key like 'commerce.%')`,
      points: admin`select count(*)::integer as count from party.party_contact_points where tenant_id=${tenantId}`,
    },
    { concurrency: 1 },
  );
};

it.live(
  'INTERNAL_C14 orders a grant end that arrives between the Symmy intake recheck and its job commit',
  () =>
    Effect.scoped(
      Effect.gen(function* commitWindow() {
        const fixture = yield* makeSymmyC14CustomerFixture({
          allowedOwnerOperations: [
            { entrypointKey: 'party.registry.add-contact-point', moduleId: partyModule, schemaVersion: '1' },
          ],
          initializeScopes: ({ admin, legalEntityId, principalId, tenantId }) =>
            testCoreDatabase.pipe(
              Effect.provideService(PgClient.PgClient, admin),
              Effect.flatMap((core) =>
                writeTestTenantScopes(core, { legalEntityIds: [legalEntityId], principalId, tenantId }),
              ),
            ),
        });
        const { admin, tenantId } = fixture;
        yield* governContact(fixture);
        const before = yield* observe(fixture);
        expect(before.bindings).toEqual([]);
        expect(before.candidates).toEqual([{ count: 0 }]);

        const endGrant = yield* prepareEndGrant(fixture);
        const holder = yield* PgClient.make({
          url: Redacted.make(fixture.isolated.connections.admin.connectionString),
        });
        const held = yield* Deferred.make<number>();
        const release = yield* Deferred.make<boolean>();
        const barrier = yield* Effect.forkScoped(
          holder.withTransaction(
            Effect.gen(function* holdInsert() {
              yield* holder`lock table symmy_integration.import_jobs in exclusive mode`;
              const [backend] = yield* holder<{ pid: number }>`select pg_backend_pid() as pid`;
              assert.isDefined(backend);
              yield* Deferred.succeed(held, backend.pid);
              yield* Deferred.await(release);
            }),
          ),
        );
        const holderPid = yield* Deferred.await(held);
        const submission = yield* Effect.forkScoped(
          fixture.submitResponse(
            jobKey,
            customersBody({
              contacts: [contact],
              customerId: fixture.recordId,
              firstName: 'Internal',
              kind: 'PERSON',
              lastName: 'Customer',
            }),
          ),
        );
        const waitingInsert = admin<{ pid: number }>`select pid from pg_stat_activity
          where ${holderPid}=any(pg_blocking_pids(pid)) and query ilike '%insert into%import_jobs%'`;
        // The blocked statement is the job insert, which runs only after the Action's final Privacy recheck.
        const [writer] = yield* observeCustomerFixtureUntil(
          waitingInsert.pipe(
            Effect.flatMap((rows) =>
              submission.pollUnsafe() === undefined
                ? Effect.succeed(rows)
                : Fiber.join(submission).pipe(
                    Effect.flatMap((early) => early.text.pipe(Effect.map((body) => `${early.status} ${body}`))),
                    Effect.flatMap((answer) => Effect.fail(unavailable(`Answered before the window: ${answer}`))),
                  ),
            ),
          ),
          (rows) => rows.length === 1,
        );
        assert.isDefined(writer);
        const stopped = yield* observe(fixture);
        expect(stopped.candidates).toEqual([{ count: 1 }]);
        expect(stopped.bindings).toEqual([]);
        expect(stopped.jobs).toEqual(before.jobs);

        // Asserted: the end Action does not commit while the admission is stopped; it is blocked by that admission.
        const ending = yield* Effect.forkScoped(endGrant);
        yield* observeCustomerFixtureUntil(
          admin`select pid from pg_stat_activity
            where ${writer.pid}=any(pg_blocking_pids(pid)) and query ilike '%core%tenants%for no key update%'`,
          (rows) => rows.length === 1,
        );
        expect(ending.pollUnsafe()).toBeUndefined();
        expect((yield* observe(fixture)).grants).toEqual(before.grants);

        yield* Deferred.succeed(release, true);
        yield* Fiber.join(barrier);
        const response = yield* Fiber.join(submission);
        expect(yield* Fiber.join(ending)).toMatchObject({ lifecycle: 'ENDED' });
        const committed = yield* observe(fixture);
        // Asserted: job, receipt, open fence and child binding row are committed, and the grant then ended.
        expect(response.status).toBe(202);
        expect(committed.jobs).not.toEqual(before.jobs);
        expect(committed.bindings).toEqual([{ fence: 'open', grant_lifecycle: 'ENDED', receipt: 'succeeded' }]);

        const accepted = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(acceptedJob)));
        yield* startProductWorker(fixture.workerArtifact, {
          ...fixture.environment,
          ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_COMMIT_WINDOW_WORKER',
          ONTOS_GATEWAY_MODULE_API_KEY: fixture.moduleKey,
        });
        const effects = admin<{ effect_key: string; outcome: string | null; state: string }>`select
            effect_key,state,outcome->>'status' as outcome from symmy_integration.job_effects
          where tenant_id=${tenantId} and job_id=${accepted.jobId} order by effect_key`;
        // Every effect of the job has reached its final state before the owner ledgers are compared.
        const dispatched = yield* observeCustomerFixtureUntil(
          effects,
          (rows) => rows.length === 4 && rows.every(({ state }) => state === 'settled'),
        ).pipe(Effect.tapError(() => effects.pipe(Effect.flatMap(Effect.logError))));
        expect(dispatched).toEqual([
          { effect_key: 'contact-add', outcome: 'unsupported', state: 'settled' },
          { effect_key: 'party-create', outcome: 'denied', state: 'settled' },
          { effect_key: 'party-names', outcome: 'unsupported', state: 'settled' },
          { effect_key: 'retail-profile', outcome: 'unsupported', state: 'settled' },
        ]);
        const after = yield* observe(fixture);
        // Asserted: dispatch after the end writes nothing to Party or Commerce.
        expect(after.ownerWrites).toEqual(before.ownerWrites);
        expect(after.points).toEqual(before.points);

        // Renewal: the binding row and the admission receipt committed under the ended grant are still present.
        yield* governContact(fixture);
        const renewed = yield* observe(fixture);
        // The fixture's own earlier renewal left one ended grant before this run ended the second.
        expect(renewed.grants).toEqual([
          { count: 1, lifecycle: 'ACTIVE' },
          { count: 2, lifecycle: 'ENDED' },
        ]);
        expect(renewed.bindings).toHaveLength(1);
        expect(renewed.points).toEqual(before.points);
      }),
    ).pipe(Effect.provide(customerFixtureServices)),
  { timeout: 300_000 },
);
