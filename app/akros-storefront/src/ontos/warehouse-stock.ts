import "server-only";
import { isOperationError } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Console, Option, Schema } from "effect";
import type { CatalogStockLocation } from "@/ontos/catalog-types";
import { getConfig } from "./config";
import type { ProductPage } from "./catalog-projection";
import { storefrontRead } from "./gateway";
import { storefrontRuntime } from "./runtime";

const VARIABLE = "ONTOS_STOREFRONT_ERP_OFFERS";
const PAGE = 100;

const answerSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      positions: Schema.Array(
        Schema.Struct({
          locationName: Schema.String,
          quantity: Schema.optional(Schema.String),
        }),
      ),
      variantId: Schema.String,
    }),
  ),
});
const offersSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const offerSchema = Schema.Struct({
  customerConfigurationId: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  ),
});

const customerConfigurationIdOf = (): string | undefined => {
  const raw = process.env[VARIABLE] ?? "";
  if (raw.trim() === "") {
    return undefined;
  }
  const parsed = Schema.decodeUnknownOption(offersSchema)(raw);
  if (Option.isNone(parsed)) {
    return undefined;
  }
  const legalEntityId = getConfig().legalEntityId.toLowerCase();
  const entry = Object.entries(parsed.value).find(
    ([key]) => key.toLowerCase() === legalEntityId,
  )?.[1];
  const offer = Schema.decodeUnknownOption(offerSchema)(entry);
  return Option.isSome(offer) ? offer.value.customerConfigurationId : undefined;
};

const refsOf = (page: ProductPage): string[] => {
  const refs = new Set<string>();
  for (const product of page.products) {
    if (product.detail.variants.length === 0) {
      if (product.catalogVariantId !== undefined) {
        refs.add(product.catalogVariantId);
      }
      continue;
    }
    for (const variant of product.detail.variants) {
      if (variant.catalogVariantId !== undefined) {
        refs.add(variant.catalogVariantId);
      }
    }
  }
  return [...refs];
};

const withLocations = (
  page: ProductPage,
  locations: ReadonlyMap<string, readonly CatalogStockLocation[]>,
): ProductPage => {
  let changed = false;
  const products = page.products.map((product) => {
    if (product.detail.variants.length === 0) {
      const found =
        product.catalogVariantId === undefined
          ? undefined
          : locations.get(product.catalogVariantId);
      if (found === undefined || found.length === 0) {
        return product;
      }
      changed = true;
      return { ...product, stockLocations: [...found] };
    }
    let variantsChanged = false;
    const variants = product.detail.variants.map((variant) => {
      const found =
        variant.catalogVariantId === undefined
          ? undefined
          : locations.get(variant.catalogVariantId);
      if (found === undefined || found.length === 0) {
        return variant;
      }
      variantsChanged = true;
      return { ...variant, stockLocations: [...found] };
    });
    if (!variantsChanged) {
      return product;
    }
    changed = true;
    return { ...product, detail: { ...product.detail, variants } };
  });
  return changed ? { ...page, products } : page;
};

const readStockPage = async (
  customerConfigurationId: string,
  variantIds: readonly string[],
  operation: Operation,
) => {
  operation.check();
  const body = await storefrontRead(
    "/catalog-reads/inventory-on-hand",
    { customerConfigurationId, variantIds },
    { operation },
  );
  const answer = Schema.decodeUnknownOption(answerSchema)(body);
  if (Option.isNone(answer)) {
    throw new Error("Warehouse stock answer is malformed");
  }
  return answer.value.items;
};

const readStockLocations = async (
  customerConfigurationId: string,
  variantIds: readonly string[],
  operation: Operation,
) => {
  const locations = new Map<string, CatalogStockLocation[]>();
  const pages = Array.from({ length: Math.ceil(variantIds.length / PAGE) }, (_, index) =>
    variantIds.slice(index * PAGE, (index + 1) * PAGE),
  );
  const answers = await Promise.all(
    pages.map(async (page) => await readStockPage(customerConfigurationId, page, operation)),
  );
  const items = answers.flat();
  for (const item of items) {
    locations.set(
      item.variantId,
      item.positions.map(({ locationName, quantity }) =>
        quantity === undefined ? { name: locationName } : { name: locationName, quantity },
      ),
    );
  }
  return locations;
};

export const withWarehouseStock = async (
  page: ProductPage,
  operation: Operation,
): Promise<ProductPage> => {
  const variantIds = refsOf(page);
  if (variantIds.length === 0) {
    return page;
  }
  const customerConfigurationId = customerConfigurationIdOf();
  if (customerConfigurationId === undefined) {
    return page;
  }
  try {
    const locations = await readStockLocations(customerConfigurationId, variantIds, operation);
    return withLocations(page, locations);
  } catch (error) {
    operation.check();
    if (isOperationError(error)) {
      throw error;
    }
    storefrontRuntime.runSync(
      Console.error(
        `[ontos] warehouse stock failed (${String(error)}); shown without warehouse list`,
      ),
    );
    return page;
  }
};
