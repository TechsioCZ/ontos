import type { OperationOptions } from "@ontos/storefront-runtime";
import "server-only";
import { Option } from "effect";
import { decodeMediaResponse } from "./media-response";
// Images of ERP-imported Catalog products: Core Media Assets that a Catalog media assignment names, served from the
// storefront's own origin through Catalog's governed image read (commerce.catalog.api.catalog-media-content), asked
// through the Storefront API's `POST /storefront/v1/catalog-reads/media`.
import { OntosError, storefrontRead } from "./gateway";
import { ASSET_ID } from "./media-path";

export interface ErpImage {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mimeType: string;
}

/** One rendition of a Product's assigned image; undefined when Catalog does not serve it (removed, retired). */
export const readErpProductImage = async (
  productId: string,
  assetId: string,
  size: "full" | "thumbnail",
  options: OperationOptions = {},
): Promise<ErpImage | undefined> => {
  if (!ASSET_ID.test(productId) || !ASSET_ID.test(assetId)) {
    return undefined;
  }
  try {
    // The edge names the Product in the storefront's own Tenant.
    const raw = await storefrontRead(
      "/catalog-reads/media",
      { assetId, productId, rendition: size },
      options,
    );
    const body = Option.getOrUndefined(decodeMediaResponse(raw));
    if (body === undefined) {
      throw new OntosError("Media response is malformed", 502, "media_malformed");
    }
    return {
      bytes: new Uint8Array(Buffer.from(body.contentBase64, "base64")),
      mimeType: body.mimeType,
    };
  } catch (error) {
    if (OntosError.is(error) && (error.status === 404 || error.status === 403)) {
      return undefined;
    }
    throw error;
  }
};
