import "server-only";
import { Effect, Option, Schema } from "effect";
import { StorefrontMeReadResponseSchema } from "@app/commerce-storefront-api-contracts/me";
import { StorefrontPortalAddressBookSchema } from "@app/commerce-storefront-api-contracts/portal-account";
import {
  appendPortalCookies,
  portalCookie,
  portalRequest,
  portalSetCookies,
  requestPortal,
} from "./account";
import type { PortalRequestOptions } from "./account";
import { addressBookFromUnknown } from "./address-book-model";
import type { AddressBook, AddressBookCommand } from "./address-book-model";
import { getActiveMarket } from "./active-market";
import { OntosError, portalRoute, storefrontRead } from "./gateway";
import type { PortalRouteRequest } from "./gateway";

const text = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const postalAddress = Schema.Struct({
  addressLine1: text,
  addressLine2: Schema.optionalKey(text),
  city: text,
  countryCode: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  postalCode: text,
});
const purpose = Schema.Literals(["BILLING", "DELIVERY"]);
const decodeBook = Schema.decodeUnknownOption(StorefrontPortalAddressBookSchema);
const decodeAdd = Schema.decodeUnknownOption(
  Schema.Struct({
    operationId: Schema.String.check(Schema.isUUID()),
    postalAddress,
    purpose,
  }),
);
const isSaved = Schema.is(Schema.Struct({ outcome: Schema.Literal("SAVED") }));

export interface CheckoutSavedAddress {
  city: string;
  country: string;
  id: string;
  postalCode: string;
  purposes: readonly ("BILLING" | "DELIVERY")[];
  street: string;
}

/** The saved addresses checkout can use: those in the active market's countries. */
export const readCheckoutAddressBook = async (): Promise<
  readonly CheckoutSavedAddress[] | undefined
> => {
  const [{ countries }, { cookie, origin }] = await Promise.all([
    getActiveMarket(),
    requestPortal(),
  ]);
  if (portalCookie(cookie) === "") {
    return undefined;
  }
  const response = await portalRequest("addresses", origin, cookie);
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  const result = decodeBook(await response.json());
  if (Option.isNone(result)) {
    return undefined;
  }
  return result.value.addresses.flatMap(({ addressId, postalAddress: postal, purposes }) => {
    if (postal === undefined || !countries.includes(postal.countryCode)) {
      return [];
    }
    return [
      {
        city: postal.city,
        country: postal.countryCode,
        id: addressId,
        postalCode: postal.postalCode,
        purposes,
        street: [postal.addressLine1, postal.addressLine2].filter(Boolean).join(", "),
      },
    ];
  });
};

/** Saves a checkout address in one of the active market's `countries`. */
export const addCheckoutAddress = async (
  request: { body: unknown; cookie: string | null; countries: readonly string[]; origin: string },
  options: Parameters<typeof portalRequest>[5],
): Promise<number> => {
  const input = decodeAdd(request.body);
  if (Option.isNone(input) || !request.countries.includes(input.value.postalAddress.countryCode)) {
    return 400;
  }
  const { operationId, postalAddress: postal, purpose: use } = input.value;
  const response = await portalRequest(
    "addressBookChange",
    request.origin,
    request.cookie,
    {
      operation: "add",
      operationId,
      postalAddress: postal,
      purposes: [use],
    },
    operationId,
    options,
  );
  if (!response.ok) {
    await response.body?.cancel();
    return response.status;
  }
  return isSaved(await response.json()) ? 200 : 503;
};

const portalContext = async (origin?: string, cookie?: string | null) => {
  if (origin !== undefined) {
    return { cookie: cookie ?? null, origin };
  }
  const current = await requestPortal();
  return { cookie: cookie ?? current.cookie, origin: current.origin };
};

/** The customer's complete saved address book, as the Commerce Portal realm projects it. */
export const readCustomerAddressBook = async (
  origin?: string,
  cookie?: string | null,
  options: PortalRequestOptions = {},
): Promise<AddressBook> => {
  const context = await portalContext(origin, cookie);
  const response = await portalRequest(
    "addresses",
    context.origin,
    context.cookie,
    undefined,
    undefined,
    options,
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new OntosError("Customer address book owner refused the request", response.status);
  }
  const decoded = decodeBook(await response.json());
  const book = Option.isNone(decoded) ? null : addressBookFromUnknown(decoded.value);
  if (book === null) {
    throw new Error("Customer address book response is malformed");
  }
  return book;
};

