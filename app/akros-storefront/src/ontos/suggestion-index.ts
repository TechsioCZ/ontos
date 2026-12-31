import "server-only";
import { StorefrontSuggestionSchema } from "@app/merchandise-storefront-contracts/storefront-records";
import type { StorefrontSuggestionVariant } from "@app/merchandise-storefront-contracts/storefront-records";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Schema } from "effect";
import { constVoid } from "effect/Function";
import { getBrandId } from "@/brand/market-policy";
import {
  catalogSearchWords,
  foldStandards,
  normalizeCatalogSearchTerm,
  technicalText,
} from "@/lib/product-variant-search";
import { publishedTitles } from "./articles";
import type { PublishedTitle } from "./articles";
import { createCatalog } from "./catalog-model";
import { projectCategories, projectProducts } from "./catalog-projection";
import type { ProductPage } from "./catalog-projection";
import { inChannel } from "./channel";
import type { Channel } from "./channel";
import { getConfig } from "./config";
import { storefrontRead } from "./gateway";
import {
  isCurrent,
  liveConnected,
  MERCHANDISE_OWNERS,
  namedChangeAt,
  onLiveChange,
  startLiveChanges,
} from "./live-changes";
import { createMarketReadOperation, selectMarketEntry } from "./market";
import { storefrontRuntime } from "./runtime";
import { joined, MAX_STALE_MS } from "./shared-read";

// The header's suggestions are answered from memory: the whole published catalogue of a channel, its category tree and
// the titles of its published texts. A typed word asks no owner. The index is read again in the background when the
// owner announces a change, and checked every minute besides; the last one keeps answering meanwhile.

const recordSchema = Schema.Record(Schema.String, Schema.Unknown);
const suggestionSchema = Schema.Struct({
  ...StorefrontSuggestionSchema.fields,
  /** The card as it travels: `projectProducts` reads the wire form, like every other catalogue answer. */
  product: Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [recordSchema]),
});
type IndexedProduct = typeof suggestionSchema.Type;
const pageSchema = Schema.Struct({
  market: Schema.Struct({
    configured: Schema.optionalKey(Schema.Boolean),
    currency: Schema.String,
    marketCode: Schema.optionalKey(Schema.String),
    marketId: Schema.String,
  }),
  productsNextOffset: Schema.optionalKey(Schema.Int),
  revision: Schema.Finite,
  suggestions: Schema.Array(suggestionSchema),
  total: Schema.Int,
});
const decodePage = Schema.decodeUnknownPromise(pageSchema);
const decodeRecord = Schema.decodeUnknownPromise(recordSchema);
const decodeHead = Schema.decodeUnknownPromise(Schema.Struct({ revision: Schema.Finite }));

interface Catalogue {
  readonly categories: ReturnType<typeof createCatalog>;
  readonly market: (typeof pageSchema.Type)["market"];
  /** In the owner's name order, the last tie-break of its search. */
  readonly products: readonly IndexedProduct[];
  /** When its read started: an unchanged revision does not make a price or VAT rate younger. */
  readonly readAt: number;
  readonly revision: number;
}

/** The market whose offer an index holds. */
export interface SuggestionScope {
  readonly channel: Channel;
  readonly locale: string;
  readonly marketId: string;
}

// ------------------------------------------------------------------------------------------------ owner reads

const readRecords = async (
  { channel, marketId }: SuggestionScope,
  query: Readonly<Record<string, boolean | number | string>>,
  operation: Operation,
) =>
  await storefrontRead(
    "/currency-aware/merchandise/records",
    {
      view: {
        storefront: true,
        storefrontCatalog: { ...query, marketId, storefrontAppId: getConfig(channel).appId },
      },
    },
    { operation },
  );

