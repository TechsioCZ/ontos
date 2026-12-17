import "server-only";
import { Option, Schema } from "effect";
import { StorefrontPortalAddressBookSchema } from "@app/commerce-storefront-api-contracts/portal-account";
import { portalCookie, portalRequest, requestPortal } from "./account";
import { getActiveMarket } from "./active-market";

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
