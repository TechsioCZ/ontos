import { Effect, Predicate, Schema } from 'effect';

import { describeDeadOutboxDeliveries } from '../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import type { DeadOutboxDelivery } from '../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';

export class OutboxDeadStartupBlocked extends Schema.TaggedError<OutboxDeadStartupBlocked>()(
  'OutboxDeadStartupBlocked',
  {
    inventoryUnavailable: Schema.Boolean,
    reason: Schema.String,
    /** What a public log may say: the count and Tenant ids of the dead deliveries, or the failed read's error class. */
    summary: Schema.String,
  },
) {}

/** The class of a failed inventory read, never its message (which can carry database details). */
const errorClassOf = (cause: unknown): string =>
  Predicate.hasProperty(cause, '_tag') && Predicate.isString(cause._tag) ? cause._tag : 'an untagged failure';

/** The count and distinct Tenant ids of the dead deliveries listed; message ids and worker keys stay out. */
export const deadOutboxSummary = (dead: readonly Pick<DeadOutboxDelivery, 'tenantId'>[]): string => {
  const tenants = [...new Set(dead.map(({ tenantId }) => tenantId))].toSorted();
  return `${String(dead.length)} dead Outbox deliver${dead.length === 1 ? 'y' : 'ies'} listed in Tenant${tenants.length === 1 ? '' : 's'} ${tenants.join(', ')}`;
};

/** Only explicit catalog absence permits a first install. An inventory error never means absence. */
export const startupDeadOutboxInventory = <CatalogError, CatalogRequirements, ListError, ListRequirements>(
  coreSchemaExists: Effect.Effect<boolean, CatalogError, CatalogRequirements>,
  list: Effect.Effect<readonly DeadOutboxDelivery[], ListError, ListRequirements>,
): Effect.Effect<readonly DeadOutboxDelivery[], CatalogError | ListError, CatalogRequirements | ListRequirements> =>
  coreSchemaExists.pipe(
    Effect.flatMap((exists): Effect.Effect<readonly DeadOutboxDelivery[], ListError, ListRequirements> =>
      exists ? list : Effect.succeed([]),
    ),
  );

/** Fail before owner DDL or authority mutation. Never resolves, ignores, or redrives existing work. */
export const withOutboxDeadStartupGate = <Value, StartupError, Requirements, ListError, ListRequirements>(
  list: Effect.Effect<readonly DeadOutboxDelivery[], ListError, ListRequirements>,
  startup: Effect.Effect<Value, StartupError, Requirements>,
): Effect.Effect<Value, StartupError | OutboxDeadStartupBlocked, Requirements | ListRequirements> =>
  list.pipe(
    Effect.mapError(
      (cause) =>
        new OutboxDeadStartupBlocked({
          inventoryUnavailable: true,
          reason:
            'Unable to verify the all-tenant dead Outbox inventory; owner migrations and authority publication were not started',
          summary: `the dead Outbox inventory could not be read (${errorClassOf(cause)})`,
        }),
    ),
    Effect.flatMap((dead): Effect.Effect<Value, StartupError | OutboxDeadStartupBlocked, Requirements> =>
      dead.length === 0
        ? startup
        : Effect.fail(
            new OutboxDeadStartupBlocked({
              inventoryUnavailable: false,
              reason: `Dead Outbox deliveries block this startup before owner migrations or authority publication. The existing authority was not changed. Resolve each through the audited outbox:dead-delivery CLI; no automatic retry or release. 'pnpm outbox:dead-delivery redrive --tenant-id … --message-id … --worker-key … --operator … --reason …' returns it to the running release with a fresh budget (if it fails again and backs off, it carries over to the next release instead of blocking it); 'release' ends it once its effect is settled by hand: ${describeDeadOutboxDeliveries(dead)}`,
              summary: deadOutboxSummary(dead),
            }),
          ),
    ),
  );
