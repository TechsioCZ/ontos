import { stableUuid } from '@app/core-runtime/access/catalog';

/**
 * Demo Merchandise owns company-local category keys (including Abra's numeric keys). Content needs a
 * UUID within the tenant. Both publishing and navigation use this identity, never a mutable slug or name.
 */
export const categoryReferenceId = (legalEntityId: string, categoryId: string): string =>
  stableUuid(`demo.merchandise:category:${legalEntityId.toLowerCase()}:${categoryId}`);
