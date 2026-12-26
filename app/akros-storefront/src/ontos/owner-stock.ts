import "server-only";
import {
  STOREFRONT_STOCK_MAXIMUM,
  StorefrontCatalogStockQuestionSchema,
  StorefrontCatalogStockSchema,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import type {
  StorefrontCatalogStock,
  StorefrontCatalogStockQuestion,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { isOperationError } from "@ontos/storefront-runtime";
import { Array as Arr, BigDecimal, Effect, Option, Schema } from "effect";
import type { CatalogProductVariant } from "./catalog-types";
import { requestChannel } from "./channel";
import { OntosError, storefrontRead } from "./gateway";
import type { OperationOptions } from "./gateway";

type Selection = StorefrontCatalogStockQuestion["items"][number];
export type OwnerStockVariant = Selection & {
  /** Catalog's minimum after applying the order multiple, in this exact Unit. */
  readonly firstOrderableQuantity: number;
};

/** No numeric sentinel for an unverified quantity, even when a caller forgets to inspect the flag. */
export type OwnerStock =
  | {
      readonly availabilityUnknown: true;
      readonly belowPackage?: never;
      readonly stockCount?: never;
    }
  | (Pick<CatalogProductVariant, "belowPackage" | "stockCount"> & {
      readonly availabilityUnknown: false;
    });

const unknown = { availabilityUnknown: true } as const;
const invalidAnswer = () => new OntosError("Invalid Catalog stock answer", 502, "invalid_stock");
const readFailure = (cause: unknown) =>
  isOperationError(cause) || OntosError.is(cause) ? cause : invalidAnswer();

/** Availability states reusable stock, not physical on-hand. Never round up to an orderable quantity. */
const stockOf = (
  item: StorefrontCatalogStock["items"][number],
  firstOrderableQuantity: number,
): OwnerStock => {
  if (
    item.state === "UNKNOWN" ||
    !Number.isFinite(firstOrderableQuantity) ||
    firstOrderableQuantity <= 0
  ) {
    return unknown;
  }
  const amount = Number(item.amount);
  const exact = BigDecimal.fromString(item.amount);
  if (
    !Number.isFinite(amount) ||
    amount > Number.MAX_SAFE_INTEGER ||
    Option.isNone(exact) ||
    !BigDecimal.equals(BigDecimal.fromNumberUnsafe(amount), exact.value) ||
    (item.state === "IN_STOCK" && amount === 0)
  ) {
    return unknown;
  }
  if (amount > 0 && amount < firstOrderableQuantity) {
    return {
      availabilityUnknown: false,
      belowPackage: { firstOrderableQuantity, stockOnHand: amount },
      stockCount: 0,
    };
  }
  return { availabilityUnknown: false, stockCount: item.state === "IN_STOCK" ? amount : 0 };
};

const readPage = Effect.fn("akros.readStockPage")(function* readPage(
  marketId: string,
  variants: readonly OwnerStockVariant[],
  options: OperationOptions,
) {
  const question = yield* Schema.decodeUnknownEffect(StorefrontCatalogStockQuestionSchema)({
    items: variants.map(({ productId, unitId, variantId }) => ({ productId, unitId, variantId })),
    marketId,
  });
  const body = yield* Effect.tryPromise({
    catch: readFailure,
    try: async (signal) =>
      await storefrontRead("/catalog-reads/stock", question, {
        operation: options.operation,
        signal: options.signal === undefined ? signal : AbortSignal.any([signal, options.signal]),
      }),
  });
  const answer = yield* Schema.decodeUnknownEffect(StorefrontCatalogStockSchema)(body, {
    onExcessProperty: "error",
  });
  if (answer.marketId !== marketId || answer.items.length !== variants.length) {
    return yield* Effect.fail(invalidAnswer());
  }
  const page = new Map<string, OwnerStock>();
  for (const [index, item] of answer.items.entries()) {
    const variant = variants[index];
    if (
      variant === undefined ||
      variant.productId !== item.productId ||
      variant.variantId !== item.variantId ||
      variant.unitId !== item.unitId
    ) {
      return yield* Effect.fail(invalidAnswer());
    }
    page.set(item.variantId, stockOf(item, variant.firstOrderableQuantity));
  }
  return page;
});

/** One call per bounded Availability set. A public B2B offer does not prove a reusable amount. */
export const readOwnerStock = Effect.fn("akros.readOwnerStock")(function* readOwnerStock(
  marketId: string,
  variants: readonly OwnerStockVariant[],
  options: OperationOptions = {},
) {
  const unique = new Map<string, OwnerStockVariant>();
  for (const variant of variants) {
    const prior = unique.get(variant.variantId);
    if (
      prior !== undefined &&
      (prior.productId !== variant.productId ||
        prior.unitId !== variant.unitId ||
        prior.firstOrderableQuantity !== variant.firstOrderableQuantity)
    ) {
      return yield* Effect.fail(
        new OntosError("Conflicting Catalog stock selections", 400, "invalid_stock_selection"),
      );
    }
    unique.set(variant.variantId, variant);
  }
  const stock = new Map<string, OwnerStock>();
  if (unique.size === 0) {
    return stock;
  }
  const channel = yield* Effect.tryPromise({ catch: readFailure, try: requestChannel });
  if (channel === "B2B") {
    for (const variantId of unique.keys()) {
      stock.set(variantId, unknown);
    }
    return stock;
  }
  for (const page of Arr.chunksOf([...unique.values()], STOREFRONT_STOCK_MAXIMUM)) {
    const rows = yield* readPage(marketId, page, options);
    for (const [variantId, row] of rows) {
      stock.set(variantId, row);
    }
  }
  return stock;
});
