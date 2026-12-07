import type { PortalRequestOptions } from "./account";
import "server-only";
import { headers } from "next/headers";
import { portalRequest } from "./account";
import { OntosError } from "./gateway";
import { isCustomerProfile } from "./profile-model";
import type { CustomerProfile } from "./profile-model";

/** The commerce owner alone resolves the admitted session's Party and invokes Party Registry. */
const profileResponse = async (response: Response) => {
  if (!response.ok) {
    throw new OntosError("Customer profile owner refused the request", response.status);
  }
  const value: unknown = await response.json();
  if (!isCustomerProfile(value)) {
    throw new Error("Customer profile response is malformed");
  }
  return value;
};

export const readCustomerProfile = async (
  origin?: string,
  cookie?: string | null,
  options: PortalRequestOptions = {},
) => {
  let requestOrigin = origin;
  let requestCookie = cookie ?? null;
  if (requestOrigin === undefined) {
    const requestHeaders = await headers();
    const host = requestHeaders.get("host");
    if (host === null || host === "") {
      throw new Error("Storefront request host is missing");
    }
    const protocol =
      host.startsWith("localhost:") || host.startsWith("127.0.0.1:") ? "http" : "https";
    requestOrigin = `${protocol}://${host}`;
    requestCookie = requestHeaders.get("cookie");
  }
  return {
    profile: await profileResponse(
      await portalRequest(
        "/customer-profile",
        requestOrigin,
        requestCookie,
        undefined,
        undefined,
        options,
      ),
    ),
  };
};

export const saveCustomerProfile = async (
  origin: string,
  cookie: string | null,
  input: CustomerProfile,
  options: PortalRequestOptions = {},
) =>
  await profileResponse(
    await portalRequest("/customer-profile", origin, cookie, input, undefined, options),
  );
