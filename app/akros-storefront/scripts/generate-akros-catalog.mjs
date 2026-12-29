// @ts-check
/// <reference lib="es2023.array" />
import { buildVariantWeights } from "./variant-weights.mjs";
import nodePath from "node:path";

import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Cause, Config, ConfigProvider, Console, Effect, FileSystem, Layer, Schema } from "effect";

import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";

const storefrontRoot = nodePath.resolve(import.meta.dirname, "..");
const sourceRoot = nodePath.resolve(storefrontRoot, "..", "local", "akros");
const outputRoot = nodePath.resolve(storefrontRoot, "src", "catalog-import", "generated");
const akrosOrigin = "https://www.akros.cz";
const unavailableProductImage = "/akros/products/image-unavailable.svg";

/** @type {typeof Schema.TaggedError<AkrosCatalogError>} */
const taggedCatalogError = Schema.TaggedError;
class AkrosCatalogError extends taggedCatalogError()("AkrosCatalogError", {
  cause: Schema.optional(Schema.Defect()),
  message: Schema.String,
}) {}

const CategoryId = Schema.String.pipe(Schema.brand("AkrosCategoryId"));
const ProductId = Schema.String.pipe(Schema.brand("AkrosProductId"));
const SourceItemId = Schema.String.pipe(Schema.brand("AkrosSourceItemId"));
const SourceGroupId = Schema.String.pipe(Schema.brand("AkrosSourceGroupId"));

const PriceTierSchema = Schema.Struct({
  minimumQuantity: Schema.Number,
  priceExcludingVatMinor: Schema.Number,
  priceMinor: Schema.Number,
});
const ParameterSchema = Schema.Struct({
  label: Schema.String,
  unit: Schema.String,
  value: Schema.String,
});
const ItemFlags = {
  isAction: Schema.Boolean,
  isNew: Schema.Boolean,
  isRecommended: Schema.Boolean,
  isSale: Schema.Boolean,
};
const VariantSchema = Schema.Struct({
  description: Schema.optional(Schema.String),
  id: Schema.String,
  imageSrc: Schema.optional(Schema.String),
  ...ItemFlags,
  label: Schema.String,
  minimumQuantity: Schema.Number,
  packageQuantity: Schema.optional(Schema.Number),
  parameters: Schema.Array(ParameterSchema),
  priceMinor: Schema.Number,
  priceTiers: Schema.Array(PriceTierSchema),
  sku: Schema.String,
  sourceId: Schema.optional(SourceItemId),
  sourceNetWeight: Schema.optional(Schema.Number),
  stockCount: Schema.Number,
  unit: Schema.String,
});
const ProductSchema = Schema.Struct({
  categoryId: Schema.optional(CategoryId),
  currency: Schema.Literal("CZK"),
  description: Schema.String,
  detail: Schema.Struct({
    descriptionParagraphs: Schema.Array(Schema.String),
    parameters: Schema.Array(ParameterSchema),
    priceTiers: Schema.Array(PriceTierSchema),
    variants: Schema.Array(VariantSchema),
  }),
  featuredPosition: Schema.OptionFromNullOr(Schema.Number),
  id: Schema.String,
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  ...ItemFlags,
  minimumQuantity: Schema.Number,
  name: Schema.String,
  netWeight: Schema.optional(Schema.Number),
  packageQuantity: Schema.optional(Schema.Number),
  priceMinor: Schema.Number,
  secondaryImageSrc: Schema.optional(Schema.String),
  sku: Schema.String,
  slug: Schema.String,
  sourceBaseProduct: Schema.Boolean,
  sourceGroupId: Schema.optional(SourceGroupId),
  stockCount: Schema.Number,
  unit: Schema.String,
});
const CategorySchema = Schema.Struct({
  description: Schema.String,
  hasChildren: Schema.Boolean,
  heading: Schema.String,
  id: Schema.optional(Schema.String),
  imageAlt: Schema.String,
  imageSrc: Schema.optional(Schema.String),
  longDescription: Schema.String,
  name: Schema.String,
  parentId: Schema.OptionFromNullOr(CategoryId),
  position: Schema.Number,
  slug: Schema.String,
});
const MetadataSchema = Schema.Struct({
  productGroupCount: Schema.Number,
  sourceCategoryCount: Schema.Number,
  sourceItemCount: Schema.Number,
});
const CategoryDocumentSchema = Schema.Struct({
  categories: Schema.Array(CategorySchema),
  metadata: MetadataSchema,
});
const CategoryDocumentJson = Schema.fromJsonString(CategoryDocumentSchema, { space: 2 });
const CatalogDocumentSchema = Schema.Struct({
  homepageFeaturedProductIds: Schema.Array(ProductId),
  metadata: MetadataSchema,
  products: Schema.Array(ProductSchema),
});
const CatalogDocumentJson = Schema.fromJsonString(CatalogDocumentSchema, { space: 2 });
const VariantWeightsSchema = Schema.Record(Schema.String, Schema.Number);
const VariantWeightsJson = Schema.fromJsonString(VariantWeightsSchema);

