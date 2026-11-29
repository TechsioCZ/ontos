import { projectOntosModuleOperationContracts, registeredWorkloadCallReceiverIssue } from '@app/core-runtime';
import { expect, it } from 'effect-rstest';
import { privacyApi } from '../../shared/api.ts';
import { privacyRuntimeManifest } from '../../vertical.runtime-declaration.ts';

it('publishes independent single and set POST reads on their existing Privacy paths', () => {
  const { sourceProcessingEligibility, sourceProcessingEligibilitySet } = privacyApi.groups;
  expect(Object.keys(sourceProcessingEligibility.endpoints)).toEqual(['execute']);
  expect(sourceProcessingEligibility.endpoints.execute.method).toBe('POST');
  expect(sourceProcessingEligibility.endpoints.execute.path).toBe('/reads/source-processing-eligibility');
  expect(Object.keys(sourceProcessingEligibilitySet.endpoints)).toEqual(['execute']);
  expect(sourceProcessingEligibilitySet.endpoints.execute.method).toBe('POST');
  expect(sourceProcessingEligibilitySet.endpoints.execute.path).toBe('/reads/source-processing-eligibility-set');
});

it('publishes the set read under its own exact workload carrier', () => {
  expect(
    registeredWorkloadCallReceiverIssue(
      {
        audience: 'privacy',
        declarationKey: 'privacy.core.source-processing-eligibility-set.read',
        entrypointKey: 'privacy.core.api.source-processing-eligibility-set',
        legalEntityScope: 'required',
        schemaVersion: '1',
        workloadKey: 'privacy.core.source-processing-check',
      },
      {
        deployment: { appId: 'privacy' },
        manifest: {
          publicSurface: {
            actions: privacyRuntimeManifest.publicSurface.actions.map(({ descriptor }) => descriptor),
            operationContracts: projectOntosModuleOperationContracts(privacyRuntimeManifest),
          },
        },
      },
    ),
  ).toBeUndefined();
});
