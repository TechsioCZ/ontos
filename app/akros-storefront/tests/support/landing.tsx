import { Suspense } from "react";
import { prerender } from "react-dom/static.node";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import HomePage from "@/app/(home)/page";
import { CartProvider } from "@/features/cart/cart-provider";
import { nextRequest } from "./next-request";
import { StorefrontProviders } from "./storefront";

export const homeRequest = (origin: string, sent: Readonly<Record<string, string>> = {}) =>
  nextRequest(`${origin}/cs`, {
    headers: { ...sent, host: new URL(origin).host, "x-akros-market-locale": "cs" },
  });

/** The real landing as Next streams it: behind `(home)/loading.tsx`, with status 200 also when its products fail. */
export const landing = async (origin: string, sent?: Readonly<Record<string, string>>) => {
  const context = homeRequest(origin, sent);
  try {
    return await context.run(async () => {
      const { default: singletonRouter } = await import("next/router");
      const router = adaptForAppRouterInstance(singletonRouter);
      const { prelude } = await prerender(
        <AppRouterContext.Provider value={router}>
          <StorefrontProviders>
            <CartProvider storage={null}>
              <Suspense fallback="Loading">{await HomePage()}</Suspense>
            </CartProvider>
          </StorefrontProviders>
        </AppRouterContext.Provider>,
        {
          onError: () => {
            // A failed part is in the page itself; React would also log it.
          },
          progressiveChunkSize: Number.MAX_SAFE_INTEGER,
        },
      );
      return await new Response(prelude).text();
    });
  } finally {
    await context.close();
  }
};
