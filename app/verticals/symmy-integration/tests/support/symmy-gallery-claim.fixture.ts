import { defineVerticalRuntimeRegistration, getVerticalRuntimeEntrypoints } from '@app/core-runtime';
import { Option } from 'effect';

import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import { symmyIntegrationManifest } from '../../vertical.manifest.ts';
import { symmyIntegrationRegistration } from '../../vertical.registration.ts';
import { symmyIntegrationRuntimeDeclaration } from '../../vertical.runtime-declaration.ts';
import { symmyWorkerClaimFor } from './symmy-worker-claim.fixture.ts';

// Catalog and delegated issuance are test peers. This sealed test composition models their availability only;
// Demo has not enrolled gallery workload calls and this fixture grants no production authority.
const requirements = Option.getOrThrow(Option.fromUndefinedOr(symmyIntegrationManifest.requirements));
const galleryOperations = [
  'commerce.catalog.api.catalog-media-current',
  'commerce.catalog.assign-catalog-media',
  'commerce.catalog.remove-catalog-media',
  'commerce.catalog.reorder-catalog-media',
].map((entrypointKey) => ({
  condition: 'integration.symmy.condition.accepted-owner-effect',
  entrypointKey: 'integration.symmy.execute-symmy-job',
  evidence: ['integration.symmy.evidence.pinned-owner-intent', 'integration.symmy.evidence.current-owner-contract'],
  key: symmyOwnerOperationRequirementKey('worker', entrypointKey),
  provider: { entrypointKey, moduleId: 'commerce.catalog', schemaVersion: '1' },
}));
const galleryRegistration = defineVerticalRuntimeRegistration({
  ...symmyIntegrationRuntimeDeclaration,
  entrypoints: getVerticalRuntimeEntrypoints(symmyIntegrationRegistration),
  manifest: {
    ...symmyIntegrationManifest,
    requirements: { ...requirements, operations: [...requirements.operations, ...galleryOperations] },
  },
});

export const { revision: galleryCompositionRevision, withClaim: withGalleryWorkerClaim } = symmyWorkerClaimFor(
  galleryRegistration,
  [{ appId: 'catalog', moduleId: 'commerce.catalog' }],
);
