import { CatalogSearchBoundarySchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, FileSystem, Schema } from 'effect';
import { ChildProcess } from 'effect/process';

import { discoveryProjectionWorker } from '../../../verticals/commerce-search/src/projection/run/registration.ts';
import { c14AppRoot } from './symmy-c14-product-runtime.mts';

interface DiscoveryRunnerInput {
  readonly admin: PgClient.PgClient;
  readonly buildMarker: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly expectedCatalogBasis: CatalogSearchBasis;
  readonly languageTag: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly requestId: string;
  readonly runnerWaitMs?: number;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

const sourceLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const actionKey = 'commerce.search.request-search-projection-work';
const deferredMessage = 'Outbox Worker deferred until its durable due time';
const defaultRunnerWaitMs = 220_000;

export const discoveryWorkerHealth = Object.freeze({ cycleFailed: Effect.void, cycleSucceeded: Effect.void });

const isCatalogBoundary = Schema.is(CatalogSearchBoundarySchema);
type StoredCatalogBoundary = CatalogSearchBasis['nextBoundary'] | null;

export const coversCatalogObservation = (nextBoundary: StoredCatalogBoundary, observedAtMs: number): boolean =>
  nextBoundary === undefined ||
  (isCatalogBoundary(nextBoundary) &&
    DateTime.formatIso(DateTime.makeUnsafe(observedAtMs + 1)).replace('Z', '000Z') <= nextBoundary);

const readDelivery = (input: DiscoveryRunnerInput, watermark: string) => {
  const { producerModuleKey, topic, workerKey } = discoveryProjectionWorker;
  const basis = input.expectedCatalogBasis;
  // A coalesced delivery completes only after merge. The remaining queue tells us whether its
  // merged request has been acknowledged; absence alone cannot distinguish an undelivered request.
  return input.admin<{
    readonly catalog_basis: { readonly nextBoundary?: StoredCatalogBoundary } | null;
    readonly idle: boolean;
    readonly lease_delivery_id: string | null;
    readonly lease_settlement: string | null;
    readonly lease_status: string | null;
    readonly observed_at_ms: number;
    readonly request_settlement: string | null;
    readonly request_status: string;
  }>`
    with observation as materialized (
      select clock_timestamp() as observed_at
    ), governed_deliveries as (
      select d.outbox_delivery_id, d.status, d.available_at, i.action_invocation_id, m.payload_json
      from core.action_invocations i
      join core.domain_events e on e.tenant_id = i.tenant_id and e.action_invocation_id = i.action_invocation_id
        and e.legal_entity_id = i.legal_entity_id
      join core.outbox_messages m on m.tenant_id = e.tenant_id and m.domain_event_id = e.domain_event_id
      join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id
      where i.tenant_id = ${input.tenantId} and i.legal_entity_id = ${input.legalEntityId}
        and i.action_key = ${actionKey} and i.status = 'succeeded'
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
      lane.catalog_basis,
      (extract(epoch from date_trunc('milliseconds', o.observed_at)) * 1000)::float8 as observed_at_ms,
      coalesce(
        h.status = 'pending' and h.available_at > o.observed_at
        and h.started_at > ${watermark}::timestamptz and h.finished_at >= h.started_at and h.settlement = 'deferred'
        and ((q.status = 'done' and q.settlement = 'completed')
          or (q.outbox_delivery_id = h.outbox_delivery_id and q.settlement = 'deferred'))
        and jsonb_typeof(r.requested) = 'array'
        and not (r.requested @> jsonb_build_array(jsonb_build_object('requestId', q.action_invocation_id::text))), false
      ) as idle
    from settlements q
    cross join observation o
    left join commerce_search.projection_runners r on r.tenant_id = ${input.tenantId}
      and r.selling_legal_entity_id = ${input.legalEntityId}
    left join settlements h on h.outbox_delivery_id::text = r.lease_owner
    left join lateral (
      select l.catalog_basis from commerce_search.discovery_slices s
      join commerce_search.slice_lanes l
        on l.tenant_id = s.tenant_id and l.slice_id = s.slice_id and l.lane_id = s.serving_lane_id
      where s.tenant_id = r.tenant_id and s.selling_legal_entity_id = r.selling_legal_entity_id
        and s.language_tag = ${input.languageTag} and s.market_id = ${input.marketId}
        and s.storefront_app_id = ${input.storefrontAppId} and s.state = 'ACTIVE'
        and l.state = 'SERVING' and o.observed_at >= l.valid_from and o.observed_at < l.valid_until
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
    where q.action_invocation_id = ${input.requestId}
      and q.payload_json->>'storefrontAppId' = ${input.storefrontAppId}
      and q.payload_json->>'marketId' = ${input.marketId}
      and q.payload_json->>'languageTag' = ${input.languageTag}
  `.pipe(
    Effect.map((rows) =>
      rows.map(({ catalog_basis, observed_at_ms, ...delivery }) => ({
        ...delivery,
        idle:
          delivery.idle &&
          catalog_basis !== null &&
          coversCatalogObservation(catalog_basis.nextBoundary, observed_at_ms),
      })),
    ),
  );
};

type Delivery = Effect.Success<ReturnType<typeof readDelivery>>[number];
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
const runnerFailure = (reason: 'deadline' | 'duplicate' | 'exit' | 'terminal', row?: Delivery) =>
  new Error(
    `Discovery runner ${reason}: request=${boundedStatus(row?.request_status)}/${boundedSettlement(row?.request_settlement)}, lease=${boundedStatus(row?.lease_status)}/${boundedSettlement(row?.lease_settlement)}`,
  );

export const observeDiscoveryIdle = <E, R>(read: Effect.Effect<readonly Delivery[], E, R>, waitMs: number) =>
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
      return delivery?.idle === true ? (delivery.lease_delivery_id ?? undefined) : undefined;
    }).pipe(
      Effect.repeat({ delay: '100 millis', until: (deliveryId) => deliveryId !== undefined }),
      Effect.timeoutOrElse({
        duration: waitMs,
        orElse: () => Effect.fail(runnerFailure('deadline', latest)),
      }),
    );
  });

