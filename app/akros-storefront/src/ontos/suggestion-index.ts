import "server-only";
import { StorefrontSuggestionSchema } from "@app/merchandise-storefront-contracts/storefront-records";
import type { StorefrontSuggestionVariant } from "@app/merchandise-storefront-contracts/storefront-records";
import {
  foldSearchText,
  holdsWords,
  readSearchQuery,
  SEARCH_QUERY_MAX_LENGTH,
  searchRankOf,
  technicalSearchText,
} from "@app/merchandise-storefront-contracts/search-text";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Schema } from "effect";
import { constVoid } from "effect/Function";
import { getBrandId } from "@/brand/market-policy";
import { publishedTitles } from "./articles";
import type { PublishedTitle } from "./articles";
import { createCatalog } from "./catalog-model";
import { inCatalogTurn } from "./catalog-turn";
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
import { DEFAULT_MARKET_LOCALE } from "./market-locale";
import { storefrontRuntime } from "./runtime";
import { correctedWords, searchVocabularyOf, spelledAs } from "./search-typos";
import type { SearchVocabulary } from "./search-typos";
import { joined, MAX_STALE_MS } from "./shared-read";

// The header's suggestions are answered from memory: the whole published catalogue of a channel, its category tree and
// the titles of its published texts. A typed word asks no owner. The index is read again in the background when the
// owner announces a change, and checked every minute besides; the last one keeps answering meanwhile.

const recordSchema = Schema.Record(Schema.String, Schema.Unknown);
const suggestionSchema = Schema.Struct({
  ...StorefrontSuggestionSchema.fields,
  /** The card as it travels: `projectProducts` reads the wire form, like every other catalogue answer. */
  product: Schema.StructWithRest(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optionalKey(Schema.String),
      sku: Schema.optionalKey(Schema.String),
    }),
    [recordSchema],
  ),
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
/** What a listing of no particular product tells: how many products this shop lists, at which revision. */
const decodeCount = Schema.decodeUnknownPromise(
  Schema.Struct({
    market: Schema.Struct({ marketId: Schema.String }),
    revision: Schema.Finite,
    total: Schema.Int,
  }),
);
const decodeHead = Schema.decodeUnknownPromise(Schema.Struct({ revision: Schema.Finite }));

interface Catalogue {
  readonly categories: ReturnType<typeof createCatalog>;
  readonly market: (typeof pageSchema.Type)["market"];
  /** Its pages did not all describe one state of the owner: nothing sold is missing, but it is read once more. */
  readonly mixed: boolean;
  /** In the owner's name order, the last tie-break of its search. */
  readonly products: readonly IndexedProduct[];
  /** When its read started: an unchanged revision does not make a price or VAT rate younger. */
  readonly readAt: number;
  readonly revision: number;
  /** Its distinct words, read from the products by the first word that needs a correction. */
  vocabulary?: SearchVocabulary;
}

/** The market whose offer an index holds. */
export interface SuggestionScope {
  readonly channel: Channel;
  readonly locale: string;
  readonly marketId: string;
}

// ------------------------------------------------------------------------------------------------ owner reads

type OwnerQuery = Readonly<Record<string, boolean | number | string>>;
const readRecords = async (
  { channel, marketId }: SuggestionScope,
  query: OwnerQuery,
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
    { once: true, operation },
  );

/** The owner stores its search texts folded; the keys that rank and order its products keep their spelling. */
const withFoldedKeys = (entry: IndexedProduct): IndexedProduct => ({
  ...entry,
  nameKey: technicalSearchText(entry.nameKey),
  skuKey: technicalSearchText(entry.skuKey),
});

/** One owner read with a time limit of its own: a slow page does not use up the time of the next one. */
const read = async (scope: SuggestionScope, query: OwnerQuery) => {
  const operation = storefrontRuntime.runSync(createOperation());
  try {
    return await readRecords(scope, query, operation);
  } finally {
    operation.dispose();
  }
};

/** A read as heavy as a page of the catalogue waits for its turn; its time limit starts only then. */
const readInTurn = async (scope: SuggestionScope, query: OwnerQuery) =>
  await inCatalogTurn("search", async () => await read(scope, query));

