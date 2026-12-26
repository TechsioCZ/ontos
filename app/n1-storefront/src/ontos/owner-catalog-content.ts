import "server-only";
import { StorefrontContentSchema } from "@app/commerce-storefront-api-contracts/product-content";
import type { StorefrontContent } from "@app/commerce-storefront-api-contracts/product-content";
import { Effect } from "effect";
import type { StorefrontConfiguration } from "./config";
import { storefrontRoute } from "./edge";
import { StorefrontReadUnavailable } from "./gateway";

const contract = () => new StorefrontReadUnavailable({ reason: "contract" });
const parameters = (language: string, marketId: string) =>
  new URLSearchParams({ contentScope: "STOREFRONT", language, marketId });
export const featuredProducts = (
  config: StorefrontConfiguration,
  marketId: string,
  language: string,
) =>
  Effect.gen(function* featured() {
    const result = yield* storefrontRoute(
      config,
      { method: "GET", path: `/contents/n1-featured?${parameters(language, marketId)}` },
      StorefrontContentSchema,
    );
    if (
      result.kind !== "COLLECTION" ||
      result.language !== language ||
      result.useKey !== "n1-featured" ||
      result.subject
    ) {
      return yield* contract();
    }
    const ids = [];
    for (const block of result.blocks) {
      if (
        block.type !== "collectionItem" ||
        block.target.type !== "product" ||
        block.target.productRef.tenantId !== config.tenantId
      ) {
        return yield* contract();
      }
      ids.push(block.target.productRef.resourceId);
    }
    return ids;
  });
const text = (
  spans: readonly ({ text: string; type: "text" } | { link: { text: string }; type: "link" })[],
) => spans.map((span) => (span.type === "text" ? span.text : span.link.text)).join("");
const specifications = (blocks: StorefrontContent["blocks"]) => {
  interface Specification {
    label: string;
    unit: string;
    value: string;
  }
  const specs: Specification[] = [];
  const variants = new Map<string, { attributes: string; parameters: Specification[] }>();
  for (const block of blocks) {
    if (block.type !== "comparisonTable") {
      continue;
    }
    for (const row of block.rows) {
      const { subject } = row;
      const parameter =
        row.label !== undefined && Object.hasOwn(row.cells, "value")
          ? { label: row.label, unit: row.unit ?? "", value: text(row.cells.value) }
          : undefined;
      if (subject?.resourceType === "commerce.catalog.variant") {
        const variant: { attributes: string; parameters: Specification[] } = variants.get(
          subject.resourceId,
        ) ?? { attributes: "", parameters: [] };
        if (parameter) {
          variant.parameters.push(parameter);
        }
        if (Object.hasOwn(row.cells, "attributes")) {
          variant.attributes = text(row.cells.attributes);
        }
        variants.set(subject.resourceId, variant);
      } else if (!subject && parameter) {
        specs.push(parameter);
      }
    }
  }
  return { specs, variants };
};
export const productCopy = (result: Pick<StorefrontContent, "blocks" | "seo">) => {
  const paragraphs = result.blocks.flatMap((block) =>
    block.type === "paragraph" ? [text(block.spans)] : [],
  );
  const { specs, variants } = specifications(result.blocks);
  const copy = {
    parameters: specs,
    seoDescription: result.seo?.entries.find((entry) => entry.field === "description")?.text ?? "",
    seoTitle: result.seo?.entries.find((entry) => entry.field === "title")?.text ?? "",
  };
  return { copy: paragraphs.length ? { ...copy, paragraphs } : copy, variants };
};
export const publishedCopy = (
  config: StorefrontConfiguration,
  marketId: string,
  language: string,
  productId: string,
) =>
  Effect.gen(function* copy() {
    const result = yield* storefrontRoute(
      config,
      {
        method: "GET",
        path: `/products/${productId}/contents/n1-product?${parameters(language, marketId)}`,
      },
      StorefrontContentSchema,
    ).pipe(
      Effect.catchTag("StorefrontRouteRefusal", (error) =>
        error.status === 404 && error.code === "CONTENT_NOT_FOUND"
          ? Effect.succeed(null)
          : Effect.fail(error),
      ),
    );
    if (result === null) {
      return null;
    }
    if (
      result.kind !== "MARKETING_COPY" ||
      result.language !== language ||
      result.useKey !== "n1-product" ||
      !result.subject ||
      !("productId" in result.subject) ||
      result.subject.productId !== productId
    ) {
      return yield* contract();
    }
    return productCopy(result);
  });
