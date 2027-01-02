import "server-only";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Schema, Struct } from "effect";
import { constVoid } from "effect/Function";
import { setTimeout as delay } from "node:timers/promises";
import { getActiveMarketEntry, marketReadsFor } from "./active-market";
import { projectProducts } from "./catalog-projection";
import type { ProductPage } from "./catalog-projection";
import { readCatalog } from "./catalog-server";
import type { CatalogProduct } from "./catalog-types";
import { inChannel, requestChannel } from "./channel";
import { withSearchHitPrices } from "./customer-prices";
import { storefrontRuntime } from "./runtime";
import { MAX_STALE_MS } from "./shared-read";
import { searchSuggestions } from "./suggestion-index";
import type { SuggestionScope } from "./suggestion-index";

// The results page shows what the header's index holds: the same hits, order, total, stock and public prices, with no
// owner read for a word. The index carries no card texts (short description, image text, labels) and no variant's
// original price: those are read for the shown products only, once per product, and shared by every search.

export const SEARCH_PAGE_SIZE = 24;

const CARD_TEXTS = [
  "description",
  "imageAlt",
  "isAction",
  "isNew",
  "isRecommended",
  "isSale",
] as const;
/** What a card shows beside the index. */
interface CardFacts extends Pick<CatalogProduct, (typeof CARD_TEXTS)[number]> {
  /** Of the one variant the card stands for. */
  readonly originalPriceMinor?: number;
}
interface Held {
  readonly at: number;
  /** Absent when the owner no longer sells the product. */
  readonly facts?: CardFacts;
}
interface CardStore {
  readonly held: Map<string, Held>;
  readonly pending: Map<string, Promise<void>>;
}
interface Card {
  readonly key: string;
  readonly productId: string;
  readonly variantId?: string;
}

/** As long as the public catalogue answers are fresh (catalog-server.ts). */
const FRESH_MS = 4 * 60_000;
/** A page waits this briefly for card texts nobody has read yet; a slow owner's answer serves the next visit. */
const WAIT_MS = 200;
const MAX_CARDS = 4000;

const CARDS = Symbol.for("ontos.akros-storefront.search-cards");
// SAFETY: this module alone initializes the process-wide CARDS symbol with the declared type.
const store = globalThis as typeof globalThis & { [CARDS]?: CardStore };
store[CARDS] ??= { held: new Map(), pending: new Map() };
const { held, pending } = store[CARDS];

/** Tests: forget every card. */
export const clearSearchCards = () => {
  held.clear();
  pending.clear();
};

const cardOf = (scope: SuggestionScope, product: CatalogProduct): Card => {
  const { searchMatch } = product;
  const variantId = searchMatch?.kind === "single" ? searchMatch.variant.id : undefined;
  return {
    key: JSON.stringify([scope.channel, scope.marketId, scope.locale, product.id, variantId]),
    productId: product.id,
    ...(variantId !== undefined && { variantId }),
  };
};

const usable = (key: string) => {
  const found = held.get(key);
  return found !== undefined && Date.now() - found.at < MAX_STALE_MS ? found : undefined;
};

const decodeRows = Schema.decodeUnknownPromise(Schema.Array(Schema.JsonObject));
const readCards = async (scope: SuggestionScope, cards: readonly Card[], operation: Operation) => {
  const at = Date.now();
  const variantIds = cards.flatMap(({ variantId }) => variantId ?? []);
  const body = await readCatalog(
    scope.marketId,
    {
      includeCategories: false,
      pageSize: cards.length,
      productIds: cards.map(({ productId }) => productId),
      ...(variantIds.length > 0 ? { fields: "full", variantIds } : { fields: "card" }),
    },
    operation,
  );
  const rows = await decodeRows(body.products);
  const { products } = projectProducts(
    {
      ...body,
      // A card's text is the short description, also when the read also carries the long one.
      products: rows.map((row) => Struct.omit(row, ["description", "descriptionParagraphs"])),
    },
    scope.locale,
  );
  const byId = new Map(products.map((product) => [product.id, product]));
  for (const { key, productId, variantId } of cards) {
    const product = byId.get(productId);
    const original = product?.detail.variants.find(
      ({ id }) => id === variantId,
    )?.originalPriceMinor;
    held.delete(key);
    held.set(key, {
      at,
      ...(product !== undefined && {
        facts: {
          ...Struct.pick(product, CARD_TEXTS),
          ...(original !== undefined && { originalPriceMinor: original }),
        },
      }),
    });
  }
  for (const key of held.keys()) {
    if (held.size <= MAX_CARDS) {
      break;
    }
    held.delete(key);
  }
};

