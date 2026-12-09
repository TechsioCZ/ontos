"use client";

import { Effect, Match } from "effect";
import { HttpApiClient } from "effect/http-api";
import { CustomerOrdersApi } from "./customer-orders";
import type { CustomerOrdersInput, CustomerOrdersView } from "./customer-orders";

const client = HttpApiClient.make(CustomerOrdersApi);
export const customerOrdersHref = (locale: string) => `/${locale}/ucet?tab=orders`;
export const customerOrderKey = (locale: string, orderId: string) =>
  JSON.stringify([locale, orderId]);

export const readOrders = (
  locale: string,
  request: Omit<CustomerOrdersInput, "locale">,
  email: string,
) =>
  client.pipe(
    Effect.flatMap((api) =>
      api.customerOrders.list({
        query: { ...request, locale: locale === "en" ? "en" : "cs" },
      }),
    ),
    Effect.timeout("35 seconds"),
    Effect.match({
      onFailure: (error): CustomerOrdersView =>
        Match.value(error).pipe(
          Match.tag("CustomerOrdersAnonymousProblem", () => ({ state: "anonymous" as const })),
          Match.tag("CustomerOrdersForbiddenProblem", () => ({ state: "forbidden" as const })),
          Match.orElse(() => ({ state: "unavailable" as const })),
        ),
      onSuccess: ({ viewerEmail, ...data }): CustomerOrdersView =>
        viewerEmail === email ? { data, state: "ready", viewerEmail } : { state: "forbidden" },
    }),
  );
