import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import type { Schema } from "effect";
import { nextRequest } from "../support/next-request";
import { serveHttp } from "../support/http";
import { stubStorefrontClient } from "../support/owner-relay";
import { activeMarketCatalog, catalogMarket } from "../support/active-market-catalog";
import { storefrontApiDouble } from "../support/storefront-api";
import type { RouteCall } from "../support/storefront-api";
import { GET as accessGet, POST as accessPost } from "@/app/api/ontos/account/company/access/route";
import {
  GET as addressBookGet,
  POST as addressBookPost,
} from "@/app/api/ontos/account/company/address-book/route";
import { POST as invitationPost } from "@/app/api/ontos/account/company/invitations/route";

const counterpartyId = "11111111-1111-4111-8111-111111111111";
const profileId = "22222222-2222-4222-8222-222222222222";
const principalId = "33333333-3333-4333-8333-333333333333";
const grantId = "44444444-4444-4444-8444-444444444444";
const addressId = "55555555-5555-4555-8555-555555555555";
const contactPointId = "66666666-6666-4666-8666-666666666666";
const invitationId = "77777777-7777-4777-8777-777777777777";
const operationId = "88888888-8888-4888-8888-888888888888";
const cookie = "staff.session=private; commerce-portal.session_token=company";
const createdAt = "2026-12-28T08:00:00.000Z";
const expiresAt = "2026-12-31T08:00:00.000Z";
const marketDirectory = {
  ...activeMarketCatalog,
  markets: activeMarketCatalog.markets.map((market) => ({
    ...market,
    jurisdictions: [{ code: "CZ", kind: "COUNTRY" }],
  })),
};
const grant = {
  grantId,
  permission: "counterparty.profile.read",
  principalId,
  scope: "COUNTERPARTY",
  state: "ACTIVE",
};
const modernAddress = {
  addressId,
  label: "Sklad",
  postalAddress: {
    addressLine1: "Skladová 10",
    city: "Brno",
    countryCode: "CZ",
    postalCode: "602 00",
  },
  purposes: ["BILLING", "DELIVERY"],
  revision: 1,
  source: "COMMERCE",
};
const invitation = {
  createdAt,
  expiresAt,
  invitationId,
  permissions: ["counterparty.profile.read"],
  revision: 1,
  scope: "COUNTERPARTY",
  state: "PENDING",
};

interface AnswerState {
  readonly fail: ((call: RouteCall) => Response | null) | null;
  readonly permissions: readonly string[];
}

const answerStorefront = (call: RouteCall, state: AnswerState): Response => {
  const refused = state.fail?.(call);
  if (refused !== null && refused !== undefined) {
    return refused;
  }
  const base = `/counterparties/${counterpartyId}`;
  const suffix = call.path.startsWith(base) ? call.path.slice(base.length) : call.path;
  switch (`${call.method} ${suffix}`) {
    case "GET /me": {
      return Response.json({
        counterparties: [
          { counterpartyId, permissions: state.permissions, profileId, state: "ACTIVE" },
        ],
      });
    }
    case "GET /access-grants": {
      return Response.json({ grants: [grant] });
    }
    case "POST /access-grants": {
      return Response.json({ grant, outcome: "APPLIED" }, { status: 201 });
    }
    case `DELETE /access-grants/${grantId}`: {
      return new Response(null, { status: 204 });
    }
    case `GET /profiles/${profileId}/addresses`: {
      return Response.json({ addresses: [modernAddress] });
    }
    case `GET /profiles/${profileId}/default-addresses`: {
      return Response.json({ defaults: { billingAddressId: addressId, revision: 2 } });
    }
    case `POST /profiles/${profileId}/addresses`: {
      return Response.json({ address: modernAddress, outcome: "ADDED" }, { status: 201 });
    }
    case `DELETE /profiles/${profileId}/addresses/${addressId}`: {
      return new Response(null, { status: 204 });
    }
    case `DELETE /profiles/${profileId}/default-addresses/billing`: {
      return new Response(null, { status: 204 });
    }
    case "POST /invitations": {
      return Response.json(
        { delivery: { state: "NOT_OBSERVED" }, invitation, notices: [], outcome: "CREATED" },
        { status: 201 },
      );
    }
    case `POST /invitations/${invitationId}/deliveries`: {
      return Response.json(
        {
          delivery: { observedAt: createdAt, state: "PROVIDER_ACCEPTED" },
          invitation: { ...invitation, revision: 2 },
          notices: [],
          outcome: "RESENT",
        },
        { status: 201 },
      );
    }
    case `DELETE /invitations/${invitationId}`: {
      return new Response(null, { status: 204 });
    }
    case "POST /catalog-reads/market-catalog": {
      return Response.json(marketDirectory);
    }
    case "POST /currency-aware/merchandise/records": {
      return Response.json({ market: catalogMarket, products: [], revision: 1 });
    }
    default: {
      return Response.json({ code: "unexpected_request", path: call.path }, { status: 404 });
    }
  }
};

