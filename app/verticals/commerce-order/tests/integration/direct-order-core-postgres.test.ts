import {
  DatabaseIdentityEnrollmentContext,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { ReceiveOrderSubmissionPayloadSchema } from '../../shared/actions/receive-order-submission.ts';
import { receiveOrderSubmissionAction } from '../../src/actions/receive-order-submission.action.ts';
import { CoreSearchStaffWriters, CORE_SEARCH_STAFF_NO_EPOCH } from '@app/core-runtime/search/foundation/contracts';
import {
  staffFirstBuildScope,
  staffFirstBuildTransaction,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Effect, Fiber, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { LegalEntityIdSchema, PrincipalIdSchema } from '../../../../packages/core-runtime/src/access/ids.ts';
import { bindFixedAccessGate } from '../../../../packages/core-runtime/tests/support/fixed-access-gate.ts';
import {
  cell,
  makeAuthority,
  makeCheck,
  principalHolder,
  tenant,
} from '../../../../packages/core-runtime/tests/unit/access-decision-support.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { makeModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { makeModuleStateGate } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../../../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  openActionRuntimeOptions,
} from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { makeTestPgClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  PAUSED_IMPORT_MODULE,
  awaitSessionBlockedBy,
  startPausedImport,
} from '../../../../packages/core-runtime/tests/support/paused-import.ts';
import {
  CommitDirectSchema,
  DirectProofsSchema,
  DirectReceiptSchema,
  PrepareDirectSchema,
} from '../../shared/domain/direct-order.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commitOrderAction } from '../../src/actions/commit-order.action.ts';
import { prepareOrderCommitmentAction } from '../../src/actions/prepare-order-commitment.action.ts';
import { recordOrderProofSetAction } from '../../src/actions/record-order-proof-set.action.ts';
import { orderCommitmentStateRead } from '../../src/api/order-commitment-state.read.ts';
import { orderStaffIndexUnit } from '../../src/search/order.staff-index.ts';
import { orderAuthorizationOverlay } from '../../src/services/order-authorization-overlay.ts';
import { ApprovalOwnerGateway } from '../../src/services/approval-owner-gateway.ts';
import { commerceOrderStaffSearchDeployment } from '../../src/staff-search.registrations.ts';
import { commerceOrderRegistration } from '../../vertical.registration.ts';
import { directOrderInput, submissionFor } from '../support/direct-order.ts';
import { actor, uuid } from '../support/direct-order-database.ts';
import { makeOrderSnapshot } from '../support/order-composition.ts';
import { moduleActor, verifiedScope } from '../support/verified-gateway-scope.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const registrations = commerceOrderStaffSearchDeployment;
const moduleKey = 'commerce.order';
const databaseIdentities = defineDatabaseIdentityEnrollment([]);
const services = Layer.mergeAll(
  Layer.succeed(DatabaseIdentityEnrollmentContext, databaseIdentities),
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(ApprovalOwnerGateway, {}),
  CoreSearchStaffWritersLive({ registrations, writerModuleKey: moduleKey }),
);

const transport = (idempotencyKey: string) => ({ correlationId: 'guest-test', idempotencyKey });

const commercialWrite = 'commerce.order.commitment.prepare-commercial-amounts';
const prepareRight = 'commerce.order.commitment.prepare';
const commitRight = 'commerce.order.order.commit';

const denied = (reason: string) => ({
  code: 'action_permission_denied',
  reasons: expect.arrayContaining([reason]),
});

// Gateway v3 keeps the calling module and the rights holder distinct. Only a human subject can
// exercise Core grants. The service control must fail even when the fixture supplies cells.
// The grants are fixed witnesses. The principal lookup, access decision and runtime fences are Core's.
const orderFixture = Effect.fn('OrderTest.fixture')(function* orderFixture(
  scenario: 'card' | 'NET' | 'service',
  /** `stored`: the production module state gate, which locks the Tenant row as every write of it does. */
  moduleStates: 'open' | 'stored' = 'open',
) {
  const snapshot = yield* makeOrderSnapshot();
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'stabilization-1257-approval-fresh-proof',
    sourceConnections: yield* loadDatabaseConnectionPair(),
  });
  const admin = yield* makeTestPgClient(isolated.connections.admin.connectionString);
  const runtime = yield* makeTestPgClient(isolated.connections.runtime.connectionString);
  const executor = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
  const owner = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
  const principal = verifiedScope(
    { legalEntityId: yield* uuid, tenantId: tenant },
    { actor, revision: snapshot.composition.revision },
  );
  const { authBindingId, authenticationNamespaceId, principalId, tenantId } = principal;
  const { commit, prepare } = yield* directOrderInput(
    principal,
    scenario === 'NET' ? 'RETAIL' : 'GUEST',
    'one',
    scenario === 'NET' ? 'NET' : 'card',
  );
  const { legalEntityId } = commit.binding;
  yield* admin`insert into core.tenants(tenant_id,slug,name,status,default_locale)
    values (${tenantId},'guest-test','Order test','active','cs')`;
  yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
    values (${legalEntityId},${tenantId},'Seller','CZ','12345678','active')`;
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,display_name,status)
    values (${principalId},${tenantId},${scenario === 'service' ? 'service' : 'human'},'Order Gate','active')`;
  yield* admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,
    authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values (${authBindingId},${tenantId},${principalId},${authenticationNamespaceId},'test','api_key','gate','active')`;
  // Scopes are written through the shared runtime identity, the one role that installs a tenant scope.
  yield* writeTestTenantScopes(executor, { legalEntityIds: [legalEntityId], principalId, tenantId });
  const options = {
    applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    databaseIdentities,
    expectedDeployment: ultramodernApiMarker,
    ownerAuthorizationOverlay: orderAuthorizationOverlay,
    ownerRegistration: commerceOrderRegistration,
  };
  if (moduleStates === 'stored') {
    for (const activeModule of [moduleKey, PAUSED_IMPORT_MODULE]) {
      yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state)
        values (${tenantId},${activeModule},'active')`;
    }
  }
  const storedGate = makeModuleStateGate(makeTenantModuleStateService({ executor }));
  const { moduleEntrypointGateway, moduleStateGate } =
    moduleStates === 'open'
      ? openActionRuntimeOptions
      : { moduleEntrypointGateway: makeModuleEntrypointGateway(storedGate), moduleStateGate: storedGate };
  const repository = makeActionRepository(yield* SecureRandom.SecureRandom);
  const runtimeFor = (accessDecision: ReturnType<typeof bindFixedAccessGate>) =>
    makeActionRuntime(
      { executor },
      repository,
      { checkActionPermission: () => Effect.succeed('allowed') },
      testOperationalScopeResolver,
      { ...options, accessDecision, contextAccess: allowTenantPermissions, moduleEntrypointGateway, moduleStateGate },
    );
  const gate = (capabilities: readonly string[], limitMinor = 25_000) => {
    const holder = principalHolder(PrincipalIdSchema.make(principalId));
    const authority = {
      cells: capabilities.map((capability) =>
        capability !== commitRight && capability !== prepareRight
          ? cell({ capability, holder })
          : cell({ amountCeiling: { currency: 'CZK', limitMinor }, capability, holder }),
      ),
      legalEntityScope: {
        _tag: 'LegalEntity' as const,
        legalEntityId: LegalEntityIdSchema.make(legalEntityId),
        tenantId: tenant,
      },
      membershipDeadlines: [],
    };
    return bindFixedAccessGate({
      authorityFor: () => makeAuthority(authority).port,
      check: makeCheck({ authority }).port,
      executor,
    });
  };
  const granted = (capabilities: readonly string[], limitMinor = 25_000) => runtimeFor(gate(capabilities, limitMinor));
  const actions = granted([prepareRight, commercialWrite, commitRight], 200_000);
  const reads = makeReadRuntime(
    { executor },
    moduleEntrypointGateway,
    testOperationalScopeResolver,
    allowTenantPermissions,
    { ...options, accessDecision: gate(['commerce.order.commitment.read-state']) },
  );
  const preparePayload = yield* Schema.encodeEffect(Schema.toCodecJson(PrepareDirectSchema))(prepare);
  const proofs = yield* Schema.encodeEffect(Schema.toCodecJson(DirectProofsSchema))(commit.proofs);
  const encodeCommit = Schema.encodeEffect(Schema.toCodecJson(CommitDirectSchema));
  const submission = yield* submissionFor(prepare.bundle);
  const seed = (runner: typeof actions) =>
    Effect.gen(function* prepareAndRecord() {
      yield* granted([
        'commerce.order.order-submission.receive',
        'commerce.order.order-submission.confirmed-amounts',
      ]).runAction({
        payload: yield* Schema.encodeEffect(Schema.toCodecJson(ReceiveOrderSubmissionPayloadSchema))(submission),
        principal,
        registration: receiveOrderSubmissionAction,
        savedReply: 'answer',
        transport: transport('receive'),
      });
      yield* runner.runAction({
        payload: preparePayload,
        principal,
        registration: prepareOrderCommitmentAction,
        savedReply: 'answer',
        transport: transport('prepare'),
      });
      yield* runner.runAction({
        payload: proofs,
        principal,
        registration: recordOrderProofSetAction,
        savedReply: 'answer',
        transport: transport('proofs'),
      });
    });
  const accept = (key: string, expectedRevision = commit.expectedRevision) =>
    encodeCommit({ ...commit, expectedRevision }).pipe(
      Effect.flatMap((payload) =>
        actions.runAction({
          payload,
          principal,
          registration: commitOrderAction,
          savedReply: 'answer',
          transport: transport(key),
        }),
      ),
    );
  const recover = (continuityId: string) =>
    reads.runRead({
      input: { direct: { ...commit.binding, continuityId } },
      principal,
      registration: orderCommitmentStateRead,
      transport: { correlationId: 'recover' },
    });
  const recoverSubmission = (reference: string, continuityId: string) =>
    reads.runRead({
      input: {
        submission: {
          buyer: submission.submission.intent.buyer,
          cartId: prepare.bundle.purchase.cartId,
          cartRevision: prepare.bundle.purchase.cartRevision,
          continuityId,
          legalEntityId,
          reference,
          storefrontId: prepare.bundle.purchase.storefrontId,
          tenantId,
        },
      },
      principal,
      registration: orderCommitmentStateRead,
      transport: { correlationId: 'recover-submission' },
    });
  const provision = Effect.gen(function* provision() {
    yield* owner.transaction((tx) => provisionOntosSearchStaffCorpus(tx, { moduleKey, registrations, tenantId }));
    const scope = yield* staffFirstBuildScope(moduleKey, principalId, tenantId);
    yield* staffFirstBuildTransaction(scope, (tx) =>
      Effect.gen(function* serveIndex() {
        const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(tx);
        const unit = orderStaffIndexUnit;
        const { buildingEpoch } = yield* writer.changeEpoch({ kind: 'begin-first', unit }, scope);
        yield* writer.changeEpoch(
          { expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH, kind: 'flip', nextEpoch: buildingEpoch ?? '', unit },
          scope,
        );
      }),
    ).pipe(Effect.provideService(CoreDatabase, { executor }));
  });
  const caller = (appId?: string) =>
    verifiedScope(
      { legalEntityId, principalId, tenantId },
      appId === undefined
        ? { revision: snapshot.composition.revision }
        : {
            actor: moduleActor(appId),
            revision: snapshot.composition.revision,
          },
    );
  return {
    accept,
    actions,
    admin,
    caller,
    commit,
    encodeCommit,
    executor,
    granted,
    owner,
    prepare,
    preparePayload,
    principal,
    provision,
    recover,
    recoverSubmission,
    seed,
  };
});

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('refuses a service subject even when given the same purchase cells', () =>
    Effect.gen(function* serviceSubject() {
      const { granted, preparePayload, principal } = yield* orderFixture('service');
      expect(
        yield* Effect.flip(
          granted([prepareRight, commercialWrite], 200_000).runAction({
            payload: preparePayload,
            principal,
            registration: prepareOrderCommitmentAction,
            transport: transport('service'),
          }),
        ),
      ).toMatchObject({ code: 'action_permission_denied', reasons: ['deny.actor_subject_invalid'] });
    }),
  );

  suite.effect(
    'commits a guest Order, staff entry, event and outbox atomically and recovers one receipt across retries',
    () =>
      Effect.gen(function* guestAcceptance() {
        const { accept, actions, admin, commit, prepare, principal, provision, recover, recoverSubmission, seed } =
          yield* orderFixture('card');
        const alias = (yield* submissionFor(prepare.bundle)).submission.reviewId;
        expect(yield* recoverSubmission(alias, commit.binding.continuityId)).toEqual({ status: 'UNKNOWN' });
        yield* seed(actions);
        const { continuityId, legalEntityId, tenantId } = commit.binding;
        const empty = Effect.gen(function* noAcceptance() {
          expect(yield* recover(continuityId)).toEqual({ revision: 1, status: 'READY' });
          expect(yield* admin`select order_id from commerce_order.committed_orders`).toEqual([]);
          expect(yield* admin`select resource_id from core.search_structured_entries`).toEqual([]);
          expect(yield* admin`select domain_event_id from core.domain_events`).toEqual([]);
          expect(yield* admin`select outbox_message_id from core.outbox_messages`).toEqual([]);
          expect(
            yield* admin`select status from core.action_invocations where action_key='commerce.order.commit-order' and status='succeeded'`,
          ).toEqual([]);
        });
        expect(yield* Effect.flip(accept('no-index'))).toMatchObject({ code: 'order_commitment_unavailable' });
        yield* empty;
        yield* provision;
        // A non-transactional sequence witnesses the late failure even after the business transaction rolls back.
        yield* admin`create sequence public.outbox_attempt`;
        yield* admin`create function public.reject_acceptance() returns trigger language plpgsql security definer
      set search_path = pg_catalog, pg_temp as $$
      begin
        if exists (select 1 from core.outbox_messages m join core.domain_events e using (domain_event_id)
          join commerce_order.committed_orders o
          on o.order_id=e.subject_resource_id join core.search_structured_entries s on s.resource_id=o.order_id
          where m.outbox_message_id=new.outbox_message_id) then
          perform nextval('public.outbox_attempt');
        end if;
        raise exception 'outbox unavailable';
      end $$`;
        yield* admin`create trigger reject_acceptance after insert on core.outbox_messages
      for each row when (new.topic='commerce.order.accepted') execute function public.reject_acceptance()`;
        expect(yield* Effect.flip(accept('outbox-failure'))).toMatchObject({ code: 'action_transaction_failed' });
        expect(yield* admin`select is_called from public.outbox_attempt`).toEqual([{ is_called: true }]);
        yield* empty;
        yield* admin`drop trigger reject_acceptance on core.outbox_messages`;
        const [left, right] = yield* Effect.all([accept('outbox-failure'), accept('right')], { concurrency: 2 });
        const receipt = yield* Schema.decodeUnknownEffect(DirectReceiptSchema)(left);
        expect(left).toEqual(receipt);
        expect(right).toEqual(receipt);
        const original = yield* admin`select domain_event_id, outbox_message_id from core.outbox_messages`;
        expect(original).toHaveLength(1);
        expect(yield* Effect.flip(accept('outbox-failure'))).toMatchObject({ code: 'action_permission_denied' });
        expect(yield* Effect.flip(accept('outbox-failure', 2))).toMatchObject({ code: 'action_request_hash_conflict' });
        expect(yield* recoverSubmission(alias, 'other-guest')).toEqual({ status: 'UNKNOWN' });
        const visible = { orderNumber: receipt.orderNumber, status: 'ACCEPTED' };
        expect(yield* recoverSubmission(alias, continuityId)).toEqual(visible);
        expect(yield* recoverSubmission(commit.binding.submissionId, continuityId)).toEqual(visible);
        expect(yield* recover('other-guest')).toEqual({ status: 'UNKNOWN' });
        expect(yield* recover(continuityId)).toEqual(receipt);
        expect(yield* accept('again')).toEqual(receipt);
        expect(yield* admin`select domain_event_id, outbox_message_id from core.outbox_messages`).toEqual(original);
        const { orderNumber, orderRef } = receipt;
        const commits = yield* admin<{
          action_invocation_id: string;
          committed_reply_json: unknown;
          idempotency_key: string;
          winner: boolean;
        }>`
      select i.action_invocation_id, i.idempotency_key, i.committed_reply_json, h.operation_id is not null as winner
      from core.action_invocations i left join commerce_order.commitment_history h
        on h.tenant_id=i.tenant_id and h.operation_id=i.action_invocation_id::text and h.kind='COMMITTED'
      where i.action_key='commerce.order.commit-order' and i.status='succeeded'`;
        expect(new Set(commits.map((row) => row.idempotency_key))).toEqual(
          new Set(['outbox-failure', 'right', 'again']),
        );
        for (const row of commits) {
          expect(row.committed_reply_json).toEqual({ encoded: receipt, kind: 'result' });
        }
        const winners = commits.filter((row) => row.winner);
        expect(winners).toHaveLength(1);
        expect(['outbox-failure', 'right']).toContain(winners[0]?.idempotency_key);
        expect(
          yield* admin`select order_id,order_number, (snapshot->>'committedAt')::timestamptz=committed_at
        and committed_at > (snapshot->>'acceptedAt')::timestamptz as distinct_times, snapshot->>'acceptedAt' as accepted_at,
      snapshot->>'paymentAuthorizationId' as payment from commerce_order.committed_orders`,
        ).toEqual([
          {
            accepted_at: prepare.bundle.orderCommitmentTime,
            distinct_times: true,
            order_id: orderRef.resourceId,
            order_number: orderNumber,
            payment: commit.proofs.payment.authorizationId,
          },
        ]);
        expect(
          yield* admin`select resource_id, record_key, related_refs, amount_minor, amount_currency
      from core.search_structured_entries`,
        ).toEqual([
          {
            amount_currency: null,
            amount_minor: null,
            record_key: orderRef.resourceId,
            related_refs: null,
            resource_id: orderRef.resourceId,
          },
        ]);
        expect(yield* admin`select distinct fact from core.search_structured_occurrences order by fact`).toEqual(
          ['number', 'order-id', 'status', 'storefront'].map((fact) => ({ fact })),
        );
        expect(yield* admin`select code_value from core.search_structured_codes order by code_value`).toEqual([
          { code_value: orderNumber },
          { code_value: orderRef.resourceId },
        ]);
        expect(
          yield* admin`select idempotency_key, committed_reply_json from core.action_invocations
      where action_key <> 'commerce.order.commit-order' and status='succeeded' order by idempotency_key`,
        ).toEqual([
          {
            committed_reply_json: { encoded: { revision: 1, status: 'READY' }, kind: 'result' },
            idempotency_key: 'prepare',
          },
          {
            committed_reply_json: {
              encoded: {
                proofSetId: commit.proofs.proofSetId,
                requestId: commit.proofs.requestId,
                status: 'COMPLETE',
              },
              kind: 'result',
            },
            idempotency_key: 'proofs',
          },
          {
            committed_reply_json: {
              encoded: {
                orderCommitmentTime: prepare.bundle.orderCommitmentTime,
                status: 'RECEIVED',
                submissionId: prepare.binding.submissionId,
              },
              kind: 'result',
            },
            idempotency_key: 'receive',
          },
        ]);
        const audit = yield* admin`select principal_id, tenant_id, legal_entity_id, evidence_json from core.audit_events
      where action_invocation_id = ${winners[0]?.action_invocation_id}`;
        expect(audit).toContainEqual(
          expect.objectContaining({
            legal_entity_id: legalEntityId,
            principal_id: principal.principalId,
            tenant_id: tenantId,
          }),
        );
        const access =
          yield* admin`select target_resource_id, evidence_capture_mode, evidence_payload_json from core.data_access_events
      where action_invocation_id = ${winners[0]?.action_invocation_id}`;
        expect(access).toContainEqual({
          evidence_capture_mode: 'metadata_only',
          evidence_payload_json: null,
          target_resource_id: orderRef.resourceId,
        });
        for (const secret of [
          prepare.bundle.purchase.confirmation.email,
          prepare.bundle.purchase.invoiceRecipient.address.street,
          commit.proofs.payment.authorizationId,
        ]) {
          expect(JSON.stringify(audit)).not.toContain(secret);
        }
        const payload = {
          eventId: `accepted:${orderRef.resourceId}`,
          legalEntityId,
          orderRef,
          version: 'commerce.order.accepted.v1',
        };
        const events = yield* admin<{
          domain_event_id: string;
        }>`select domain_event_id,tenant_id,legal_entity_id,event_type,subject_resource_id,payload_json,
      producer_module_key, action_invocation_id
      from core.domain_events where event_type='commerce.order.accepted.v1'`;
        expect(events).toEqual([
          {
            action_invocation_id: winners[0]?.action_invocation_id,
            domain_event_id: expect.any(String),
            event_type: payload.version,
            legal_entity_id: legalEntityId,
            payload_json: payload,
            producer_module_key: moduleKey,
            subject_resource_id: orderRef.resourceId,
            tenant_id: tenantId,
          },
        ]);
        expect(
          yield* admin`select domain_event_id,tenant_id,producer_module_key,topic,payload_json from core.outbox_messages`,
        ).toEqual([
          {
            domain_event_id: events[0]?.domain_event_id,
            payload_json: payload,
            producer_module_key: moduleKey,
            tenant_id: tenantId,
            topic: 'commerce.order.accepted',
          },
        ]);
      }),
  );

  suite.effect('an order passes an import that prepares, and waits only for one that holds the company', () =>
    Effect.gen(function* orderBesideImports() {
      const { accept, actions, admin, commit, executor, owner, principal, provision, seed } = yield* orderFixture(
        'card',
        'stored',
      );
      const { legalEntityId, tenantId } = commit.binding;
      const { principalId } = principal;
      const importAt = (pausedAt: 'preparation' | 'tenant row') =>
        startPausedImport({ executor, legalEntityId, pausedAt, principalId, tenantId });
      yield* provision;

      const preparing = yield* importAt('preparation');
      yield* seed(actions);
      const receipt = yield* accept('beside-preparation');
      expect(yield* preparing.paused).toBe(true);
      yield* preparing.finish;

      const holding = yield* importAt('tenant row');
      const waiting = yield* accept('beside-writing').pipe(Effect.forkScoped);
      expect(yield* awaitSessionBlockedBy(owner, holding.backendPid)).toBe(true);
      yield* holding.finish;
      expect(yield* Fiber.join(waiting)).toEqual(receipt);
      expect(yield* admin`select order_id from commerce_order.committed_orders`).toHaveLength(1);
    }),
  );

  suite.effect(
    'enforces Core purchase ceilings, commercial field rights and the Gate caller before accepting a NET Order',
    () =>
      Effect.gen(function* gateRights() {
        const { admin, caller, commit, encodeCommit, granted, preparePayload, principal, provision, seed } =
          yield* orderFixture('NET');
        expect(commit.proofs.payment.amountMinor).toBe(34_851);
        const prepareWith = (key: string, rights: readonly string[], limitMinor: number, subject = principal) =>
          granted(rights, limitMinor).runAction({
            payload: preparePayload,
            principal: subject,
            registration: prepareOrderCommitmentAction,
            transport: transport(key),
          });
        const both = [prepareRight, commercialWrite];
        expect(yield* Effect.flip(prepareWith('low', both, 19_999))).toMatchObject(
          denied('deny.amount_exceeds_ceiling'),
        );
        expect(yield* Effect.flip(prepareWith('foreign', both, 25_000, caller('pricing')))).toMatchObject(
          denied('deny.actor_unbound'),
        );
        expect(yield* Effect.flip(prepareWith('no-field', [prepareRight], 25_000))).toMatchObject({
          ...denied('deny.insufficient_grant'),
          reason: expect.stringContaining('bundle.commercial'),
        });
        expect(yield* Effect.flip(prepareWith('no-actor', both, 25_000, caller()))).toMatchObject({
          code: 'order_commitment_permission_denied',
        });
        yield* seed(granted(both));
        yield* provision;
        const commitWith = (
          key: string,
          rights: readonly string[],
          limitMinor = 25_000,
          purchaseValue = commit.purchaseValue,
        ) =>
          encodeCommit({ ...commit, purchaseValue }).pipe(
            Effect.flatMap((payload) =>
              granted(rights, limitMinor).runAction({
                payload,
                principal,
                registration: commitOrderAction,
                transport: transport(key),
              }),
            ),
          );
        expect(yield* Effect.flip(commitWith('missing', []))).toMatchObject(denied('deny.insufficient_grant'));
        expect(yield* Effect.flip(commitWith('too-low', [commitRight], 19_999))).toMatchObject(
          denied('deny.amount_exceeds_ceiling'),
        );
        const denials =
          yield* admin`select i.idempotency_key, a.principal_id, a.tenant_id, a.legal_entity_id, a.evidence_json
        from core.audit_events a join core.action_invocations i using (action_invocation_id)
        where a.outcome='denied' and i.idempotency_key in ('missing','no-field','too-low')
        order by i.idempotency_key`;
        expect(denials).toEqual(
          ['missing', 'no-field', 'too-low'].map((key) => ({
            evidence_json: {
              actionKey:
                key === 'no-field'
                  ? prepareOrderCommitmentAction.descriptor.actionKey
                  : commitOrderAction.descriptor.actionKey,
              // Core records why the gate refused, beside the refused Action.
              reasonCodes:
                key === 'too-low'
                  ? ['deny.amount_exceeds_ceiling', 'deny.insufficient_grant']
                  : ['deny.insufficient_grant'],
            },
            idempotency_key: key,
            legal_entity_id: principal.legalEntityId,
            principal_id: principal.principalId,
            tenant_id: principal.tenantId,
          })),
        );
        const forged = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema.fields.purchaseValue))({
          ...commit.purchaseValue,
          monetaryAmount: { ...commit.purchaseValue.monetaryAmount, amount: '199' },
        });
        expect(yield* Effect.flip(commitWith('forged', [commitRight], 25_000, forged))).toMatchObject({
          code: 'order_commitment_conflict',
        });
        expect(yield* admin`select order_id from commerce_order.committed_orders`).toEqual([]);
        expect(yield* admin`select domain_event_id from core.domain_events`).toEqual([]);
        expect(yield* admin`select outbox_message_id from core.outbox_messages`).toEqual([]);
        yield* Schema.decodeUnknownEffect(DirectReceiptSchema)(yield* commitWith('granted', [commitRight]));
        expect(yield* admin`select order_id from commerce_order.committed_orders`).toHaveLength(1);
      }),
  );
});
