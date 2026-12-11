import { Deferred, Effect, Exit } from 'effect';

/**
 * Single-flight cold admissions of one process. Concurrent callers that ask for the same key while one
 * admission of it runs share that admission's outcome instead of each asking Core Access again, so fifty
 * keystrokes of one person after an access write cost one admission, not fifty.
 *
 * Exactness is the caller's key. A caller that joins an admission already running gets an answer read
 * from Core's state as of that admission's start, which is before the caller arrived. That is exact only
 * when no access write committed in between, so the key MUST carry the fence values the caller read
 * itself before asking (the tenant's access-intent generation and scope-fence revision, the composition
 * revision) next to principal, tenant and company: equal monotonic values prove nothing was written in
 * between, and a moved value names a different flight.
 *
 * Nothing is kept once the admission ends: this deduplicates work in flight and is never a cache. A
 * failed admission answers every caller that shared it with the same failure. An admission whose leader
 * was interrupted (its request went away) answers nobody: each waiting caller asks again, and the first
 * of them leads the new flight.
 */
export interface AdmissionFlights<A, E> {
  readonly run: <R>(key: string, admission: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** One flight table for one kind of admission; a process keeps one per kind (the Shell memo's cold path). */
export const makeAdmissionFlights = <A, E>(): AdmissionFlights<A, E> => {
  const flights = new Map<string, Deferred.Deferred<Exit.Exit<A, E>>>();
  /** The flight ends: it leaves the table and answers everybody who waited on it. */
  const land = (key: string, flight: Deferred.Deferred<Exit.Exit<A, E>>, exit: Exit.Exit<A, E>) =>
    Effect.sync(() => {
      flights.delete(key);
      Deferred.doneUnsafe(flight, Effect.succeed(exit));
    });
  const run = <R>(key: string, admission: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const running = flights.get(key);
      if (running !== undefined) {
        return Deferred.await(running).pipe(
          Effect.flatMap((exit) => (Exit.hasInterrupts(exit) ? run(key, admission) : exit)),
        );
      }
      const flight = Deferred.makeUnsafe<Exit.Exit<A, E>>();
      flights.set(key, flight);
      return admission.pipe(Effect.onExit((exit) => land(key, flight, exit)));
    });
  return Object.freeze({ run });
};
