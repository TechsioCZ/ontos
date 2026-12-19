import "server-only";
import { StorefrontCounterpartyAccessListResponseSchema } from "@app/commerce-storefront-api-contracts/counterparty-access";
import { StorefrontMeReadResponseSchema } from "@app/commerce-storefront-api-contracts/me";
import { Schema } from "effect";
import { portalCookie, requestPortal } from "./account";
import { storefrontRead } from "./gateway";

const isSubjects = Schema.is(StorefrontMeReadResponseSchema);
const isGrants = Schema.is(StorefrontCounterpartyAccessListResponseSchema);

/** Neither the browser nor an account URL may select someone else's company. */
export const readCompanies = async () => {
  const { cookie, origin } = await requestPortal();
  const shopper = { cookie: portalCookie(cookie), origin };
  const subjects: unknown = await storefrontRead("/me", undefined, { shopper });
  if (!isSubjects(subjects) || !("counterparties" in subjects)) {
    return null;
  }
  const visible = subjects.counterparties.filter(
    ({ permissions, state }) =>
      state === "ACTIVE" && permissions.includes("counterparty.profile.read"),
  );
  return await Promise.all(
    visible.map(async ({ counterpartyId, permissions }) => {
      if (!permissions.includes("counterparty.access.read")) {
        return { counterpartyId, users: null };
      }
      const result: unknown = await storefrontRead(
        `/counterparties/${counterpartyId}/access-grants`,
        undefined,
        { shopper },
      );
      if (!isGrants(result)) {
        return { counterpartyId, users: null };
      }
      const users = new Set<string>();
      for (const grant of result.grants) {
        if (grant.state === "ACTIVE" && grant.permission === "counterparty.profile.read") {
          users.add(grant.principalId);
        }
      }
      return { counterpartyId, users: [...users] };
    }),
  );
};
