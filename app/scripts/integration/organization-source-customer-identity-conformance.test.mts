import { nativeHttpPlatform } from './support/native-http-platform.mts';
import { it } from 'effect-rstest';

import { runOrganizationConformance } from './support/organization-source-customer-conformance.spec.mts';

it.layer(nativeHttpPlatform, { excludeTestServices: true })((suite) => {
  suite.effect(
    'actual source Organization completes company ICO and governed name roundtrip without future UUID policy seeds',
    () => runOrganizationConformance('identity'),
    1_200_000,
  );
});