/** A walk over the owner's pages. After a failed page it stays, and the next attempt goes on from there. */
interface Walk {
  /** Unset before the first page: its market, its revision (the oldest of the walk) and its count. */
  first?: Pick<typeof pageSchema.Type, "market" | "revision" | "total">;
  /** In the owner's name order. */
  readonly held: Map<string, IndexedProduct>;
  mixed: boolean;
  /** Where the next page starts, and how many products before it are read again. */
  next: number;
  overlap: number;
  readonly startedAt: number;
}
/**
 * A page starts this many products before the end of the last one. When it begins with a product already held, whatever
 * was hidden or added meanwhile moved the list by less than that, and nothing between the two pages is lost.
 */
const OVERLAP = 20;

/** Reads the pages `walk` still lacks, one after the other. */
const finishWalk = async (scope: SuggestionScope, walk: Walk): Promise<void> => {
  const { held, next, overlap } = walk;
  const offset = next - overlap;
  const page = await decodePage(
    await readInTurn(scope, {
      includeCategories: false,
      mode: "suggestions",
      ...(offset > 0 && { offset }),
    }),
  );
  if (overlap > 0 && !held.has(page.suggestions.at(0)?.product.id ?? "")) {
    // Too much moved at once to tell what lies between the pages.
    held.clear();
    Object.assign(walk, { mixed: true, next: 0, overlap: 0 });
    throw new Error("OntOS suggestions moved while they were read");
  }
  walk.first ??= page;
  walk.mixed ||= page.revision !== walk.first.revision || page.total !== walk.first.total;
  for (const entry of page.suggestions) {
    // Taken out first: a product read again stands where its newer page has it.
    held.delete(entry.product.id);
    held.set(entry.product.id, withFoldedKeys(entry));
  }
  const after = page.productsNextOffset;
  if (after === undefined) {
    walk.mixed ||= held.size !== page.total;
    return;
  }
  if (after <= next) {
    throw new Error("OntOS suggestions do not advance");
  }
  walk.next = after;
  walk.overlap = Math.min(OVERLAP, Math.floor(page.suggestions.length / 2));
  await finishWalk(scope, walk);
};

const REFRESH_MS = 60_000;
/** As long as the public catalogue answers are fresh (catalog-server.ts), also at an unchanged revision. */
const REREAD_MS = 4 * 60_000;

// Merchandise announces every write (live-changes.ts), so an edit is read at once instead of at the next minute. An
// import announces hundreds a minute, and one whole read is about 5 MB per channel: the announcements fold together.
/** Checks of the owner's revision, one row, start at least this far apart. */
const CHECK_GAP_MS = 2000;
/**
 * Whole reads for a moved revision: the first one after a quiet spell at once, the next one this long after it ended. While
 * changes go on (an import) every gap is twice the last one, up to the longest: about 30 reads an hour.
 */
const CHANGE_GAP_MS = 15_000;
const LONGEST_GAP_MS = 120_000;
/**
 * Market offers and VAT rates change what is sold without moving the revision. An announcement at an unmoved revision
 * is therefore read too, only less often: some name a write that changes nothing here.
 */
const UNMOVED_GAP_MS = LONGEST_GAP_MS;
interface Pace {
  /** When the last answered check of the owner's revision, or the last catalogue read, started. */
  checkedAt: number;
  /** A change is known and not read yet: when it may be, or be tried again. */
  dueAt?: number;
  /** The least time from the end of the last whole read for a change to the next one. */
  gap: number;
  /** The change in `dueAt` moved the revision: checking it again before then tells nothing new. */
  moved: boolean;
  /** When the last whole read for a change ended, or started if it has not ended or failed. */
  readForChangeAt: number;
}

/** Whether the list must be read again now; a change that has to wait is noted in `dueAt`. */
const mustRead = async (scope: SuggestionScope, held: Catalogue, pace: Pace): Promise<boolean> => {
  const now = Date.now();
  if (now - held.readAt >= REREAD_MS) {
    return true;
  }
  if (pace.dueAt !== undefined && pace.moved && now < pace.dueAt) {
    return false;
  }
  const announced = namedChangeAt(MERCHANDISE_OWNERS) > held.readAt;
  if (!announced || now < pace.readForChangeAt + UNMOVED_GAP_MS) {
    const { revision } = await decodeHead(
      await read(scope, { includeCategories: false, mode: "categories" }),
    );
    // Only an answered check settles an announcement; after a failed one it is still owed.
    pace.checkedAt = now;
    const moved = held.mixed || revision !== held.revision;
    delete pace.dueAt;
    if (!moved && !announced) {
      return false;
    }
    const dueAt = pace.readForChangeAt + (moved ? pace.gap : UNMOVED_GAP_MS);
    if (now < dueAt) {
      pace.dueAt = dueAt;
      pace.moved = moved;
      return false;
    }
  }
  pace.gap =
    now - pace.readForChangeAt < 2 * pace.gap
      ? Math.min(LONGEST_GAP_MS, 2 * pace.gap)
      : CHANGE_GAP_MS;
  pace.readForChangeAt = now;
  return true;
};

