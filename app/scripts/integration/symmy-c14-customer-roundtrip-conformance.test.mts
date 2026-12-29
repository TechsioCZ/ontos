import { nativeHttpPlatform } from './support/native-http-platform.mts';
import { it } from 'effect-rstest';

import { runCustomerConformance } from './support/symmy-c14-customer-conformance.spec.mts';

it.layer(nativeHttpPlatform, { excludeTestServices: true })((suite) => {
  suite.effect(
    'INTERNAL_C14 public customers match their native targets, search and fence disabled originators',
    () => runCustomerConformance('roundtrip'),
    480_000,
  );
});
