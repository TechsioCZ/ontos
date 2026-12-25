import { loadDatabaseConnectionPair, makeActiveApplicationCompositionService } from '@app/core-runtime';
import { CoreSearchStaffWriters, CORE_SEARCH_STAFF_NO_EPOCH } from '@app/core-runtime/search/foundation/contracts';
import {
  staffFirstBuildScope,
  staffFirstBuildTransaction,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { makeScriptedBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  openActionRuntimeOptions,
} from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { makeTestPgClient } from '../../../../packages/core-runtime/tests/support/database.ts';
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
import { directOrderInput } from '../support/direct-order.ts';
import { actor, uuid } from '../support/direct-order-database.ts';
import { makeOrderSnapshot } from '../support/order-composition.ts';
import { verifiedScope } from '../support/verified-gateway-scope.ts';

const registrations = commerceOrderStaffSearchDeployment;
const moduleKey = 'commerce.order';
const services = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(ApprovalOwnerGateway, {}),
  CoreSearchStaffWritersLive({ registrations, writerModuleKey: moduleKey }),
);

const transport = (idempotencyKey: string) => ({ correlationId: 'guest-test', idempotencyKey });

// The Gate actor, access decisions and owner guarantees are fixtures. Core owns the invocation,
// scope and access fences, the transaction, evidence, replay and the governed recovery read.
const guestFixture = Effect.gen(function* guestFixture() {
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
    { legalEntityId: yield* uuid, principalId: actor.principalId, tenantId: yield* uuid },
    { actor, revision: snapshot.composition.revision },
  );
  const { authBindingId, authenticationNamespaceId, principalId, tenantId } = principal;
  const { commit, prepare } = yield* directOrderInput(principal);
  const { legalEntityId } = commit.binding;
  yield* admin`insert into core.tenants(tenant_id,slug,name,status,default_locale)
    values (${tenantId},'guest-test','Order test','active','cs')`;
  yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
    values (${legalEntityId},${tenantId},'Seller','CZ','12345678','active')`;
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,display_name,status)
    values (${principalId},${tenantId},'service','Order Gate','active')`;
  yield* admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,
    authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values (${authBindingId},${tenantId},${principalId},${authenticationNamespaceId},'test','api_key','gate','active')`;
  yield* writeTestTenantScopes(owner, { legalEntityIds: [legalEntityId], principalId, tenantId });
  const options = {
    accessDecision: makeScriptedBoundAccessGate('allowed').bound,
    applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    expectedDeployment: ultramodernApiMarker,
    ownerAuthorizationOverlay: orderAuthorizationOverlay,
    ownerRegistration: commerceOrderRegistration,
  };
  const { moduleEntrypointGateway, moduleStateGate } = openActionRuntimeOptions;
  const actions = makeActionRuntime(
    { executor },
    makeActionRepository(yield* SecureRandom.SecureRandom),
    { checkActionPermission: () => Effect.succeed('allowed') },
    testOperationalScopeResolver,
    { ...options, contextAccess: allowTenantPermissions, moduleEntrypointGateway, moduleStateGate },
  );
  const reads = makeReadRuntime(
    { executor },
    moduleEntrypointGateway,
    testOperationalScopeResolver,
    allowTenantPermissions,
    options,
  );
  const preparePayload = yield* Schema.encodeEffect(Schema.toCodecJson(PrepareDirectSchema))(prepare);
  const proofs = yield* Schema.encodeEffect(Schema.toCodecJson(DirectProofsSchema))(commit.proofs);
  const encodeCommit = Schema.encodeEffect(Schema.toCodecJson(CommitDirectSchema));
  yield* actions.runAction({
    payload: preparePayload,
    principal,
    registration: prepareOrderCommitmentAction,
    transport: transport('prepare'),
  });
  yield* actions.runAction({
    payload: proofs,
    principal,
    registration: recordOrderProofSetAction,
    transport: transport('proofs'),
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
  return { accept, admin, commit, prepare, provision, recover };
});

it.live('commits a guest Order, staff entry, event and outbox atomically and recovers one receipt across retries', () =>
  Effect.gen(function* guestAcceptance() {
    const { accept, admin, commit, prepare, provision, recover } = yield* guestFixture;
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
    expect(new Set(commits.map((row) => row.idempotency_key))).toEqual(new Set(['outbox-failure', 'right', 'again']));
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
    expect(yield* admin`select resource_id from core.search_structured_entries`).toEqual([
      { resource_id: orderRef.resourceId },
    ]);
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
  }).pipe(Effect.scoped, Effect.provide(services)),
);
