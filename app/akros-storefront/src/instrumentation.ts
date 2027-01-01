import { Effect, Layer, ManagedRuntime } from "effect";
import type { SecureRandom } from "effect/crypto";
import type { FileSystem } from "effect/FileSystem";
import { landingAnswered, markLandingAnswered, markSearchAnswered } from "./ontos/readiness.ts";
import type { ShopperRequests } from "./ontos/shopper-requests.ts";
import { nextRoundIn } from "./ontos/warm-rounds.ts";

let observing = false;
type InstrumentationServices = FileSystem | SecureRandom.SecureRandom;
let instrumentationRuntime:
  | ManagedRuntime.ManagedRuntime<InstrumentationServices, never>
  | undefined;

// Shared owner reads are served stale for at most 10 minutes (shared-read.ts). One request to the landing page every
// few minutes keeps the market directory, the category tree and the featured products inside that window, so the first
// shopper after a deploy or a quiet spell gets a warm answer instead of a chain of blocking owner reads.
//
// The order of a new container, one step at a time:
// 1. The market directory (warm-market.ts): the Czech market, or in ŠroubShop another live one. Then its landing with its
//    products, one category and one product it links to. Without them it never takes traffic. When OntOS says that every
//    market is suspended, the "unavailable" page is the right answer and counts.
// 2. The header's suggestion indexes (suggestion-index.ts) and one search. It waits for them up to a minute.
// 3. It takes traffic (src/app/api/ontos/ready/route.ts); until then the old container serves.
// 4. The other pages, then the product feeds.
//
// These reads run in the owner process that also answers prices, carts and sign-ins. So a page counts as visited only when
// the reads it started have ended too, a step waits while a shopper does, and the two shops take turns (warm-rounds.ts).
/** What a round may take before a page of every second round (8 minutes) passes the 10 minutes its answer may serve. */
const LATE_ROUND_MS = 2 * 60_000;
/** A list of products, sold by both shops. */
const WARM_PRODUCTS = "/novinky-a-akce";
const WARM_TEXTS = [
  "/cs/blog",
  "/cs/kontakty",
  "/cs/faq",
  "/cs/o-nas",
  "/cs/obchodni-podminky",
  "/cs/gdpr",
  "/cs/reklamace",
  "/cs/doprava-a-platba",
] as const;
// The categories the landing itself links to are the ones a shopper opens first. An answer stays usable for 10 minutes, so
// a page needs only every second round: the texts in one, the categories in the other, both in the first after a start.
const WARM_CATEGORIES = 12;
/** After a failed search at the start, this many rounds follow each other at once. */
const SEARCH_RETRIES = 24;
const RETRY_MS = 5000;
const FIRST_PAGE_LIMIT_MS = 10_000;
/**
 * The landing streams with status 200 also when its products could not be read. It counts with the answer of the catalogue
 * (app/(home)/page.tsx), or with the page of a market that sells nothing yet.
 */