type PortalAddressBookMutation = Extract<
  AddressBookCommand,
  { readonly operation: "add" | "update" | "remove" }
>;

const retailProfileIdOf = async (
  origin: string,
  cookie: string | null,
  options: PortalRequestOptions,
): Promise<string> => {
  const { responseHeaders: _responseHeaders, ...operationOptions } = options;
  const me: unknown = await storefrontRead("/me", undefined, {
    ...operationOptions,
    shopper: { cookie: portalCookie(cookie), origin },
  });
  const decoded = Schema.decodeUnknownOption(StorefrontMeReadResponseSchema)(me);
  if (Option.isNone(decoded) || !("retailProfiles" in decoded.value)) {
    throw new OntosError("Customer retail profile is unavailable", 503);
  }
  const profiles = decoded.value.retailProfiles;
  const active = profiles.find(({ state }) => state === "ACTIVE") ?? profiles[0];
  if (active === undefined) {
    throw new OntosError("Customer retail profile was not found", 409);
  }
  return active.profileId;
};

const portalOwnerOptions = (options: PortalRequestOptions) => {
  const { responseHeaders, ...operationOptions } = options;
  if (responseHeaders === undefined) {
    return operationOptions;
  }
  return {
    ...operationOptions,
    onResponse: (response: Response) =>
      Effect.sync(() => {
        appendPortalCookies(responseHeaders, portalSetCookies(response.headers.getSetCookie()));
      }),
  };
};

/** Adds, edits or removes one saved address through the signed-in customer's Retail address book. */
export const changeCustomerAddressBook = async (
  origin: string,
  cookie: string | null,
  command: PortalAddressBookMutation,
  options: PortalRequestOptions = {},
): Promise<void> => {
  const profileId = await retailProfileIdOf(origin, cookie, options);
  let body: Schema.JsonObject | null = null;
  if (command.operation !== "remove") {
    const { postalAddress: address, purposes } = command;
    body =
      command.label === undefined
        ? { postalAddress: address, purposes }
        : { label: command.label, postalAddress: address, purposes };
  }
  const request: PortalRouteRequest =
    command.operation === "add"
      ? {
          body,
          cookie: portalCookie(cookie),
          idempotencyKey: command.operationId,
          method: "POST" as const,
          origin,
          path: `/retail-profiles/${encodeURIComponent(profileId)}/addresses`,
        }
      : {
          body,
          cookie: portalCookie(cookie),
          headers: { "if-match": `"${command.revision}"` },
          idempotencyKey: command.operationId,
          method: command.operation === "update" ? ("PATCH" as const) : ("DELETE" as const),
          origin,
          path: `/retail-profiles/${encodeURIComponent(profileId)}/addresses/${encodeURIComponent(command.addressId)}`,
        };
  const response = await portalRoute(request, portalOwnerOptions(options));
  if (!response.ok) {
    await response.body?.cancel();
    throw new OntosError("Saved address change was refused", response.status);
  }
  await response.body?.cancel();
};

export type AddressBookDefaultCommand = Extract<
  AddressBookCommand,
  {
    readonly operation:
      | "setDefaultBilling"
      | "setDefaultDelivery"
      | "clearDefaultBilling"
      | "clearDefaultDelivery";
  }
>;

/** Sets or clears one of the customer's own default addresses on the bound Retail profile. */
export const changeCustomerAddressDefault = async (
  origin: string,
  cookie: string | null,
  command: AddressBookDefaultCommand,
  options: PortalRequestOptions = {},
): Promise<void> => {
  const profileId = await retailProfileIdOf(origin, cookie, options);
  const target = command.operation.endsWith("Billing") ? "billing" : "delivery";
  const setsDefault =
    command.operation === "setDefaultBilling" || command.operation === "setDefaultDelivery";
  const response = await portalRoute(
    {
      body: setsDefault ? { addressId: command.addressId } : null,
      cookie: portalCookie(cookie),
      headers: { "if-match": `"${command.defaultsRevision}"` },
      idempotencyKey: command.operationId,
      method: setsDefault ? "PUT" : "DELETE",
      origin,
      path: `/retail-profiles/${encodeURIComponent(profileId)}/default-addresses/${target}`,
    },
    portalOwnerOptions(options),
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new OntosError("Saved address default change was refused", response.status);
  }
  await response.body?.cancel();
};
