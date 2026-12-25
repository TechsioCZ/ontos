import { expect, it } from 'effect-rstest';

import { commerceCustomerContextRegisteredWorkloadCalls } from '../../src/registered-workload-calls.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

const sourceWriteCalls = commerceCustomerContextRegisteredWorkloadCalls.filter(
  (call) => 'sourceWorkloadKey' in call && call.sourceWorkloadKey === 'commerce.customer-context.source-write',
);
const partyAdmissions = ['admissions', 'party.registry.api.source-admission-set', '1'];
const partyPerson = ['person', 'party.registry.api.source-person-admission', '1'];
const privacyAlone = ['privacy', 'privacy.core.api.source-processing-eligibility', '2'];
const privacySet = ['privacy-set', 'privacy.core.api.source-processing-eligibility-set', '1'];

it.each([
  ['ensure-retail-customer-profiles-bulk', [partyAdmissions, partyPerson, privacyAlone, privacySet]],
  [
    'create-counterparty-purchasing-profiles-bulk',
    [
      partyAdmissions,
      ['organization', 'privacy.core.api.organization-business-applicability', '1'],
      partyPerson,
      privacyAlone,
      privacySet,
      ['role', 'party.registry.api.source-counterparty-admission', '1'],
    ],
  ],
])('declares every owner call of %s and lets its source writer make it', (slug, expected) => {
  const declared = (commerceCustomerContextManifest.requirements?.operations ?? []).filter(
    ({ entrypointKey }) => entrypointKey === `commerce.customer-context.${slug}`,
  );
  expect(
    declared.map(({ key, provider }) => [
      key.split('-bulk-source-')[1],
      provider.entrypointKey,
      provider.schemaVersion,
    ]),
  ).toEqual(expected);
  for (const { provider } of declared) {
    expect(
      sourceWriteCalls.filter(
        (call) => call.entrypointKey === provider.entrypointKey && call.schemaVersion === provider.schemaVersion,
      ),
    ).toHaveLength(1);
  }
});
