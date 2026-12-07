import type { OperationOptions } from "@ontos/storefront-runtime";
import "server-only";
import { Option } from "effect";
import { decodeMediaResponse } from "./media-response";
// Product photos uploaded in OntOS are Core Media Assets. The storefront serves them from its own origin through the
// governed media read; OntOS records every read (the storefront's service principal, the asset and its content hash).
import { OntosError, readRecords } from "./gateway";

import { ASSET_ID, PRODUCT_ID } from "./media-path";

export type ProductImageSize = "full" | "thumbnail";

export interface ProductImage {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mimeType: string;
}

/** One rendition of a published product's photo; undefined when OntOS does not serve it (removed, unpublished). */
export const readProductImage = async (
  productId: string,
  assetId: string,
  size: ProductImageSize,
  options: OperationOptions = {},
): Promise<ProductImage | undefined> => {
  if (!PRODUCT_ID.test(productId) || !ASSET_ID.test(assetId)) {
    return undefined;
  }
  try {
    const raw = await readRecords(
      "merchandise",
      "media",
      {
        image: `media:${assetId}`,
        productId,
        rendition: size,
      },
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
