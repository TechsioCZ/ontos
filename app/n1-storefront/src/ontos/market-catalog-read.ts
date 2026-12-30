import { storefrontRuntime } from "./runtime";
import { hasRenderLifetime, renderOperation } from "./render-operation";
import "server-only";
import { cache } from "react";
import { Clock, Effect, Result, Schema } from "effect";
import {
  createOperation,
  deadlineAfter,
  OPERATION_TIMEOUT_MS,
  OperationError,
} from "@ontos/storefront-runtime";
import type { Operation, OperationDeadline, OperationOptions } from "@ontos/storefront-runtime";
import type { StorefrontConfiguration } from "./config";
import { readStorefront } from "./gateway";
import { MarketCatalogSchema } from "./market";
import { CurrentOperation, withOwnerOperation } from "./owner-operation";
import { createSharedRead } from "./shared-read";
import type { Entry } from "./shared-read";

const readMarketCatalog = (
  config: StorefrontConfiguration,
  options: OperationOptions,
  deadline: OperationDeadline,
) =>
  Effect.acquireUseRelease(
    // The shared read owns its lifetime, not the CurrentOperation inherited from its first waiter.
    createOperation({
      deadline,
      parent: options.operation,
      signal: AbortSignal.any([
        ...(options.signal ? [options.signal] : []),
        ...(options.operation ? [options.operation.signal] : []),
      ]),
    }),
    (operation) =>
      Effect.gen(function* readMarketCatalogProgram() {
        const now = yield* Clock.currentTimeMillis;
        const markets = yield* readStorefront(
          config,
          "/catalog-reads/market-catalog",
          { at: new Date(now).toISOString() },
          MarketCatalogSchema,
          { operation },
        );
        return { markets, now };
      }).pipe(Effect.updateService(CurrentOperation, () => operation)),
    (operation) =>
      Effect.sync(() => {
        operation.dispose();
      }),
  );

type SharedMarketCatalogRead = ReturnType<typeof readMarketCatalog>;

/** Allocation fixes the monotonic budget; Effect.cached owns and interrupts the shared source. */
export const createMarketCatalogRead = (options: OperationOptions = {}) =>
  Effect.gen(function* allocateMarketCatalogRead() {
    const deadline = options.operation?.deadline ?? (yield* deadlineAfter(OPERATION_TIMEOUT_MS));
    const reads = new Map<string, SharedMarketCatalogRead>();
    return (config: StorefrontConfiguration) =>
      withOwnerOperation(
        Effect.gen(function* subscribeMarketCatalog() {
          const key = JSON.stringify([config.shellUrl, config.clientId, config.legalEntityId]);
          let read = reads.get(key);
          if (read === undefined) {
            read = yield* Effect.cached(readMarketCatalog(config, options, deadline));
            reads.set(key, read);
          }
          return yield* read;
        }),
        options,
      );
  });

// React must retain the acquired holder, not a lazy Effect that allocates afresh on each execution.
const requestReads = cache(async () => {
  const operation = await renderOperation();
  return await storefrontRuntime.runPromise(createMarketCatalogRead({ operation }));
});
type MarketCatalogRead = Effect.Success<ReturnType<typeof createMarketCatalogRead>>;
const operationReads = new WeakMap<Operation, MarketCatalogRead>();

/** An App Route's explicit CurrentOperation always wins over Next's render stores. */
export const readCurrentMarketCatalog = (config: StorefrontConfiguration) =>
  Effect.gen(function* currentMarketCatalog() {
    const operation = yield* CurrentOperation;
    if (operation !== undefined) {
      let read = operationReads.get(operation);
      if (read === undefined) {
        read = yield* createMarketCatalogRead({ operation });
        operationReads.set(operation, read);
      }
      return yield* read(config);
    }
    const read = hasRenderLifetime()
      ? yield* Effect.promise(async () => await requestReads())
      : yield* createMarketCatalogRead();
    return yield* read(config);
  });

const readDetachedMarketCatalog = async (config: StorefrontConfiguration, operation: Operation) =>
  await storefrontRuntime.runPromise(
    readMarketCatalog(config, { operation }, operation.deadline).pipe(Effect.result),
  );
type MarketCatalogAnswer = Awaited<ReturnType<typeof readDetachedMarketCatalog>>;

const MARKET_TTL_MS = 60_000;
// The pages and the route handlers are separate bundles of one process: they share one market directory.
const MARKETS = Symbol.for("ontos.n1-storefront.market-catalog");
const marketEntries = () => new Map<string, Entry<MarketCatalogAnswer>>();
// SAFETY: this module alone initializes the process-wide MARKETS symbol with the declared type.
const store = globalThis as typeof globalThis & { [MARKETS]?: ReturnType<typeof marketEntries> };
store[MARKETS] ??= marketEntries();
const sharedRead = createSharedRead(store[MARKETS]);
const isOperationError = Schema.is(Schema.instanceOf(OperationError));

/**
 * The market directory for what every shopper sees alike (the catalogue and the cart scope): one owner read per process
 * and minute, never a kept failure. Quotes and orders read it for themselves (`readCurrentMarketCatalog`).
 */
export const readSharedMarketCatalog = (config: StorefrontConfiguration) =>
  Effect.gen(function* sharedMarketCatalog() {
    const operation = yield* CurrentOperation;
    const answer = yield* Effect.tryPromise({
      catch: (cause) => (isOperationError(cause) ? cause : new OperationError("cancelled", cause)),
      try: async () =>
        await sharedRead(
          JSON.stringify([config.shellUrl, config.clientId, config.legalEntityId]),
          MARKET_TTL_MS,
          async (detached) => await readDetachedMarketCatalog(config, detached),
          { caller: { operation }, keep: Result.isSuccess, stale: true },
        ),
    });
    const { markets } = yield* Effect.fromResult(answer);
    // A kept directory is judged at this read's instant, never at the instant it was read.
    return { markets, now: yield* Clock.currentTimeMillis };
  });
