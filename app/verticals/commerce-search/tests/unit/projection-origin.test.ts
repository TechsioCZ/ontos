import {
  CoreSearchProjectionUnavailable,
  getVerticalRuntimeOutboxWorkers,
  scopedRoutineInvokerFromTransaction,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime/outbox/worker';
import type {
  OutboxWorkerLegalEntityScope,
  OutboxWorkerLegalEntityScopeFanoutService,
} from '@app/core-runtime/outbox/worker';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Layer, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  PROJECTION_WORK_PARSE_OPTIONS,
  RequestSearchProjectionWorkPayloadSchema,
} from '../../shared/actions/request-search-projection-work.ts';
import {
  RequestSearchProjectionWorkUnavailable,
  RequestSearchProjectionWorkWorkloadRequired,
  handleRequestSearchProjectionWork,
  requestSearchProjectionWorkAction,
} from '../../src/actions/request-search-projection-work.action.ts';
import { commerceSearchCapabilitiesLayer, commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { GroupUnitStores } from '../../src/projection/groups/runner.ts';
import { DiscoveryLaneStores } from '../../src/projection/lane-build/core-store.ts';
import { DiscoveryBuildSourcesLive } from '../../src/projection/owner-sources/clients.ts';
import { CounterpartyDiscoverySourcesLive } from '../../src/projection/owner-sources/counterparty.ts';
import { RunStateLive } from '../../src/projection/run/run-state.ts';
import { RunnerStoreLive } from '../../src/projection/runner/store.ts';
import { discoveryBuildWorkloadCalls } from '../../src/projection/owner-sources/requirements.ts';
import { discoveryProjectionWorker } from '../../src/projection/run/registration.ts';
import {
  handleRunSearchProjectionWork,
  runSearchProjectionWorkLeaseDurationMs,
  runSearchProjectionWorkMaxDeferralMs,
  runSearchProjectionWorkWorker,
} from '../../src/workers/run-search-projection-work.worker.ts';
import { OutboxPayloadSchema } from '../../shared/outbox/commerce-search-projection-work-requested-v1.ts';
import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

/** The runner worker's stores; no delivery here reaches a lane build, so no lane-local Core store is ever opened. */
const discoveryProjectionStoreLive = Layer.mergeAll(
  RunnerStoreLive,
  RunStateLive,
  DiscoveryBuildSourcesLive,
  CounterpartyDiscoverySourcesLive,
  Layer.succeed(DiscoveryLaneStores, {
    forRegistration: () => Effect.die('a projection origin test opens no lane-local Core store'),
    forRetirement: () => Effect.die('a projection origin test retires no lane'),
  }),
  Layer.succeed(GroupUnitStores, {
    forRegistration: () => Effect.die('a projection origin test opens no group unit Core store'),
  }),
  commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates),
);

const tenantId = 'c3948390-5bbc-464c-9d52-2507709eba16';
const seller = 'dbcf043e-eca2-43fa-9ac7-d2fd07481001';
const otherSeller = 'dbcf043e-eca2-43fa-9ac7-d2fd07481002';
const invocationId = '88888888-8888-4888-8888-888888888888';
const tuple = { languageTag: 'cs-CZ', marketId: 'cz', storefrontAppId: 'cz-shop' };
const payload = Schema.decodeUnknownSync(RequestSearchProjectionWorkPayloadSchema)(
  { ...tuple, kind: 'ENROLL' },
  PROJECTION_WORK_PARSE_OPTIONS,
);
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '60000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-api-key:projection-work',
    authMethod: 'api_key',
    legalEntityId: seller,
    principalId: '77777777-7777-4777-8777-777777777777',
    tenantId,
  }),
  correlationId: 'projection-work-test',
};

type Context = Parameters<typeof handleRequestSearchProjectionWork>[1];