const ANSWERED = /data-(?:catalog-answered|market-not-configured)="/u;
/** The pages of one kind a landing links to; `prefix` is their address in the market's own words. */
const linked = (html: string, prefix: string) => [
  ...new Set(
    Array.from(html.matchAll(/href="(?<path>\/[^"?#]+)"/gu), ([, path]) => path).filter(
      (path) => path.startsWith(prefix) && path.length > prefix.length,
    ),
  ),
];
let warming = false;
const warmLanding = (
  runtime: ManagedRuntime.ManagedRuntime<InstrumentationServices, never>,
  { behindShoppers, followShoppers, internalOrigin, warmUpHeaders }: ShopperRequests,
) => {
  if (warming) {
    return;
  }
  warming = true;
  followShoppers();
  const warn = (message: string) => {
    runtime.runFork(Effect.logWarning(message));
  };
  const origin = internalOrigin();
  const warmPage = async (path: string, limit = 30_000) => {
    try {
      const page = await fetch(`${origin}${path}`, {
        cache: "no-store",
        headers: warmUpHeaders(),
        signal: AbortSignal.timeout(limit),
      });
      await (page.ok ? page.arrayBuffer() : page.body?.cancel());
      if (!page.ok) {
        warn(`AKROS warm-up could not read ${path}: status ${page.status}`);
      }
    } catch (error) {
      warn(`AKROS warm-up could not read ${path}: ${String(error)}`);
    }
    const { sharedReadsSettled } = await import("./ontos/shared-read.ts");
    await sharedReadsSettled();
  };
  /** One after the other, each behind the shoppers who wait at that moment. A failed page does not end the round. */
  const visitInTurn = async ([path, ...rest]: readonly string[]): Promise<void> => {
    if (path === undefined) {
      return;
    }
    await behindShoppers();
    await warmPage(path);
    await visitInTurn(rest);
  };
  /** Rendered once before the first shopper opens them. A page that fails is no reason to keep the container out. */
  const visitFirst = async ([path, ...rest]: readonly string[]): Promise<void> => {
    if (path === undefined) {
      return;
    }
    await warmPage(path, FIRST_PAGE_LIMIT_MS);
    await visitFirst(rest);
  };
  let round = 0;
  let opened: ReadonlySet<string> = new Set();
  let isAkros = true;
  const visit = async () => {
    try {
      // Loaded by a round, never by register(): a module that does not load may fail a round, but not the server's start.
      const [{ getBrandId }, { sharedReadsSettled }, { readWarmMarket }, { localizeHref }] =
        await Promise.all([
          import("./brand/market-policy.ts"),
          import("./ontos/shared-read.ts"),
          import("./ontos/warm-market.ts"),
          import("./ontos/market-href.ts"),
        ]);
      isAkros = getBrandId() === "akros";
      const market = await readWarmMarket(landingAnswered());
      if (market.kind === "missing") {
        warn("AKROS warm-up: OntOS lists no market for this company and application");
        return false;
      }
      const { locale } = market;
      const landing = await fetch(`${origin}/${locale}`, {
        cache: "no-store",
        headers: warmUpHeaders(),
        signal: AbortSignal.timeout(30_000),
      });
      let html = "";
      if (landing.ok) {
        html = await landing.text();
      } else {
        await landing.body?.cancel();
      }
      if (market.kind === "closed") {
        // Nothing is sold: this page is all a shopper gets, until a later round finds a live market.
        markLandingAnswered();
        return true;
      }
      if (!ANSWERED.test(html)) {
        warn(
          `AKROS warm-up could not read /${locale}: status ${landing.status}, without its products`,
        );
        // A shop that is open keeps its search, its other pages and its feeds warm all the same.
        if (!landingAnswered()) {
          return false;
        }
      }
      await sharedReadsSettled();
      const categories = linked(html, localizeHref("/kategorie/", locale));
      if (!landingAnswered()) {
        // The pages a shopper opens next.
        const products = linked(html, localizeHref("/produkt/", locale));
        const first = [...categories.slice(0, 1), ...products.slice(0, 1)];
        await visitFirst(first);
        opened = new Set(first);
        markLandingAnswered();
      }
      // Read here, not by a request: the B2B shop answers no search without a signed-in customer.
      const { fillSuggestionIndexes } = await import("./ontos/suggestion-index.ts");
      await fillSuggestionIndexes(locale);
      const search = await fetch(`${origin}/api/ontos/search`, {
        body: JSON.stringify({ q: "vrut" }),
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-akros-market-locale": locale,
          ...warmUpHeaders(),
        },
        method: "POST",
        signal: AbortSignal.timeout(30_000),
      });
      await search.arrayBuffer();
      if (!search.ok) {
        warn(`AKROS warm-up could not search: status ${search.status}`);
        return false;
      }
      markSearchAnswered();
      const categoriesDue = round % 2 === 0;
      const firstRound = round === 0;
      const textRound = firstRound || !categoriesDue;
      round += 1;
      const due = [
        // The landing that opened the shop left out what only a signed-in customer's first visit needs (customer-prices.ts).
        ...(firstRound ? [`/${locale}`] : []),
        ...(textRound ? [localizeHref(WARM_PRODUCTS, locale)] : []),
        // ŠroubShop publishes none of these texts: Content refuses them, and a refusal is never kept.
        ...(textRound && isAkros ? WARM_TEXTS : []),
        ...(categoriesDue ? categories.slice(0, WARM_CATEGORIES) : []),
      ].filter((path) => !opened.has(path));
      opened = new Set();
      await visitInTurn(due);
      // After the pages: a crawler can wait, a shopper should not. A failed round leaves the kept feeds in service.
      await behindShoppers();
      const { refreshAkrosFeeds } = await import("./feeds/public-feeds.ts");
      await Promise.allSettled([refreshAkrosFeeds()]);
      return true;
    } catch (error) {
      warn(`AKROS warm-up round ended early: ${String(error)}`);
      return false;
    }
  };
  // One round at a time: the next one is planned only when this one ended. The server starts listening after register().
  // Until the landing answered, a round follows the other for as long as it takes: nothing else opens the shop again after
  // an outage.
  const plan = (retries: number, after: number) => {
    setTimeout(() => {
      runtime.runFork(
        Effect.promise(async () => {
          const startedAt = performance.now();
          const answered = await visit();
          const took = performance.now() - startedAt;
          if (took > LATE_ROUND_MS) {
            warn(
              `AKROS warm-up round took ${Math.round(took / 1000)} s: pages may outlive their answers`,
            );
          }
          if (!landingAnswered()) {
            plan(retries, RETRY_MS);
            return;
          }
          const again = !answered && retries > 0;
          plan(again ? retries - 1 : 0, again ? RETRY_MS : nextRoundIn(Date.now(), isAkros));
        }),
      );
    }, after).unref();
  };
  plan(SEARCH_RETRIES, 2000);
};

