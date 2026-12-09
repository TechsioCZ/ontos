"use client";

import { Effect, Match } from "effect";
import { HttpApiClient } from "effect/http-api";
import { CustomerProfileApi } from "./customer-profile";
import type { CustomerProfilePageState } from "./customer-profile";

export const customerProfileClient = HttpApiClient.make(CustomerProfileApi);

export const readCustomerProfile = (email: string) =>
  customerProfileClient.pipe(
    Effect.flatMap((api) => api.customerProfile.read()),
    Effect.timeout("65 seconds"),
    Effect.match({
      onFailure: (error): CustomerProfilePageState =>
        Match.value(error).pipe(
          Match.tag("CustomerProfileAuthenticationProblem", () => ({
            state: "anonymous" as const,
          })),
          Match.tag("CustomerProfileForbiddenProblem", () => ({ state: "forbidden" as const })),
          Match.orElse(() => ({ state: "unavailable" as const })),
        ),
      onSuccess: (result): CustomerProfilePageState => {
        if (result.state === "anonymous") {
          return result;
        }
        return result.viewerEmail === email
          ? { profile: result.profile, state: "ready", viewerEmail: email }
          : { state: "forbidden" };
      },
    }),
  );
