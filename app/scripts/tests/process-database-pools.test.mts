import { Predicate, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { startProcessDatabasePools } from '../zerops/process-database-pools.mts';

it.live('owns the process registry through startup and shutdown and rejects a second host', () =>
  Effect.gen(function* scopedHostRegistry() {
    expect(globalThis.ontosDatabasePoolRegistry).toBeUndefined();
    yield* Effect.scoped(
      Effect.gen(function* hostScope() {
        yield* startProcessDatabasePools;
        const registry = globalThis.ontosDatabasePoolRegistry;
        expect(registry).toBeDefined();
        const duplicate = yield* Effect.flip(Effect.scoped(startProcessDatabasePools));
        expect(Predicate.isTagged(duplicate, 'DatabasePoolHostAlreadyStarted')).toBe(true);
        expect(globalThis.ontosDatabasePoolRegistry).toBe(registry);
      }),
    );
    expect(globalThis.ontosDatabasePoolRegistry).toBeUndefined();
    yield* Effect.scoped(startProcessDatabasePools);
    expect(globalThis.ontosDatabasePoolRegistry).toBeUndefined();
  }),
);
