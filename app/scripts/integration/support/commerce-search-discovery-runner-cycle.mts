import type { OutboxWakeService } from '@app/core-runtime/outbox/worker';
import { CatalogSearchBoundarySchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { DateTime, Effect, Schema } from 'effect';
import type { Statement } from 'effect/sql';

import { discoveryProjectionWorker } from '../../../verticals/commerce-search/src/projection/run/registration.ts';
import type { observeMarketCatalogMarketSuspendedWorker } from '../../../verticals/commerce-search/src/workers/observe-market-catalog-market-suspended.worker.ts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import { waitForDiscoveryWorker } from './commerce-search-discovery-worker.mts';
import type { DiscoveryWorker } from './commerce-search-discovery-worker.mts';

interface DiscoveryDeliveryInput {
  readonly admin: Statement.Constructor;
  readonly expectedCatalogBasis: CatalogSearchBasis;
  readonly languageTag: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly requestId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

interface DiscoveryRunnerInput extends DiscoveryDeliveryInput, DiscoveryWorker {
  readonly runnerWaitMs?: number;
}

const actionKey = 'commerce.search.request-search-projection-work';
const deferredMessage = 'Outbox Worker deferred until its durable due time';

export const discoveryWorkerHealth = Object.freeze({ cycleFailed: Effect.void, cycleSucceeded: Effect.void });

const isCatalogBoundary = Schema.is(CatalogSearchBoundarySchema);
type StoredCatalogBoundary = CatalogSearchBasis['nextBoundary'] | null;

export const coversCatalogObservation = (nextBoundary: StoredCatalogBoundary, observedAtMs: number): boolean =>
  nextBoundary === undefined ||
  (isCatalogBoundary(nextBoundary) &&
    DateTime.formatIso(DateTime.makeUnsafe(observedAtMs + 1)).replace('Z', '000Z') <= nextBoundary);

export const discoveryDeliveryStatement = (input: DiscoveryDeliveryInput, watermark: string) => {
  const { producerModuleKey, topic, workerKey } = discoveryProjectionWorker;
  const basis = input.expectedCatalogBasis;
  // Both the requested wake and a different, coalescing lease holder must name their own Action
  // and its seller. Only the serving slice carries the storefront, market and language.
  return input.admin<{
    readonly catalog_basis: { readonly nextBoundary?: StoredCatalogBoundary } | null;
    readonly idle: boolean;
    readonly lease_delivery_id: string | null;
    readonly lease_settlement: string | null;
    readonly lease_status: string | null;
    readonly observed_at_ms: number;
    readonly projection_revision: string | null;
    readonly rebuild_pending: boolean;
    readonly request_settlement: string | null;
    readonly request_status: string;
  }>`
    with observation as materialized (
      select clock_timestamp() as observed_at, ${watermark}::timestamptz as watermark
    ), governed_deliveries as (
      select d.outbox_delivery_id, d.status, d.available_at, i.action_invocation_id,
        lpad(e.tenant_sequence_no::text, 19, '0') || ':' || d.outbox_delivery_id::text as runner_key
      from core.action_invocations i
      join core.domain_events e on e.tenant_id = i.tenant_id and e.action_invocation_id = i.action_invocation_id
        and e.legal_entity_id = i.legal_entity_id
      join core.outbox_messages m on m.tenant_id = e.tenant_id and m.domain_event_id = e.domain_event_id
      join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id
      where i.tenant_id = ${input.tenantId} and i.legal_entity_id = ${input.legalEntityId}
        and i.action_key = ${actionKey} and i.status = 'succeeded'
        and m.payload_json->>'requestId' = i.action_invocation_id::text
        and m.payload_json->>'sellingLegalEntityId' = i.legal_entity_id::text
        and e.producer_module_key = m.producer_module_key
        and m.producer_module_key = ${producerModuleKey} and d.consumer_module_key = m.producer_module_key
        and m.matched_at is not null and e.event_type = m.topic and m.topic = ${topic} and d.worker_key = ${workerKey}
    ), settlements as (
      select d.*, a.started_at, a.finished_at,
        case when a.finished_at is null then 'unsettled'
             when a.error_message = ${deferredMessage} then 'deferred'
             when a.error_message is null then 'completed'
             when a.error_message = 'The Outbox Message payload does not match its published schema' then 'payload-rejected'
             when a.error_message = 'Outbox Worker lease expired before completion' then 'lease-expired'
             when a.error_message = 'The Outbox Worker handler failed unexpectedly' then 'handler-defect'
             when a.error_message = 'The Outbox Worker handler returned a declared failure' then 'handler-failure'
             else 'failed' end as settlement
      from governed_deliveries d
      left join lateral (
        select a.started_at, a.finished_at, a.error_message
        from core.outbox_attempts a
        where a.outbox_delivery_id = d.outbox_delivery_id and a.finished_at is not null
        order by a.started_at desc, a.outbox_attempt_id desc limit 1
      ) a on true
    )
    select q.status as request_status, q.settlement as request_settlement,
      h.outbox_delivery_id as lease_delivery_id, h.status as lease_status, h.settlement as lease_settlement,
      lane.catalog_basis, lane.projection_revision,
      (extract(epoch from date_trunc('milliseconds', o.observed_at)) * 1000)::float8 as observed_at_ms,
      coalesce(
        h.status = 'pending' and h.available_at > o.observed_at
        and h.started_at > o.watermark and h.finished_at >= h.started_at and h.settlement = 'deferred'
        -- runDiscoveryProjection also defers unfinished work, but never for more than one second.
        and h.available_at > h.finished_at + interval '1 second'
        and r.lease_expires_at = '-infinity'::timestamptz
        and ((q.status = 'done' and q.settlement = 'completed')
          or (q.outbox_delivery_id = h.outbox_delivery_id and q.settlement = 'deferred'))
        and jsonb_typeof(r.requested) = 'array'
        and not exists (
          select 1 from jsonb_array_elements(r.requested) entry
          where entry->>'kind' is distinct from 'RECOVER_FENCE_RECEIPT'
        ), false
      ) as idle,
      -- A cancelled replacement keeps the exact governed request for a short retry. It cannot be idle
      -- until the fixture has checked the old serving lane and released its lock.
      coalesce(
        h.outbox_delivery_id = q.outbox_delivery_id and h.status = 'pending'
        and h.started_at > o.watermark and h.finished_at >= h.started_at and h.settlement = 'deferred'
        and h.available_at > o.observed_at and h.available_at <= h.finished_at + interval '1 second'
        and r.lease_expires_at = '-infinity'::timestamptz
        and jsonb_typeof(r.requested) = 'array'
        and (
          select jsonb_agg(entry) from jsonb_array_elements(r.requested) entry
          where entry->>'kind' is distinct from 'RECOVER_FENCE_RECEIPT'
        ) = jsonb_build_array(jsonb_build_object('requestId', q.action_invocation_id::text, 'request', retry.request)),
        false
      ) as rebuild_pending
    from settlements q
    cross join observation o
    left join commerce_search.projection_runners r on r.tenant_id = ${input.tenantId}
      and r.selling_legal_entity_id = ${input.legalEntityId}
    left join settlements h on h.runner_key = r.lease_owner
    left join lateral (
      select l.catalog_basis,
        l.lane_id::text || ':' || l.seal_revision::text || ':' ||
          l.core_active_revision::text || ':' || l.core_invalidation_revision::text as projection_revision
      from commerce_search.discovery_slices s
      join commerce_search.slice_lanes l
        on l.tenant_id = s.tenant_id and l.slice_id = s.slice_id and l.lane_id = s.serving_lane_id
      where s.tenant_id = r.tenant_id and s.selling_legal_entity_id = r.selling_legal_entity_id
        and s.language_tag = ${input.languageTag} and s.market_id = ${input.marketId}
        and s.storefront_app_id = ${input.storefrontAppId} and s.channel = 'B2C' and s.subject_class = 'GUEST'
        and s.state = 'ACTIVE'
        and l.state = 'SERVING' and o.observed_at >= l.valid_from and o.observed_at < l.valid_until
        and (l.release_deadline is null or o.observed_at < l.release_deadline)
        and l.catalog_basis->>'schemaVersion' = ${basis.schemaVersion}
        and l.catalog_basis->>'incarnation' = ${basis.incarnation}
        and l.catalog_basis->>'locale' = ${basis.locale}
        and l.catalog_basis->>'tenantId' = ${basis.tenantId}
        and (l.catalog_basis->>'inventoryEpoch')::numeric >= ${basis.inventoryEpoch}::numeric
        and (l.catalog_basis->>'sourceEpoch')::numeric >= ${basis.sourceEpoch}::numeric
        and not exists (
          select 1 from commerce_search.slice_runs b
          join commerce_search.slice_lanes candidate on candidate.tenant_id = b.tenant_id and candidate.lane_id = b.lane_id
          where candidate.tenant_id = s.tenant_id and candidate.slice_id = s.slice_id and b.status = 'RUNNING'
        )
    ) lane on true
    cross join (select jsonb_build_object(
      'kind', 'REBUILD', 'languageTag', ${input.languageTag}::text,
      'marketId', ${input.marketId}::text, 'storefrontAppId', ${input.storefrontAppId}::text
    ) as request) retry
    where q.action_invocation_id = ${input.requestId}
  `;
};

const readDelivery = (input: DiscoveryDeliveryInput, watermark: string) =>
  discoveryDeliveryStatement(input, watermark).pipe(
    Effect.map((rows) =>
      rows.map(({ catalog_basis, observed_at_ms, ...delivery }) => ({
        ...delivery,
        // An idle runner with no serving lane can need a wake, but can never prove publication.
        idle:
          delivery.idle &&
          (catalog_basis === null
            ? delivery.projection_revision === null
            : coversCatalogObservation(catalog_basis.nextBoundary, observed_at_ms)),
      })),
    ),
  );

type Delivery = Omit<Effect.Success<ReturnType<typeof readDelivery>>[number], 'rebuild_pending'>;
const deliveryStatuses = Schema.is(Schema.Literals(['pending', 'processing', 'done', 'dead', 'released']));
const deliverySettlements = Schema.is(
  Schema.Literals([
    'completed',
    'deferred',
    'failed',
    'handler-defect',
    'handler-failure',
    'lease-expired',
    'payload-rejected',
    'unsettled',
  ]),
);
const terminalStatus = Schema.is(Schema.Literals(['dead', 'released']));
const boundedStatus = (status: string | null | undefined) => {
  if (status === null || status === undefined) {
    return 'unobserved';
  }
  return deliveryStatuses(status) ? status : 'unknown';
};
const boundedSettlement = (settlement: string | null | undefined) =>
  deliverySettlements(settlement) ? settlement : 'unobserved';
const runnerFailure = (reason: 'deadline' | 'duplicate' | 'terminal', row?: Delivery) =>
  new Error(
    `Discovery runner ${reason}: request=${boundedStatus(row?.request_status)}/${boundedSettlement(row?.request_settlement)}, lease=${boundedStatus(row?.lease_status)}/${boundedSettlement(row?.lease_settlement)}`,
  );

const observeDelivery = <D extends Delivery, A extends object, E, R>(
  read: Effect.Effect<readonly D[], E, R>,
  waitMs: number,
  observeLane: (delivery: D, deliveryId: string) => A | null,
) =>
  Effect.gen(function* observe() {
    let latest: Delivery | undefined;
    return yield* Effect.gen(function* inspectDelivery() {
      const [delivery, duplicate] = yield* read;
      latest = delivery;
      if (duplicate !== undefined) {
        return yield* Effect.fail(runnerFailure('duplicate', delivery));
      }
      if (terminalStatus(delivery?.request_status) || terminalStatus(delivery?.lease_status)) {
        return yield* Effect.fail(runnerFailure('terminal', delivery));
      }
      if (delivery !== undefined && delivery.lease_delivery_id !== null) {
        const observation = observeLane(delivery, delivery.lease_delivery_id);
        if (observation !== null) {
          return observation;
        }
      }
      yield* Effect.sleep('100 millis');
      return null;
    }).pipe(
      Effect.repeat({ until: (observation) => observation !== null }),
      Effect.timeoutOrElse({
        duration: waitMs,
        orElse: () => Effect.fail(runnerFailure('deadline', latest)),
      }),
    );
  });

export const observeDiscoveryIdle = <E, R>(
  read: Effect.Effect<readonly Delivery[], E, R>,
  waitMs: number,
  enrollmentWake?: Effect.Effect<void, Error>,
) =>
  Effect.gen(function* observeIdle() {
    const wake = enrollmentWake === undefined ? Effect.void : yield* Effect.cached(enrollmentWake);
    const observation = read.pipe(
      Effect.tap(([row, duplicate]) =>
        duplicate === undefined &&
        row?.idle === true &&
        row.lease_delivery_id !== null &&
        row.lease_status === 'pending' &&
        row.lease_settlement === 'deferred' &&
        row.request_status === 'pending' &&
        row.request_settlement === 'deferred' &&
        row.projection_revision === null
          ? wake
          : Effect.void,
      ),
    );
    return yield* observeDelivery(observation, waitMs, ({ idle, projection_revision }, deliveryId) =>
      idle && servingRevision(projection_revision) ? { deliveryId, projectionRevision: projection_revision } : null,
    );
  });

type UnservedDelivery = Delivery & { readonly catalog_basis: { readonly nextBoundary?: StoredCatalogBoundary } | null };

export const observeDiscoveryUnservedIdle = <E, R>(
  read: Effect.Effect<readonly UnservedDelivery[], E, R>,
  waitMs: number,
) =>
  observeDelivery(read, waitMs, ({ catalog_basis, idle, projection_revision }, deliveryId) =>
    idle && catalog_basis === null && projection_revision === null ? { deliveryId } : null,
  ).pipe(Effect.asVoid);

export const observeDiscoveryRebuildRetry = <E, R>(
  read: Effect.Effect<readonly (UnservedDelivery & { readonly rebuild_pending: boolean })[], E, R>,
  waitMs: number,
  deliveryId: string,
) =>
  observeDelivery(read, waitMs, (row, id) =>
    row.rebuild_pending &&
    !row.idle &&
    id === deliveryId &&
    row.request_status === 'pending' &&
    row.lease_status === 'pending' &&
    row.request_settlement === 'deferred' &&
    row.lease_settlement === 'deferred' &&
    row.catalog_basis === null &&
    row.projection_revision === null
      ? { deliveryId }
      : null,
  ).pipe(Effect.asVoid);

const matchesCatalog = (input: DiscoveryDeliveryInput) =>
  input.expectedCatalogBasis.tenantId === input.tenantId && input.expectedCatalogBasis.locale === input.languageTag;

/** The host has committed the governed request. Only a fresh, settled continuation proves the runner got idle. */
const runCycle = Effect.fn('DiscoveryRunner.runCycle')(function* runCycle<A, E, R>(
  input: DiscoveryRunnerInput,
  observe: (watermark: string, waitMs: number) => Effect.Effect<A, E, R>,
) {
  const waitMs = input.runnerWaitMs ?? 90_000;
  if (!Number.isSafeInteger(waitMs) || waitMs <= 0) {
    return yield* Effect.fail(new Error('Discovery runner wait must be a positive number of milliseconds'));
  }
  if (!matchesCatalog(input)) {
    return yield* Effect.fail(new Error('Discovery runner Catalog basis does not belong to this tenant and language'));
  }
  const { child, diagnostic, start } = yield* input.prepare;
  const delivery = start.pipe(Effect.flatMap((watermark) => observe(watermark, waitMs)));
  // The runner logs its own turns; owners never see its Core routine reads. Its output names why it did not settle.
  return yield* waitForDiscoveryWorker(child, delivery).pipe(
    Effect.tapCause(() =>
      diagnostic.pipe(Effect.flatMap((message) => Effect.logError({ appId: 'commerce-search-worker', message }))),
    ),
  );
}, Effect.scoped);

/** An ENROLL may seal a lane before its group units serve. After the worker itself has deferred
 * that exact request, advance only its next ordinary wake, once. Never alter the lease, lane or
 * attempt: the same worker must promote the lane and independently pass the fresh idle proof. */
const advanceEnrollment = Effect.fnUntraced(function* advanceEnrollment(
  input: DiscoveryDeliveryInput,
  wake: OutboxWakeService,
) {
  const { producerModuleKey, topic, workerKey } = discoveryProjectionWorker;
  yield* wake
    .advance({
      consumerModuleKey: producerModuleKey,
      payloadEquals: { requestId: input.requestId, sellingLegalEntityId: input.legalEntityId },
      producerModuleKey,
      tenantId: input.tenantId,
      topic,
      wakeAt: yield* DateTime.nowAsDate,
      workerKey,
    })
    .pipe(Effect.mapError(() => new Error('Discovery fixture: enrollment wake failed')));
});

const observePublication = (
  input: DiscoveryDeliveryInput,
  watermark: string,
  waitMs: number,
  enrollment?: OutboxWakeService,
) =>
  observeDiscoveryIdle(
    readDelivery(input, watermark),
    waitMs,
    enrollment === undefined ? undefined : advanceEnrollment(input, enrollment),
  );

export const runDiscoveryRunnerCycle = (input: DiscoveryRunnerInput, enrollment?: OutboxWakeService) =>
  runCycle(input, (watermark, waitMs) => observePublication(input, watermark, waitMs, enrollment));

/** Both tenants submitted work to the same deployment. Stop its worker only after each
 * seller's own request, lease and serving revision have passed the same fresh watermark. */
export const runDiscoveryEnrollments = (
  first: DiscoveryRunnerInput,
  second: DiscoveryDeliveryInput,
  wake: OutboxWakeService,
) => {
  if (first.admin !== second.admin || first.tenantId === second.tenantId || !matchesCatalog(second)) {
    return Effect.fail(new Error('Discovery enrollment needs distinct tenants and their Catalogs on one host'));
  }
  return runCycle(first, (watermark, waitMs) =>
    Effect.forEach([first, second], (input) => observePublication(input, watermark, waitMs, wake), {
      concurrency: 2,
      discard: true,
    }),
  );
};

/** One worker drains both seed requests. Each lane still needs its own settled request and serving revision. */
export const runDiscoveryEnrollmentPair = Effect.fnUntraced(function* runEnrollmentPair(
  first: DiscoveryRunnerInput,
  second: DiscoveryDeliveryInput,
  wake: OutboxWakeService,
) {
  if (!matchesCatalog(second)) {
    return yield* Effect.fail(new Error('Discovery runner Catalog basis does not belong to this tenant and language'));
  }
  return yield* runCycle(first, (watermark, waitMs) =>
    Effect.all(
      [observePublication(first, watermark, waitMs, wake), observePublication(second, watermark, waitMs, wake)],
      { concurrency: 2 },
    ),
  );
});

interface NoticeObservation {
  readonly awaited: number;
  readonly settled_at: string;
  readonly terminal: number;
  readonly unsettled: number;
}

export const discoveryNoticesStatement = (
  {
    admin,
    awaitedWorkerKey,
    tenantId,
  }: { readonly admin: Statement.Constructor; readonly awaitedWorkerKey: string; readonly tenantId: string },
  watermark: string,
) => admin<NoticeObservation>`
select count(*) filter (where d.status <> 'done')::int as unsettled,
  count(*) filter (where d.status in ('dead','released'))::int as terminal,
  count(*) filter (where d.worker_key = ${awaitedWorkerKey} and d.status = 'done')::int as awaited,
  greatest(${watermark}::timestamptz, coalesce(max(a.finished_at), ${watermark}::timestamptz))::text as settled_at
from core.outbox_messages m
join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id
left join lateral (select max(x.finished_at) as finished_at from core.outbox_attempts x
  where x.outbox_delivery_id = d.outbox_delivery_id) a on true
where m.tenant_id = ${tenantId} and m.matched_at is not null
  and d.consumer_module_key = ${discoveryProjectionWorker.producerModuleKey}
  and d.worker_key <> ${discoveryProjectionWorker.workerKey}
`;

export const observeDiscoveryNoticesSettled = <E, R>(
  read: Effect.Effect<readonly NoticeObservation[], E, R>,
  waitMs: number,
) =>
  Effect.gen(function* observeNotices() {
    let latest: NoticeObservation | undefined;
    return yield* Effect.gen(function* inspectNotices() {
      const [notice] = yield* read;
      latest = notice;
      if (notice !== undefined && notice.terminal > 0) {
        return yield* Effect.fail(
          new Error('Discovery notice terminal: a Search notice delivery of the Tenant is dead'),
        );
      }
      if (notice?.unsettled === 0 && notice.awaited === 1) {
        return notice.settled_at;
      }
      yield* Effect.sleep(100);
      return null;
    }).pipe(
      Effect.repeat({ until: (value) => value !== null }),
      Effect.timeoutOrElse({
        duration: waitMs,
        orElse: () =>
          Effect.fail(
            new Error(`Discovery notice deadline: unsettled=${latest?.unsettled}, awaited=${latest?.awaited}`),
          ),
      }),
    );
  });

interface SellerWakes {
  readonly open_wakes: number;
  readonly terminal_wakes: number;
}

/**
 * Every projection wake of the seller except the lease holder's continuation. A superseded continuation (an older
 * runner key, or one a notice brought due) completes without the lease on its next claim and writes only its own
 * attempt and settlement, so the seller is quiescent only once none of them is open.
 */
export const discoverySellerWakesStatement = ({
  admin,
  legalEntityId,
  tenantId,
}: {
  readonly admin: Statement.Constructor;
  readonly legalEntityId: string;
  readonly tenantId: string;
}) => {
  const { producerModuleKey, topic, workerKey } = discoveryProjectionWorker;
  return admin<SellerWakes>`
    select count(*) filter (where d.status <> 'done'
        and lpad(e.tenant_sequence_no::text, 19, '0') || ':' || d.outbox_delivery_id::text is distinct from r.lease_owner)::int as open_wakes,
      count(*) filter (where d.status in ('dead','released'))::int as terminal_wakes
    from commerce_search.projection_runners r
    join core.outbox_messages m on m.tenant_id = r.tenant_id
      and m.payload_json->>'sellingLegalEntityId' = r.selling_legal_entity_id::text
    join core.domain_events e on e.tenant_id = m.tenant_id and e.domain_event_id = m.domain_event_id
    join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id
    where r.tenant_id = ${tenantId} and r.selling_legal_entity_id = ${legalEntityId}
      and m.producer_module_key = ${producerModuleKey} and m.topic = ${topic}
      and d.consumer_module_key = ${producerModuleKey} and d.worker_key = ${workerKey}
  `;
};

/**
 * The holder rows count as idle only when, read after them, no other wake of the seller is open. A takeover between
 * the two reads leaves the former holder open, so an idle row with zero open wakes is one quiescent seller.
 */
export const withDiscoverySellerWakesSettled = <D extends { readonly idle: boolean }, E1, R1, E2, R2>(
  deliveries: Effect.Effect<readonly D[], E1, R1>,
  wakes: Effect.Effect<readonly SellerWakes[], E2, R2>,
) =>
  Effect.gen(function* sellerWakesSettled() {
    const rows = yield* deliveries;
    const [wake] = yield* wakes;
    if (wake === undefined) {
      return yield* Effect.fail(new Error('Discovery seller wakes unreadable'));
    }
    if (wake.terminal_wakes > 0) {
      return yield* Effect.fail(new Error('Discovery seller wake terminal: a projection wake of the seller is dead'));
    }
    return rows.map((row) => ({ ...row, idle: row.idle && wake.open_wakes === 0 }));
  });

export const runDiscoveryUnservedCycle = (
  input: DiscoveryRunnerInput & {
    readonly awaitedNoticeWorkerKey: typeof observeMarketCatalogMarketSuspendedWorker.descriptor.workerKey;
  },
) =>
  runCycle(input, (watermark, waitMs) =>
    Effect.gen(function* unserved() {
      const settledAt = yield* observeDiscoveryNoticesSettled(
        discoveryNoticesStatement({ ...input, awaitedWorkerKey: input.awaitedNoticeWorkerKey }, watermark),
        waitMs,
      );
      // The idle holder must have started after the last Search notice of the Tenant settled, so its latched reconciliation and woken continuation are already part of B's state.
      // The notice also brings every superseded wake of the seller due; each completes once without the lease, so B is quiescent only when none is open.
      return yield* observeDiscoveryUnservedIdle(
        withDiscoverySellerWakesSettled(
          discoveryDeliveryStatement(input, settledAt),
          discoverySellerWakesStatement(input),
        ),
        waitMs,
      );
    }),
  );

// The failed build leaves its run open, so the first deferred wake has no settled lane in this query.
// Only the same worker's next, independently settled wake can complete that staged replacement.
export const runDiscoveryReplacementCycle = <S extends { readonly deliveryId: string }, E, R>(
  input: DiscoveryRunnerInput,
  interrupt: Effect.Effect<S, Error>,
  check: (stage: S) => Effect.Effect<void, E, R>,
) =>
  runCycle(input, (watermark, waitMs) =>
    Effect.gen(function* replacement() {
      const stage = yield* interrupt;
      const read = discoveryDeliveryStatement(input, watermark);
      yield* observeDiscoveryRebuildRetry(read, waitMs, stage.deliveryId);
      yield* check(stage);
      const resumed = yield* observeDiscoveryIdle(readDelivery(input, watermark), waitMs);
      if (resumed.deliveryId !== stage.deliveryId) {
        return yield* Effect.fail(new Error('Discovery replacement: unrelated retry'));
      }
      return { projectionRevision: resumed.projectionRevision, stage };
    }),
  );

/**
 * Run the worker until `ready` holds (polled), then until a continuation that started in this worker settles with a
 * serving Guest lane at or beyond the expected Catalog basis. `requestId` names a completed request only to locate
 * the runner; `what` names the awaited state in the failure.
 */
export const runDiscoveryCycleUntil = <E, R>(
  input: DiscoveryRunnerInput,
  ready: Effect.Effect<boolean, E, R>,
  what: string,
) =>
  runCycle(input, (watermark, waitMs) =>
    Effect.gen(function* cycleUntil() {
      yield* ready.pipe(
        Effect.tap((done) => (done ? Effect.void : Effect.sleep('100 millis'))),
        Effect.repeat({ until: (done) => done }),
        Effect.timeoutOrElse({
          duration: waitMs,
          orElse: () => Effect.fail(new Error(`Discovery runner: ${what} never happened`)),
        }),
      );
      return yield* observeDiscoveryIdle(readDelivery(input, watermark), waitMs);
    }),
  );

/**
 * Every Content group unit the seller's live slices point at covers the Tenant's latest Content change. Only the
 * runner's catch-up moves these units, in the turn a Content notice wakes (#1639 #1769).
 */
export const discoveryContentUnitsCurrent = (input: {
  readonly admin: Statement.Constructor;
  readonly legalEntityId: string;
  readonly tenantId: string;
}) =>
  input.admin<{ readonly current: boolean | null }>`
    select bool_and(coalesce(u.covered_position, 0) >= latest.position) as current
    from (
      select coalesce(max(c.position), 0) as position from content.content_change c where c.tenant_id = ${input.tenantId}
    ) latest
    cross join commerce_search.discovery_slices s
    join commerce_search.discovery_group_units u on u.tenant_id = s.tenant_id and u.unit_id = s.content_unit_id
    where s.tenant_id = ${input.tenantId} and s.selling_legal_entity_id = ${input.legalEntityId}
      and s.state = 'ACTIVE' and u.state = 'SERVING'
  `.pipe(
    Effect.map(([row]) => row?.current === true),
    Effect.mapError(() => new Error('Discovery fixture: Content group units unreadable')),
  );

/** Run `during` while this worker runs, then until a fresh continuation settles serving the expected Catalog basis. */
export const runDiscoveryCycleAround = <A, E, R>(input: DiscoveryRunnerInput, during: Effect.Effect<A, E, R>) =>
  runCycle(input, (watermark, waitMs) =>
    Effect.gen(function* cycleAround() {
      const value = yield* during;
      const idle = yield* observeDiscoveryIdle(readDelivery(input, watermark), waitMs);
      return { idle, value };
    }),
  );

/** No governed request: an owner notice alone must wake the seller's continuation, after it was acknowledged. */
export const runDiscoveryNoticeCycle = <E, R>(
  input: DiscoveryRunnerInput,
  acknowledged: Effect.Effect<boolean, E, R>,
) => runDiscoveryCycleUntil(input, acknowledged, 'the owner notice acknowledgement');
