import type { PgClient } from '@effect/sql-pg';
import { Effect, FileSystem, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';

import { ProductTitleRebuildFailureStage } from '../../../verticals/commerce-search/src/projection/product-title-rebuild-diagnostics.ts';
import { c14AppRoot } from './symmy-c14-product-runtime.mts';

const sourceLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const isDeliveryStatus = Schema.is(Schema.Literals(['pending', 'processing', 'done', 'dead']));

interface ProjectionRequest {
  readonly admin: PgClient.PgClient;
  readonly languageTag: string;
  readonly requestId: string;
  readonly tenantId: string;
}

const readDelivery = ({ admin, languageTag, requestId, tenantId }: ProjectionRequest) =>
  admin<{
    readonly attempts_count: number;
    readonly delivery_id: string;
    readonly projection_active: boolean;
    readonly settlement_cause: string | null;
    readonly status: string;
  }>`
    select d.outbox_delivery_id as delivery_id, d.status, d.attempts_count,
      (select case a.error_message
        when 'The Outbox Message payload does not match its published schema' then 'payload-decode-failure'
        when 'The Outbox Worker handler failed unexpectedly' then 'handler-defect'
        when 'The Outbox Worker handler returned a declared failure' then 'handler-declared-failure'
        when 'Outbox Worker deferred until its durable due time' then 'deferred'
        when 'Outbox Worker lease expired before completion' then 'lease-expired'
        else 'unrecognized-cause'
      end from core.outbox_attempts a
      where a.outbox_delivery_id = d.outbox_delivery_id and a.finished_at is not null and a.error_message is not null
      order by a.started_at desc, a.outbox_attempt_id desc limit 1) as settlement_cause,
      exists (
        select 1 from core.search_projection_rebuilds r
        where r.tenant_id = e.tenant_id
          and r.source_module_key = 'commerce.catalog'
          and r.source_resource_type = 'commerce.catalog.product'
          and r.writer_module_key = 'commerce.search'
          and r.projection_key = 'commerce.search.product-title'
          and r.slice_key = ${languageTag}
          and r.latest_projection_version = e.tenant_sequence_no
          and r.rebuild_version = e.tenant_sequence_no
          and r.active_generation_key <> 'live'
          and r.active_revision > 0
          and r.coverage_verified
          and r.invalidation_revision = r.covered_invalidation_revision
      ) as projection_active
    from core.action_invocations a
    join core.domain_events e on e.tenant_id = a.tenant_id and e.action_invocation_id = a.action_invocation_id
    join core.outbox_messages m on m.tenant_id = e.tenant_id and m.domain_event_id = e.domain_event_id
    join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id
    where a.tenant_id = ${tenantId} and a.action_invocation_id = ${requestId}
      and a.action_key = 'commerce.search.rebuild-product-title-projection' and a.status = 'succeeded'
      and e.producer_module_key = 'commerce.search' and e.event_type = m.topic
      and m.producer_module_key = 'commerce.search'
      and m.topic = 'commerce.search.product-title-projection-rebuild-requested.v1'
      and m.payload_json ->> 'languageTag' = ${languageTag}
      and d.consumer_module_key = 'commerce.search'
      and d.worker_key = 'commerce.search.rebuild-product-title-projection-worker'
  `.pipe(Effect.mapError(() => new Error('Search rebuild delivery lookup failed')));

const bound = (duration: `${number} seconds`, message: string) =>
  Effect.timeoutOrElse({ duration, orElse: () => Effect.fail(new Error(message)) });

const waitForMatchedDelivery = Effect.fn('CommerceSearchStorefrontOAuth.waitForMatchedDelivery')(
  function* waitForMatchedDelivery(request: ProjectionRequest) {
    for (;;) {
      const rows = yield* readDelivery(request);
      if (rows.length === 0) {
        yield* Effect.sleep('100 millis');
        continue;
      }
      const [delivery] = rows;
      if (rows.length !== 1 || delivery?.status !== 'pending' || delivery.attempts_count !== 0) {
        return yield* Effect.fail(new Error('Search rebuild did not have one fresh matched delivery'));
      }
      return delivery.delivery_id;
    }
  },
  bound('10 seconds', 'Shell matcher did not create the requested Search rebuild delivery'),
);

/** Runs one real worker cycle after Shell matches the exact Action, then verifies durable activation. */
export const runSearchProjectionCycle = Effect.fn('CommerceSearchStorefrontOAuth.workerCycle')(
  function* runSearchProjectionCycle(
    input: ProjectionRequest & {
      readonly buildMarker: string;
      readonly environment: Readonly<Record<string, string>>;
    },
  ) {
    const requestId = yield* Schema.decodeUnknownEffect(Schema.String.check(Schema.isUUID()))(input.requestId).pipe(
      Effect.mapError(() => new Error('Search rebuild request identity is invalid')),
    );
    const fs = yield* FileSystem.FileSystem;
    const cwd = `${c14AppRoot}/verticals/commerce-search`;
    const cache = `${cwd}/dist/.cache`;
    yield* fs.makeDirectory(cache, { recursive: true });
    const directory = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: 'storefront-oauth-worker-' });
    const entry = `${directory}/entry.mts`;
    const artifact = `${directory}/worker.mjs`;
    yield* fs.writeFileString(
      entry,
      `
      import { outboxWorkerEntry } from ${yield* sourceLiteral(`${cwd}/src/worker-host/entry.ts`)};
      import { NodeRuntime, NodeServices } from '@effect/platform-node';
      import { Deferred, Effect, Logger, Schema } from 'effect';
      import { readProductTitleRebuildStage } from ${yield* sourceLiteral(`${cwd}/src/projection/product-title-rebuild-diagnostics.ts`)};
      const requestId = ${yield* sourceLiteral(requestId)};
      const stages = new Set();
      const isMessage = Schema.is(Schema.String);
      const diagnostics = Logger.make(({ message }) => {
        for (const candidate of Array.isArray(message) ? message : [message]) {
          const stage = isMessage(candidate) ? readProductTitleRebuildStage(candidate, requestId) : undefined;
          if (stage !== undefined) stages.add(stage);
        }
      });
      const test = Effect.gen(function* () {
        const complete = yield* Deferred.make();
        const run = outboxWorkerEntry.runLoop({
          config: { claimOwner: 'commerce-search-storefront-oauth-fixture', maxDeliveries: 1, pollIntervalMs: 100 },
          health: {
            cycleSucceeded: Deferred.succeed(complete, true).pipe(Effect.asVoid),
            cycleFailed: Deferred.succeed(complete, false).pipe(Effect.asVoid),
          },
        });
        const succeeded = yield* Effect.raceFirst(run.pipe(Effect.as(false)), Deferred.await(complete));
        for (const stage of stages) process.stdout.write(stage + '\\n');
        if (!succeeded) return yield* Effect.fail(new Error('Actual projection worker cycle rejected'));
      });
      NodeRuntime.runMain(test.pipe(Effect.provide(Logger.layer([diagnostics])), Effect.provide(NodeServices.layer)));
    `,
    );
    const buildExit = yield* Effect.scoped(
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
        { cwd, stderr: 'inherit', stdout: 'inherit' },
      ).pipe(Effect.flatMap((build) => build.exitCode)),
    ).pipe(
      Effect.mapError(() => new Error('Search projection worker fixture build failed')),
      bound('30 seconds', 'Search projection worker fixture build timed out'),
    );
    if (Number(buildExit) !== 0) {
      return yield* Effect.fail(new Error('Search projection worker fixture build failed'));
    }

    const deliveryId = yield* waitForMatchedDelivery(input);
    const [workerExit, stages] = yield* Effect.scoped(
      ChildProcess.make(process.execPath, [artifact], {
        cwd,
        env: input.environment,
        extendEnv: true,
        stderr: 'ignore',
        stdout: 'pipe',
      }).pipe(
        Effect.flatMap((worker) =>
          Effect.all(
            [
              worker.exitCode,
              worker.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter(Schema.is(ProductTitleRebuildFailureStage)),
                Stream.runFold(
                  () => new Set<typeof ProductTitleRebuildFailureStage.Type>(),
                  (seen, stage) => seen.add(stage),
                ),
              ),
            ],
            { concurrency: 2 },
          ),
        ),
        Effect.mapError(() => new Error('Search projection worker process failed')),
      ),
    ).pipe(bound('45 seconds', 'Search projection worker cycle timed out'));
    if (Number(workerExit) !== 0) {
      return yield* Effect.fail(new Error('Search projection worker cycle failed'));
    }

    const rows = yield* readDelivery(input).pipe(bound('5 seconds', 'Search rebuild settlement lookup timed out'));
    const [delivery] = rows;
    if (rows.length !== 1 || delivery?.delivery_id !== deliveryId) {
      return yield* Effect.fail(new Error('Search rebuild delivery changed during its worker cycle'));
    }
    if (delivery.status !== 'done') {
      const message =
        delivery.attempts_count === 0
          ? 'Search projection worker did not claim the requested delivery'
          : 'Search projection worker did not successfully settle the requested delivery';
      const status = isDeliveryStatus(delivery.status) ? delivery.status : 'unrecognized-status';
      const cause = delivery.settlement_cause ?? 'none';
      const stageList = [...stages].join(',') || 'none';
      return yield* Effect.fail(
        new Error(
          `${message} (request=${requestId}, status=${status}, attempts=${delivery.attempts_count}, cause=${cause}, stages=${stageList})`,
        ),
      );
    }
    return yield* delivery.projection_active
      ? Effect.void
      : Effect.fail(new Error('Search rebuild settled without activating the requested projection generation'));
  },
);
