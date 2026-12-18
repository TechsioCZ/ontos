import { Effect } from 'effect';
import { it } from 'effect-rstest';

import {
  runSymmyCustomerImportFullPath,
  symmyCustomerImportServices,
} from './support/symmy-customer-import-full-path.spec.mts';

it.live(
  'the real AKROS customer bootstrap admits every documented customer to a finished job and a readable customer',
  () => runSymmyCustomerImportFullPath('fresh').pipe(Effect.provide(symmyCustomerImportServices), Effect.scoped),
  900_000,
);

it.live(
  'on a database shaped like STABLE the release converges it, resumes the stuck job and imports every customer',
  () => runSymmyCustomerImportFullPath('stable').pipe(Effect.provide(symmyCustomerImportServices), Effect.scoped),
  900_000,
);
