"use client";
import { FormInput, PhoneInputLabel } from "@/components/form-controls";
import { defaultPhoneInputCountries, PhoneInput } from "@techsio/ui-kit/molecules/phone-input";
import type { PhoneInputCountry } from "@techsio/ui-kit/molecules/phone-input";
import { CheckoutSelect } from "./checkout-select";
import type { PickupLocation } from "@/brand/types";
import type { CheckoutAddress, CheckoutErrors } from "@/features/checkout/checkout-state";
import { AddressAutocomplete } from "./address-autocomplete";
import { formatCountry } from "./checkout-format";
import { useDictionary, useMarket, useMarketCountries } from "@/ontos/market-context";

/** Market countries are ISO 3166-1 alpha-2 codes (see `countriesOf` in market.ts), which the phone input supports. */
const isPhoneCountry = (code: string): code is PhoneInputCountry["value"] =>
  /^[A-Z]{2}$/u.test(code);

/** The market's own countries first, then the phone input's usual ones: a shopper may use a foreign number. */
const phoneCountriesOf = (countries: readonly string[], locale: string): PhoneInputCountry[] =>
  [
    ...new Set([...countries, ...defaultPhoneInputCountries.map((country) => country.value)]),
  ].flatMap((value) =>
    isPhoneCountry(value) ? [{ label: formatCountry(value, locale), value }] : [],
  );

export const AddressFields = ({
  address,
  errors,
  onChange,
  prefix,
}: {
  address: CheckoutAddress;
  errors: CheckoutErrors;
  onChange: (address: CheckoutAddress) => void;
  prefix: "billing" | "delivery";
}) => {
  const section = prefix === "billing" ? "billing" : "shipping";
  const {
    checkout: { fields },
  } = useDictionary();
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  const marketCountries = useMarketCountries();
  const countries = marketCountries.map((value) => ({
    label: formatCountry(value, locale),
    value,
  }));
  const phoneCountries = phoneCountriesOf(marketCountries, locale);
  // The prefix follows the address country until the shopper picks another one or types a foreign number.
  const phoneCountry =
    phoneCountries.find((country) => country.value === address.country) ?? phoneCountries[0];
  return (
    <div className="sf-checkout-address-fields">
      {(
        [
          ["firstName", fields.firstName, "given-name"],
          ["lastName", fields.lastName, "family-name"],
          ["street", fields.street, "street-address"],
          ["city", fields.city, "address-level2"],
          ["postalCode", fields.postalCode, "postal-code"],
        ] as const
      ).map(([key, label, autocomplete]) =>
        key === "street" ? (
          <AddressAutocomplete
            country={address.country}
            error={errors[`${prefix}.${key}`]}
            id={`${prefix}-${key}`}
            key={key}
            label={label}
            onInput={(street) => onChange({ ...address, street })}
            onSelect={(parts) => onChange({ ...address, ...parts })}
            value={address.street}
          />
        ) : (
          <FormInput
            autoComplete={`${section} ${autocomplete}`}
            helpText={errors[`${prefix}.${key}`]}
            id={`${prefix}-${key}`}
            key={key}
            label={label}
            onChange={(event) => onChange({ ...address, [key]: event.target.value })}
            required
            size="sm"
            validateStatus={errors[`${prefix}.${key}`] ? "error" : "default"}
            value={address[key]}
          />
        ),
      )}
      <CheckoutSelect
        error={errors[`${prefix}.country`]}
        id={`${prefix}-country`}
        items={countries}
        label={fields.country}
        onChange={(country) => onChange({ ...address, country })}
        value={address.country}
      />
      <PhoneInput
        countries={phoneCountries}
        defaultCountry={phoneCountry.value}
        id={`${prefix}-phone`}
        key={phoneCountry.value}
        nativeValidation={false}
        // A valid number is kept in E.164, so it names its own country on the order.
        onValueChange={({ e164, value }) =>
          onChange({ ...address, phone: e164 === "" ? value : e164 })
        }
        required
        size="sm"
        validateStatus={errors[`${prefix}.phone`] ? "error" : "default"}
        value={address.phone}
      >
        <PhoneInputLabel>{fields.phone}</PhoneInputLabel>
        <PhoneInput.Control>
          <PhoneInput.CountryPicker triggerProps={{ "aria-label": fields.phonePrefix }} />
          <PhoneInput.Input autoComplete={`${section} tel`} placeholder={fields.phonePlaceholder} />
        </PhoneInput.Control>
        {errors[`${prefix}.phone`] && (
          <PhoneInput.StatusText status="error">{errors[`${prefix}.phone`]}</PhoneInput.StatusText>
        )}
      </PhoneInput>
    </div>
  );
};

export const AddressText = ({ address }: { address: CheckoutAddress }) => {
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  return (
    <address className="sf-checkout-compact-copy wrap-anywhere not-italic">
      <p>
        {address.firstName} {address.lastName}
      </p>
      <p>{address.street}</p>
      <p>
        {address.postalCode} {address.city}
      </p>
      {address.country !== "" && <p>{formatCountry(address.country, locale)}</p>}
      <p>{address.phone}</p>
    </address>
  );
};

export const PickupLocations = ({ locations }: { locations: readonly PickupLocation[] }) => (
  <ul className="sf-checkout-compact-copy grid gap-3 wrap-anywhere">
    {locations.map((location) => (
      <li key={`${location.name}-${location.postalCode}-${location.city}`}>
        <strong className="block">{location.name}</strong>
        <p>{location.street}</p>
        <p>
          {location.postalCode} {location.city}
        </p>
      </li>
    ))}
  </ul>
);
