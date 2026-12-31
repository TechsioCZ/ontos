// Uploaded OntOS product photos (`media:<asset>` gallery references) are served from the storefront's own origin.
export const ASSET_ID = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u;
export const PRODUCT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u;
const MEDIA_REFERENCE = /^media:(?<assetId>.+)$/u;

/** Honest product image placeholder (brand-neutral path; both brands serve it). */
export const imagePlaceholder = "/storefront/products/image-unavailable.svg";
/** The placeholder, also under the path that product data of the original AKROS tenant stores. */
export const isImagePlaceholder = (src: string | undefined): boolean =>
  src === imagePlaceholder || src === "/akros/products/image-unavailable.svg";

// Next's image cache is shared across hosts and its internal fetch does not forward a session.
// A business-only asset must be requested by the signed-in browser through the company gate.
export const needsMediaSession = (src: string, business = false): boolean =>
  business && (src.startsWith("/obrazky/") || src.startsWith("/novinky-z-erp/obrazky/"));

/** Storefront address of an uploaded product photo; undefined for any other image reference. */
export const productMediaPath = (productId: string, reference: string): string | undefined => {
  const assetId = MEDIA_REFERENCE.exec(reference)?.groups?.assetId;
  if (assetId === undefined || !ASSET_ID.test(assetId) || !PRODUCT_ID.test(productId)) {
    return undefined;
  }
  return `/obrazky/${encodeURIComponent(productId)}/${assetId}`;
};
