import "server-only";
import { brandLocale, getBrand } from "@/brand";
import { buildMarketFeeds, isFeedName, marketFeeds } from "@/feeds/feed-cache";
import type { FeedBody } from "@/feeds/feed-cache";
import type { FeedMarket } from "@/feeds/catalog-walk";
import type { FeedContext } from "@/feeds/feed-format";
import { localeDictionary, problem, requestOrigin, RequestError } from "@/ontos/http";
import { isLocaleSegment } from "@/ontos/market-locale";
import { resolveActiveStorefrontMarket } from "@/ontos/market";

/** Every feed request resolves its market now; the feed document itself comes from the process's feed cache. */
export const dynamic = "force-dynamic";

const XML = "application/xml; charset=utf-8";
/** Comparison engines and caches may keep a built feed for an hour, as this process does. */
const BUILT_CACHE_CONTROL = "public, max-age=0, s-maxage=3600";

/** Whether `accept-encoding` lists gzip with a weight above zero. */
const acceptsGzip = (request: Request) =>
  (request.headers.get("accept-encoding") ?? "").split(",").some((part) => {
    const [coding, ...parameters] = part.split(";").map((value) => value.trim().toLowerCase());
    const weight = parameters.find((parameter) => parameter.startsWith("q="));
    return coding === "gzip" && (weight === undefined || Number(weight.slice(2)) > 0);
  });

/** The feed as the client takes it: gzip as built, or decompressed for a client that does not accept gzip. */
const respond = (request: Request, body: FeedBody): Response => {
  const headers = new Headers({ "content-type": XML, vary: "accept-encoding" });
  if (body.etag === undefined) {
    // Still being built: streamed as the walk goes, never stored by a cache.
    headers.set("cache-control", "no-store");
  } else {
    headers.set("cache-control", BUILT_CACHE_CONTROL);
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
  if (acceptsGzip(request)) {
    headers.set("content-encoding", "gzip");
    return new Response(gzip, { headers });
  }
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
) => {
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
    const market: FeedMarket =
      marketId === undefined ? { currency, locale } : { currency, locale, marketId };
    const origin = requestOrigin(request);
    const feeds = marketFeeds(`${origin} ${locale} ${marketId ?? ""} ${currency}`, () =>
      buildMarketFeeds(market, contextOf(origin, market)),
    );
    return respond(request, feeds.bodies[feed]);
  } catch (error) {
    return problem(error, t.server.outage.catalog);
  }
};

export const HEAD = GET;
