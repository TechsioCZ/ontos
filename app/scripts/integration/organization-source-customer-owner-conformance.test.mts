import { nativeHttpPlatform } from './support/native-http-platform.mts';
import { it } from 'effect-rstest';

import { runOrganizationConformance } from './support/organization-source-customer-conformance.spec.mts';

it.layer(nativeHttpPlatform, { excludeTestServices: true })((suite) => {
  suite.effect(
    'actual source Organization completes native customer onboarding, memberships and original receipt recovery',
    () => runOrganizationConformance('membership'),
    1_200_000,
  );

  suite.effect(
    'the businessName-only public import completes under exact create, onboard and profile decisions',
    () => runOrganizationConformance('public'),
    1_200_000,
  );
});
