import {
  HistoricalSelectionRequestSchema,
  HistoricalSelectionResponseSchema,
} from '@app/catalog-selection-contracts/catalog-historical-selection';
import { moduleOperation } from '@app/core-runtime/sdk';

/**
 * Catalog's equivalence of a historical Selection with a Selection that can be bought today, as the Cart asks for it
 * when it resolves the lines of a Repeat Order (E29 #1976). Buyer-independent; the Cart never matches by name, SKU or
 * latest revision.
 */
export const catalogHistoricalSelectionOperation = moduleOperation({
  kind: 'read',
  path: '/reads/historical-selection-equivalence',
  provider: {
    entrypointKey: 'commerce.catalog.api.historical-selection-equivalence',
    moduleId: 'commerce.catalog',
    schemaVersion: '1',
  },
  request: HistoricalSelectionRequestSchema,
  response: HistoricalSelectionResponseSchema,
});
