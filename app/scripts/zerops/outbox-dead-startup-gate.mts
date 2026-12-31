import { Effect, Predicate, Schema } from 'effect';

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

/** Only a missing Core catalog means first install. Settlement is not a startup prerequisite. */
export const startupDeadOutboxInventory = <CatalogError, CatalogRequirements, ListError, ListRequirements>(
  coreSchemaExists: Effect.Effect<boolean, CatalogError, CatalogRequirements>,
  list: Effect.Effect<readonly DeadOutboxDelivery[], ListError, ListRequirements>,
) => coreSchemaExists.pipe(Effect.flatMap((exists) => (exists ? list : Effect.succeed([]))));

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
    Effect.tap((dead) =>
      dead.length === 0
        ? Effect.void
        : Effect.logWarning(
            `${deadOutboxSummary(dead)}; quarantined, check outcomes with pnpm outbox:dead-delivery list before any explicit redrive`,
          ),
    ),
    Effect.andThen(startup),
  );
