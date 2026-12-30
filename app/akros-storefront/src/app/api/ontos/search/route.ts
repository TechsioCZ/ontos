import { StorefrontSearchSuggestionsResponseSchema } from "@app/commerce-storefront-api-contracts/search";
import type { Operation } from "@ontos/storefront-runtime";
import { getActiveMarketEntry, marketReadsFor } from "@/ontos/active-market";
import { articleSlugOf, pageSlugOf } from "@/ontos/articles";
import { OntosError, storefrontRead } from "@/ontos/gateway";
import { localizeHref } from "@/ontos/market-locale";
import { getBrandId } from "@/brand/market-policy";
import { requestChannel } from "@/ontos/channel";
import { setTimeout as delay } from "node:timers/promises";
import { Option, Result, Schema } from "effect";
import { constUndefined } from "effect/Function";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { guard, jsonValue, problem, requestDictionary } from "@/ontos/http";
import { createCatalog } from "@/ontos/catalog-model";
import { getCategoryTree, readProducts } from "@/ontos/catalog-server";
import { withCustomerPrices } from "@/ontos/customer-prices";
import { storefrontRuntime } from "@/ontos/runtime";
import { SEARCH_QUERY_MAX_LENGTH, SEARCH_QUERY_MIN_LENGTH } from "@/ontos/search-query";
import { matchCategories, placeholdersLast, toRemoteSuggestion } from "@/ontos/search-suggestions";
import type { RemoteContentSuggestion, RemoteSearchResponse } from "@/ontos/search-suggestions";
import { readSearchVariantMatches } from "@/ontos/search-variants";
import { createSharedReader } from "@/ontos/shared-read";

/**
 * The header shows ready hits and retries a partial answer within its retry budget. Every part is a shared read:
 * one that misses the wait finishes in the background and answers the next ask.
 */
const SEARCH_WAIT_MS = 600;
const CONTENT_TTL_MS = 15_000;
const sharedContent = createSharedReader<RemoteContentSuggestion[]>();

/** `read`'s answer, or undefined when it is not ready within `ms`; a failure within `ms` fails the search. */
const answeredWithin = async <A>(read: Promise<A>, ms: number): Promise<A | undefined> => {
  const timer = new AbortController();
  try {
    // Racing does not cancel the shared read; its result remains available to the next request.
    return await Promise.race([read, delay(ms, undefined, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
};

// Content is public. Never send a company question without a verified company selection.
const loadContentSuggestions = async (query: string, locale: string, operation: Operation) => {
  let raw: Schema.Json;
  try {
    raw = await storefrontRead("/search-suggestions", { locale, query }, { operation });
  } catch (error) {
    // A refusal is an answer: this storefront may not suggest content, and asking again changes nothing.
    if (OntosError.is(error) && error.status === 403) {
      return [];
    }
    throw error;
  }
  const decoded = Schema.decodeUnknownResult(StorefrontSearchSuggestionsResponseSchema)(raw);
  if (Result.isFailure(decoded)) {
    throw new Error("Invalid storefront content suggestions");
  }
  const content: RemoteContentSuggestion[] = [];
  if (decoded.success.state !== "suggestions") {
    return content;
  }
  const group = decoded.success.groups.find((entry) => entry.group === "CONTENT");
  for (const { language, link, name, useKey } of group?.items ?? []) {
    const article = articleSlugOf(useKey);
    const page = pageSlugOf(useKey);
    if (
      language !== locale ||
      link.state !== "available" ||
      (article === undefined && page === undefined)
    ) {
      continue;
    }
    const path = article === undefined ? `/${page}` : `/blog/${article}`;
    const confirmed = URL.parse(link.url, "https://storefront.invalid")?.pathname;
    if (confirmed === path || confirmed === localizeHref(path, locale)) {
      content.push({ kind: article === undefined ? "page" : "article", name, path });
    }
  }
  return content;
};
const contentSuggestions = async (query: string, caller: Operation) => {
  const { locale } = await getActiveMarketEntry(marketReadsFor(caller));
  return await sharedContent(
    JSON.stringify([locale, query]),
    CONTENT_TTL_MS,
    async (operation) => await loadContentSuggestions(query, locale, operation),
    { caller, stale: true },
  );
};

/** Every search POST and its owner fetches are request-time reads, never framework-cached answers. */
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const noStore = { "cache-control": "no-store" };
const decodeQuery = Schema.decodeUnknownOption(Schema.Struct({ q: Schema.String }));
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
    // Only an unanswered read is undefined. Skipped, disabled and successfully empty content are complete.
    const akrosChannel = getBrandId() === "akros" ? await requestChannel() : undefined;
    const [shared, tree, content] = await Promise.all([
      answeredWithin(
        readProducts({ page: 1, pageSize: 6, q: term }, "card", false, {
          operation: lifetime,
          shared: true,
        }),
        SEARCH_WAIT_MS,
      ),
      answeredWithin(getCategoryTree("", { operation: lifetime }), SEARCH_WAIT_MS),
      akrosChannel === "B2C"
        ? answeredWithin(contentSuggestions(term, lifetime), SEARCH_WAIT_MS).catch(constUndefined)
        : [],
    ]);
    // A signed-in customer's own group prices: read after the shared page, never within its wait.
    const page = shared && (await withCustomerPrices(shared, lifetime));
    // Every card carries validated owner attribution plus at most one market-priced presentation offer.
    const products = placeholdersLast(page?.products ?? []);
    const matches = await readSearchVariantMatches(products, term);
    const items = products.map((product) =>
      toRemoteSuggestion(product, term, t, matches.get(product.id), akrosChannel),
    );
    // The request's navigation tree is matched here so the browser never needs it.
    const model =
      tree === undefined
        ? undefined
        : createCatalog({ homepageFeaturedProductIds: [], products: [] }, { categories: tree });
    const categories =
      model === undefined
        ? []
        : matchCategories(model.getCategories(), model.getCategoryTrail, term);
    const response: RemoteSearchResponse = { categories, items, total: page?.total ?? 0 };
    if (content !== undefined && content.length > 0) {
      response.content = content;
    }
    if (page === undefined || tree === undefined || content === undefined) {
      response.partial = true;
    }
    return Response.json(response, { headers: noStore });
  } catch (error) {
    return problem(error, t.server.outage.search);
  } finally {
    lifetime.dispose();
  }
};
