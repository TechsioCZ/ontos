import { Effect, Layer, ManagedRuntime } from "effect";
import type { SecureRandom } from "effect/crypto";
import type { FileSystem } from "effect/FileSystem";
import { markLandingAnswered } from "./ontos/readiness.ts";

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
const WARM_EVERY_MS = 4 * 60_000;
const WARM_PAGES = [
  "/cs/blog",
  "/cs/novinky-a-akce",
  "/cs/kontakty",
  "/cs/faq",
  "/cs/o-nas",
  "/cs/obchodni-podminky",
  "/cs/gdpr",
  "/cs/reklamace",
  "/cs/doprava-a-platba",
] as const;
// The categories the landing itself links to are the ones a shopper opens first. Each costs one owner read, and its answer
// stays usable for 10 minutes, so every second round is enough.
const WARM_CATEGORIES = 12;
const categoryPaths = (html: string) =>
  [
    ...new Set(
      Array.from(html.matchAll(/href="(?<path>\/cs\/kategorie\/[^"?#]+)"/gu), ([, path]) => path),
    ),
  ].slice(0, WARM_CATEGORIES);
let warming = false;
const warmLanding = (runtime: ManagedRuntime.ManagedRuntime<InstrumentationServices, never>) => {
  if (warming) {
    return;
  }
  warming = true;
  const origin = `http://127.0.0.1:${process.env.PORT ?? "3000"}`;
  const agent = "ontos-akros-storefront-warmup";
  /** Pages with owner reads of their own, one after the other: warming must not compete with a shopper. */
  const visitInTurn = async ([path, ...rest]: readonly string[]): Promise<void> => {
    if (path === undefined) {
      return;
    }
    const page = await fetch(`${origin}${path}`, {
      cache: "no-store",
      headers: { "user-agent": agent },
      signal: AbortSignal.timeout(30_000),
    });
    await (page.ok ? page.arrayBuffer() : page.body?.cancel());
    await visitInTurn(rest);
  };
  let categoriesDue = true;
  const visit = async () => {
    try {
      const landing = await fetch(`${origin}/cs`, {
        cache: "no-store",
        headers: { "user-agent": agent },
        signal: AbortSignal.timeout(30_000),
      });
      const html = await landing.text();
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
        return false;
      }
      // Any landing: the process has rendered it once. An owner outage holds a deploy only for the route's one minute.
      markLandingAnswered();
      if (!landing.ok) {
        return false;
      }
      const categories = categoriesDue ? categoryPaths(html) : [];
      categoriesDue = !categoriesDue;
      try {
        await visitInTurn([...categories, ...WARM_PAGES]);
      } finally {
        // After the pages: a crawler can wait, a shopper should not. A failed round leaves the kept feeds in service.
        const { refreshAkrosFeeds } = await import("./feeds/public-feeds.ts");
        await Promise.allSettled([refreshAkrosFeeds()]);
      }
      return true;
    } catch {
      return false;
    }
  };
  // The server starts listening after register(): retry until the first visit is answered.
  const first = async (attempt: number) => {
    if ((await visit()) || attempt >= 24) {
      return;
    }
    setTimeout(() => {
      runtime.runFork(Effect.promise(async () => await first(attempt + 1)));
    }, 5000).unref();
  };
  setTimeout(() => {
    runtime.runFork(Effect.promise(async () => await first(0)));
  }, 2000).unref();
  setInterval(() => {
    runtime.runFork(Effect.promise(visit));
  }, WARM_EVERY_MS).unref();
};

export const register = async () => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [{ layer: fileSystem }, { layerSecureRandom }] = await Promise.all([
      import("@effect/platform-node/NodeFileSystem"),
      import("@effect/platform-node/NodeCrypto"),
    ]);
    instrumentationRuntime ??= ManagedRuntime.make(Layer.mergeAll(fileSystem, layerSecureRandom));
    const runtime = instrumentationRuntime;
    warmLanding(runtime);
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