interface Turns {
  /** The newest list of a market and language, and the channel it was read for. */
  readonly latest: Map<string, { readonly catalogue: Catalogue; readonly channel: Channel }>;
  /** Ends with the last walk that asked for its turn. */
  tail: Promise<null>;
}
const TURNS = Symbol.for("ontos.akros-storefront.suggestion-turns");
// SAFETY: this module alone initializes the process-wide TURNS symbol with the declared type.
const turnStore = globalThis as typeof globalThis & { [TURNS]?: Turns };
turnStore[TURNS] ??= { latest: new Map(), tail: Promise.resolve(null) };
const turns = turnStore[TURNS];

/** One walk of the search at a time in this process, so the second channel can take the list of the first. */
const inTurn = async <A>(work: () => Promise<A>): Promise<A> => {
  const before = turns.tail;
  const turn = Promise.withResolvers<null>();
  turns.tail = turn.promise;
  await before;
  try {
    return await work();
  } finally {
    turn.resolve(null);
  }
};

/**
 * The list the other channel has just read, when this one sells exactly the same. In one market the two shops differ
 * only in whether orphan source variants are listed too (`mainSourceProductsOnly` of merchandise), so one list always
 * holds the other, and equal counts at one revision are equal lists. Prices are those of the market, not of a channel.
 */
const sameAsOther = async (
  scope: SuggestionScope,
  held: Catalogue | undefined,
): Promise<Catalogue | undefined> => {
  const other = turns.latest.get(JSON.stringify([scope.marketId, scope.locale]));
  if (
    other === undefined ||
    other.channel === scope.channel ||
    other.catalogue.mixed ||
    other.catalogue.readAt <= (held?.readAt ?? 0) ||
    other.catalogue.readAt < namedChangeAt(MERCHANDISE_OWNERS) ||
    Date.now() - other.catalogue.readAt >= REFRESH_MS
  ) {
    return undefined;
  }
  const { catalogue } = other;
  const { market, revision, total } = await decodeCount(
    await read(scope, { fields: "card", includeCategories: false, pageSize: 1 }),
  );
  return market.marketId === catalogue.market.marketId &&
    revision === catalogue.revision &&
    total === catalogue.products.length
    ? catalogue
    : undefined;
};

/** What a channel keeps between two looks at the owner. */
interface Reading {
  readonly pace: Pace;
  walk?: Walk;
}

const readWhole = async (
  scope: SuggestionScope,
  held: Catalogue | undefined,
  reading: Reading,
): Promise<Catalogue> => {
  const { pace } = reading;
  const shared = reading.walk === undefined ? await sameAsOther(scope, held) : undefined;
  if (shared !== undefined) {
    pace.checkedAt = shared.readAt;
    delete pace.dueAt;
    return shared;
  }
  // Pages read before a long outage would leave the finished list little time to serve.
  if (reading.walk === undefined || Date.now() - reading.walk.startedAt >= REREAD_MS) {
    const startedAt = Date.now();
    reading.walk = { held: new Map(), mixed: false, next: 0, overlap: 0, startedAt };
    pace.checkedAt = startedAt;
  }
  const { walk } = reading;
  await finishWalk(scope, walk);
  const { first, mixed, startedAt: readAt } = walk;
  if (first === undefined) {
    throw new Error("OntOS suggestions have no page");
  }
  const tree = await readInTurn(scope, { includeCategories: true, mode: "categories" });
  const categories = projectCategories(await decodeRecord(tree), scope.locale);
  delete reading.walk;
  delete pace.dueAt;
  if (
    mixed ||
    (held !== undefined && held.revision !== first.revision) ||
    namedChangeAt(MERCHANDISE_OWNERS) > (held?.readAt ?? readAt)
  ) {
    // The pause starts now: a slow walk is not followed at once by the next, whatever was announced during it.
    pace.readForChangeAt = Date.now();
  }
  if (mixed) {
    // Everything written during the walk is read by one more, not at once by several.
    pace.dueAt = pace.readForChangeAt + pace.gap;
    pace.moved = true;
  }
  const catalogue = {
    categories: createCatalog({ homepageFeaturedProductIds: [], products: [] }, { categories }),
    market: first.market,
    mixed,
    products: [...walk.held.values()],
    readAt,
    revision: first.revision,
  };
  turns.latest.set(JSON.stringify([scope.marketId, scope.locale]), {
    catalogue,
    channel: scope.channel,
  });
  return catalogue;
};

