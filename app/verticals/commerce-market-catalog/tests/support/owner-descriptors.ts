import { extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';

import { commerceMarketCatalogRegistration } from '../../vertical.registration.ts';

/** Public contract data for test compositions, without the private owner registration. */
export const commerceMarketCatalogOwnerDescriptors = extractVerticalRuntimeSafeDescriptors(
  commerceMarketCatalogRegistration,
);