/** @typedef {{-readonly [K in keyof typeof ProductSchema.Encoded]: (typeof ProductSchema.Encoded)[K]}} CatalogProduct */

/**
 * XML leaves arrive as strings from saxes. Only these mapped leaves are direct item fields;
 * prices, parameters and images are accumulated separately while their XML elements close.
 * @typedef {"id" | "baseProduct" | "groupId" | "categoryId" | "sku" | "domain" | "slug" |
 *   "stockCount" | "minimumQuantity" | "packageQuantity" | "netWeight" | "variantName" |
 *   "title" | "productName" | "description" | "shortDescription" | "unit" | "isAction" |
 *   "isRecommended" | "isSale" | "isNew"} DirectItemField
 * @typedef {{exclude?: string, value?: string, validFromQuantity?: string, type?: string}} SourcePrice
 * @typedef {{title?: string, unit?: string, values?: string[]}} SourceParameter
 * @typedef {Partial<Record<DirectItemField, string>> & {
 *   prices?: SourcePrice[], parameters?: SourceParameter[], images?: string[]
 * }} SourceItem
 */

/**
 * @param {string} [value] XML source value.
 */
const nonEmpty = (value) => (value === "" ? undefined : value);

/**
 * @param {string} [value] XML source value.
 */
const cleanText = (value = "") =>
  value
    .replaceAll(/<br\s*\/?>/giu, "\n")
    .replaceAll(/<\/p>/giu, "\n")
    .replaceAll(/<\/li>/giu, "\n")
    .replaceAll(/<[^<>]+>/gu, " ")
    .replaceAll("&nbsp;", " ")
    .replaceAll(/\s+/gu, " ")
    .trim();

/**
 * @param {string} [value] XML source value.
 * @param {number} [fallback] XML source value.
 */
const toInteger = (value, fallback = 0) => {
  const parsed = Number(/^\s*[+-]?\d+/u.exec(value ?? "")?.[0] ?? Number.NaN);
  return Number.isFinite(parsed) ? parsed : fallback;
};

// Parse the numeric prefix, as parseFloat did: feed quantities can carry a unit suffix. An infinite prefix falls
// back like no number at all, so only finite forms are matched.
const decimalPrefix = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iu;
/**
 * @param {string} [value] XML source value.
 * @param {number} [fallback] XML source value.
 */
