import type { PgClient } from '@effect/sql-pg';
import type { Scope } from 'effect';
import { Effect, MutableHashMap, Option, Semaphore } from 'effect';

/** The connections of one native pool that bulk imports may hold at once, whichever owner or runtime they run in. */
export const BULK_IMPORT_CONNECTIONS = 2;

/**
 * The places of one native pool for bulk imports. They are made with the pool and shared by every client that draws
 * from it, so the limit holds for the pool and not for each owner or Action runtime over it.
 */
export interface BulkImportPlaces {
  /** Imports that hold a place now, and imports that wait for one: the queue that `poolStats` cannot show. */
  readonly occupancy?: () => { readonly running: number; readonly waiting: number };
  /**
   * Takes this Tenant's place until the scope closes. A Tenant has one: its next import could only wait for the Tenant
   * row that the running one holds, and another Tenant finds a place free whatever the first one queues.
   */
  readonly take: (tenantId: string) => Effect.Effect<void, never, Scope.Scope>;
}

/** What a client that draws from a native pool carries beside the native interface. */
export interface BulkImportPool {
  readonly bulkImportPlaces?: BulkImportPlaces | undefined;
}

export const openBulkImportPlaces = (): BulkImportPlaces => {
  const connections = Semaphore.makeUnsafe(BULK_IMPORT_CONNECTIONS);
  // One small entry for each Tenant that ever imported through this pool.
  const tenants = MutableHashMap.empty<string, Semaphore.Semaphore>();
  const tenantPlace = (tenantId: string) =>
    tenants.pipe(
      MutableHashMap.get(tenantId),
      Option.getOrElse(() => {
        const place = Semaphore.makeUnsafe(1);
        MutableHashMap.set(tenants, tenantId, place);
        return place;
      }),
    );
  let running = 0;
  let waiting = 0;
  return {
    occupancy: () => ({ running, waiting }),
    // The Tenant's own place first: its second import waits there and keeps no connection from another Tenant.
    take: (tenantId) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          waiting += 1;
        }),
        () =>
          tenantPlace(tenantId)
            .takeScoped(1)
            .pipe(Effect.andThen(connections.takeScoped(1))),
        () =>
          Effect.sync(() => {
            waiting -= 1;
          }),
      ).pipe(
        Effect.andThen(
          Effect.acquireRelease(
            Effect.sync(() => {
              running += 1;
            }),
            () =>
              Effect.sync(() => {
                running -= 1;
              }),
          ),
        ),
      ),
  };
};

/** The places of the pool `client` draws from. A client made by hand shares its connections with nobody. */
export const bulkImportPlacesOf = ({ bulkImportPlaces }: BulkImportPool & PgClient.PgClient): BulkImportPlaces =>
  bulkImportPlaces ?? openBulkImportPlaces();
