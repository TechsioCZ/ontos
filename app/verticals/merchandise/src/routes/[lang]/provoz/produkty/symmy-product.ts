import type { ProductRecord } from '../../../../../shared/apis/records.ts';

/** Server-owned provenance shared by the list, details and link editor. */
export const isSymmyImported = (product: Pick<ProductRecord, 'importedVia'>): boolean =>
  product.importedVia === 'symmy';