/** The owner folds „din 933“ in its stored texts, but no hyphen, no EN and nothing in the keys that rank the hits. */
const withFoldedTexts = (entry: IndexedProduct): IndexedProduct => ({
  ...entry,
  nameKey: technicalText(entry.nameKey),
  skuKey: technicalText(entry.skuKey),
  text: foldStandards(entry.text),
  variants: entry.variants.map(([id, name, sku, text, ...offer]) => [
    id,
    name,
    sku,
    foldStandards(text),
    ...offer,
  ]),
});

type Products = Pick<Catalogue, "market" | "products" | "revision">;
const WALKS = 3;
/**
 * One walk over every page. `whole`: all pages carry one revision and hold as many products as the owner counts.
 * Merchandise advances the revision with product writes, imports, settings and VAT syncs, and reads it in the page's own
 * statement. Market offers and a VAT period that starts by time do not advance it: those show only as a changed `total`.
 */
const walkProducts = async (scope: SuggestionScope, operation: Operation) => {
  const held = new Map<string, IndexedProduct>();
  const readFrom = async (offset?: number): Promise<(typeof pageSchema.Type)[]> => {
    const page = await decodePage(
      await readRecords(
        scope,
        {
          includeCategories: false,
          mode: "suggestions",
          ...(offset !== undefined && { offset }),
        },
        operation,
      ),
    );
    for (const entry of page.suggestions) {
      held.set(entry.product.id, withFoldedTexts(entry));
    }
    const next = page.productsNextOffset;
    if (next === undefined) {
      return [page];
    }
    if (next <= (offset ?? 0)) {
      throw new Error("OntOS suggestions do not advance");
    }
    return [page, ...(await readFrom(next))];
  };
  const pages = await readFrom();
  const [{ market, revision, total }] = pages;
  const counted = held.size === total && pages.every((page) => page.total === total);
  return {
    counted,
    // The oldest revision: anything written during the walk is read again a minute later.
    products: { market, products: [...held.values()], revision } satisfies Products,
    whole: counted && pages.every((page) => page.revision === revision),
  };
};

const sameProducts = (left: readonly IndexedProduct[], right: readonly IndexedProduct[]) =>
  left.length === right.length &&
  left.every(({ product }, index) => product.id === right[index].product.id);

/** `latest`, with the products only the walk before it met, each behind its neighbour there. */
const withSkipped = (earlier: readonly IndexedProduct[], latest: readonly IndexedProduct[]) => {
  const ids = latest.map(({ product }) => product.id);
  const products = [...latest];
  for (const [index, entry] of earlier.entries()) {
    if (!ids.includes(entry.product.id)) {
      const at = index === 0 ? 0 : ids.indexOf(earlier[index - 1].product.id) + 1;
      ids.splice(at, 0, entry.product.id);
      products.splice(at, 0, entry);
    }
  }
  return products;
};

/**
 * The whole catalogue, not a list that lost a product to a page that moved. An import moves the revision every second
 * and no walk is then `whole`; it is proven by meeting exactly the products, in the order, of the list before it: a
 * skipped product would differ. When products also come and go all the time, no list is proven: the last one
 * stays in service, and only without a usable one (`required`: after a start) do the last two walks answer together, since what
 * a moving page skips in one the other holds.
 */
const readProducts = async (
  scope: SuggestionScope,
  before: readonly IndexedProduct[] | undefined,
  required: boolean,
  operation: Operation,
  walk = 1,
): Promise<Products> => {
  const { counted, products: read, whole } = await walkProducts(scope, operation);
  if (whole || (counted && before !== undefined && sameProducts(before, read.products))) {
    return read;
  }
  if (walk < WALKS) {
    return await readProducts(scope, read.products, required, operation, walk + 1);
  }
  if (!required) {
    throw new Error("OntOS suggestions kept moving while they were read");
  }
  return { ...read, products: withSkipped(before ?? [], read.products) };
};

const REFRESH_MS = 60_000;
/** As long as the public catalogue answers are fresh (catalog-server.ts), also at an unchanged revision. */
const REREAD_MS = 4 * 60_000;

