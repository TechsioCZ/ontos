import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { Schema } from "effect";
import { FeedAccessSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { inChannel } from "@/ontos/channel";
import { getBrandId } from "@/brand/market-policy";
import { getConfig } from "@/ontos/config";
import { storefrontRead } from "@/ontos/gateway";
import type { FeedName, FeedBody } from "@/feeds/feed-cache";
import { brandLocale, getBrand } from "@/brand";
import { buildMarketFeeds, isFeedName, marketFeeds } from "@/feeds/feed-cache";
import type { FeedMarket } from "@/feeds/catalog-walk";
import type { FeedContext } from "@/feeds/feed-format";
import { localeDictionary, problem, requestOrigin, RequestError } from "@/ontos/http";
import { isLocaleSegment } from "@/ontos/market-locale";
import { resolveActiveStorefrontMarket } from "@/ontos/market";

/** Every feed request resolves its market now; the feed document itself comes from the process's feed cache. */
export const dynamic = "force-dynamic";

const XML = "application/xml; charset=utf-8";
const decision = Schema.Struct({ feedAccess: FeedAccessSchema });

/** Check every request before consulting even a warm body or its ETag. Only a positive owner answer grants access. */
const allowed = async (request: Request, feed: FeedName, marketId: string | undefined) => {
  const query = {
    feed,
    includeCategories: false,
    mode: "categories",
    storefrontAppId: getConfig().appId,
  };
  const answer = await storefrontRead("/currency-aware/merchandise/records", {
    view: {
      storefront: true,
      storefrontCatalog: marketId === undefined ? query : { ...query, marketId },
    },
  });
  if (!Schema.is(decision)(answer)) {
    return false;
  }
  if (answer.feedAccess === "public") {
    return true;
  }
  const tokens = new URL(request.url).searchParams.getAll("token");
  return (
    tokens.length === 1 &&
    tokens[0] !== "" &&
    timingSafeEqual(
      createHash("sha256").update(tokens[0]).digest(),
      Buffer.from(answer.feedAccess, "hex"),
    )
  );
};

/** Only the HTTP server negotiates compression. The gzip in the cache is a storage detail. */
const respond = (request: Request, body: FeedBody): Response => {
  const headers = new Headers({ "content-type": XML, vary: "accept-encoding" });
  if (body.etag === undefined) {
    // Still being built: streamed as the walk goes, never stored by a cache.
    headers.set("cache-control", "no-store");
  } else {
    headers.set("cache-control", "private, no-store");
    headers.set("etag", body.etag);
    headers.set("last-modified", new Date(body.builtAt).toUTCString());
    if (request.headers.get("if-none-match") === body.etag) {
      return new Response(null, { headers, status: 304 });
    }
  }
  if (request.method === "HEAD") {
    return new Response(null, { headers });
  }
  const gzip = body.stream();
  return new Response(gzip.pipeThrough(new DecompressionStream("gzip")), { headers });
};

const contextOf = (origin: string, market: FeedMarket): FeedContext => {
  const brand = getBrand();
  return {
    brandName: brand.name,
    channelDescription: brand.metadata.description[brandLocale(market.locale)],
    currency: market.currency,
    locale: market.locale,
    origin,
  };
};

/**
 * Product feeds of one market (`/api/feeds/cs/heureka.xml`, `/api/feeds/sk/google.xml`, `/api/feeds/cs/zbozi.xml`):
 * every published offer with a known price and stock, in the market's language, currency and page words.
 */
export const GET = async (
  request: Request,
  { params }: { params: Promise<{ feed: string; market: string }> },
) =>
  await inChannel("B2C", async () => {
    const { feed, market: segment } = await params;
    const t = localeDictionary(isLocaleSegment(segment) ? segment : undefined);
    try {
      if (!isLocaleSegment(segment) || !isFeedName(feed)) {
        throw new RequestError(404, t.server.market.unknown);
      }
      const resolution = await resolveActiveStorefrontMarket(segment);
      if (resolution.kind === "unknown") {
        throw new RequestError(404, t.server.market.unknown);
      }
      if (resolution.kind !== "live") {
        throw new RequestError(409, t.server.market.unavailable);
      }
      const { currency, locale, marketId } = resolution.market;
      if (!(await allowed(request, feed, marketId))) {
        throw new RequestError(404, t.server.market.unknown);
      }
      const market: FeedMarket =
        marketId === undefined ? { currency, locale } : { currency, locale, marketId };
      const origin = getBrandId() === "akros" ? "https://akros.cz" : requestOrigin(request);
      const feeds = await marketFeeds(`${origin} ${locale} ${marketId ?? ""} ${currency}`, () =>
        buildMarketFeeds(market, contextOf(origin, market)),
      );
      return respond(request, feeds.bodies[feed]);
    } catch (error) {
      return problem(error, t.server.outage.catalog);
    }
  });

export const HEAD = GET;
