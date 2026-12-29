import { matchOutboxMessages } from '@app/core-runtime';
import {
  CoreDatabasePool,
  CorePersistenceLive,
  DATABASE_POOLS,
  DatabaseConfigLive,
  defineOutboxWorkerEntry,
  extractOutboxWorkerSubscriptions,
  OutboxRepositoryLive,
  OutboxWorkerInfrastructureLive,
  startOutboxWorkerHost,
} from '@app/core-runtime/outbox/worker';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Config, Effect, FileSystem, Layer, Option, Schema } from 'effect';
import { Digest } from 'effect/crypto';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { OutputBuilders } from '../../src/ports/output-builder.ts';
import type { FeedBuildRequirements } from '../../src/feeds/build.ts';
import { outputBuildersOver } from '../../src/ports/output-builders-live.ts';
import type { SitemapBuildRequirements } from '../../src/sitemap/build.ts';
import { FeedStatePortDatabaseLive } from '../../src/refresh/feed-state.ts';
import { OwnerAdmission } from '../../src/refresh/owner-admission.ts';
import { RefreshSystemActions } from '../../src/refresh/system-actions.ts';
import { channelPublicationWorkerLayer } from '../../src/worker-host/entry.ts';
import { outboxWorkers } from '../../src/workers/index.ts';
import { channelPublicationRegistration } from '../../vertical.registration.ts';
import { ownerInputs } from './acceptance-world.fixture.ts';
import { offer, selectionOf, uuid as selectionId } from './feed-world.fixture.ts';
import { operatorOwners } from './operator-owners.fixture.ts';

/*
 * The Outbox Worker host of this module as a process of its own, for a test that kills it. It runs the module's own
 * workers, worker layer and registration under Core's host; only the owners and, where a test asks, one point at which
 * it never goes on are replaced. A test-only entry: nothing under `src` imports it.
 */

/** Where the process stops and waits to be killed: inside a build, before the switch of its candidate or after it. */
export const WorkerStopSchema = Schema.Literals(['AFTER_ISSUE', 'BEFORE_ISSUE', 'BUILD']);
export type WorkerStop = typeof WorkerStopSchema.Type;

/** The price the test owners of the process state, so a served document tells it was built here. */
export const WORKER_PRICE = '120.00';
export const workerSelection = selectionOf({ variantId: selectionId(11) });

const settings = Config.all({
  marker: Config.String('D27_WORKER_MARKER'),
  stop: Config.option(Config.String('D27_WORKER_STOP')),
  tenant: Config.String('D27_WORKER_TENANT'),
});

/**
 * At the named stop, in work of the named Tenant: state that the process is there and never go on. Work the database
 * still holds for other Tenants goes through as usual.
 */
const stopAt = Effect.fnUntraced(function* stopAt(point: WorkerStop, tenantId: string) {
  const { marker, stop, tenant } = yield* settings.pipe(Effect.orDie);
  if (Option.getOrUndefined(stop) !== point || tenantId !== tenant) {
    return yield* Effect.void;
  }
  const filesystem = yield* FileSystem.FileSystem;
  yield* filesystem.writeFileString(marker, point).pipe(Effect.orDie);
  return yield* Effect.never;
});

/**
 * The production builders over test owners and the stored feed state. Built from the builder function, not from the
 * entry's builders layer, which memoization would give back over its closed ports.
 */
const builders = Layer.effect(
  OutputBuilders,
  Effect.gen(function* stoppingBuilders() {
    const { build } = outputBuildersOver(yield* Effect.context<FeedBuildRequirements | SitemapBuildRequirements>());
    const filesystem = yield* FileSystem.FileSystem;
    return {
      build: (request: Parameters<typeof build>[0]) =>
        stopAt('BUILD', request.tenantId).pipe(
          Effect.provideService(FileSystem.FileSystem, filesystem),
          Effect.andThen(build(request)),
        ),
    };
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ownerInputs({ offers: [offer(workerSelection, { price: WORKER_PRICE })] }),
      FeedStatePortDatabaseLive,
    ),
  ),
);

const systemActions = Layer.effect(
  RefreshSystemActions,
  Effect.gen(function* stoppingActions() {
    const actions = yield* RefreshSystemActions;
    const filesystem = yield* FileSystem.FileSystem;
    const stop = (point: WorkerStop, tenantId: string) =>
      stopAt(point, tenantId).pipe(Effect.provideService(FileSystem.FileSystem, filesystem));
    return {
      ...actions,
      issueRevision: (run, payload) =>
        stop('BEFORE_ISSUE', run.tenantId).pipe(
          Effect.andThen(actions.issueRevision(run, payload)),
          Effect.tap(() => stop('AFTER_ISSUE', run.tenantId)),
        ),
    };
  }),
);

/** The owners of this process are test ones, which ask the Shell for nothing, so no integration has to admit a request. */
const noOwnerAdmission = Layer.succeed(OwnerAdmission, Option.none());

const workerLayer = Layer.mergeAll(operatorOwners, builders, systemActions, noOwnerAdmission).pipe(
  Layer.provideMerge(channelPublicationWorkerLayer),
  Layer.provide(Layer.mergeAll(NodeCrypto.layer, Digest.layerWebCrypto)),
  Layer.provideMerge(NodeServices.layer),
);

/** Core's matcher, which the Shell process runs in a deployment: it turns announced messages into deliveries. */
export const matchAnnounced = (compositionRevision: string) =>
  Effect.gen(function* match() {
    const infrastructure = yield* Layer.build(
      OutboxWorkerInfrastructureLive.pipe(
        Layer.provide(OutboxRepositoryLive),
        Layer.provide(CorePersistenceLive),
        Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.worker)),
        Layer.provide(DatabaseConfigLive),
      ),
    );
    yield* matchOutboxMessages({ compositionRevision }).pipe(
      Effect.repeat({ until: ({ messagesMatched }) => messagesMatched === 0 }),
      Effect.provideContext(infrastructure),
    );
  }).pipe(Effect.scoped);

/** Starts Core's host over this entry, as `worker-host/main.ts` does, and stays until the process is ended. */
export const workerHost = Effect.sync(() =>
  startOutboxWorkerHost({
    entries: [
      defineOutboxWorkerEntry({
        claimOwnerPrefix: 'd27-acceptance-worker',
        expectedDeployment: ultramodernApiMarker,
        layer: workerLayer,
        ownerRegistration: channelPublicationRegistration,
        registrations: outboxWorkers,
        subscriptions: extractOutboxWorkerSubscriptions(outboxWorkers),
      }),
    ],
  }),
).pipe(Effect.andThen(Effect.never));
