import "server-only";
import { StorefrontCounterpartyAccessListResponseSchema } from "@app/commerce-storefront-api-contracts/counterparty-access";
import { StorefrontMeReadResponseSchema } from "@app/commerce-storefront-api-contracts/me";
import { flow, Option, Schema } from "effect";
import { portalCookie, requestPortal } from "./account";
import { storefrontRead } from "./gateway";

const decodeSubjects = Schema.decodeUnknownOption(StorefrontMeReadResponseSchema, {
  onExcessProperty: "error",
});
const isGrants = Schema.is(StorefrontCounterpartyAccessListResponseSchema);

/** /me states current memberships, never a selected employer, even for one membership. */
export const visibleCompanies = flow(decodeSubjects, Option.getOrNull, (subjects) => {
  if (subjects === null || !("counterparties" in subjects)) {
    return null;
  }
  return subjects.counterparties.filter(
    ({ permissions, state }) =>
      state === "ACTIVE" && permissions.includes("counterparty.profile.read"),
  );
});

export const readCompanies = async () => {
  const { cookie, origin } = await requestPortal();
  const shopper = { cookie: portalCookie(cookie), origin };
  const visible = visibleCompanies(await storefrontRead("/me", undefined, { shopper }));
  if (visible === null) {
    return null;
  }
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
