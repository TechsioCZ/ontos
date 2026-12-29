import { NodeCrypto } from '@effect/platform-node';
import { Digest } from 'effect/crypto';
import { PgClient } from '@effect/sql-pg';
import { createActionCollector } from '@app/core-runtime/testing/actions';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { canonicalKey } from '../../src/domain/identifiers.ts';
import { admitScheduledRefreshAction } from '../../src/actions/admit-scheduled-refresh.action.ts';
import { ChannelPublicationDatabaseLive } from '../../src/database/client.ts';
import type { ChannelPublicationDatabase } from '../../src/database/client.ts';
import { OutputBuilders } from '../../src/ports/output-builder.ts';
import type { BuildOutcome } from '../../src/ports/output-builder.ts';
import { refreshAdmissionOver } from '../../src/refresh/admission.ts';
import { runBuild } from '../../src/refresh/batch.ts';
import { noRestoreHold } from './restore-hold.fixture.ts';
import type { RestoreHoldLayer } from './restore-hold.fixture.ts';
import type { TenantPhase } from '../../src/refresh/batch.ts';
import { inTenantTransaction } from '../../src/refresh/tenant-transaction.ts';
import { artifactOf, builtOf, indexListing, textBytes } from './lifecycle-world.fixture.ts';
import type { LifecycleWorld } from './lifecycle-world.fixture.ts';
import { testEvidence, testOwnerPorts } from './owner-ports.fixture.ts';
import { uuid } from './schema-world.fixture.ts';
import { systemActionsOf } from './system-actions.fixture.ts';
import type { SystemActionsOptions } from './system-actions.fixture.ts';
import type { SeededTarget } from './schema-world.fixture.ts';

/*
 * The refresh path against the lifecycle world: the worker's own Tenant transaction on the runtime role, owners that
 * confirm exactly the context they are asked about, and a builder that answers what the test states.
 */

type TransactionFailure = Effect.Error<ReturnType<typeof inTenantTransaction<never, never, never>>>;

export const refreshCrypto = Layer.merge(Digest.layerWebCrypto, NodeCrypto.layer);

export const SCHEDULER_PRINCIPAL = '00000000-0000-4000-8000-0000000000d7';
const S = '"channel_publication"';

/** Context owners that state how long their confirmation holds. */
const confirmed = <const Dimension extends string>(
  owner: Parameters<typeof testEvidence>[0],
  dimension: Dimension,
  verifiedValue: string,
  reference?: string,
) =>
  Effect.succeed({
    _tag: 'Usable' as const,
    evidence: {
      ...testEvidence(owner),
      reference: reference ?? testEvidence(owner).reference,
      validUntil: DateTime.makeUnsafe('2099-01-01T00:00:00Z'),
    },
    value: { dimension, verifiedValue },
  });

/**
 * The confirming context owners; `refusal` makes the Storefront Registry refuse the application with that reason, and
 * `addresses` is what the address owner states with each confirmation of the site scope.
 */
export const ownersConfirming = (
  refusal?: () => 'APPLICATION_RETIRED' | 'CONTEXT_NOT_ELIGIBLE' | undefined,
  addresses: () => string = () => 'test-arrangement',
) =>
  testOwnerPorts({
    siteScopes: {
      confirmSiteScope: (_application, area) =>
        Effect.suspend(() =>
          confirmed('STOREFRONT_ADDRESSES', 'SITE_SCOPE', canonicalKey(area.host, area.pathPrefix), addresses()),
        ),
    },
    storefront: {
      confirmApplication: (asked) => {
        const reason = refusal?.();
        return reason === undefined
          ? confirmed(
              'STOREFRONT_REGISTRY',
              'STOREFRONT_APPLICATION',
              canonicalKey(asked.storefrontApplicationId, asked.storefrontAppId),
            )
          : Effect.succeed({ _tag: 'OwnerRefused' as const, evidence: testEvidence('STOREFRONT_REGISTRY'), reason });
      },
      confirmAudience: () => confirmed('STOREFRONT_REGISTRY', 'AUDIENCE', 'PUBLIC'),
      confirmChannel: (_application, asked) => confirmed('STOREFRONT_REGISTRY', 'CHANNEL', asked),
    },
  });

export const confirmingOwners = ownersConfirming();

export const databaseOf = (world: LifecycleWorld) =>
  ChannelPublicationDatabaseLive.pipe(Layer.provide(Layer.succeed(PgClient.PgClient, world.runtime)));

/** A sitemap candidate of one document; `bounded` states an owner bound one hour ahead on its evidence. */
export const candidate = Effect.fn('RefreshTest.candidate')(function* candidate(bounded: boolean) {
  const index = yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([])));
  return yield* builtOf([index], bounded ? { validUntil: DateTime.add(yield* DateTime.now, { hours: 1 }) } : {});
});

export interface WorkerRunOptions {
  readonly actions?: SystemActionsOptions;
  readonly activationEpoch?: number;
  readonly owners?: typeof confirmingOwners;
  /** The restore hold of the deployment; none unless a test states one. */
  readonly restoreHold?: RestoreHoldLayer;
}

/** One run of the refresh worker for the target with the given builders: everything one delivery does. */
export const runWorker = <Failure>(
  world: LifecycleWorld,
  target: SeededTarget,
  builders: Layer.Layer<OutputBuilders, Failure>,
  options: WorkerRunOptions = {},
) =>
  Effect.gen(function* run() {
    const inputs = yield* Layer.build(
      Layer.mergeAll(
        options.owners ?? confirmingOwners,
        databaseOf(world),
        systemActionsOf(world, options.actions),
        builders,
        options.restoreHold ?? noRestoreHold,
      ),
    );
    const phase: TenantPhase<TransactionFailure, ChannelPublicationDatabase> = (operation) =>
      inTenantTransaction(target.tenantId, operation);
    return yield* runBuild(
      {
        activationEpoch: options.activationEpoch ?? 1,
        leaseHolder: yield* uuid,
        targetId: target.targetId,
        tenantId: target.tenantId,
      },
      phase,
    ).pipe(Effect.provideContext(inputs));
  }).pipe(Effect.scoped);

/** One build of the target as its worker runs it, with the given builder answer. */
export const buildRun = (
  world: LifecycleWorld,
  target: SeededTarget,
  outcome: BuildOutcome | Effect.Effect<BuildOutcome>,
  options: WorkerRunOptions = {},
) =>
  runWorker(
    world,
    target,
    Layer.succeed(OutputBuilders, { build: () => (Effect.isEffect(outcome) ? outcome : Effect.succeed(outcome)) }),
    options,
  );

/** The admission as its Action runs it: one scoped transaction, one collector. */
export const admit = (world: LifecycleWorld, target: SeededTarget) =>
  world.inTenant(target.tenantId, (transaction) =>
    Effect.gen(function* admitTarget() {
      const collector = createActionCollector(
        admitScheduledRefreshAction.descriptor.domainEvents,
        'commerce.channel-publication',
        admitScheduledRefreshAction.descriptor.accessEvidencePolicy,
      );
      const result = yield* refreshAdmissionOver(transaction).admit(collector, {
        principalId: SCHEDULER_PRINCIPAL,
        targetId: target.targetId,
      });
      return { announced: collector.snapshot().outboxMessages.length, result };
    }),
  );

const Row = Schema.Struct({ kind: Schema.String, state: Schema.String });
export const intentsOf = (world: LifecycleWorld, target: SeededTarget) =>
  world.select(Row, `SELECT kind, state FROM ${S}.refresh_intent WHERE target_id = $1 ORDER BY requested_at`, [
    target.targetId,
  ]);
