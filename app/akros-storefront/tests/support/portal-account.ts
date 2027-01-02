import type { Schema } from "effect";

/** The edge's `GET /portal-account` for an admitted customer: a retail one, or the buyer of `company`. */
export const portalAccountAnswer = (company: Schema.JsonObject | null = null) => {
  const account = {
    email: "customer@example.test",
    id: "customer",
    name: "Customer",
    partyId: "party",
    tenantId: "tenant",
  };
  return Response.json({
    account: company === null ? account : { ...account, company },
    state: "authenticated",
  });
};

/** A usable company as Commerce states it to its own buyer. */
export const activeCompany = {
  companyId: "25579126",
  counterpartyId: "11111111-1111-4111-8111-111111111111",
  name: "První čestná s.r.o.",
  partyId: "company-party",
  permissions: ["counterparty.profile.read", "counterparty.access.read"],
  profileId: "22222222-2222-4222-8222-222222222222",
  state: "ACTIVE",
};
