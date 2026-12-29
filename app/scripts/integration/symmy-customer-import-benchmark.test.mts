import { nativeHttpScenario } from './support/native-http-platform.mts';
import { it } from 'effect-rstest';

import { runSymmyCustomerImportBenchmark } from './support/symmy-customer-import-benchmark.spec.mts';

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'measures the real AKROS customer import end to end',
    () => runSymmyCustomerImportBenchmark(),
    4 * 60 * 60 * 1000,
  );
});
