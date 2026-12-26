import "server-only";
import { LocalizedProductResponseSchema } from "@app/commerce-storefront-api-contracts/host-bindings";
import { Effect, Predicate } from "effect";
import type { StorefrontConfiguration } from "./config";
import { storefrontRoute } from "./edge";
import { StorefrontReadUnavailable } from "./gateway";

interface Address {
  readonly host: string;
  readonly language: string;
  readonly slug: string;
}
const segment = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const pathOf = ({ language, slug }: Address) => `/${language}/produkt/${slug}`;
/** Only redirect to the owner-confirmed canonical address of a Product in this same N1 language and host. */
export const canonicalProduct = (
  input: Address,
  answer: {
    readonly canonicalUrl: string;
    readonly disposition: "CANONICAL" | "PERMANENT" | "TEMPORARY";
    readonly host: string;
    readonly language: string;
    readonly path: string;
  },
) => {
  const { host, language } = input;
  const slug = answer.path.split("/").at(-1);
  if (
    slug === undefined ||
    !segment.test(slug) ||
    answer.host !== host ||
    answer.language !== language ||
    answer.path !== pathOf({ ...input, slug }) ||
    answer.canonicalUrl !== `https://${host}${answer.path}` ||
    (answer.disposition === "CANONICAL") !== (input.slug === slug)
  ) {
    return null;
  }
  return { disposition: answer.disposition, path: answer.path, slug };
};
/** The Next product route must apply the verified redirect before testing slug equality, preserving its variant query. */
export const readProductAddress = (
  config: StorefrontConfiguration,
  marketId: string,
  input: Address,
) =>
  Effect.gen(function* address() {
    if (!segment.test(input.slug) || !["cs", "en"].includes(input.language)) {
      return null;
    }
    const query = new URLSearchParams({
      host: input.host,
      marketId,
      sellingLegalEntityId: config.legalEntityId,
    });
    const { catalogLocale, context, page } = yield* storefrontRoute(
      config,
      { method: "GET", path: `/products/${encodeURIComponent(pathOf(input))}?${query}` },
      LocalizedProductResponseSchema,
    );
    // Cross-resource redirects are not proof that this path still reaches a Product.
    if (!Predicate.isTagged(page, "FOUND")) {
      return null;
    }
    const canonical = canonicalProduct(input, page);
    if (
      !canonical ||
      catalogLocale !== "cs" ||
      page.product.locale !== catalogLocale ||
      context.status !== "RESOLVED" ||
      context.channel !== "B2C" ||
      context.market?.marketId !== marketId ||
      context.market.sellingLegalEntityId !== config.legalEntityId
    ) {
      return yield* new StorefrontReadUnavailable({ reason: "contract" });
    }
    return { ...canonical, productId: page.product.productId };
  });
