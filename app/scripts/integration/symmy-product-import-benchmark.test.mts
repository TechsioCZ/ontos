import { nativeHttpScenario } from './support/native-http-platform.mts';
import { Config, Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { syncConformance } from './support/symmy-c14-sync-world.spec.mts';
import { runSymmyProductImportBenchmark } from './support/symmy-product-import-benchmark.spec.mts';

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'measures the real AKROS product import end to end',
    () =>
      Effect.gen(function* productBenchmark() {
        // Set ONTOS_PRODUCT_BENCH_PRICED_BATCHES=3 for three consecutive 150-product requests with four prices each.
        const batches = yield* Config.option(Config.Int('ONTOS_PRODUCT_BENCH_PRICED_BATCHES'));
        if (Option.isSome(batches)) {
          expect(batches.value).toBeGreaterThan(0);
          return yield* Effect.scoped(syncConformance(batches.value));
        }
        return yield* runSymmyProductImportBenchmark();
      }),
    4 * 60 * 60 * 1000,
  );
});
