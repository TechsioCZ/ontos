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
   *
   * An import whose caller waits for its answer passes the Tenant's background imports: only one of those holds the
   * place or queues for it at a time, so a backlog cannot use up the caller's wait, and still moves on.
   */
  readonly take: (tenantId: string, callerWaits: boolean) => Effect.Effect<void, never, Scope.Scope>;
}

/** What a client that draws from a native pool carries beside the native interface. */
export interface BulkImportPool {
  readonly bulkImportPlaces?: BulkImportPlaces | undefined;
}

export const openBulkImportPlaces = (): BulkImportPlaces => {
  const connections = Semaphore.makeUnsafe(BULK_IMPORT_CONNECTIONS);
  // One small entry for each Tenant that ever imported through this pool.
  const tenants = MutableHashMap.empty<
    string,
    { readonly background: Semaphore.Semaphore; readonly place: Semaphore.Semaphore }
  >();
  const tenantPlace = (tenantId: string) =>
    tenants.pipe(
      MutableHashMap.get(tenantId),
      Option.getOrElse(() => {
        const queues = { background: Semaphore.makeUnsafe(1), place: Semaphore.makeUnsafe(1) };
        MutableHashMap.set(tenants, tenantId, queues);
        return queues;
      }),
    );
  let running = 0;
  let waiting = 0;
  return {
    occupancy: () => ({ running, waiting }),
    // The Tenant's own place first: its second import waits there and keeps no connection from another Tenant.
    take: (tenantId, callerWaits) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          waiting += 1;
        }),
        () => {
          const { background, place } = tenantPlace(tenantId);
          const inQueue = callerWaits ? Effect.void : background.takeScoped(1);
          return inQueue.pipe(Effect.andThen(place.takeScoped(1)), Effect.andThen(connections.takeScoped(1)));
        },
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