/** The handler's collaborators in the order they are used; the real Action transaction supplies the same ports. */
const handlerFixture = (services: Partial<Context['services']> = {}) => {
  const order: string[] = [];
  const events: unknown[] = [];
  const messages: unknown[] = [];
  const context: Context = {
    actionInvocationId: invocationId,
    addDomainEvent: (event) =>
      Effect.sync(() => {
        order.push('event');
        events.push(event);
        return Object.create(null);
      }),
    addOutboxMessage: (_event, message) =>
      Effect.sync(() => {
        order.push('outbox');
        messages.push(message);
      }),
    compositionRevision: 'a'.repeat(64),
    recordAuditEvidence: () => Effect.void,
    recordDataAccess: () => Effect.void,
    scope,
    services: {
      enqueue: (input) =>
        Effect.sync(() => {
          order.push(`enqueue:${input.requestId}:${input.request.kind}`);
          return true;
        }),
      requireIntegrationAdmission: () =>
        Effect.sync(() => {
          order.push('admission');
        }),
      ...services,
    },
  };
  return { context, events, messages, order };
};

it.effect('admits, merges into the durable queue, then publishes the wake of that seller', () =>
  Effect.gen(function* admitsMergesThenPublishes() {
    const { context, events, messages, order } = handlerFixture();
    const result = yield* handleRequestSearchProjectionWork(payload, context);
    expect(result).toEqual({ requestId: invocationId });
    expect(order).toEqual(['admission', `enqueue:${invocationId}:ENROLL`, 'event', 'outbox']);
    const wake = Schema.decodeUnknownSync(OutboxPayloadSchema)(
      { requestId: invocationId, sellingLegalEntityId: seller },
      PROJECTION_WORK_PARSE_OPTIONS,
    );
    expect(events).toEqual([
      expect.objectContaining({ eventType: discoveryProjectionWorker.topic, payloadJson: wake }),
    ]);
    expect(messages).toEqual([
      {
        payloadJson: wake,
        producerModuleKey: discoveryProjectionWorker.producerModuleKey,
        topic: discoveryProjectionWorker.topic,
      },
    ]);
  }),
);

it.effect('an unadmitted caller merges nothing and publishes nothing', () =>
  Effect.gen(function* refusesUnadmittedCaller() {
    const { context, order } = handlerFixture({
      requireIntegrationAdmission: () =>
        Effect.fail(
          new RequestSearchProjectionWorkWorkloadRequired({ code: 'search_projection_work_workload_required' }),
        ),
    });
    const refused = yield* handleRequestSearchProjectionWork(payload, context).pipe(Effect.flip);
    expect(Predicate.isTagged(refused, 'RequestSearchProjectionWorkWorkloadRequired')).toBe(true);
    expect(order).toEqual([]);
  }),
);

it.effect('a queue that cannot take the request publishes no wake', () =>
  Effect.gen(function* publishesNothingWithoutTheMerge() {
    const { context, order } = handlerFixture({
      enqueue: () =>
        Effect.fail(new RequestSearchProjectionWorkUnavailable({ code: 'search_projection_work_unavailable' })),
    });
    const refused = yield* handleRequestSearchProjectionWork(payload, context).pipe(Effect.flip);
    expect(Predicate.isTagged(refused, 'RequestSearchProjectionWorkUnavailable')).toBe(true);
    expect(order).toEqual(['admission']);
  }),
);

it('publishes the Action as an originator with the discovery workload and the Worker as a seller-scoped runner', () => {
  const { accessWorkload, actionKey, legalEntityScope } = requestSearchProjectionWorkAction.descriptor;
  expect(legalEntityScope).toBe('required');
  expect(accessWorkload?.workloads).toEqual(['commerce.search.discovery-projection']);
  expect(commerceSearchManifest.originatorActions).toContain(actionKey);
  const { descriptor } = runSearchProjectionWorkWorker;
  expect(descriptor).toMatchObject({
    consumerModuleKey: 'commerce.search',
    leaseDurationMs: 300_000,
    legalEntityScope: 'required',
    maxDeferralMs: 3_600_000,
    producerModuleKey: discoveryProjectionWorker.producerModuleKey,
    topic: discoveryProjectionWorker.topic,
    workerKey: discoveryProjectionWorker.workerKey,
  });
  expect(runSearchProjectionWorkLeaseDurationMs).toBe(300_000);
  expect(runSearchProjectionWorkMaxDeferralMs).toBe(3_600_000);
  expect(getVerticalRuntimeOutboxWorkers(commerceSearchRegistration)).toContain(runSearchProjectionWorkWorker);
  expect(commerceSearchManifest.registeredWorkloadCalls).toEqual([...discoveryBuildWorkloadCalls]);
  expect(
    discoveryBuildWorkloadCalls.every(
      ({ jobKey, legalEntityScope: callScope, workerKey, workloadKey }) =>
        jobKey === discoveryProjectionWorker.workerKey &&
        workerKey === discoveryProjectionWorker.workerKey &&
        callScope === 'required' &&
        workloadKey === 'commerce.search.discovery-projection',
    ),
  ).toBe(true);
});

