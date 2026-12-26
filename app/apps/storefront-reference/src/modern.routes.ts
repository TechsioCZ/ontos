import { defineRoutes } from '@modern-js/runtime/config-routes';
import { fileURLToPath } from 'node:url';

const b2bProductPage = fileURLToPath(new URL('routes/b2b-product.tsx', import.meta.url));

/** A path, not an import: the framework reads the component's file, and the sibling data file is its loader. */
const addressPage = fileURLToPath(new URL('routes/address.tsx', import.meta.url));

/**
 * Every address below the root is the address authority's to decide. The catch-all is stated here, on the root layout of
 * the file routes, so that its files keep ordinary names; its loader is the `address.data.ts` beside it.
 */
export default defineRoutes(({ $ }, fileRoutes) =>
  fileRoutes.map((root) => ({
    ...root,
    children: [...(root.children ?? []), $(b2bProductPage, 'b2b/product/*'), $(addressPage, '*')],
  })),
);
