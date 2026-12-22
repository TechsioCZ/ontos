import { Effect } from 'effect';
import { it } from 'effect-rstest';

import {
  runSymmyProductImportBenchmark,
  symmyProductImportServices,
} from './support/symmy-product-import-benchmark.spec.mts';

it.live(
  'measures the real AKROS product import end to end',
  () => runSymmyProductImportBenchmark().pipe(Effect.provide(symmyProductImportServices), Effect.scoped),
  4 * 60 * 60 * 1000,
);
