import { Schema } from "effect";

/** Public v1 contract observed in the deployed Smart Suggest SDK, not the older /suggest SDK. */
// Same-origin transport supports protected previews without exposing cookies to the provider.
const smartAddressEndpoint = "/api/address-suggestions";

/**
 * Address countries the provider has data for, with the language of its labels. Checked against the live API:
 * CZ (RÚIAN) returns suggestions; SK and PL return none, so they stay manual entry until the provider covers them.
 */
const smartAddressCountries = new Map([["CZ", "cs"]]);
export const isSmartAddressCountry = (country: string) => smartAddressCountries.has(country);

export interface AddressSuggestion {
  address: {
    city?: string;
    countryCode?: string;
    houseNumber?: string;
    line1?: string;
    orientationNumber?: string;
    postalCode?: string;
    street?: string;
  };
  attribution?: { label: string; url?: string };
  displayLabel: string;
  id: string;
}

const isAddressResponse = Schema.is(Schema.Struct({ suggestions: Schema.Array(Schema.Unknown) }));
const isAddressSuggestion = Schema.is(
  Schema.Struct({
    address: Schema.Struct({
      city: Schema.optional(Schema.String),
      countryCode: Schema.optional(Schema.String),
      houseNumber: Schema.optional(Schema.String),
      line1: Schema.optional(Schema.String),
      orientationNumber: Schema.optional(Schema.String),
      postalCode: Schema.optional(Schema.String),
      street: Schema.optional(Schema.String),
    }),
    attribution: Schema.optional(
      Schema.Struct({ label: Schema.String, url: Schema.optional(Schema.String) }),
    ),
    displayLabel: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
  }),
);
export const parseAddressSuggestions = <Payload>(
  payload: Payload,
  country = "CZ",
): AddressSuggestion[] => {
  if (!isAddressResponse(payload)) {
    throw new Error("Invalid address response");
  }
  const seen = new Set<string>();
  const suggestions: AddressSuggestion[] = [];
  for (const s of payload.suggestions) {
    if (
      !isAddressSuggestion(s) ||
      (s.address.countryCode !== undefined && s.address.countryCode !== country) ||
      seen.has(s.id)
    ) {
      continue;
    }
    seen.add(s.id);
    suggestions.push(s);
  }
  return suggestions;
};

/** Provider query for one address country; the route rebuilds it server-side from `q` and `countryCode` only. */
export const smartAddressParams = (query: string, country: string) =>
  new URLSearchParams([
    ["q", query.trim()],
    ["countryCode", country],
    ["countryCodes", country],
    ["kind", "address"],
    ["language", smartAddressCountries.get(country) ?? "cs"],
    ["limit", "20"],
  ]);

export const suggestAddresses = async (
  query: string,
  signal: AbortSignal,
  country = "CZ",
): Promise<AddressSuggestion[]> => {
  const response = await fetch(`${smartAddressEndpoint}?${smartAddressParams(query, country)}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) {
    throw new Error(`Address service: ${response.status}`);
  }
  return parseAddressSuggestions(await response.json(), country);
};

interface SuggestedAddress {
  city?: string;
  country?: string;
  postalCode?: string;
  street?: string;
}

/** Partial suggestions never erase fields the customer has already completed. */
export const getSuggestedAddress = (suggestion: AddressSuggestion) => {
  const a = suggestion.address;
  const number = [a.houseNumber, a.orientationNumber].filter(Boolean).join("/");
  const line1 = a.line1?.trim() ?? "";
  const street = line1 === "" ? [a.street?.trim(), number].filter(Boolean).join(" ") : line1;
  const city = a.city?.trim() ?? "";
  const postalCode = a.postalCode?.trim() ?? "";
  const address: SuggestedAddress = {};
  if (street !== "") {
    address.street = street;
  }
  if (city !== "") {
    address.city = city;
  }
  if (postalCode !== "") {
    address.postalCode = postalCode;
  }
  if (a.countryCode !== undefined && isSmartAddressCountry(a.countryCode)) {
    address.country = a.countryCode;
  }
  return address;
};
