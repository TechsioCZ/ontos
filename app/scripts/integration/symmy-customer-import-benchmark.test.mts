import { Effect } from 'effect';
import { it } from 'effect-rstest';

import {
  runSymmyCustomerImportBenchmark,
  symmyCustomerImportServices,
} from './support/symmy-customer-import-benchmark.spec.mts';

it.live(
  'measures the real AKROS customer import end to end',
  () => runSymmyCustomerImportBenchmark().pipe(Effect.provide(symmyCustomerImportServices), Effect.scoped),
  4 * 60 * 60 * 1000,
);