const toNumber = (value, fallback = 0) => {
  const parsed = Number(decimalPrefix.exec((value ?? "").replace(",", "."))?.[0] ?? Number.NaN);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * @param {string | undefined} value XML source value.
 * @param {number} fallback XML source value.
 */
const toPositiveNumber = (value, fallback) => {
  const parsed = toNumber(value, fallback);
  return parsed > 0 ? parsed : fallback;
};

/**
 * @param {string} [value] XML source value.
 */
const toOptionalPositiveNumber = (value) => {
  const parsed = toNumber(value);
  return parsed > 0 ? parsed : undefined;
};

/**
 * @param {string} [value] XML source value.
 */
const toMinorUnits = (value) =>
  Math.round(
    Number(
      decimalPrefix.exec(value === undefined || value === "" ? "0" : value)?.[0] ?? Number.NaN,
    ) * 100,
  );

/**
 * @param {string} [value] XML source value.
 */
const absoluteAssetUrl = (value) => {
  const path = value?.trim();
  if (path === undefined || path === "") {
    return nonEmpty(path);
  }
  if (/^https?:\/\//iu.test(path)) {
    return path;
  }
  return new URL(path.replace(/^\//u, ""), `${akrosOrigin}/`).toString();
};

/**
 * @param {string} xml XML row parser input.
 * @param {string} rowName XML row parser input.
 * @param {{field: (row: SourceItem, path: string, value: string) => void, complete: (row: SourceItem) => void}} onRow XML row parser input.
 */
const parseXmlRows = (xml, rowName, onRow) => {
  const parser = new SaxesParser({ xmlns: false });
  /** @type {string[]} */
  const stack = [];
  /** @type {SourceItem | null} */
  let row = null;
  let text = "";

  parser.on("opentag", (node) => {
    stack.push(node.name);
    text = "";
    if (node.name === rowName) {
      row = {};
    }
  });

  parser.on("text", (value) => {
    text += value;
  });

  parser.on("cdata", (value) => {
    text += value;
  });

  parser.on("closetag", (node) => {
    const { name } = node;
    if (row !== null && name !== rowName) {
      const path = stack.join("/");
      onRow.field(row, path, text.trim());
    }
    if (row !== null && name === rowName) {
      onRow.complete(row);
      row = null;
    }
    stack.pop();
    text = "";
  });

  parser.write(xml).close();
};

/**
 * @param {string} categoryXml XML source value.
 */
const parseCategories = (categoryXml) => {
  const categories = [];
  const categoryRowPattern = /<table name="category">(?<body>[\s\S]*?)<\/table>/gu;
  for (const match of categoryXml.matchAll(categoryRowPattern)) {
    /** @type {Map<string, string>} */
    const columns = new Map();
    for (const column of (match.groups?.body ?? "").matchAll(
      /<column name="(?<name>[^"]+)">(?<value>[\s\S]*?)<\/column>/gu,
    )) {
      if (column.groups === undefined) {
        continue;
      }
      columns.set(
        column.groups.name,
        column.groups.value
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&quot;", '"')
          .replaceAll("&#039;", "'")
          .replaceAll("&amp;", "&"),
      );
    }
    if (columns.get("visible") !== "1") {
      continue;
    }
    categories.push({
      description: cleanText(columns.get("description")),
      hasChildren: false,
      heading: cleanText(nonEmpty(columns.get("h1_title")) ?? columns.get("title")),
      id: columns.get("id"),
      imageAlt: cleanText(nonEmpty(columns.get("title")) ?? columns.get("h1_title")),
      imageSrc: absoluteAssetUrl(columns.get("icon")),
      longDescription: cleanText(columns.get("long_description")),
      name:
        nonEmpty(cleanText(nonEmpty(columns.get("title")) ?? columns.get("h1_title"))) ??
        `Kategorie ${String(columns.get("id"))}`,
      parentId: nonEmpty(columns.get("id_parent")) ?? null,
      position: toInteger(columns.get("position")),
      slug: nonEmpty(columns.get("url")) ?? `category-${String(columns.get("id"))}`,
    });
  }

  const categoryIds = new Set(categories.map((category) => category.id));
  for (const category of categories) {
    if (category.parentId === null || !categoryIds.has(category.parentId)) {
      category.parentId = null;
    }
  }
  const categoryIdsWithChildren = new Set(
    categories.flatMap(({ parentId }) =>
      parentId === null || parentId === undefined || parentId === "" ? [] : [parentId],
    ),
  );
  for (const category of categories) {
    category.hasChildren = category.id !== undefined && categoryIdsWithChildren.has(category.id);
  }

  return categories;
};

/**
 * @param {Uint8Array} productZip XML source value.
 */
const parseItems = (productZip) => {
  const archive = unzipSync(productZip, {
    filter: (entry) => entry.name === "product.xml",
  });
  const productXmlBytes = archive["product.xml"];
  if (productXmlBytes === undefined) {
    return null;
  }

  /** @type {SourceItem[]} */
  const sourceItems = [];
  /** @type {SourcePrice | null} */
  let currentPrice = null;
  /** @type {SourceParameter | null} */
  let currentParameter = null;
  /** @type {Map<string, DirectItemField>} */
  const directItemFields = new Map([
    ["shop/item/id", "id"],
    ["shop/item/base_product", "baseProduct"],
    ["shop/item/id_product_group", "groupId"],
    ["shop/item/id_main_category", "categoryId"],
    ["shop/item/codes/user_code", "sku"],
    ["shop/item/domain", "domain"],
    ["shop/item/url", "slug"],
    ["shop/item/quantity", "stockCount"],
    ["shop/item/minimum_quantity", "minimumQuantity"],
    ["shop/item/unit_volume", "packageQuantity"],
    ["shop/item/net_weight", "netWeight"],
    ["shop/item/content/variant_name", "variantName"],
    ["shop/item/content/title", "title"],
    ["shop/item/content/productname", "productName"],
    ["shop/item/content/description", "description"],
    ["shop/item/content/short_description", "shortDescription"],
    ["shop/item/measure_unit", "unit"],
    ["shop/item/preferences/action", "isAction"],
    ["shop/item/preferences/recommend", "isRecommended"],
    ["shop/item/preferences/sale", "isSale"],
    ["shop/item/preferences/news", "isNew"],
  ]);
  /** @type {[string, keyof SourcePrice][]} */
  const priceFields = [
    ["/price/exclude", "exclude"],
    ["/price/value", "value"],
    ["/price/valid_from_quantity", "validFromQuantity"],
    ["/price/type", "type"],
  ];
  /** @type {[string, "title" | "unit"][]} */
  const parameterFields = [
    ["/parameter/title", "title"],
    ["/parameter/unit", "unit"],
  ];
  parseXmlRows(new TextDecoder().decode(productXmlBytes), "item", {
    complete(row) {
      sourceItems.push(row);
      currentPrice = null;
      currentParameter = null;
    },
    field(row, path, value) {
      const priceField = priceFields.find(([suffix]) => path.endsWith(suffix))?.[1];
      const parameterField = parameterFields.find(([suffix]) => path.endsWith(suffix))?.[1];
      if (priceField !== undefined) {
        currentPrice ??= {};
        currentPrice[priceField] = value;
      } else if (path.endsWith("/prices/price")) {
        row.prices ??= [];
        row.prices.push(currentPrice ?? {});
        currentPrice = null;
      } else if (parameterField !== undefined) {
        currentParameter ??= {};
        currentParameter[parameterField] = value;
      } else if (path.endsWith("/parameter/values/value")) {
        currentParameter ??= {};
        currentParameter.values ??= [];
        currentParameter.values.push(value);
      } else if (path.endsWith("/parameters/parameter")) {
        row.parameters ??= [];
        row.parameters.push(currentParameter ?? {});
        currentParameter = null;
      } else if (path.endsWith("/images/image")) {
        row.images ??= [];
        row.images.push(value);
      } else {
        const field = directItemFields.get(path);
        if (field !== undefined) {
          row[field] = value;
        }
      }
    },
  });

  return sourceItems;
};

/**
 * @param {SourceItem} item XML source value.
 */
const priceTiersFor = (item) =>
  (item.prices ?? [])
    .flatMap((price) =>
      price.value !== undefined &&
      price.value !== "" &&
      (price.type === "default" || price.type === undefined || price.type === "")
        ? [
            {
              minimumQuantity: toPositiveNumber(price.validFromQuantity, 1),
              priceExcludingVatMinor: toMinorUnits(price.exclude),
              priceMinor: toMinorUnits(price.value),
            },
          ]
        : [],
    )
    .toSorted((left, right) => left.minimumQuantity - right.minimumQuantity);

/**
 * @param {SourceItem} item XML source value.
 */
const parametersFor = (item) =>
  (item.parameters ?? []).flatMap((parameter) => {
    const label = cleanText(parameter.title);
    const value = (parameter.values ?? [])
      .flatMap((text) => {
        const cleaned = cleanText(text);
        return cleaned === "" ? [] : [cleaned];
      })
      .join(", ");
    return label === "" || value === "" ? [] : [{ label, unit: cleanText(parameter.unit), value }];
  });

/**
 * @param {SourceItem} item XML source value.
 */
const itemPrice = (item) => priceTiersFor(item)[0]?.priceMinor ?? 0;
/**
 * @param {SourceItem} item XML source value.
 */
const itemImage = (item) => absoluteAssetUrl(item.images?.[0]);
/**
 * @param {SourceItem} item XML source value.
 */
const itemName = (item) =>
  nonEmpty(cleanText(nonEmpty(item.productName) ?? item.title)) ?? `Produkt ${String(item.id)}`;

/**
 * @param {SourceItem[]} sourceItems XML source value.
 * @param {ReturnType<typeof parseCategories>} categories XML source value.
 */
const buildCatalog = (sourceItems, categories) => {
  const categoryIds = new Set(categories.map((category) => category.id));
  /** @type {Map<string | undefined, SourceItem[]>} */
  const groups = new Map();
  for (const item of sourceItems) {
    const groupId = nonEmpty(item.groupId) ?? item.id;
    const group = groups.get(groupId) ?? [];
    group.push(item);
    groups.set(groupId, group);
  }

  /** @type {Set<string>} */
  const usedSlugs = new Set();
  /**
   * @param {string | undefined} candidate XML source value.
   * @param {string | undefined} groupId XML source value.
   */
  const uniqueSlug = (candidate, groupId) => {
    const base = nonEmpty(candidate) ?? `produkt-${String(groupId)}`;
    if (!usedSlugs.has(base)) {
      usedSlugs.add(base);
      return base;
    }
    const unique = `${base}-${String(groupId)}`;
    usedSlugs.add(unique);
    return unique;
  };

  /**
   * @param {string | undefined} groupId XML source value.
   * @param {SourceItem[]} items XML source value.
   * @returns {CatalogProduct} Product ready for catalog serialization.
   */
  const productFor = (groupId, items) => {
    const base = items.find((item) => item.baseProduct === "1") ?? items[0];
    let variantItems = items;
    if (items.length === 1) {
      variantItems = [];
    } else if (base.baseProduct === "1") {
      variantItems = items.filter((item) => item !== base);
    }
    const purchasableItems = variantItems.length > 0 ? variantItems : [base];
    const lowestPrice = Math.min(
      ...purchasableItems.flatMap((purchasable) => {
        const price = itemPrice(purchasable);
        return price > 0 ? [price] : [];
      }),
    );
    const imageSrc = items.map(itemImage).find(Boolean) ?? unavailableProductImage;
    const description = cleanText(nonEmpty(base.shortDescription) ?? base.description);
    const categoryId = categoryIds.has(base.categoryId) ? base.categoryId : categories[0]?.id;

    return {
      categoryId,
      currency: "CZK",
      description,
      detail: {
        descriptionParagraphs: description === "" ? [] : [description],
        parameters: parametersFor(base),
        priceTiers: priceTiersFor(base),
        variants: variantItems.map((item) => ({
          description: nonEmpty(cleanText(nonEmpty(item.shortDescription) ?? item.description)),
          id: `item-${String(item.id)}`,
          imageSrc: itemImage(item),
          isAction: Number(item.isAction) > 0,
          isNew: Number(item.isNew) > 0,
          isRecommended: Number(item.isRecommended) > 0,
          isSale: Number(item.isSale) > 0,
          label:
            nonEmpty(
              cleanText(nonEmpty(item.variantName) ?? nonEmpty(item.title) ?? item.productName),
            ) ?? itemName(item),
          minimumQuantity: toPositiveNumber(item.minimumQuantity, 1),
          packageQuantity: toOptionalPositiveNumber(item.packageQuantity),
          parameters: parametersFor(item),
          priceMinor: itemPrice(item),
          priceTiers: priceTiersFor(item),
          sku: cleanText(item.sku),
          sourceId: item.id,
          sourceNetWeight: toOptionalPositiveNumber(item.netWeight),
          stockCount: Math.max(0, toNumber(item.stockCount)),
          unit: nonEmpty(cleanText(item.unit)) ?? nonEmpty(cleanText(base.unit)) ?? "ks",
        })),
      },
      featuredPosition: null,
      id: `product-${String(groupId)}`,
      imageAlt: itemName(base),
      imageSrc,
      isAction: items.some((item) => Number(item.isAction) > 0),
      isNew: items.some((item) => Number(item.isNew) > 0),
      isRecommended: items.some((item) => Number(item.isRecommended) > 0),
      isSale: items.some((item) => Number(item.isSale) > 0),
      minimumQuantity: toPositiveNumber(base.minimumQuantity, 1),
      name: itemName(base),
      netWeight: toOptionalPositiveNumber(base.netWeight),
      packageQuantity: toOptionalPositiveNumber(base.packageQuantity),
      priceMinor: Number.isFinite(lowestPrice) ? lowestPrice : itemPrice(base),
      secondaryImageSrc: items.map((item) => absoluteAssetUrl(item.images?.[1])).find(Boolean),
      sku: cleanText(base.sku),
      slug: uniqueSlug(base.slug, groupId),
      sourceBaseProduct: base.baseProduct === "1",
      sourceGroupId: groupId,
      stockCount: purchasableItems.reduce(
        (total, item) => total + Math.max(0, toNumber(item.stockCount)),
        0,
      ),
      unit: nonEmpty(cleanText(base.unit)) ?? "ks",
    };
  };

  const products = [...groups]
    .map(([groupId, items]) => productFor(groupId, items))
    .toSorted((left, right) => left.name.localeCompare(right.name, "cs"));

  const preferredFeaturedSlugs = [
    "vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2",
    "retezy-nerezove-kratky-clanek-din-766-a4",
    "tyce-kruhove-valcovane-za-tepla-mat-1-4301",
    "podlozky-ploche-din-125a-a2",
  ];
  // The first product of a slug, as a scan of the sorted list finds it.
  const productsBySlug = new Map(products.toReversed().map((product) => [product.slug, product]));
  const homepageFeaturedProducts = preferredFeaturedSlugs.flatMap((slug) => {
    const product = productsBySlug.get(slug);
    return product === undefined ? [] : [product];
  });
  if (homepageFeaturedProducts.length < 4) {
    const featured = new Set(homepageFeaturedProducts);
    for (const product of products) {
      if (!featured.has(product) && product.priceMinor > 0) {
        homepageFeaturedProducts.push(product);
      }
      if (homepageFeaturedProducts.length === 4) {
        break;
      }
    }
  }
  for (const [position, product] of homepageFeaturedProducts.entries()) {
    product.featuredPosition = position + 1;
  }

  if (!products.some((product) => product.isNew)) {
    const fallbackNewProducts = [...homepageFeaturedProducts, ...products]
      .filter(
        (product, index, candidates) =>
          candidates.findIndex((candidate) => candidate.id === product.id) === index &&
          product.name.trim().toLocaleUpperCase("cs-CZ") !== "AKCE" &&
          product.priceMinor > 0 &&
          product.imageSrc !== unavailableProductImage,
      )
      .slice(0, 30);

    for (const product of fallbackNewProducts) {
      product.isNew = true;
    }
  }

  return {
    homepageFeaturedProductIds: homepageFeaturedProducts.map((product) => product.id),
    products,
  };
};

const main = Effect.gen(function* generateAkrosCatalog() {
  const fs = yield* FileSystem.FileSystem;
  const categorySource = yield* Config.String("AKROS_CATEGORY_XML").pipe(
    Config.withDefault(nodePath.resolve(sourceRoot, "category.xml")),
  );
  const productSource = yield* Config.String("AKROS_PRODUCT_ZIP").pipe(
    Config.withDefault(nodePath.resolve(sourceRoot, "product.xml.zip")),
  );
  const categoryXml = yield* fs.readFileString(categorySource);
  const productZip = yield* fs.readFile(productSource);
  const { categories, sourceItems } = yield* Effect.try({
    catch: (cause) =>
      new AkrosCatalogError({ cause, message: "Could not parse the Akros catalog source" }),
    try: () => ({ categories: parseCategories(categoryXml), sourceItems: parseItems(productZip) }),
  });
  if (sourceItems === null) {
    return yield* new AkrosCatalogError({
      message: "product.xml is missing from the Akros archive",
    });
  }
  const { homepageFeaturedProductIds, products } = buildCatalog(sourceItems, categories);
  const metadata = {
    productGroupCount: products.length,
    sourceCategoryCount: categories.length,
    sourceItemCount: sourceItems.length,
  };

  yield* fs.makeDirectory(outputRoot, { recursive: true });
  yield* fs.writeFileString(
    nodePath.resolve(outputRoot, "categories.generated.json"),
    `${yield* Schema.encodeEffect(CategoryDocumentJson)(yield* Schema.decodeUnknownEffect(CategoryDocumentSchema)({ categories, metadata }))}\n`,
  );
  yield* fs.writeFileString(
    nodePath.resolve(outputRoot, "catalog.generated.json"),
    `${yield* Schema.encodeEffect(CatalogDocumentJson)(yield* Schema.decodeUnknownEffect(CatalogDocumentSchema)({ homepageFeaturedProductIds, metadata, products }))}\n`,
  );

  yield* fs.writeFileString(
    nodePath.resolve(outputRoot, "variant-weights.generated.json"),
    `${yield* Schema.encodeEffect(VariantWeightsJson)(yield* Schema.decodeUnknownEffect(VariantWeightsSchema)(buildVariantWeights(products)))}\n`,
  );

  return yield* Console.log(
    `Generated ${String(metadata.productGroupCount)} product groups from ${String(metadata.sourceItemCount)} items and ${String(metadata.sourceCategoryCount)} categories.`,
  );
});

NodeRuntime.runMain(
  main.pipe(
    Effect.tapCause((cause) => Console.error(Cause.pretty(cause))),
    Layer.effectDiscard,
    Layer.provide(NodeServices.layer),
    Layer.build,
    Effect.scoped,
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
    ),
  ),
  { disableErrorReporting: true },
);