const readCatalogue = async (
  scope: SuggestionScope,
  held: Catalogue | undefined,
  reading: Reading,
): Promise<Catalogue> => {
  if (
    held !== undefined &&
    reading.walk === undefined &&
    !(await mustRead(scope, held, reading.pace))
  ) {
    return held;
  }
  return await inTurn(async () => await readWhole(scope, held, reading));
};

// ------------------------------------------------------------------------------------------------ kept answers

/**
 * After a failure the owner is asked again this soon, by the timer or by a shopper, never by every word; twice as long
 * after each further failure that brought nothing new.
 */
const RETRY_MS = 5000;
const LONGEST_RETRY_MS = 60_000;
/** A shopper waits this briefly for the very first list; afterwards the search says that it is not available yet. */
const FILL_WAIT_MS = 2000;
/** An index nobody asked for (a market that is gone) is dropped; the boot warm-up asks every four minutes. */
const UNUSED_MS = 15 * 60_000;

interface Failure {
  readonly at: number;
  readonly cause: unknown;
  /** How far the read had come. */
  readonly progress: number;
  readonly retryMs: number;
}
interface Kept<A> {
  failed?: Failure;
  held?: { readonly at: number; readonly value: A };
  /** `at`: when the owner was read for the value, which a mere check of its revision does not make younger. */
  readonly load: (held: A | undefined) => Promise<{ readonly at: number; readonly value: A }>;
  /** The next look at the owner a known change asks for; `Infinity` without one. */
  readonly nextAt?: () => number;
  pending?: Promise<A>;
  /** How much of an unfinished read is kept for the next attempt. */
  readonly progress?: () => number;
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
  const routine = now + REFRESH_MS;
  const earliest = kept.failed === undefined ? now : kept.failed.at + kept.failed.retryMs;
  const at = Math.min(
    routine,
    Math.max(now, earliest, usable(kept) === undefined ? now : (kept.nextAt?.() ?? Infinity)),
  );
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
      const progress = kept.progress?.() ?? 0;
      const { failed } = kept;
      const retryMs =
        failed === undefined || progress > failed.progress
          ? RETRY_MS
          : Math.min(LONGEST_RETRY_MS, 2 * failed.retryMs);
      kept.failed = { at: Date.now(), cause: error, progress, retryMs };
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
  turns.latest.clear();
  turns.tail = Promise.resolve(null);
};

