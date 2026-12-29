import { Effect, Result } from "effect";
import { expect } from "@rstest/core";
import { it } from "effect-rstest";
import { FetchHttpClient } from "effect/http";
import {
  projectCustomerAddresses,
  readCustomerAddressesWithConfiguration,
} from "../src/ontos/customer-addresses-server";
import { portalRequestContext } from "../src/ontos/portal-server";
import type { StorefrontConfiguration } from "../src/ontos/config";
import { TEST_ACCESS_TOKEN, ownerFetch, storefrontClient } from "./support/owner-relay";

const tenantId = "71000000-0000-4000-8000-000000000098";
const partyId = "71000000-0000-4000-8000-000000000096";
const profile = {
  kind: "RETAIL",
  profileRef: {
    moduleId: "commerce.customer-context",
    resourceId: "native-profile-not-account",
    resourceType: "commerce.customer-context.retail-customer-profile",
    tenantId,
  },
};
const savedAddressRef = {
  moduleId: "commerce.customer-context",
  resourceId: "address-a",
  resourceType: "commerce.customer-context.saved-address",
  tenantId,
};
const postalAddress = {
  addressLine1: "Ulice 1",
  addressLine2: "Patro 2",
  city: "Praha",
  countryCode: "CZ",
  postalCode: "11000",
  region: "Praha",
};
const address = {
  label: "Domů",
  lifecycle: "ACTIVE",
  origin: { kind: "COMMERCE_ONLY", postalAddress },
  profile,
  purposes: ["BILLING", "DELIVERY"],
  revision: 1,
  savedAddressRef,
};
const native = {
  addresses: [address],
  defaults: { billing: savedAddressRef, delivery: savedAddressRef, profile, revision: 1 },
};
const viewer = { partyId, tenantId, viewerEmail: "owner@example.test" };

/** The address book as the Storefront API answers it (`portal-account.addresses`). */
const book = {
  addresses: [
    {
      addressId: "address-a",
      label: "Domů",
      postalAddress,
      purposes: ["BILLING", "DELIVERY"] as const,
      revision: 1,
      source: "STOREFRONT" as const,
    },
  ],
  defaults: { billing: "address-a", delivery: "address-a", revision: 1 },
};

it.effect(
  "preserves all postal fields and defaults, without manufacturing a recipient or exposing identity references",
  () =>
    Effect.gen(function* postalProjection() {
      const result = yield* projectCustomerAddresses(book, viewer);
      expect(result).toEqual({
        addresses: [
          {
            id: "address-a",
            isBillingDefault: true,
            isDeliveryDefault: true,
            label: "Domů",
            location: { address: postalAddress, state: "available" },
            purposes: ["BILLING", "DELIVERY"],
            revision: 1,
          },
        ],
        state: "ready",
        viewerEmail: viewer.viewerEmail,
      });
      for (const forbidden of ["profileRef", "partyRef", "tenantId", "recipient", "firstName"]) {
        expect(JSON.stringify(result)).not.toContain(forbidden);
      }
    }),
);

it.effect(
  "represents a Party address without postal text as unresolved, never a fabricated one",
  () =>
    Effect.gen(function* partyProjection() {
      const partyAddress = {
        addressId: "address-a",
        purposes: ["BILLING", "DELIVERY"] as const,
        revision: 1,
        source: "PARTY" as const,
      };
      const result = yield* projectCustomerAddresses(
        { ...book, addresses: [partyAddress] },
        viewer,
      );
      expect(result).toMatchObject({
        addresses: [{ location: { state: "unresolved" } }],
        state: "ready",
      });
      expect(JSON.stringify(result)).not.toContain(postalAddress.addressLine1);
    }),
);

it.effect("distinguishes a real empty address book from defaults naming no listed address", () =>
  Effect.gen(function* emptyAndFailure() {
    expect(
      yield* projectCustomerAddresses({ addresses: [], defaults: { revision: 0 } }, viewer),
    ).toEqual({
      addresses: [],
      state: "ready",
      viewerEmail: viewer.viewerEmail,
    });
    const result = yield* Effect.result(
      projectCustomerAddresses(
        { ...book, defaults: { ...book.defaults, delivery: "foreign-address" } },
        viewer,
      ),
    );
    expect(Result.isFailure(result) && result.failure.state).toBe("unavailable");
  }),
);

