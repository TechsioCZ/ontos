import { nativeHttpScenario } from './support/native-http-platform.mts';
import { it } from 'effect-rstest';

import { runSymmyProductImportBenchmark } from './support/symmy-product-import-benchmark.spec.mts';

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'measures the real AKROS product import end to end',
    () => runSymmyProductImportBenchmark(),
    4 * 60 * 60 * 1000,
  );
});