/** Leave deferred work in the normal queue; never rewrite its due time to manufacture progress. */
export const runDiscoveryRunnerUntilIdle = Effect.fn('CommerceSearchDiscovery.runnerCycle')(
  function* runDiscoveryRunnerUntilIdle(input: DiscoveryRunnerInput) {
    // 30 s idle wake + 0.6 × 300 s worker budget + 10 s polling margin.
    const waitMs = input.runnerWaitMs ?? defaultRunnerWaitMs;
    if (!Number.isFinite(waitMs) || waitMs <= 0) {
      return yield* Effect.fail(new Error('Discovery runner wait budget must be positive and finite'));
    }
    const fs = yield* FileSystem.FileSystem;
    const cwd = `${c14AppRoot}/verticals/commerce-search`;
    const cache = `${cwd}/dist/.cache`;
    yield* fs.makeDirectory(cache, { recursive: true });
    const directory = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: 'discovery-runner-' });
    const entry = `${directory}/entry.mts`;
    const artifact = `${directory}/worker.mjs`;
    yield* fs.writeFileString(
      entry,
      `
      import { outboxWorkerEntry } from ${yield* sourceLiteral(`${cwd}/src/worker-host/entry.ts`)};
      import { discoveryWorkerHealth } from ${yield* sourceLiteral(import.meta.filename)};
      import { NodeRuntime, NodeServices } from '@effect/platform-node';
      import { Effect, Logger } from 'effect';
      NodeRuntime.runMain(outboxWorkerEntry.runLoop({
        config: { claimOwner: 'commerce-search-discovery-fixture', maxDeliveries: 1, pollIntervalMs: 100 },
        health: discoveryWorkerHealth,
      }).pipe(Effect.provide(Logger.layer([])), Effect.provide(NodeServices.layer)));
    `,
    );
    const exit = yield* Effect.scoped(
      ChildProcess.make(
        'mise',
        [
          'exec',
          '--',
          'pnpm',
          'exec',
          'esbuild',
          entry,
          '--bundle',
          '--platform=node',
          '--format=esm',
          '--packages=external',
          `--define:ULTRAMODERN_BUILD_MARKER=${yield* sourceLiteral(input.buildMarker)}`,
          `--outfile=${artifact}`,
        ],
        { cwd, stderr: 'ignore', stdout: 'ignore' },
      ).pipe(Effect.flatMap((build) => build.exitCode)),
    ).pipe(
      Effect.timeoutOrElse({
        duration: '30 seconds',
        orElse: () => Effect.fail(new Error('Discovery worker fixture build timed out')),
      }),
    );
    if (Number(exit) !== 0) {
      return yield* Effect.fail(new Error('Discovery worker fixture build failed'));
    }
    const [observation] = yield* input.admin<{ readonly watermark: string }>`
      select clock_timestamp()::text as watermark`;
    if (observation === undefined) {
      return yield* Effect.fail(new Error('Discovery runner could not capture a database watermark'));
    }
    const read = readDelivery(input, observation.watermark);
    return yield* Effect.scoped(
      ChildProcess.make(process.execPath, [artifact], {
        cwd,
        env: input.environment,
        extendEnv: true,
        stderr: 'ignore',
        stdout: 'ignore',
      }).pipe(
        Effect.flatMap((worker) =>
          Effect.raceFirst(
            observeDiscoveryIdle(read, waitMs),
            worker.exitCode.pipe(
              Effect.flatMap(() => read),
              Effect.flatMap(([delivery]) => Effect.fail(runnerFailure('exit', delivery))),
            ),
          ),
        ),
      ),
    );
  },
);
