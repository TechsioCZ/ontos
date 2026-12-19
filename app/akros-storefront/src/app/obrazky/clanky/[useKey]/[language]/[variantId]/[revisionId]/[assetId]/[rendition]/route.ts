import "server-only";
import { Option } from "effect";
import { OntosError, storefrontRead } from "@/ontos/gateway";
import { inChannel, requestChannel } from "@/ontos/channel";
import { isCompanyInfoImage } from "@/ontos/public-company-pages";
import { ASSET_ID } from "@/ontos/media-path";
import { decodeMediaResponse } from "@/ontos/media-response";

const missing = () => new Response(null, { headers: { "cache-control": "no-store" }, status: 404 });
interface Address {
  assetId: string;
  language: string;
  rendition: string;
  revisionId: string;
  useKey: string;
  variantId: string;
}
export const GET = async (request: Request, { params }: { params: Promise<Address> }) => {
  const address = await params;
  const { assetId, language, rendition, revisionId, useKey, variantId } = address;
  if (
    ![variantId, revisionId, assetId].every((id) => ASSET_ID.test(id)) ||
    !/^[a-z0-9-]{1,120}$/u.test(useKey) ||
    !/^[a-zA-Z0-9-]{2,64}$/u.test(language) ||
    (rendition !== "full" && rendition !== "thumbnail")
  ) {
    return missing();
  }
  try {
    const read = async () =>
      await storefrontRead(`/article-image?${new URLSearchParams({ ...address })}`, undefined, {
        signal: request.signal,
      });
    const shared =
      isCompanyInfoImage(new URL(request.url).pathname) && (await requestChannel()) === "B2B";
    const raw = shared ? await inChannel("B2C", read) : await read();
    const body = Option.getOrUndefined(decodeMediaResponse(raw));
    if (!body) {
      throw new OntosError("Media response is malformed", 502, "media_malformed");
    }
    return new Response(new Uint8Array(Buffer.from(body.contentBase64, "base64")), {
      headers: {
        "cache-control": "public, max-age=31536000, immutable",
        "content-type": body.mimeType,
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    if (OntosError.is(error) && [400, 403, 404].includes(error.status)) {
      return missing();
    }
    return new Response(null, {
      headers: { "cache-control": "no-store", "retry-after": "5" },
      status: 503,
    });
  }
};