// Merchandise announces every write (live-changes.ts), so an edit is read at once instead of at the next minute. An
// import announces hundreds a minute, and one whole read is about 5 MB per channel: the announcements fold together.
/** Checks of the owner's revision, one row, start at least this far apart. */
const CHECK_GAP_MS = 2000;
/** Whole reads for a moved revision start at least this far apart; the first one after a quiet spell at once. */
const CHANGE_GAP_MS = 15_000;
/**
 * Market offers and VAT rates change what is sold without moving the revision, but so do saved carts, which change
 * nothing here. An announcement at an unmoved revision is therefore read too, only less often.
 */
const UNMOVED_GAP_MS = 60_000;
interface Pace {
  /** When the last answered check of the owner's revision, or the last catalogue read, started. */
  checkedAt: number;
  /** A change is known and not read yet: when it may be, or be tried again. */
  dueAt?: number;
  /** When the last whole read for a change started, also one that failed. */
  readForChangeAt: number;
}

/** Whether the list must be read again now; a change that has to wait is noted in `dueAt`. */
const mustRead = async (
  scope: SuggestionScope,
  held: Catalogue,
  pace: Pace,
  operation: Operation,
): Promise<boolean> => {
  const now = Date.now();
  if (now - held.readAt >= REREAD_MS) {
    return true;
  }
  const announced = namedChangeAt(MERCHANDISE_OWNERS) > held.readAt;
  if (!announced || now < pace.readForChangeAt + UNMOVED_GAP_MS) {
    const { revision } = await decodeHead(
      await readRecords(scope, { includeCategories: false, mode: "categories" }, operation),
    );
    // Only an answered check settles an announcement; after a failed one it is still owed.
    pace.checkedAt = now;
    const moved = revision !== held.revision;
    delete pace.dueAt;
    if (!moved && !announced) {
      return false;
    }
    const dueAt = pace.readForChangeAt + (moved ? CHANGE_GAP_MS : UNMOVED_GAP_MS);
    if (now < dueAt) {
      pace.dueAt = dueAt;
      return false;
    }
  }
  pace.readForChangeAt = now;
  // Until this read succeeds the change is still owed.
  pace.dueAt = now + CHANGE_GAP_MS;
  return true;
};

const readCatalogue = async (
  scope: SuggestionScope,
  held: Catalogue | undefined,
  pace: Pace,
  operation: Operation,
): Promise<Catalogue> => {
  if (held !== undefined && !(await mustRead(scope, held, pace, operation))) {
    return held;
  }
  const readAt = Date.now();
  pace.checkedAt = readAt;
  const [catalogue, tree] = await Promise.all([
    readProducts(
      scope,
      held?.products,
      // Early enough that a shopper never finds the last list expired.
      held === undefined || readAt - held.readAt >= MAX_STALE_MS - 3 * REFRESH_MS,
      operation,
    ),
    readRecords(scope, { includeCategories: true, mode: "categories" }, operation),
  ]);
  const categories = projectCategories(await decodeRecord(tree), scope.locale);
  delete pace.dueAt;
  return {
    ...catalogue,
    categories: createCatalog({ homepageFeaturedProductIds: [], products: [] }, { categories }),
    readAt,
  };
};

// ------------------------------------------------------------------------------------------------ kept answers

/** Without a usable answer the owner is asked again this soon, by the timer or by a shopper, never by every word. */
const RETRY_MS = 5000;
/** An index nobody asked for (a market that is gone) is dropped; the boot warm-up asks every four minutes. */
const UNUSED_MS = 15 * 60_000;