export const register = async () => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [{ layer: fileSystem }, { layerSecureRandom }] = await Promise.all([
      import("@effect/platform-node/NodeFileSystem"),
      import("@effect/platform-node/NodeCrypto"),
    ]);
    instrumentationRuntime ??= ManagedRuntime.make(Layer.mergeAll(fileSystem, layerSecureRandom));
    const runtime = instrumentationRuntime;
    const shoppers = await import("./ontos/shopper-requests.ts");
    warmLanding(runtime, shoppers);
    const [{ startStorefrontObservability }, { observeShellConnections }] = await Promise.all([
      import("@ontos/storefront-runtime/observability"),
      import("./ontos/connection-diagnostics.ts"),
    ]);
    if (observing) {
      return;
    }
    observing = true;
    // One line for every page and API request, and one for the event loop every 10 seconds: on only where and while an
    // operator measures, never by a visitor's wish.
    const timing =
      shoppers.timingWindowMs() > 0
        ? await Promise.all([
            import("./ontos/request-trace.ts"),
            import("./ontos/event-loop-diagnostics.ts"),
          ])
        : undefined;
    runtime.runFork(
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const stops = [observeShellConnections(process.env.ONTOS_SHELL_URL)];
          const left = shoppers.timingWindowMs();
          if (timing !== undefined && left > 0) {
            const [ingress, eventLoop] = timing;
            const stopHttp = ingress.observeIngress();
            const stopCatalog = shoppers.observeCatalogWork();
            const stopEventLoop = eventLoop.observeEventLoop();
            const stopTiming = () => {
              stopHttp();
              stopCatalog();
              stopEventLoop();
            };
            const timer = setTimeout(stopTiming, left);
            timer.unref();
            stops.push(() => {
              clearTimeout(timer);
              stopTiming();
            });
          }
          return () => {
            for (const stop of stops) {
              stop();
            }
          };
        }),
        () => startStorefrontObservability("akros-storefront", process.env.ONTOS_SOURCE_REVISION),
        (stop) => Effect.sync(stop),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            observing = false;
          }),
        ),
        Effect.tapCause((cause) => Effect.logError("Storefront observability stopped", cause)),
      ),
    );
  }
};