/** One read for all of `cards` on a lifetime of its own: it serves later visits also when this one is gone. */
const refresh = async (scope: SuggestionScope, cards: readonly Card[]): Promise<void> => {
  const operation = storefrontRuntime.runSync(createOperation());
  try {
    await inChannel(scope.channel, async () => await readCards(scope, cards, operation));
  } catch {
    // The hits stand without these texts; the next visit asks again.
  } finally {
    operation.dispose();
    for (const { key } of cards) {
      pending.delete(key);
    }
  }
};

const withFacts = (product: CatalogProduct, facts: CardFacts | undefined): CatalogProduct => {
  if (facts === undefined) {
    return product;
  }
  const { originalPriceMinor, ...texts } = facts;
  const { searchMatch } = product;
  if (
    searchMatch?.kind !== "single" ||
    originalPriceMinor === undefined ||
    searchMatch.variant.priceUnavailableReason !== undefined ||
    originalPriceMinor <= searchMatch.variant.priceMinor
  ) {
    return { ...product, ...texts };
  }
  return {
    ...product,
    ...texts,
    searchMatch: { ...searchMatch, variant: { ...searchMatch.variant, originalPriceMinor } },
  };
};

const withCardTexts = async (scope: SuggestionScope, page: ProductPage): Promise<ProductPage> => {
  const cards = page.products.map((product) => cardOf(scope, product));
  const due = cards.filter(({ key }) => {
    const found = held.get(key);
    return !pending.has(key) && (found === undefined || Date.now() - found.at >= FRESH_MS);
  });
  if (due.length > 0) {
    const reading = refresh(scope, due);
    for (const { key } of due) {
      pending.set(key, reading);
    }
  }
  const missing = new Set<Promise<void>>();
  for (const { key } of cards) {
    const reading = pending.get(key);
    if (reading !== undefined && usable(key) === undefined) {
      missing.add(reading);
    }
  }
  if (missing.size > 0) {
    const timer = new AbortController();
    // Racing does not cancel the read; its cards serve the next visit.
    await Promise.race([
      Promise.all(missing),
      delay(WAIT_MS, undefined, { signal: timer.signal }).catch(constVoid),
    ]);
    timer.abort();
  }
  return {
    ...page,
    products: page.products.map((product, index) =>
      withFacts(product, usable(cards[index].key)?.facts),
    ),
  };
};

/** One page of hits for a word, as the header's index finds, orders and counts them. A page past the end is the last. */
export const readSearchPage = async (query: string, requested: number, operation: Operation) => {
  const [channel, { locale, marketId }] = await Promise.all([
    requestChannel(),
    getActiveMarketEntry(marketReadsFor(operation)),
  ]);
  const scope = { channel, locale, marketId };
  const {
    corrected,
    page: hits,
    readAs,
  } = await searchSuggestions(scope, query, SEARCH_PAGE_SIZE, operation, requested);
  return {
    /** The corrected query for the visitor to read; none when the search took the query as typed. */
    corrected,
    hits,
    /** What the hits hold: the query, or its correction when a word was misspelled. */
    readAs,
    /** The hits as cards, at the visitor's own prices. */
    readCards: async (): Promise<ProductPage> => {
      const [texts, priced] = await Promise.all([
        withCardTexts(scope, hits),
        withSearchHitPrices(hits, operation),
      ]);
      const products = priced.products.map((own, index) => {
        const product = texts.products[index];
        // An unchanged offer is the hit itself: it keeps the original price read beside it.
        return own === hits.products[index]
          ? product
          : { ...own, ...Struct.pick(product, CARD_TEXTS) };
      });
      return { ...priced, products };
    },
  };
};