const config = {
  ...storefrontClient,
  appId: "n1-storefront",
  legalEntityId: "71000000-0000-4000-8000-000000000099",
  shellUrl: "https://shell.example",
  tenantId,
} satisfies StorefrontConfiguration;

const backend = (mode: "ready" | "changed" | "anonymous" | "refused" | "malformed") => {
  const calls: Request[] = [];
  let accounts = 0;
  const fetch = ownerFetch(async (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/customer-account")) {
      accounts += 1;
      return Response.json(
        mode === "anonymous"
          ? { state: "anonymous" }
          : {
              account: {
                email: viewer.viewerEmail,
                id:
                  mode === "changed" && accounts === 2 ? "different-provider" : "original-provider",
                name: "Not an address recipient",
                partyId,
                tenantId,
              },
              state: "authenticated",
            },
      );
    }
    if (path.endsWith("/customer-address-book")) {
      if (mode === "malformed") {
        return Response.json({});
      }
      return mode === "refused"
        ? Response.json(
            {
              _tag: "CommercePortalAuthSessionForbiddenProblem",
              code: "account_disabled",
              detail: "Refused",
              status: 403,
              title: "Refused",
              type: "urn:test:refused",
            },
            { headers: { "content-type": "application/problem+json" }, status: 403 },
          )
        : Response.json(native);
    }
    return Response.json({}, { status: 503 });
  }, calls);
  return { calls, fetch };
};

it.layer(FetchHttpClient.layer)((suite) => {
  suite.effect(
    "uses native generated address reads, fresh admission and Portal-only cookies without sending a subject",
    () =>
      Effect.gen(function* ownNativeRead() {
        const owner = backend("ready");
        const request = portalRequestContext(
          "https://n1.example",
          "staff.session=omit; commerce-portal.session_token=session",
        );
        const result = yield* readCustomerAddressesWithConfiguration(config, request).pipe(
          Effect.provideService(FetchHttpClient.Fetch, owner.fetch),
        );
        expect(result).toMatchObject({ state: "ready", viewerEmail: viewer.viewerEmail });
        const reads = owner.calls;
        expect(reads.map((call) => new URL(call.url).pathname.split("/").at(-1))).toEqual([
          "customer-account",
          "customer-address-book",
          "customer-account",
        ]);
        for (const read of reads) {
          expect(read.method).toBe("GET");
          expect(read.headers.get("cookie")).toBe("commerce-portal.session_token=session");
          expect(read.headers.get("x-api-key")).toBeNull();
          expect(new URL(read.url).search).toBe("");
        }
        // Every relayed read carries the storefront's access token, never the customer's.
        expect(
          reads.every(
            (read) => read.headers.get("authorization") === `Bearer ${TEST_ACCESS_TOKEN}`,
          ),
        ).toBe(true);
        expect(JSON.stringify(result)).not.toContain("Not an address recipient");
      }),
  );

  for (const mode of ["changed", "refused", "malformed"] as const) {
    suite.effect(`does not release an address response when session is ${mode}`, () =>
      Effect.gen(function* changedViewer() {
        const owner = backend(mode);
        const result = yield* Effect.result(
          readCustomerAddressesWithConfiguration(
            config,
            portalRequestContext("https://n1.example", "commerce-portal.session_token=session"),
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, owner.fetch)),
        );
        expect(Result.isFailure(result) && result.failure.state).toBe(
          mode === "refused" ? "forbidden" : "unavailable",
        );
        expect(JSON.stringify(result)).not.toContain("Ulice 1");
      }),
    );
  }

  suite.effect("does not request an address book for an anonymous viewer", () =>
    Effect.gen(function* anonymousViewer() {
      const owner = backend("anonymous");
      const result = yield* readCustomerAddressesWithConfiguration(
        config,
        portalRequestContext("https://n1.example", ""),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, owner.fetch));
      expect(result).toEqual({ state: "anonymous" });
      expect(
        owner.calls.some((call) => new URL(call.url).pathname.endsWith("/customer-address-book")),
      ).toBe(false);
    }),
  );
});