const slotOf = (scope: SuggestionScope): Slot => {
  const { channel, locale, marketId } = scope;
  const key = JSON.stringify([channel, marketId, locale]);
  const found = slots.get(key);
  if (found !== undefined) {
    found.askedAt = Date.now();
    return found;
  }
  const pace: Pace = { checkedAt: 0, gap: CHANGE_GAP_MS, moved: false, readForChangeAt: 0 };
  const reading: Reading = { pace };
  const slot: Slot = {
    askedAt: Date.now(),
    catalogue: {
      load: async (held) => {
        const value = await inChannel(
          channel,
          async () => await readCatalogue(scope, held, reading),
        );
        return { at: value.readAt, value };
      },
      nextAt: () => {
        if (reading.walk !== undefined) {
          return 0;
        }
        const { checkedAt, dueAt = Infinity, moved } = pace;
        return (dueAt !== Infinity && moved) ||
          !liveConnected() ||
          isCurrent(checkedAt, MERCHANDISE_OWNERS)
          ? dueAt
          : Math.min(dueAt, checkedAt + CHECK_GAP_MS);
      },
      progress: () => reading.walk?.held.size ?? 0,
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

/** No list of the catalogue can answer yet, or any more: never the same as a search without a hit. */
export class SuggestionsUnavailableError extends Error {
  static is(cause: unknown): cause is SuggestionsUnavailableError {
    return Schema.is(Schema.instanceOf(SuggestionsUnavailableError))(cause);
  }
  constructor(cause?: unknown) {
    super("The search has no catalogue to answer from", { cause });
    this.name = "SuggestionsUnavailableError";
  }
}

/** Starts or joins the read of a list that is missing; after a failure only once its pause is over. */
const fill = async (slot: Slot): Promise<Catalogue> => {
  const { catalogue } = slot;
  const { failed, pending } = catalogue;
  if (pending === undefined && failed !== undefined && Date.now() - failed.at < failed.retryMs) {
    throw failed.cause;
  }
  return await renew(slot, catalogue);
};

/** The index of a market; only a question after a start, or after a ten-minute outage, waits for the owner, briefly. */
const catalogueOf = async (slot: Slot): Promise<Catalogue> => {
  const held = usable(slot.catalogue);
  if (held !== undefined) {
    return held.value;
  }
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new SuggestionsUnavailableError()), FILL_WAIT_MS);
  try {
    return await Promise.race([fill(slot), late.promise]);
  } catch (error) {
    throw SuggestionsUnavailableError.is(error) ? error : new SuggestionsUnavailableError(error);
  } finally {
    clearTimeout(timer);
  }
};

const fillChannel = async (channel: Channel, language: string) =>
  await inChannel(channel, async () => {
    const reads = createMarketReadOperation();
    try {
      const selected = selectMarketEntry(language, await reads.directory());
      if (selected.kind === "live") {
        const { locale, marketId } = selected.market;
        const slot = slotOf({ channel, locale, marketId });
        if (usable(slot.catalogue) === undefined) {
          await fill(slot);
        }
      }
    } catch {
      // Kept in `failed`; the retail shop's own search then refuses the readiness mark (instrumentation.ts).
    } finally {
      reads.dispose();
    }
  });

/**
 * Reads one language's index of every configured channel, so the first shopper of a new container finds it filled. A channel
 * that cannot be read never holds back the other one: its own timer, the next warm-up or a shopper reads it again.
 */
export const fillSuggestionIndexes = async (language = DEFAULT_MARKET_LOCALE): Promise<void> => {
  // One after the other: the second one mostly finds its list read by the first.
  await fillChannel("B2C", language);
  if ((process.env.AKROS_B2B_HOSTS?.trim() ?? "") !== "") {
    await fillChannel("B2B", language);
  }
};

// ------------------------------------------------------------------------------------------------ the owner's search

const skuOf = (variant: StorefrontSuggestionVariant) => variant[2];
const textOf = (variant: StorefrontSuggestionVariant) => variant[3];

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
  const exact = variants.filter((variant) => foldSearchText(skuOf(variant)) === literal);
  const partial = productMatches
    ? []
    : variants.filter((variant) => holdsWords(textOf(variant), remaining));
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

const isHit = ({ text, variants }: IndexedProduct, words: readonly string[]) => {
  const remaining = words.filter((word) => !text.includes(word));
  return (
    remaining.length === 0 || variants.some((variant) => holdsWords(textOf(variant), remaining))
  );
};

/** The names that can hold a folded word, the products' own before those of their variants. */
const namesHolding = (products: readonly IndexedProduct[], word: string): readonly string[] => [
  ...products.flatMap(({ nameKey, product: { name } }) =>
    name !== undefined && nameKey.includes(word) ? [name] : [],
  ),
  ...products.flatMap(({ variants }) =>
    variants.flatMap((variant) => (textOf(variant).includes(word) ? [variant[1]] : [])),
  ),
];

interface ReadQuery {
  /** The corrected query for the visitor to read, with diacritics; none when the query is taken as typed. */
  readonly corrected?: string;
  /** What the search looks for. */
  readonly term: string;
}
/**
 * The query as the search reads it: as typed while it finds anything, else with its misspelled words corrected. A word
 * that a category or a published text names is no typo, although no product holds it.
 */
const readQuery = (
  catalogue: Catalogue,
  titles: readonly PublishedTitle[],
  query: string,
): ReadQuery => {
  const { products } = catalogue;
  const { needle, words } = readSearchQuery(query);
  const hasHit = (asked: readonly string[]) => products.some((product) => isHit(product, asked));
  if (getBrandId() !== "akros" || words.length === 0 || hasHit(words)) {
    return { term: query };
  }
  const names = [
    ...catalogue.categories.getCategories().map(({ name }) => name),
    ...titles.flatMap(({ perex = "", title }) => [title, perex]),
  ].map(technicalSearchText);
  const corrections = correctedWords(
    words,
    () => {
      catalogue.vocabulary ??= searchVocabularyOf(
        products.map(({ text, variants }) => ({ text, variantTexts: variants.map(textOf) })),
      );
      return catalogue.vocabulary;
    },
    (word) => names.some((name) => name.includes(word)) || hasHit([word]),
    products,
    isHit,
  );
  if (corrections === undefined) {
    return { term: query };
  }
  return {
    corrected: query
      .slice(0, SEARCH_QUERY_MAX_LENGTH)
      .trim()
      .split(/\s+/u)
      .map((typed) => {
        const word = corrections.get(technicalSearchText(typed));
        return word === undefined ? typed : spelledAs(namesHolding(products, word), word);
      })
      .join(" "),
    term: needle
      .split(/\s+/u)
      .map((word) => corrections.get(word) ?? word)
      .join(" "),
  };
};

const searchCatalogue = (
  { market, products, revision }: Catalogue,
  locale: string,
  query: string,
  pageSize: number,
  requested: number,
): ProductPage => {
  const search = readSearchQuery(query);
  const { literal, words } = search;
  const rankOf = searchRankOf(search);
  const hits = words.length === 0 ? [] : products.filter((product) => isHit(product, words));
  const page = Math.min(requested, Math.max(1, Math.ceil(hits.length / pageSize)));
  const shown = hits
    .map((product) => ({
      order: rankOf(product.nameKey, product.skuKey) * 2 + (product.hasPhoto ? 0 : 1),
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
 * page), and all it can name. `readAs` is the query with its typos corrected: what the hits hold.
 * `corrected` is that query as the visitor reads it, only when a typo was corrected.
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
  const titles = (slot.titles && usable(slot.titles)?.value) ?? [];
  const { corrected, term } = readQuery(catalogue, titles, query);
  return {
    categories: catalogue.categories,
    corrected,
    page: searchCatalogue(catalogue, scope.locale, term, pageSize, requested),
    readAs: term,
    titles,
  };
};

/** The one variant, or the product without variants, that a code names. */
export interface CodeIdentity {
  readonly productId: string;
  readonly sku: string;
  readonly variantId?: string;
}

/**
 * What each code names, by equal SKU. A code that differs from the SKU only in how it spells a standard or a dimension
 * names it too, unless another SKU is spelled like that as well. A code of several items names none of them.
 */
export const findCodes = async (
  scope: SuggestionScope,
  codes: readonly string[],
  caller: Operation | undefined,
): Promise<ReadonlyMap<string, CodeIdentity>> => {
  const { products } = await joined(catalogueOf(slotOf(scope)), caller);
  const asked = codes.map((code) => ({
    code,
    literal: foldSearchText(code),
    spelled: technicalSearchText(code),
  }));
  const wanted = new Set(asked.flatMap(({ literal, spelled }) => [literal, spelled]));
  const named = new Map<string, CodeIdentity[]>();
  const add = (identity: CodeIdentity) => {
    for (const key of new Set([foldSearchText(identity.sku), technicalSearchText(identity.sku)])) {
      if (wanted.has(key)) {
        named.set(key, [...(named.get(key) ?? []), identity]);
      }
    }
  };
  for (const { product, variants } of products) {
    for (const variant of variants) {
      add({ productId: product.id, sku: skuOf(variant), variantId: variant[0] });
    }
    if (variants.length === 0 && product.sku !== undefined) {
      add({ productId: product.id, sku: product.sku });
    }
  }
  return new Map(
    asked.flatMap(({ code, literal, spelled }) => {
      const equal = (named.get(literal) ?? []).filter(({ sku }) => foldSearchText(sku) === literal);
      const [found, other] = equal.length > 0 ? equal : (named.get(spelled) ?? []);
      return found === undefined || other !== undefined ? [] : [[code, found] as const];
    }),
  );
};