interface Kept<A> {
  failed?: { readonly at: number; readonly cause: unknown };
  held?: { readonly at: number; readonly value: A };
  /** `at`: when the owner was read for the value, which a mere check of its revision does not make younger. */
  readonly load: (held: A | undefined) => Promise<{ readonly at: number; readonly value: A }>;
  /** The next look at the owner a known change asks for; `Infinity` without one. */
  readonly nextAt?: () => number;
  pending?: Promise<A>;
  timer?: ReturnType<typeof setTimeout>;
}
interface Slot {
  askedAt: number;
  readonly catalogue: Kept<Catalogue>;
  readonly key: string;
  /** Stops listening to the owner's announcements. */
  stop: () => void;
  /** Only the AKROS retail shop publishes texts. */
  readonly titles?: Kept<readonly PublishedTitle[]>;
}

// Route handlers and the instrumentation hook are separate bundles of one process.
const INDEX = Symbol.for("ontos.akros-storefront.suggestion-index");
// SAFETY: this module alone initializes the process-wide INDEX symbol with the declared type.
const store = globalThis as typeof globalThis & { [INDEX]?: Map<string, Slot> };
store[INDEX] ??= new Map();
const slots = store[INDEX];

const drop = (slot: Slot) => {
  slot.stop();
  clearTimeout(slot.catalogue.timer);
  clearTimeout(slot.titles?.timer);
  slots.delete(slot.key);
};

const usable = <A>({ held }: Kept<A>) =>
  held !== undefined && Date.now() - held.at < MAX_STALE_MS ? held : undefined;

/** Looks at the owner again after the retry, at a known change or after the routine minute. */
const schedule = <A>(slot: Slot, kept: Kept<A>, look: () => Promise<void>) => {
  clearTimeout(kept.timer);
  if (slots.get(slot.key) !== slot) {
    return;
  }
  const now = Date.now();
  const routine = now + (usable(kept) === undefined ? RETRY_MS : REFRESH_MS);
  const earliest = kept.failed === undefined ? now : kept.failed.at + RETRY_MS;
  const at = Math.min(routine, Math.max(now, earliest, kept.nextAt?.() ?? Infinity));
  kept.timer = setTimeout(() => {
    if (Date.now() - slot.askedAt >= UNUSED_MS) {
      drop(slot);
      return;
    }
    void look();
  }, at - now);
  kept.timer.unref?.();
};

const renew = async <A>(slot: Slot, kept: Kept<A>): Promise<A> => {
  if (kept.pending !== undefined) {
    return await kept.pending;
  }
  clearTimeout(kept.timer);
  const again = async () => {
    // After a failure the last answer stays, and the next timer or shopper reads again.
    await Promise.allSettled([renew(slot, kept)]);
  };
  const load = async () => {
    try {
      kept.held = await kept.load(kept.held?.value);
      delete kept.failed;
      return kept.held.value;
    } catch (error) {
      kept.failed = { at: Date.now(), cause: error };
      throw error;
    } finally {
      delete kept.pending;
      schedule(slot, kept, again);
    }
  };
  kept.pending = load();
  return await kept.pending;
};

/** Tests: forget every index and stop its background reads. */
export const clearSuggestionIndexes = () => {
  for (const slot of slots.values()) {
    drop(slot);
  }
};

