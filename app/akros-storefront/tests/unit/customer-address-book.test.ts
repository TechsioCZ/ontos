import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { Schema } from "effect";
import {
  addressBookCommandInput,
  addressBookFromUnknown,
  validateAddressForm,
} from "@/ontos/address-book-model";
import type { AddressFormValues } from "@/ontos/address-book-model";
import { GET, POST } from "@/app/api/ontos/account/address-book/route";
import { nextRequest } from "../support/next-request";
import { stubStorefrontClient } from "../support/owner-relay";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { serveHttp } from "../support/http";
import { edgeAnswer, routeCallOf, STOREFRONT_API_PREFIX } from "../support/storefront-api";
import type { RouteCall } from "../support/storefront-api";

const routePath = "/api/ontos/account/address-book";
const operationId = "33333333-3333-4333-8333-333333333333";
const addressId = "44444444-4444-4444-8444-444444444444";
const profileId = "55555555-5555-4555-8555-555555555555";
const cookie = "staff.session=private; commerce-portal.session_token=customer";
const portalBook = {
  addresses: [
    {
      addressId,
      label: "Domov",
      postalAddress: {
        addressLine1: "Hlavní 1",
        city: "Praha",
        countryCode: "CZ",
        postalCode: "110 00",
      },
      purposes: ["BILLING", "DELIVERY"],
      revision: 1,
      source: "STOREFRONT",
    },
  ],
  defaults: { billing: addressId, delivery: addressId, revision: 2 },
};
const postalAddress = {
  addressLine1: "Hlavní 1",
  city: "Praha",
  countryCode: "CZ",
  postalCode: "110 00",
};
const addBody = {
  label: " Domov ",
  operation: "add",
  operationId,
  postalAddress: { ...postalAddress, addressLine2: " " },
  purposes: ["BILLING", "DELIVERY"],
};
const marketDirectory = {
  ...activeMarketCatalog,
  markets: activeMarketCatalog.markets.map((market) => ({
    ...market,
    jurisdictions: [{ code: "CZ", kind: "COUNTRY" }],
  })),
};
const form = (overrides: Partial<AddressFormValues> = {}): AddressFormValues => ({
  addressLine1: "Hlavní 1",
  addressLine2: "",
  billing: true,
  city: "Praha",
  countryCode: "CZ",
  delivery: true,
  label: "",
  postalCode: "110 00",
  ...overrides,
});

describe("customer address book model", () => {
  it("normalizes optional text and drops browser-selected identities", () => {
    const command = addressBookCommandInput({
      ...addBody,
      actor: "forged",
      partyId: "another-party",
      profileId: "another-profile",
    });
    expect(command).toEqual({
      label: "Domov",
      operation: "add",
      operationId,
      postalAddress,
      purposes: ["BILLING", "DELIVERY"],
    });
    expect(command && "profileId" in command).toBe(false);
    expect(
      addressBookCommandInput({
        label: " ",
        operation: "add",
        operationId,
        postalAddress,
        purposes: ["DELIVERY"],
      }),
    ).toEqual({
      operation: "add",
      operationId,
      postalAddress,
      purposes: ["DELIVERY"],
    });
  });
  it("rejects malformed commands and saved-address projections", () => {
    const malformedInputs: Schema.Json[] = [
      null,
      [],
      { ...addBody, operation: "setDefault" },
      { ...addBody, operationId: "not-a-uuid" },
      { ...addBody, purposes: [] },
      { ...addBody, purposes: ["BILLING", "BILLING"] },
      { ...addBody, postalAddress: { ...postalAddress, countryCode: "cz" } },
      { ...addBody, addressId, operation: "update", revision: 0 },
      { addressId, operation: "remove", operationId },
    ];
    for (const malformed of malformedInputs) {
      expect(addressBookCommandInput(malformed)).toBeNull();
    }
    expect(addressBookFromUnknown(portalBook)).toEqual(portalBook);
    expect(addressBookFromUnknown({ ...portalBook, defaults: { revision: -1 } })).toBeNull();
    expect(
      addressBookFromUnknown({
        ...portalBook,
        addresses: [{ ...portalBook.addresses[0], source: "LOCAL" }],
      }),
    ).toBeNull();
  });
  it("validates required fields, country availability and at least one use", () => {
    expect(validateAddressForm(form(), ["CZ"])).toEqual({});
    expect(
      validateAddressForm(
        form({
          addressLine1: " ",
          billing: false,
          city: "",
          countryCode: "DE",
          delivery: false,
          postalCode: "",
        }),
        ["CZ"],
      ),
    ).toEqual({
      addressLine1: "required",
      city: "required",
      countryCode: "invalidCountry",
      postalCode: "required",
      purposes: "purposeRequired",
    });
    expect(validateAddressForm(form({ countryCode: "" }), ["CZ"])).toEqual({
      countryCode: "required",
    });
    expect(validateAddressForm(form({ label: "x".repeat(301) }), ["CZ"])).toEqual({
      label: "tooLong",
    });
  });
});

