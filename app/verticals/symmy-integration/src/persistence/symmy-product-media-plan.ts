import { isAllowedSymmyImageUrl } from '../../shared/domain/symmy-product-media.ts';

const catalogModule = 'commerce.catalog';
const mediaOperation = (entrypointKey: string) =>
  ({ entrypointKey: `${catalogModule}.${entrypointKey}`, moduleId: catalogModule, schemaVersion: '1' }) as const;

/** The operation the gallery effect is recorded under; it also assigns. */
export const assignCatalogMediaOperation = mediaOperation('assign-catalog-media');
/** Every Catalog write the gallery effect makes: a route that fetches images enrolls them together. */
export const catalogMediaOperations = [
  assignCatalogMediaOperation,
  mediaOperation('reorder-catalog-media'),
  mediaOperation('remove-catalog-media'),
] as const;

export interface SymmyProductMediaInput {
  /** Whether Catalog already holds the product, which may then have images to remove. */
  readonly held: boolean;
  /** The images of the row; absent leaves the product's images alone. */
  readonly images?: readonly string[] | undefined;
  /** The company Catalog requires to read a gallery. */
  readonly legalEntityId?: string | undefined;
  readonly parent: { readonly effectKey: string; readonly itemKey: string };
  /** The URL prefixes the route allows. */
  readonly sources: readonly string[];
}

/**
 * The gallery effect of one product, and whether an image of the row is left out of it because the route does not
 * allow its URL or cannot write galleries. No effect when the row leaves the images alone, when nothing it names may
 * be fetched (the gallery is then not emptied), or when a new product names none.
 */
export const symmyProductMediaPlan = ({ held, images, legalEntityId, parent, sources }: SymmyProductMediaInput) => {
  if (images === undefined) {
    return { effects: [], unsupported: false };
  }
  const allowed = images.filter((url) => isAllowedSymmyImageUrl(url, sources));
  const emptied = images.length === 0 && held;
  if (legalEntityId === undefined || (allowed.length === 0 && !emptied)) {
    return { effects: [], unsupported: images.length > 0 || emptied };
  }
  return {
    effects: [
      {
        dependsOn: [parent],
        effectKey: 'product-gallery',
        intent: { _tag: 'CatalogProductGallery', images: allowed, parent, sources },
        operation: assignCatalogMediaOperation,
      },
    ],
    unsupported: allowed.length < images.length,
  };
};
