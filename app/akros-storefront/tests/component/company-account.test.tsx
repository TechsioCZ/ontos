import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Option, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { CompanyAccount } from "@/features/account/company-account";
import type {
  CompanyAccessGrant,
  HeldCompanyPermission,
  CompanyProfile,
  CompanySummary,
} from "@/ontos/company-account-model";
import type { AddressBook } from "@/ontos/address-book-model";
import { renderStorefront as render } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

const counterpartyId = "11111111-1111-4111-8111-111111111111";
const profileId = "22222222-2222-4222-8222-222222222222";
const principalId = "33333333-3333-4333-8333-333333333333";
const grantId = "44444444-4444-4444-8444-444444444444";
const newPrincipalId = "55555555-5555-4555-8555-555555555555";
const contactPointId = "66666666-6666-4666-8666-666666666666";
const invitationId = "77777777-7777-4777-8777-777777777777";
const addressId = "88888888-8888-4888-8888-888888888888";

const activeGrant: CompanyAccessGrant = {
  grantId,
  permission: "counterparty.profile.read",
  principalId,
  scope: "COUNTERPARTY",
  state: "ACTIVE",
};
const profile: CompanyProfile = {
  completeness: "FULL",
  counterpartyId,
  profileId,
  revision: 1,
  state: "ACTIVE",
  unavailableSections: [],
};
const book: AddressBook = {
  addresses: [
    {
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
      source: "STOREFRONT",
    },
  ],
  defaults: { revision: 1 },
};
const company = (permissions: readonly HeldCompanyPermission[]): CompanySummary => ({
  companyId: "25579126",
  counterpartyId,
  name: "První čestná s.r.o.",
  permissions,
  profileId,
});
const allPermissions: readonly HeldCompanyPermission[] = [
  "counterparty.profile.read",
  "counterparty.cart.read",
  "counterparty.access.read",
  "counterparty.access.manage",
  "counterparty.address_book.use",
  "counterparty.address_book.manage",
];
const RequestBodySchema = Schema.Struct({
  contactPointId: Schema.optionalKey(Schema.String),
  contactPointRevision: Schema.optionalKey(Schema.Number),
  counterpartyId: Schema.String,
  grantId: Schema.optionalKey(Schema.String),
  invitationId: Schema.optionalKey(Schema.String),
  operation: Schema.String,
  operationId: Schema.optionalKey(Schema.String),
  permission: Schema.optionalKey(Schema.String),
  permissions: Schema.optionalKey(Schema.Array(Schema.String)),
  principalId: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.Number),
  scope: Schema.optionalKey(Schema.String),
});
type RequestBody = typeof RequestBodySchema.Type;
const decodeBody = Schema.decodeUnknownOption(RequestBodySchema);
const input = (id: string) => {
  const element = document.querySelector<HTMLInputElement>(`#${id}`);
  if (element === null) {
    throw new Error(`Missing ${id}`);
  }
  return element;
};

