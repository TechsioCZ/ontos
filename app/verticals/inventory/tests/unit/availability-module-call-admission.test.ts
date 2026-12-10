import { describe, expect, it } from 'effect-rstest';

import { catalogToStockBindingResolutionRead } from '../../src/api/catalog-to-stock-binding-resolution.read.ts';
import { currentRelevantStockPositionSetRead } from '../../src/api/current-relevant-stock-position-set.read.ts';
import { currentStockEvidenceForAvailabilityRead } from '../../src/api/current-stock-evidence-for-availability.read.ts';
import { inventoryBackendConfigurationCurrentRead } from '../../src/api/inventory-backend-configuration-current.read.ts';
import { stockSharingEligibilityResolutionRead } from '../../src/api/stock-sharing-eligibility-resolution.read.ts';

const reads = [
  catalogToStockBindingResolutionRead,
  currentRelevantStockPositionSetRead,
  currentStockEvidenceForAvailabilityRead,
  inventoryBackendConfigurationCurrentRead,
  stockSharingEligibilityResolutionRead,
];

describe("Availability's calls of the Inventory reads", () => {
  it("admit the storefront workload, and a relayed person only on that person's own Inventory rights", () => {
    for (const { descriptor } of reads) {
      expect(descriptor.accessActor).toMatchObject({
        callers: ['availability'],
        subject: 'rights',
        subjectWorkloads: ['commerce.storefront-client'],
      });
      expect(descriptor.accessDeclaration?.key).toMatch(/^commerce\.inventory\./u);
    }
  });
});
