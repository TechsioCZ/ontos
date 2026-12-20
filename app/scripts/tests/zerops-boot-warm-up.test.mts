import { Deferred, Effect, Exit, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  BootWarmUpImportsAlreadyStarted,
  startProcessBootWarmUpImports,
} from '../zerops/process-boot-warm-up-imports.mts';
import { servedProcessOf, startBootWarmUp } from '../zerops/serve-units.mts';
import { registerBootWarmUpImport } from '../../packages/core-runtime/src/runtime/boot-warm-up-imports.ts';
import type { BootWarmUpImport } from '../../packages/core-runtime/src/runtime/boot-warm-up-imports.ts';

/** A unit's lazy import that loads at once. */
const loadAtOnce: BootWarmUpImport = Effect.void;

/** The Shell process serves the Shell alone; the owners process serves every other unit (app-host.mts). */
const HOSTS = [
  { ids: ['shell-super-app'], served: 'shell' },
  { ids: ['commerce-market-catalog', 'party-registry', 'work-tasks'], served: 'owners' },
] as const;

for (const { ids, served } of HOSTS) {
  it.live(`the ${served} process forks its warm-up and goes on to serve without awaiting it`, () =>
    Effect.gen(function* warmUpInBackground() {
      expect(servedProcessOf(ids)).toBe(served);
      const started = yield* Deferred.make<boolean>();
      const finished = yield* Ref.make(false);
      // A warm-up that never ends: the boot returns at once all the same, and the warm-up runs in the host scope.
      const neverEnding = Deferred.succeed(started, true).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Ref.set(finished, true)),
      );
      const boot = yield* Effect.scoped(
        Effect.gen(function* hostScope() {
          yield* startBootWarmUp(served, neverEnding);
          yield* Deferred.await(started);
          return yield* Ref.get(finished);
        }),
      ).pipe(Effect.timeout('1 second'), Effect.exit);
      expect(Exit.isSuccess(boot) && !boot.value).toBe(true);
      // Closing the host scope interrupts the warm-up.
      expect(yield* Ref.get(finished)).toBe(true);
    }),
  );
}

it.live('the process host collects the lazy imports its units register, and only while it runs', () =>
  Effect.gen(function* collectImports() {
    registerBootWarmUpImport(loadAtOnce);
    expect(globalThis.ontosBootWarmUpImports).toBeUndefined();
    yield* Effect.scoped(
      Effect.gen(function* hostScope() {
        yield* startProcessBootWarmUpImports;
        registerBootWarmUpImport(loadAtOnce);
        expect([...(globalThis.ontosBootWarmUpImports ?? [])]).toEqual([loadAtOnce]);
        const duplicate = yield* Effect.flip(Effect.scoped(startProcessBootWarmUpImports));
        expect(duplicate).toBeInstanceOf(BootWarmUpImportsAlreadyStarted);
      }),
    );
    expect(globalThis.ontosBootWarmUpImports).toBeUndefined();
  }),
);
