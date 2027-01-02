import "server-only";
import { SEARCH_QUERY_MAX_LENGTH } from "@app/merchandise-storefront-contracts/search-text";
import { createOperation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import { getBrandId } from "@/brand/market-policy";
import { portalCookie } from "@/ontos/account";
import { getActiveMarketEntry, marketReadsFor } from "@/ontos/active-market";
import { requestChannel } from "@/ontos/channel";
import { withSearchHitPrices } from "@/ontos/customer-prices";
import { guard, jsonValue, problem, requestDictionary } from "@/ontos/http";
import { storefrontRuntime } from "@/ontos/runtime";
import { SEARCH_QUERY_MIN_LENGTH } from "@/ontos/search-query";
import {
  matchCategories,
  matchContent,
  placeholdersLast,
  toRemoteSuggestion,
  withheldPrice,
} from "@/ontos/search-suggestions";
import type { RemoteSearchResponse } from "@/ontos/search-suggestions";
import { readSearchVariantMatches } from "@/ontos/search-variants";
import { searchSuggestions } from "@/ontos/suggestion-index";

const SUGGESTIONS = 6;

/** Every search POST is answered at request time, never by a framework-cached answer. */
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const noStore = { "cache-control": "no-store" };
const decodeQuery = Schema.decodeUnknownOption(Schema.Struct({ q: Schema.String }));
const asksPrices = Schema.is(Schema.Struct({ prices: Schema.Literal(true) }));
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const body = await jsonValue(request, t, lifetime);
    const query = Option.getOrUndefined(decodeQuery(body));
    const term = query?.q.trim().slice(0, SEARCH_QUERY_MAX_LENGTH) ?? "";
    if (term.length < SEARCH_QUERY_MIN_LENGTH) {
      return Response.json({ categories: [], items: [], total: 0 } satisfies RemoteSearchResponse, {
        headers: noStore,
      });
    }
    const [channel, { formatLocale, locale, marketId }] = await Promise.all([
      requestChannel(),
      getActiveMarketEntry(marketReadsFor(lifetime)),
    ]);
    const {
      categories: model,
      page,
      readAs,
      titles,
    } = await searchSuggestions({ channel, locale, marketId }, term, SUGGESTIONS, lifetime);
    const products = placeholdersLast(page.products);
    // Only a product linked to the main Catalog can have a customer's own price. Its hit is answered at once without
    // an amount; the header's one follow-up reads the price, and one that stays undecided stays without an amount.
    const own =
      portalCookie(request.headers.get("cookie")) === ""
        ? []
        : products.filter((product) => product.catalogProductId !== undefined);
    const pricesAsked = own.length > 0 && asksPrices(body);
    const priced = pricesAsked
      ? await withSearchHitPrices({ ...page, products: own }, lifetime)
      : { products: [] };
    // The index's own „no price“ is an answer; one that appeared here is a price nobody could decide.
    const decided = new Map(
      priced.products.flatMap((product, index) =>
        product.priceUnavailableReason === own[index].priceUnavailableReason
          ? [[product.id, product] as const]
          : [],
      ),
    );
    const shown = products.map((product) => decided.get(product.id) ?? product);
    // Every card carries validated attribution plus at most one market-priced presentation offer.
    const matches = await readSearchVariantMatches(shown, term);
    const akrosChannel = getBrandId() === "akros" ? channel : undefined;
    const withheld = new Set(own.flatMap(({ id }) => (decided.has(id) ? [] : [id])));
    const response: RemoteSearchResponse = {
      // The navigation tree is matched here so the browser never needs it.
      categories: matchCategories(model.getCategories(), model.getCategoryTrail, readAs),
      items: shown.map((product) => {
        const item = toRemoteSuggestion(
          product,
          readAs,
          t,
          matches.get(product.id),
          akrosChannel,
          formatLocale,
        );
        return withheld.has(product.id)
          ? withheldPrice(item, pricesAsked ? "unavailable" : "pending")
          : item;
      }),
      total: page.total,
    };
    const content = matchContent(titles, readAs);
    if (content.length > 0) {
      response.content = content;
    }
    if (own.length > 0 && !pricesAsked) {
      response.pricesPending = true;
    }
    return Response.json(response, { headers: noStore });
  } catch (error) {
    return problem(error, t.server.outage.search);
  } finally {
    lifetime.dispose();
  }
};