describe("company account BFF", () => {
  let network: Awaited<ReturnType<typeof serveHttp>>;
  let permissions: string[];
  let calls: { readonly call: RouteCall; readonly ifMatch: string | null; readonly url: string }[];
  let fail: ((call: RouteCall) => Response | null) | null;

  beforeEach(async () => {
    permissions = [
      "counterparty.profile.read",
      "counterparty.access.read",
      "counterparty.access.manage",
      "counterparty.address_book.use",
      "counterparty.address_book.manage",
    ];
    calls = [];
    fail = null;
    network = await serveHttp(
      storefrontApiDouble((call, request) => {
        calls.push({ call, ifMatch: request.headers.get("if-match"), url: request.url });
        return answerStorefront(call, { fail, permissions });
      }),
    );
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

  const send = async (
    handler: (request: Request) => Promise<Response>,
    {
      body,
      headers,
      method = "GET",
      route,
    }: {
      readonly body?: Schema.Json;
      readonly headers?: Record<string, string>;
      readonly method?: "GET" | "POST";
      readonly route: string;
    },
  ) => {
    const url = `${network.origin}${route}`;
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
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const init = (): RequestInit => {
      const request: RequestInit = { headers: new Headers(requestHeaders), method };
      if (serialized !== undefined) {
        request.body = serialized;
      }
      return request;
    };
    const context = nextRequest(url, init());
    try {
      const request = new Request(url, init());
      return await context.run(() => handler(request));
    } finally {
      await context.close();
    }
  };

  const callsAt = (path: string) => calls.filter(({ call }) => call.path === path);

  it("lists access grants only with counterparty.access.read for an active company", async () => {
    const response = await send(accessGet, {
      route: `/api/ontos/account/company/access?counterpartyId=${counterpartyId}`,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ grants: [grant] });
    expect(callsAt("/me")).toHaveLength(1);
    const [list] = callsAt(`/counterparties/${counterpartyId}/access-grants`);
    expect(list?.call.cookie).toBe("commerce-portal.session_token=company");
    expect(list?.call.origin).toBe(network.origin);

    permissions = ["counterparty.profile.read"];
    const forbidden = await send(accessGet, {
      route: `/api/ontos/account/company/access?counterpartyId=${counterpartyId}`,
    });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ message: expect.any(String) });
    expect(callsAt(`/counterparties/${counterpartyId}/access-grants`)).toHaveLength(1);
  });

  it("forwards a whitelisted access grant and revocation with their idempotency keys", async () => {
    const response = await send(accessPost, {
      body: {
        counterpartyId,
        operation: "grant",
        operationId,
        permission: "counterparty.profile.read",
        principalId,
        scope: "COUNTERPARTY",
      },
      method: "POST",
      route: "/api/ontos/account/company/access",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ grant, outcome: "APPLIED" });
    const granted = callsAt(`/counterparties/${counterpartyId}/access-grants`).find(
      ({ call }) => call.method === "POST",
    );
    expect(granted?.call.body).toEqual({
      permission: "counterparty.profile.read",
      principalId,
      scope: "COUNTERPARTY",
    });
    expect(granted?.call.idempotencyKey).toBe(operationId);
    expect(granted?.call.cookie).toBe("commerce-portal.session_token=company");

    const revokeId = "99999999-9999-4999-8999-999999999999";
    const revoked = await send(accessPost, {
      body: {
        counterpartyId,
        grantId,
        operation: "revoke",
        operationId: revokeId,
      },
      method: "POST",
      route: "/api/ontos/account/company/access",
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ outcome: "REVOKED" });
    const [deleted] = callsAt(`/counterparties/${counterpartyId}/access-grants/${grantId}`);
    expect(deleted?.call.method).toBe("DELETE");
    expect(deleted?.call.idempotencyKey).toBe(revokeId);
    expect(deleted?.call.body).toBeUndefined();
  });

  it("refuses access changes without counterparty.access.manage before calling the owner", async () => {
    permissions = [
      "counterparty.profile.read",
      "counterparty.access.read",
      "counterparty.address_book.use",
    ];
    const response = await send(accessPost, {
      body: {
        counterpartyId,
        operation: "grant",
        operationId,
        permission: "counterparty.profile.read",
        principalId,
        scope: "COUNTERPARTY",
      },
      method: "POST",
      route: "/api/ontos/account/company/access",
    });
    expect(response.status).toBe(403);
    expect(callsAt(`/counterparties/${counterpartyId}/access-grants`)).toHaveLength(0);
    const foreign = await send(accessPost, {
      body: {
        counterpartyId,
        operation: "grant",
        operationId,
        permission: "counterparty.profile.read",
        principalId,
        scope: "COUNTERPARTY",
      },
      headers: { origin: "https://other.example" },
      method: "POST",
      route: "/api/ontos/account/company/access",
    });
    expect(foreign.status).toBe(403);
    const invalid = await send(accessPost, {
      body: {
        counterpartyId,
        operation: "grant",
        operationId,
        permission: "counterparty.purchase.submit",
        principalId,
        scope: "COUNTERPARTY",
      },
      method: "POST",
      route: "/api/ontos/account/company/access",
    });
    expect(invalid.status).toBe(400);
  });

  it("reads and normalizes the shared company address book at the verified profile", async () => {
    const response = await send(addressBookGet, {
      route: `/api/ontos/account/company/address-book?counterpartyId=${counterpartyId}`,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      book: {
        addresses: [
          {
            addressId,
            label: "Sklad",
            postalAddress: modernAddress.postalAddress,
            purposes: ["BILLING", "DELIVERY"],
            revision: 1,
            source: "STOREFRONT",
          },
        ],
        defaults: { billing: addressId, revision: 2 },
      },
    });
    expect(
      callsAt(`/counterparties/${counterpartyId}/profiles/${profileId}/addresses`),
    ).toHaveLength(1);
    expect(
      callsAt(`/counterparties/${counterpartyId}/profiles/${profileId}/default-addresses`),
    ).toHaveLength(1);
    expect(callsAt("/me")).toHaveLength(1);
  });

  it("forwards only managed company address changes with profile, revision and idempotency", async () => {
    const postalAddress = {
      addressLine1: "Skladová 10",
      city: "Brno",
      countryCode: "CZ",
      postalCode: "602 00",
    };
    const added = await send(addressBookPost, {
      body: {
        counterpartyId,
        label: "Sklad",
        operation: "add",
        operationId,
        postalAddress,
        purposes: ["BILLING"],
      },
      method: "POST",
      route: "/api/ontos/account/company/address-book",
    });
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual({ outcome: "SAVED" });
    const created = callsAt(
      `/counterparties/${counterpartyId}/profiles/${profileId}/addresses`,
    ).find(({ call }) => call.method === "POST");
    expect(created?.call.body).toEqual({
      label: "Sklad",
      postalAddress,
      purposes: ["BILLING"],
    });
    expect(created?.call.idempotencyKey).toBe(operationId);

    const removed = await send(addressBookPost, {
      body: {
        addressId,
        counterpartyId,
        operation: "remove",
        operationId,
        revision: 2,
      },
      method: "POST",
      route: "/api/ontos/account/company/address-book",
    });
    expect(removed.status).toBe(200);
    const deleted = callsAt(
      `/counterparties/${counterpartyId}/profiles/${profileId}/addresses/${addressId}`,
    ).find(({ call }) => call.method === "DELETE");
    expect(deleted?.ifMatch).toBe('"2"');
    expect(deleted?.call.idempotencyKey).toBe(operationId);
    expect(deleted?.call.body).toBeUndefined();

    const cleared = await send(addressBookPost, {
      body: {
        counterpartyId,
        defaultsRevision: 2,
        operation: "clearDefaultBilling",
        operationId,
      },
      method: "POST",
      route: "/api/ontos/account/company/address-book",
    });
    expect(cleared.status).toBe(200);
    const clearedDefault = callsAt(
      `/counterparties/${counterpartyId}/profiles/${profileId}/default-addresses/billing`,
    ).find(({ call }) => call.method === "DELETE");
    expect(clearedDefault?.ifMatch).toBe('"2"');
    expect(clearedDefault?.call.idempotencyKey).toBe(operationId);

    permissions = ["counterparty.profile.read", "counterparty.address_book.use"];
    const readOnly = await send(addressBookPost, {
      body: {
        addressId,
        counterpartyId,
        operation: "remove",
        operationId,
        revision: 2,
      },
      method: "POST",
      route: "/api/ontos/account/company/address-book",
    });
    expect(readOnly.status).toBe(403);
  });

  it("creates, resends and revokes invitations with the edge contract and revision header", async () => {
    const created = await send(invitationPost, {
      body: {
        contactPointId,
        contactPointRevision: 1,
        counterpartyId,
        expiresAt,
        operation: "create",
        operationId,
        permissions: ["counterparty.profile.read"],
        scope: "COUNTERPARTY",
      },
      method: "POST",
      route: "/api/ontos/account/company/invitations",
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({
      delivery: { state: "NOT_OBSERVED" },
      invitation,
      outcome: "CREATED",
    });
    const [createdCall] = callsAt(`/counterparties/${counterpartyId}/invitations`);
    expect(createdCall?.call.body).toEqual({
      contactPoint: { contactPointId, revision: 1 },
      expiresAt,
      permissions: ["counterparty.profile.read"],
      scope: "COUNTERPARTY",
    });
    expect(createdCall?.call.idempotencyKey).toBe(operationId);

    const resendId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const resent = await send(invitationPost, {
      body: {
        counterpartyId,
        invitationId,
        operation: "resend",
        operationId: resendId,
        revision: 1,
        scope: "COUNTERPARTY",
      },
      method: "POST",
      route: "/api/ontos/account/company/invitations",
    });
    expect(resent.status).toBe(200);
    expect(await resent.json()).toEqual({
      delivery: { observedAt: createdAt, state: "PROVIDER_ACCEPTED" },
      invitation: { ...invitation, revision: 2 },
      outcome: "RESENT",
    });
    const [resendCall] = callsAt(
      `/counterparties/${counterpartyId}/invitations/${invitationId}/deliveries`,
    );
    expect(resendCall?.call.method).toBe("POST");
    expect(resendCall?.call.idempotencyKey).toBe(resendId);
    expect(resendCall?.ifMatch).toBe('"1"');
    expect(new URL(resendCall?.url ?? "").searchParams.get("scope")).toBe("COUNTERPARTY");

    const revokeId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const revoked = await send(invitationPost, {
      body: {
        counterpartyId,
        invitationId,
        operation: "revoke",
        operationId: revokeId,
        revision: 2,
        scope: "COUNTERPARTY",
      },
      method: "POST",
      route: "/api/ontos/account/company/invitations",
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ outcome: "REVOKED" });
    const [revokeCall] = callsAt(`/counterparties/${counterpartyId}/invitations/${invitationId}`);
    expect(revokeCall?.call.method).toBe("DELETE");
    expect(revokeCall?.call.idempotencyKey).toBe(revokeId);
    expect(revokeCall?.ifMatch).toBe('"2"');
    expect(new URL(revokeCall?.url ?? "").searchParams.get("scope")).toBe("COUNTERPARTY");
  });

  it("maps owner refusals and rejects invalid invitation dates and unauthorized companies", async () => {
    fail = (call) =>
      call.path === `/counterparties/${counterpartyId}/invitations` && call.method === "POST"
        ? Response.json({ code: "ACTION_INVALID_INPUT" }, { status: 422 })
        : null;
    const invalid = await send(invitationPost, {
      body: {
        contactPointId,
        contactPointRevision: 1,
        counterpartyId,
        expiresAt,
        operation: "create",
        operationId,
        permissions: ["counterparty.profile.read"],
        scope: "COUNTERPARTY",
      },
      method: "POST",
      route: "/api/ontos/account/company/invitations",
    });
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toEqual({ message: expect.any(String) });

    fail = null;
    permissions = [
      "counterparty.profile.read",
      "counterparty.access.read",
      "counterparty.access.manage",
      "counterparty.address_book.use",
    ];
    const malformed = await send(invitationPost, {
      body: {
        contactPointId,
        contactPointRevision: 1,
        counterpartyId,
        expiresAt: "not-a-date",
        operation: "create",
        operationId,
        permissions: ["counterparty.profile.read"],
        scope: "COUNTERPARTY",
      },
      method: "POST",
      route: "/api/ontos/account/company/invitations",
    });
    expect(malformed.status).toBe(400);
    const noCompany = await send(accessGet, {
      route:
        "/api/ontos/account/company/access?counterpartyId=cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    });
    expect(noCompany.status).toBe(403);
  });
});
