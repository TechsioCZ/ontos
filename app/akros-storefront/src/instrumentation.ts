import { Effect, Layer, ManagedRuntime } from "effect";
import type { SecureRandom } from "effect/crypto";
import type { FileSystem } from "effect/FileSystem";
import { markLandingAnswered } from "./ontos/readiness.ts";
import type { ShopperRequests } from "./ontos/shopper-requests.ts";
import { nextRoundIn } from "./ontos/warm-rounds.ts";

let observing = false;
type InstrumentationServices = FileSystem | SecureRandom.SecureRandom;
let instrumentationRuntime:
  | ManagedRuntime.ManagedRuntime<InstrumentationServices, never>
  | undefined;

// Shared owner reads are served stale for at most 10 minutes (shared-read.ts). One request to the landing page every
// few minutes keeps the market directory, the category tree and the featured products inside that window, so the first
// shopper after a deploy or a quiet spell gets a warm answer instead of a chain of blocking owner reads. The header's
// suggestion indexes (suggestion-index.ts) are filled right after it, and the pages below and the product feeds are read
// the same way. A new container takes traffic only once the landing and a header search were answered, or after a minute
// (src/app/api/ontos/ready/route.ts).
//
// These reads run in the owner process that also answers prices, carts and sign-ins. So a page counts as visited only when
// the reads it started have ended too, a step waits while a shopper does, and the two shops take turns (warm-rounds.ts).
/** What a round may take before a page of every second round (8 minutes) passes the 10 minutes its answer may serve. */
const LATE_ROUND_MS = 2 * 60_000;
/** A list of products, sold by both shops. */
const WARM_PRODUCTS = "/cs/novinky-a-akce";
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
const categoryPaths = (html: string) =>
  [
    ...new Set(
      Array.from(html.matchAll(/href="(?<path>\/cs\/kategorie\/[^"?#]+)"/gu), ([, path]) => path),
    ),
  ].slice(0, WARM_CATEGORIES);
let warming = false;
const warmLanding = (
  runtime: ManagedRuntime.ManagedRuntime<InstrumentationServices, never>,
  { behindShoppers, followShoppers, WARM_UP_AGENT: agent }: ShopperRequests,
) => {
  if (warming) {
    return;
  }
  warming = true;
  followShoppers();
  const warn = (message: string) => {
    runtime.runFork(Effect.logWarning(message));
  };
  const origin = `http://127.0.0.1:${process.env.PORT ?? "3000"}`;
  const warmPage = async (path: string) => {
    try {
      const page = await fetch(`${origin}${path}`, {
        cache: "no-store",
        headers: { "user-agent": agent },
        signal: AbortSignal.timeout(30_000),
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
  let round = 0;
  let isAkros = true;
  const visit = async () => {
    try {
      // Loaded by a round, never by register(): a module that does not load may fail a round, but not the server's start.
      const [{ getBrandId }, { sharedReadsSettled }] = await Promise.all([
        import("./brand/market-policy.ts"),
        import("./ontos/shared-read.ts"),
      ]);
      isAkros = getBrandId() === "akros";
      const landing = await fetch(`${origin}/cs`, {
        cache: "no-store",
        headers: { "user-agent": agent },
        signal: AbortSignal.timeout(30_000),
      });
      const html = await landing.text();
      await sharedReadsSettled();
      // Read here, not by a request: the B2B shop answers no search without a signed-in customer.
      const { fillSuggestionIndexes } = await import("./ontos/suggestion-index.ts");
      await fillSuggestionIndexes();
      const search = await fetch(`${origin}/api/ontos/search`, {
        body: JSON.stringify({ q: "vrut" }),
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "user-agent": agent,
          "x-akros-market-locale": "cs",
        },
        method: "POST",
        signal: AbortSignal.timeout(30_000),
      });
      await search.arrayBuffer();
      if (!search.ok) {
        warn(`AKROS warm-up could not search: status ${search.status}`);
        return false;
      }
      // Any landing: the process has rendered it once. An owner outage holds a deploy only for the route's one minute.
      markLandingAnswered();
      if (!landing.ok) {
        warn(`AKROS warm-up could not read /cs: status ${landing.status}`);
        return false;
      }
      const categoriesDue = round % 2 === 0;
      const textRound = round === 0 || !categoriesDue;
      round += 1;
      await visitInTurn([
        ...(textRound ? [WARM_PRODUCTS] : []),
        // ŠroubShop publishes none of these texts: Content refuses them, and a refusal is never kept.
        ...(textRound && isAkros ? WARM_TEXTS : []),
        ...(categoriesDue ? categoryPaths(html) : []),
      ]);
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
  // One round at a time: the next one is planned only when this one ended. The server starts listening after register(),
  // so the first rounds are retried until one is answered.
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
          const again = !answered && retries > 0;
          plan(again ? retries - 1 : 0, again ? 5000 : nextRoundIn(Date.now(), isAkros));
        }),
      );
    }, after).unref();
  };
  plan(24, 2000);
};

export const register = async () => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [{ layer: fileSystem }, { layerSecureRandom }] = await Promise.all([
      import("@effect/platform-node/NodeFileSystem"),
      import("@effect/platform-node/NodeCrypto"),
    ]);
    instrumentationRuntime ??= ManagedRuntime.make(Layer.mergeAll(fileSystem, layerSecureRandom));
    const runtime = instrumentationRuntime;
    warmLanding(runtime, await import("./ontos/shopper-requests.ts"));
    const [{ startStorefrontObservability }, { observeShellConnections }] = await Promise.all([
      import("@ontos/storefront-runtime/observability"),
      import("./ontos/connection-diagnostics.ts"),
    ]);
    if (observing) {
      return;
    }
    observing = true;
    runtime.runFork(
      Effect.acquireUseRelease(
        Effect.sync(() => observeShellConnections(process.env.ONTOS_SHELL_URL)),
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
