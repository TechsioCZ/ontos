import { nativeHttpPlatform } from './support/native-http-platform.mts';
import { Reactivity } from 'effect/reactivity';
import { Effect } from 'effect';
import { it } from 'effect-rstest';

import { runSymmyCustomerImportFullPath } from './support/symmy-customer-import-full-path.spec.mts';

it.layer(nativeHttpPlatform, { excludeTestServices: true })((suite) => {
  suite.effect(
    'the real AKROS customer bootstrap admits every documented customer to a finished job and a readable customer',
    () =>
      runSymmyCustomerImportFullPath('fresh').pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    900_000,
  );

  suite.effect(
    'on a database shaped like STABLE the release converges it, resumes the stuck job and imports every customer',
    () =>
      runSymmyCustomerImportFullPath('stable').pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      ),
    900_000,
  );
});
