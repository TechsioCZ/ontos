import { expect, it } from 'effect-rstest';

import {
  purchasePurposePricingRequirements,
  purchasePurposePricingVerificationRequirements,
} from '../../src/integrations/pricing-operation-requirements.ts';
import { purchasePurposePricingRead } from '../../src/api/purchase-purpose-pricing.read.ts';
import { purchasePurposePricingVerificationRead } from '../../src/api/purchase-purpose-pricing-verification.read.ts';
import { pricingManifest } from '../../vertical.manifest.ts';

/*
 * A declared call resolves only when the executing entrypoint's own manifest names the requirement, so each whole-candidate
 * Read of the Storefront API edge states the owner evidence it prices with for itself (E29 #898, #1957). Without it
 * every call answered `not_declared` and a first add stopped at PRICING_INDETERMINATE (Catalog quantity basis unavailable).
 */
const operations = pricingManifest.requirements?.operations ?? [];

it.each([
  [purchasePurposePricingRead.descriptor.entrypoint.entrypointKey, purchasePurposePricingRequirements],
  [
    purchasePurposePricingVerificationRead.descriptor.entrypoint.entrypointKey,
    purchasePurposePricingVerificationRequirements,
  ],
] as const)('declares every requirement of %s for that entrypoint', (entrypointKey, requirements) => {
  for (const [name, key] of Object.entries(requirements)) {
    const declared = operations.find((operation) => operation.key === key);
    expect(declared?.entrypointKey, `${name}: ${key}`).toBe(entrypointKey);
  }
});
