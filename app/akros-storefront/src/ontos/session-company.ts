import "server-only";
import { cache } from "react";
import { getBrandId } from "@/brand/market-policy";
import { portalCookie, readAccount, requestPortal } from "./account";
import type { ActiveCompany, CustomerAccount } from "./account";
import { isDetached } from "./detached";

export type SessionCompany = ActiveCompany;

/** The company an admitted account buys for; `"unavailable"` when Commerce cannot name exactly one usable company. */
export const companyOf = (
  account: CustomerAccount | null,
): SessionCompany | "unavailable" | null => {
  const company = getBrandId() === "akros" ? account?.company : undefined;
  if (company === undefined) {
    return null;
  }
  return company.state === "ACTIVE" ? company : "unavailable";
};

/** Whose order a signed-in customer places: a company's belongs to the company, whose ERP customer it is. */
export const orderPartyOf = (account: CustomerAccount | null): string | undefined => {
  const company = companyOf(account);
  return company === null || company === "unavailable" ? account?.partyId : company.partyId;
};

/**
 * The company the signed-in visitor buys for, read once per render. A guest asks no owner, and a failed read throws: a
 * company's buyer is never shown the retail shop in its place. Shared work has no visitor, so it has no company.
 */
export const readSessionCompany = cache(
  async (): Promise<SessionCompany | "unavailable" | null> => {
    if (isDetached() || getBrandId() !== "akros") {
      return null;
    }
    const { cookie, origin } = await requestPortal();
    return portalCookie(cookie) === "" ? null : companyOf(await readAccount(origin, cookie));
  },
);

export const isBusinessSession = async (): Promise<boolean> => {
  const company = await readSessionCompany();
  return company !== null && company !== "unavailable";
};