const slotOf = (scope: SuggestionScope): Slot => {
  const { channel, locale, marketId } = scope;
  const key = JSON.stringify([channel, marketId, locale]);
  const found = slots.get(key);
  if (found !== undefined) {
    found.askedAt = Date.now();
    return found;
  }
  const pace: Pace = { checkedAt: 0, readForChangeAt: 0 };
  const slot: Slot = {
    askedAt: Date.now(),
    catalogue: {
      load: async (held) => {
        const operation = storefrontRuntime.runSync(createOperation());
        try {
          const value = await inChannel(
            channel,
            async () => await readCatalogue(scope, held, pace, operation),
          );
          return { at: value.readAt, value };
        } finally {
          operation.dispose();
        }
      },
      nextAt: () =>
        Math.min(
          pace.dueAt ?? Infinity,
          liveConnected() && !isCurrent(pace.checkedAt, MERCHANDISE_OWNERS)
            ? pace.checkedAt + CHECK_GAP_MS
            : Infinity,
        ),
    },
    key,
    stop: constVoid,
    ...(getBrandId() === "akros" &&
      channel === "B2C" && {
        titles: {
          load: async () => {
            const at = Date.now();
            return {
              at,
              value: await inChannel(channel, async () => await publishedTitles(locale)),
            };
          },
        },
      }),
  };
  slots.set(key, slot);
  // A read that is running already looks again when it ends.
  slot.stop = onLiveChange(() => {
    if (slot.catalogue.pending === undefined && slot.catalogue.nextAt?.() !== Infinity) {
      schedule(slot, slot.catalogue, async () => {
        await Promise.allSettled([renew(slot, slot.catalogue)]);
      });
    }
  });
  startLiveChanges(channel);
  if (slot.titles !== undefined) {
    // Its own timer reads it again after a failure.
    void Promise.allSettled([renew(slot, slot.titles)]);
  }
  return slot;
};

/** The index of a market; only the first question after a start, or after a ten-minute outage, waits for the owner. */
const catalogueOf = async (slot: Slot): Promise<Catalogue> => {
  const { catalogue } = slot;
  const held = usable(catalogue);
  if (held !== undefined) {
    return held.value;
  }
  const { failed, pending } = catalogue;
  if (pending === undefined && failed !== undefined && Date.now() - failed.at < RETRY_MS) {
    throw failed.cause;
  }
  return await renew(slot, catalogue);
};

/**
 * Reads the Czech index of every configured channel, so the first shopper of a new container finds it filled. A channel
 * that cannot be read never holds back the other one: its own timer, the next warm-up or a shopper reads it again.
 */
export const fillSuggestionIndexes = async (): Promise<void> => {
  const channels: Channel[] =
    (process.env.AKROS_B2B_HOSTS?.trim() ?? "") === "" ? ["B2C"] : ["B2C", "B2B"];
  await Promise.all(
    channels.map(
      async (channel) =>
        await inChannel(channel, async () => {
          const reads = createMarketReadOperation();
          try {
            const selected = selectMarketEntry("cs", await reads.directory());
            if (selected.kind === "live") {
              const { locale, marketId } = selected.market;
              await catalogueOf(slotOf({ channel, locale, marketId }));
            }
          } catch {
            // Kept in `failed`; the retail shop's own search then refuses the readiness mark (instrumentation.ts).
          } finally {
            reads.dispose();
          }
        }),
    ),
  );
};

// ------------------------------------------------------------------------------------------------ the owner's search

const skuOf = (variant: StorefrontSuggestionVariant) => variant[2];
const textOf = (variant: StorefrontSuggestionVariant) => variant[3];
const holdsAll = (text: string, words: readonly string[]) =>
  words.every((word) => text.includes(word));

/** `searchVariantOffer` of merchandise, from the compact row. */
const offerOf = (variant: StorefrontSuggestionVariant, currency: string) => {
  const [
    id,
    name,
    sku,
    ,
    availability,
    stockOnHand,
    grossPriceMinor,
    priceMinor,
    displayPriceExcludingVatMinor,
    unit,
    minimumQuantity,
    packageQuantity,
    orderQuantityMode,
    imageSrc,
    localized,
  ] = variant;
  const optional = {
    displayPriceExcludingVatMinor,
    imageSrc,
    localized,
    minimumQuantity,
    orderQuantityMode,
    packageQuantity,
  };
  return {
    availability,
    currency,
    grossPriceMinor,
    id,
    name,
    priceMinor,
    sku,
    stockOnHand,
    unit,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== null)),
  };
};

