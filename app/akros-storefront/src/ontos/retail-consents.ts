import "server-only";
import { StorefrontMeReadResponseSchema } from "@app/commerce-storefront-api-contracts/me";
import { Effect, Option, Schema } from "effect";
import { appendPortalCookies, portalCookie, portalSetCookies, requestPortal } from "./account";
import type { PortalRequestOptions } from "./account";
import { OntosError, portalRoute, storefrontRead } from "./gateway";
import type { Shopper } from "./gateway";
import { decodeRetailConsents } from "./retail-consent-model";
import type { RetailConsent, RetailConsentChange } from "./retail-consent-model";

const shopperOf = (origin: string, cookie: string | null): Shopper => ({
  cookie: portalCookie(cookie),
  origin,
});

const operationOptions = (options: PortalRequestOptions) => {
  const { responseHeaders: _responseHeaders, ...rest } = options;
  return rest;
};

const portalOwnerOptions = (options: PortalRequestOptions) => {
  const { responseHeaders, ...rest } = options;
  if (responseHeaders === undefined) {
    return rest;
  }
  return {
    ...rest,
    onResponse: (response: Response) =>
      Effect.sync(() => {
        appendPortalCookies(responseHeaders, portalSetCookies(response.headers.getSetCookie()));
      }),
  };
};

const childPath = (base: `/${string}`, child: string): `/${string}` => `${base}/${child}`;

const retailProfileIdOf = async (
  origin: string,
  cookie: string | null,
  options: PortalRequestOptions = {},
): Promise<string> => {
  const me: unknown = await storefrontRead("/me", undefined, {
    ...operationOptions(options),
    shopper: shopperOf(origin, cookie),
  });
  const decoded = Option.getOrNull(Schema.decodeUnknownOption(StorefrontMeReadResponseSchema)(me));
  if (decoded === null || !("retailProfiles" in decoded)) {
    throw new OntosError("Customer retail profile is unavailable", 503);
  }
  const profiles = decoded.retailProfiles;
  const active = profiles.find(({ state }) => state === "ACTIVE") ?? profiles[0];
  if (active === undefined) {
    throw new OntosError("Customer retail profile was not found", 409);
  }
  return active.profileId;
};

const readRetailConsentsAt = async (
  origin: string,
  cookie: string | null,
  language: string | undefined,
  options: PortalRequestOptions = {},
): Promise<readonly RetailConsent[]> => {
  const profileId = await retailProfileIdOf(origin, cookie, options);
  const query = language === undefined ? "" : `?language=${encodeURIComponent(language)}`;
  const path: `/${string}` = `/retail-profiles/${encodeURIComponent(profileId)}/consents${query}`;
  const result: unknown = await storefrontRead(path, undefined, {
    ...operationOptions(options),
    shopper: shopperOf(origin, cookie),
  });
  const decoded = Option.getOrNull(decodeRetailConsents(result));
  if (decoded === null) {
    throw new Error("Retail consents response is malformed");
  }
  return decoded.consents;
};

export const readCustomerRetailConsents = async (
  language: string | undefined,
  options: PortalRequestOptions = {},
): Promise<readonly RetailConsent[]> => {
  const { cookie, origin } = await requestPortal();
  return await readRetailConsentsAt(origin, cookie, language, options);
};

export const changeCustomerRetailConsent = async (
  origin: string,
  cookie: string | null,
  change: RetailConsentChange,
  options: PortalRequestOptions = {},
): Promise<void> => {
  const profileId = await retailProfileIdOf(origin, cookie, options);
  const base: `/${string}` = `/retail-profiles/${encodeURIComponent(profileId)}/consents`;
  const body: Schema.JsonObject =
    change.noticeId === undefined
      ? { state: change.state }
      : { noticeId: change.noticeId, state: change.state };
  const response = await portalRoute(
    {
      body,
      cookie: portalCookie(cookie),
      headers: { "if-match": `"${change.expectedRevision}"` },
      idempotencyKey: change.requestId,
      method: "PUT",
      origin,
      path: childPath(base, encodeURIComponent(change.consentId)),
    },
    portalOwnerOptions(options),
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new OntosError("Retail consent change was refused", response.status);
  }
  await response.body?.cancel();
};