const deliveryContext = {
  attemptNumber: 1,
  claimId: 'claim',
  compositionRevision: '0'.repeat(64),
  consumerModuleKey: 'commerce.search',
  deliveryId: 'e2ffd89b-6c5b-4e2d-97f1-6a1d3a7b0001',
  domainEventId: 'e2ffd89b-6c5b-4e2d-97f1-6a1d3a7b0002',
  legalEntityScope: 'required',
  messageId: 'e2ffd89b-6c5b-4e2d-97f1-6a1d3a7b0003',
  producerModuleKey: discoveryProjectionWorker.producerModuleKey,
  tenantId,
  tenantSequenceNo: 7n,
  topic: discoveryProjectionWorker.topic,
  workerKey: discoveryProjectionWorker.workerKey,
} as const;
const wake = Schema.decodeUnknownSync(OutboxPayloadSchema)(
  { requestId: invocationId, sellingLegalEntityId: seller },
  PROJECTION_WORK_PARSE_OPTIONS,
);

const sellerScopes = () => {
  const dialect = new PgDialect();
  const statements: { readonly seller: string; readonly sql: string }[] = [];
  const scoped = (legalEntityId: string): OutboxWorkerLegalEntityScope => ({
    completionPublisher: { publish: () => Effect.die('Unexpected outbox publication') },
    legalEntityId,
    routineInvoker: scopedRoutineInvokerFromTransaction(
      (statement) => {
        statements.push({ seller: legalEntityId, sql: dialect.sqlToQuery(statement).sql });
        return Effect.succeed([]);
      },
      { legalEntityId, tenantId },
    ),
    tenantId,
  });
  const opened: string[] = [];
  const fanout: OutboxWorkerLegalEntityScopeFanoutService = {
    forEachScope: (_context, observe) =>
      Effect.sync(() => opened.push(otherSeller, seller)).pipe(
        Effect.andThen(Effect.all([observe(scoped(otherSeller)), observe(scoped(seller))], { concurrency: 1 })),
        Effect.asVoid,
      ),
  };
  return { fanout, opened, statements };
};

it.effect('a foreign delivery has no build authority and opens no seller scope', () =>
  Effect.gen(function* refusesForeignDelivery() {
    const { fanout, opened, statements } = sellerScopes();
    const foreign = [
      deliveryContext,
      attestOutboxWorkerHandlerContext({ ...deliveryContext, producerModuleKey: 'commerce.catalog' }),
      attestOutboxWorkerHandlerContext({ ...deliveryContext, workerKey: 'commerce.search.other-worker' }),
      attestOutboxWorkerHandlerContext({ ...deliveryContext, legalEntityScope: 'forbidden' }),
    ];
    for (const context of foreign) {
      const refused = yield* handleRunSearchProjectionWork(wake, context).pipe(
        Effect.provide(discoveryProjectionStoreLive),
        Effect.provideService(OutboxWorkerLegalEntityScopeFanout, fanout),
        Effect.flip,
      );
      expect(Schema.is(CoreSearchProjectionUnavailable)(refused)).toBe(true);
    }
    expect(opened).toEqual([]);
    expect(statements).toEqual([]);
  }),
);

it.effect('a verified delivery claims the lease of the seller it names and never touches another seller', () =>
  Effect.gen(function* isolatesTheSeller() {
    const { fanout, opened, statements } = sellerScopes();
    yield* handleRunSearchProjectionWork(wake, attestOutboxWorkerHandlerContext(deliveryContext)).pipe(
      Effect.provide(discoveryProjectionStoreLive),
      Effect.provideService(OutboxWorkerLegalEntityScopeFanout, fanout),
    );
    expect(opened).toEqual([otherSeller, seller]);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.every((statement) => statement.seller === seller)).toBe(true);
    // This release's runner claims through its own routine; the retired claim only answers an earlier release's runner.
    expect(statements[0]?.sql).toContain('"commerce_search_acquire_runner_lease"');
    expect(statements.filter(({ sql }) => sql.includes('"commerce_search_claim_runner_lease"'))).toEqual([]);
  }),
);