/** `attributeStorefrontSearch` of merchandise: which variants of a hit the query names. */
const searchMatchOf = (
  { text, variants }: IndexedProduct,
  literal: string,
  words: readonly string[],
  currency: string,
) => {
  const remaining = words.filter((word) => !text.includes(word));
  const productMatches = remaining.length === 0;
  const exact = variants.filter(
    (variant) => normalizeCatalogSearchTerm(skuOf(variant)) === literal,
  );
  const partial = productMatches
    ? []
    : variants.filter((variant) => holdsAll(textOf(variant), remaining));
  const attributed = exact.length > 0 ? exact : partial;
  if (attributed.length > 1) {
    return { count: attributed.length, kind: "multiple" };
  }
  if (attributed.length === 1) {
    return { kind: "single", variant: offerOf(attributed[0], currency) };
  }
  return {
    kind: productMatches ? "product" : "unattributed",
    ...(variants.length === 1 && { onlyVariant: offerOf(variants[0], currency) }),
  };
};

/** The standards a query names, each matching only its whole number: `din933` is neither `din9331` nor `din933z1`. */
const standardsOf = (words: readonly string[]) =>
  words.flatMap((word) => {
    const [standard] = /^(?:din|iso|csn|en)\d[a-z0-9]*/u.exec(word) ?? [];
    return standard === undefined ? [] : [new RegExp(`(?<![a-z0-9])${standard}(?![a-z0-9])`, "u")];
  });

/**
 * The relevance of `storefrontProducts` in merchandise: the name or SKU itself, a part of it, its words, other text.
 * Products named after the very standards of the query go before all others but the name or SKU itself.
 */
const rankOf = (
  { nameKey, skuKey }: IndexedProduct,
  needle: string,
  words: readonly string[],
  standards: readonly RegExp[],
): number => {
  if (nameKey === needle || skuKey === needle) {
    return 0;
  }
  const keys = `${nameKey} ${skuKey}`;
  const base = standards.every((standard) => standard.test(keys)) ? 0 : 3;
  if (nameKey.includes(needle) || skuKey.includes(needle)) {
    return base + 1;
  }
  return base + (holdsAll(keys, words) ? 2 : 3);
};

const isHit = ({ text, variants }: IndexedProduct, words: readonly string[]) => {
  const remaining = words.filter((word) => !text.includes(word));
  return remaining.length === 0 || variants.some((variant) => holdsAll(textOf(variant), remaining));
};

const searchCatalogue = (
  { market, products, revision }: Catalogue,
  locale: string,
  query: string,
  pageSize: number,
  requested: number,
): ProductPage => {
  const literal = normalizeCatalogSearchTerm(query);
  const needle = technicalText(query);
  const words = catalogSearchWords(query);
  const standards = standardsOf(words);
  const hits = words.length === 0 ? [] : products.filter((product) => isHit(product, words));
  const page = Math.min(requested, Math.max(1, Math.ceil(hits.length / pageSize)));
  const shown = hits
    .map((product) => ({
      order: rankOf(product, needle, words, standards) * 2 + (product.hasPhoto ? 0 : 1),
      product,
    }))
    .toSorted((left, right) => left.order - right.order)
    .slice((page - 1) * pageSize, page * pageSize);
  return projectProducts(
    {
      market,
      page,
      pageSize,
      products: shown.map(({ product }) => ({
        ...product.product,
        currency: market.currency,
        searchMatch: searchMatchOf(product, literal, words, market.currency),
      })),
      revision,
      total: hits.length,
    },
    locale,
  );
};

/**
 * What the index answers for one query: a page of hits as the owner's search would give them (past the end the last
 * page), and all it can name.
 */
export const searchSuggestions = async (
  scope: SuggestionScope,
  query: string,
  pageSize: number,
  caller: Operation,
  requested = 1,
) => {
  const slot = slotOf(scope);
  const catalogue = await joined(catalogueOf(slot), caller);
  return {
    categories: catalogue.categories,
    page: searchCatalogue(catalogue, scope.locale, query, pageSize, requested),
    titles: (slot.titles && usable(slot.titles)?.value) ?? [],
  };
};