describe("company account UI", () => {
  let network: Awaited<ReturnType<typeof serveHttp>>;
  let grants: CompanyAccessGrant[];
  let requests: { readonly body: RequestBody | null; readonly path: string }[];

  beforeEach(async () => {
    grants = [activeGrant];
    requests = [];
    network = await serveHttp(async (request) => {
      const url = new URL(request.url);
      const raw: unknown =
        request.method === "POST" ? await request.json().catch(() => null) : null;
      const body = request.method === "POST" ? Option.getOrNull(decodeBody(raw)) : null;
      requests.push({ body, path: url.pathname });
      if (url.pathname === "/api/ontos/account/company/access") {
        if (request.method === "GET") {
          return Response.json({ grants });
        }
        if (body?.operation === "revoke") {
          grants = grants.filter((entry) => entry.grantId !== body.grantId);
          return Response.json({ outcome: "REVOKED" });
        }
        if (body?.operation === "grant") {
          const added: CompanyAccessGrant = {
            grantId: "99999999-9999-4999-8999-999999999999",
            permission: "counterparty.profile.read",
            principalId: body.principalId ?? "",
            scope: "COUNTERPARTY",
            state: "ACTIVE",
          };
          grants = [...grants, added];
          return Response.json({ grant: added, outcome: "APPLIED" });
        }
      }
      if (url.pathname === "/api/ontos/account/company/invitations") {
        if (body?.operation === "create") {
          return Response.json({
            delivery: { state: "NOT_OBSERVED" },
            invitation: {
              createdAt: "2026-12-28T08:00:00.000Z",
              expiresAt: "2026-12-31T08:00:00.000Z",
              invitationId,
              permissions: body.permissions,
              revision: 1,
              scope: body.scope,
              state: "PENDING",
            },
            outcome: "CREATED",
          });
        }
        if (body?.operation === "revoke") {
          return Response.json({ outcome: "REVOKED" });
        }
      }
      return new Response("Not found", { status: 404 });
    });
    browserAt(network.origin);
  });

  afterEach(async () => {
    cleanup();
    await network.idle();
    await network.close();
  });

  it("shows the company profile, removes a grant and adds a permission for a principal", async () => {
    const user = userEvent.setup();
    render(
      <CompanyAccount
        addressBook={{ initial: { book, state: "ready" } }}
        company={company(allPermissions)}
        grants={{ grants, state: "ready" }}
        profile={profile}
      />,
    );
    expect(screen.getByText("Aktivní")).toBeTruthy();
    expect(screen.getByText("Čtení košíku")).toBeTruthy();
    const invitation = within(screen.getByRole("group", { name: "Oprávnění v pozvánce" }));
    expect(invitation.getByRole("checkbox", { name: "Čtení profilu" })).toBeTruthy();
    expect(invitation.queryByRole("checkbox", { name: "Čtení košíku" })).toBeNull();
    expect(document.querySelector("[data-account-address]")?.textContent).toContain("Skladová 10");
    expect(screen.getByText(principalId)).toBeTruthy();

    const userCard = document.querySelector<HTMLElement>(`[data-company-user="${principalId}"]`);
    if (userCard === null) {
      throw new TypeError("Missing user card");
    }
    await user.click(within(userCard).getByRole("button", { name: "Odebrat" }));
    await waitFor(() => expect(screen.getByText("Oprávnění bylo odebráno.")).toBeTruthy());
    expect(document.querySelector(`[data-company-user="${principalId}"]`)).toBeNull();
    const revoke = requests.find((entry) => entry.body?.operation === "revoke");
    expect(revoke?.body).toMatchObject({ grantId, operation: "revoke" });
    expect(revoke?.body?.operationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );

    await user.type(input("company-grant-principal"), newPrincipalId);
    await user.click(screen.getByRole("button", { name: "Udělit oprávnění" }));
    await waitFor(() => expect(screen.getByText("Oprávnění bylo uloženo.")).toBeTruthy());
    expect(document.querySelector(`[data-company-user="${newPrincipalId}"]`)).not.toBeNull();
    const grant = requests.find((entry) => entry.body?.operation === "grant");
    expect(grant?.body).toMatchObject({
      counterpartyId,
      operation: "grant",
      permission: "counterparty.profile.read",
      principalId: newPrincipalId,
      scope: "COUNTERPARTY",
    });
  });

  it("drops the previous company's addresses, colleagues and drafts when switching companies", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <CompanyAccount
        addressBook={{ initial: { book, state: "ready" } }}
        company={company(allPermissions)}
        grants={{ grants, state: "ready" }}
        profile={profile}
      />,
    );
    await user.type(input("company-invitation-contact-point"), contactPointId);
    await user.type(input("company-grant-principal"), newPrincipalId);
    expect(screen.getByText(principalId)).toBeTruthy();
    expect(document.querySelector("[data-account-address]")?.textContent).toContain("Skladová 10");
    const next = {
      ...company(allPermissions),
      counterpartyId: crypto.randomUUID(),
      name: "Druhá čestná s.r.o.",
      profileId: crypto.randomUUID(),
    };
    rerender(
      <CompanyAccount
        addressBook={{ initial: { book: { ...book, addresses: [] }, state: "ready" } }}
        company={next}
        grants={{ grants: [], state: "ready" }}
        profile={{ ...profile, counterpartyId: next.counterpartyId, profileId: next.profileId }}
      />,
    );
    expect(screen.getByText(next.name)).toBeTruthy();
    expect(screen.queryByText(principalId)).toBeNull();
    expect(document.querySelector("[data-account-address]")).toBeNull();
    expect(input("company-grant-principal").value).toBe("");
    expect(input("company-invitation-contact-point").value).toBe("");
    expect(requests).toEqual([]);
  });

  it("removes the previous list when the same company's access list is no longer available", () => {
    const { rerender } = render(
      <CompanyAccount
        addressBook={{ state: "forbidden" }}
        company={company(["counterparty.profile.read", "counterparty.access.read"])}
        grants={{ grants, state: "ready" }}
        profile={profile}
      />,
    );
    expect(screen.getByText(principalId)).toBeTruthy();
    rerender(
      <CompanyAccount
        addressBook={{ state: "forbidden" }}
        company={company(["counterparty.profile.read"])}
        grants={{ state: "forbidden" }}
        profile={profile}
      />,
    );
    expect(screen.queryByText(principalId)).toBeNull();
    expect(screen.getByText("Uživatele a oprávnění firmy nemáte oprávnění zobrazit.")).toBeTruthy();
  });

  it("hides address and permission management without the matching permissions", () => {
    render(
      <CompanyAccount
        addressBook={{ initial: { book, state: "ready" } }}
        company={company([
          "counterparty.profile.read",
          "counterparty.access.read",
          "counterparty.address_book.use",
        ])}
        grants={{ grants, state: "ready" }}
        profile={profile}
      />,
    );
    expect(screen.queryByRole("button", { name: "Přidat adresu" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Udělit oprávnění" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Odebrat" })).toBeNull();
    expect(screen.getByText("Uživatele a oprávnění můžete jen zobrazit.")).toBeTruthy();
    expect(
      screen.getByText(
        "Firemní adresy můžete jen zobrazit. Pro jejich úpravu potřebujete oprávnění spravovat adresy.",
      ),
    ).toBeTruthy();
  });

  it("creates and revokes an invitation for a contact point", async () => {
    const user = userEvent.setup();
    render(
      <CompanyAccount
        addressBook={{ state: "forbidden" }}
        company={company(allPermissions)}
        grants={{ grants, state: "ready" }}
        profile={profile}
      />,
    );
    await user.type(input("company-invitation-contact-point"), contactPointId);
    await user.click(screen.getByRole("button", { name: "Vytvořit pozvánku" }));
    await waitFor(() => expect(screen.getByText("Pozvánka byla vytvořena.")).toBeTruthy());
    const created = requests.find((entry) => entry.body?.operation === "create");
    expect(created?.body).toMatchObject({
      contactPointId,
      contactPointRevision: 1,
      counterpartyId,
      operation: "create",
      permissions: ["counterparty.profile.read"],
      scope: "COUNTERPARTY",
    });
    expect(document.querySelector(`[data-company-invitation="${invitationId}"]`)).not.toBeNull();

    await user.click(screen.getByRole("button", { name: "Zrušit pozvánku" }));
    await waitFor(() => expect(screen.getByText("Pozvánka byla zrušena.")).toBeTruthy());
    const revoked = requests.find((entry) => entry.body?.operation === "revoke");
    expect(revoked?.body).toMatchObject({
      counterpartyId,
      invitationId,
      operation: "revoke",
      revision: 1,
      scope: "COUNTERPARTY",
    });
    expect(screen.queryByRole("button", { name: "Odeslat znovu" })).toBeNull();
  });
});
