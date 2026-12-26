import { expect, it } from 'effect-rstest';

import { catalogRuntimeDeclaration } from '../../vertical.runtime-declaration.ts';
import { assortmentSelectionAssessmentV1Read } from '../../src/api/assortment-selection-assessment-v1.read.ts';
import { assortmentSetCompositionV1Read } from '../../src/api/assortment-set-composition-v1.read.ts';

/*
 * Assortment's PURCHASE decision declares a call to each of these Reads (E29 #1952, #1953). A declared call resolves only
 * when the provider's installed manifest publishes the operation contract and its runtime registers the Read; a Read
 * that exists but is neither registered nor published answers every caller `not_declared` and the decision is INDETERMINATE.
 */
const askedByAssortment = [
  { apiKey: 'assortment-selection-assessment-v1', read: assortmentSelectionAssessmentV1Read },
  { apiKey: 'assortment-set-composition-v1', read: assortmentSetCompositionV1Read },
] as const;

it('registers and publishes every Read Assortment asks Catalog for', () => {
  const published = (catalogRuntimeDeclaration.manifest.publicSurface.operationContracts ?? []).map(
    ({ apiKey }) => apiKey,
  );
  for (const { apiKey, read } of askedByAssortment) {
    expect(published, `${apiKey} is published`).toContain(apiKey);
    expect(catalogRuntimeDeclaration.reads, `${apiKey} is registered`).toContain(read);
  }
});
