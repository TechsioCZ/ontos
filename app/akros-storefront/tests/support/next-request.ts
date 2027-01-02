import "next/dist/server/node-environment-baseline";
import { NextRequest } from "next/server";
import { createRequestStoreForAPI } from "next/dist/server/async-storage/request-store";
import { createWorkStore } from "next/dist/server/async-storage/work-store";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";

/** The same request/work stores Next uses for headers(), cookies() and after(). */
export const nextRequest = (url = "http://shop.test/", init?: RequestInit) => {
  const request = new NextRequest(new Request(url, init));
  // Every HTTP request names its host; a constructed one does not.
  if (!request.headers.has("host")) {
    request.headers.set("host", new URL(url).host);
  }
  const closed: (() => void)[] = [];
  const pending: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const work = createWorkStore({
    buildId: "test",
    deploymentId: "test",
    page: "/test/route",
    previouslyRevalidatedTags: [],
    renderOpts: {
      assetPrefix: "",
      cacheComponents: false,
      cacheLifeProfiles: { default: { expire: 31_536_000, revalidate: 900, stale: 300 } },
      experimental: {
        authInterrupts: false,
        durableUseCacheEntries: false,
        isRoutePPREnabled: false,
        useCacheTimeout: 50_000,
      },
      isBuildTimePrerendering: false,
      isDebugDynamicAccesses: false,
      isDraftMode: false,
      onAfterTaskError: (error) => {
        errors.push(error);
      },
      onClose: (onRequestClose) => {
        closed.push(onRequestClose);
      },
      staticPageGenerationTimeout: 60,
      validationLevel: "warning",
      waitUntil: (promise) => {
        pending.push(promise);
      },
    },
  });
  const requestStoreArgs: Parameters<typeof createRequestStoreForAPI> = [
    request,
    new URL(url),
    {
      expirationsByCacheKind: new Map(),
      tags: [],
    },
    undefined,
    undefined,
    undefined,
  ];
  const unit = createRequestStoreForAPI(...requestStoreArgs);
  return {
    async close() {
      for (const onRequestClose of closed) {
        onRequestClose();
      }
      await Promise.all(pending);
      if (errors.length) {
        throw errors[0];
      }
    },
    request,
    run<T>(action: () => T): T {
      return workAsyncStorage.run(work, () => workUnitAsyncStorage.run(unit, action));
    },
  };
};
