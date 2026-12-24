import { expect, it } from 'effect-rstest';

import { commerceCustomerContextRegisteredWorkloadCalls } from '../../src/registered-workload-calls.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

it('declares every owner call of the bulk source Profile Action and lets its source writer make it', () => {
  const declared = (commerceCustomerContextManifest.requirements?.operations ?? []).filter(
    ({ entrypointKey }) => entrypointKey === 'commerce.customer-context.ensure-retail-customer-profiles-bulk',
  );
  expect(
    declared.map(({ key, provider }) => [
      key.split('-bulk-source-')[1],
      provider.entrypointKey,
      provider.schemaVersion,
    ]),
  ).toEqual([
    ['admissions', 'party.registry.api.source-admission-set', '1'],
    ['person', 'party.registry.api.source-person-admission', '1'],
    ['privacy', 'privacy.core.api.source-processing-eligibility', '2'],
    ['privacy-set', 'privacy.core.api.source-processing-eligibility-set', '1'],
  ]);
  for (const { provider } of declared) {
    expect(
      commerceCustomerContextRegisteredWorkloadCalls.filter(
        (call) =>
          call.entrypointKey === provider.entrypointKey &&
          call.schemaVersion === provider.schemaVersion &&
          'sourceWorkloadKey' in call &&
          call.sourceWorkloadKey === 'commerce.customer-context.source-write',
      ),
    ).toHaveLength(1);
  }
});