describe("customer address book BFF", () => {
  let network: Awaited<ReturnType<typeof serveHttp>>;
  let calls: {
    readonly call: RouteCall;
    readonly ifMatch: string | null;
  }[];
  let answer: (call: RouteCall, request: Request) => Response;

  beforeEach(async () => {
    calls = [];
    answer = (call) => {
      switch (call.path) {
        case "/portal-account/addresses": {
          return Response.json(portalBook);
        }
        case "/portal-account/address-book/commands": {
          return Response.json({ outcome: "SAVED" });
        }
        case "/me": {
          return Response.json({ retailProfiles: [{ profileId, state: "ACTIVE" }] });
        }
        case `/retail-profiles/${profileId}/addresses`: {
          return Response.json(
            { address: portalBook.addresses[0], outcome: "ADDED" },
            { status: 201 },
          );
        }
        case `/retail-profiles/${profileId}/addresses/${addressId}`: {
          if (call.method === "DELETE") {
            return new Response(null, { status: 204 });
          }
          return Response.json({
            address: portalBook.addresses[0],
            clearedDefaults: [],
            outcome: "UPDATED",
          });
        }
        case `/retail-profiles/${profileId}/default-addresses/billing`: {
          return Response.json({
            defaults: { billingAddressId: addressId, revision: 3 },
            outcome: "SET",
          });
        }
        case `/retail-profiles/${profileId}/default-addresses/delivery`: {
          return Response.json({ defaults: { revision: 3 }, outcome: "SET" });
        }
        case "/catalog-reads/market-catalog": {
          return Response.json(marketDirectory);
        }
        case "/currency-aware/merchandise/records": {
          return Response.json({ market: catalogMarket, products: [], revision: 1 });
        }
        default: {
          return Response.json({ code: "unexpected_request", path: call.path }, { status: 404 });
        }
      }
    };
    network = await serveHttp(async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/shell-super-app-api/auth/oauth2/token") {
        return Response.json({ access_token: "storefront-test-token", expires_in: 3600 });
      }
      if (pathname.startsWith(`${STOREFRONT_API_PREFIX}/`)) {
        const call = await routeCallOf(request);
        calls.push({ call, ifMatch: request.headers.get("if-match") });
        return await edgeAnswer(answer(call, request));
      }
      return new Response(null, { status: 404 });
    });
    rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    stubStorefrontClient();
  });
  afterEach(async () => {
    try {
      await network.idle();
      await network.close();
    } finally {
      rstest.unstubAllEnvs();
    }
  });

  const request = async (
    method: "GET" | "POST",
    body?: Schema.Json,
    headers?: Record<string, string>,
  ) => {
    const url = `${network.origin}${routePath}`;
    const requestHeaders = new Headers({
      cookie,
      host: new URL(network.origin).host,
      "x-akros-market-locale": "cs",
    });
    if (method === "POST") {
      requestHeaders.set("content-type", "application/json");
      requestHeaders.set("origin", network.origin);
    }
    for (const [name, value] of Object.entries(headers ?? {})) {
      requestHeaders.set(name, value);
    }
    const serializedBody = body === undefined ? undefined : JSON.stringify(body);
    const init = (): RequestInit => {
      const result: RequestInit = { headers: new Headers(requestHeaders), method };
      if (serializedBody !== undefined) {
        result.body = serializedBody;
      }
      return result;
    };
    const context = nextRequest(url, init());
    try {
      const sent = new Request(url, init());
      return await context.run(() => (method === "POST" ? POST(sent) : GET(sent)));
    } finally {
      await context.close();
    }
  };
  const callsAt = (path: string) => calls.filter(({ call }) => call.path === path);

  it("reads the customer's own address book with only the portal session", async () => {
    const response = await request("GET");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ book: portalBook });
    const [call] = callsAt("/portal-account/addresses");
    expect(call?.call.method).toBe("GET");
    expect(call?.call.cookie).toBe("commerce-portal.session_token=customer");
  });

  it("forwards only whitelisted saved-address commands with their idempotency key", async () => {
    const added = await request("POST", addBody);
    const updated = await request("POST", {
      ...addBody,
      addressId,
      operation: "update",
      revision: 1,
    });
    const removed = await request("POST", {
      addressId,
      operation: "remove",
      operationId,
      revision: 1,
    });
    expect([added.status, updated.status, removed.status]).toEqual([200, 200, 200]);
    expect([await added.json(), await updated.json(), await removed.json()]).toEqual([
      { outcome: "SAVED" },
      { outcome: "SAVED" },
      { outcome: "SAVED" },
    ]);
    expect(callsAt("/me")).toHaveLength(3);
    const sent = calls.filter(({ call }) =>
      call.path.startsWith(`/retail-profiles/${profileId}/addresses`),
    );
    expect(sent).toHaveLength(3);
    expect(sent.map(({ call }) => call.method)).toEqual(["POST", "PATCH", "DELETE"]);
    expect(sent.map(({ call }) => call.idempotencyKey)).toEqual([
      operationId,
      operationId,
      operationId,
    ]);
    expect(sent.map(({ call }) => call.path)).toEqual([
      `/retail-profiles/${profileId}/addresses`,
      `/retail-profiles/${profileId}/addresses/${addressId}`,
      `/retail-profiles/${profileId}/addresses/${addressId}`,
    ]);
    expect(sent.map(({ call }) => call.cookie)).toEqual([
      "commerce-portal.session_token=customer",
      "commerce-portal.session_token=customer",
      "commerce-portal.session_token=customer",
    ]);
    expect(sent.map(({ ifMatch }) => ifMatch)).toEqual([null, '"1"', '"1"']);
    expect(sent[0]?.call.body).toEqual({
      label: "Domov",
      postalAddress,
      purposes: ["BILLING", "DELIVERY"],
    });
    expect(sent[1]?.call.body).toEqual({
      label: "Domov",
      postalAddress,
      purposes: ["BILLING", "DELIVERY"],
    });
    expect(sent[2]?.call.body).toBeUndefined();
  });

  it("rejects foreign origins, invalid payloads and countries outside the market before owner writes", async () => {
    const foreign = await request("POST", addBody, { origin: "https://other.example" });
    expect(foreign.status).toBe(403);
    const invalid = await request("POST", { ...addBody, purposes: [] });
    expect(invalid.status).toBe(400);
    const foreignCountry = await request("POST", {
      ...addBody,
      postalAddress: { ...postalAddress, countryCode: "DE" },
    });
    expect(foreignCountry.status).toBe(400);
    expect(
      calls.filter(({ call }) => call.path.startsWith(`/retail-profiles/${profileId}/addresses`)),
    ).toHaveLength(0);
  });

  it("sets the billing default through the bound retail profile at the read defaults revision", async () => {
    const response = await request("POST", {
      addressId,
      defaultsRevision: 2,
      operation: "setDefaultBilling",
      operationId,
    });
    expect(response.status).toBe(200);
    expect(callsAt("/me")).toHaveLength(1);
    const [sent] = callsAt(`/retail-profiles/${profileId}/default-addresses/billing`);
    expect(sent?.call.method).toBe("PUT");
    expect(sent?.call.idempotencyKey).toBe(operationId);
    expect(sent?.call.cookie).toBe("commerce-portal.session_token=customer");
    expect(sent?.call.body).toEqual({ addressId });
    expect(sent?.ifMatch).toBe('"2"');
  });

  it("maps sign-in and stale-address refusals to the storefront's public messages", async () => {
    answer = (call) =>
      call.path === "/portal-account/addresses"
        ? Response.json({ code: "no_session" }, { status: 401 })
        : Response.json({ outcome: "SAVED" });
    const anonymous = await request("GET");
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ message: expect.any(String) });

    answer = (call) => {
      if (call.path === "/me") {
        return Response.json({ retailProfiles: [{ profileId, state: "ACTIVE" }] });
      }
      if (call.path === `/retail-profiles/${profileId}/addresses`) {
        return Response.json({ code: "conflict" }, { status: 409 });
      }
      return Response.json({ outcome: "SAVED" });
    };
    const conflict = await request("POST", addBody);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ message: expect.any(String) });
  });
});
