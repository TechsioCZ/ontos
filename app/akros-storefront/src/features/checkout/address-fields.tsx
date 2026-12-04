"use client";
import Image from "next/image";
import { FormInput, PhoneInputLabel } from "@/components/form-controls";
import { PhoneInput } from "@techsio/ui-kit/molecules/phone-input";
import { CheckoutSelect } from "./checkout-select";
import type { CheckoutAddress, CheckoutErrors } from "@/features/checkout/checkout-state";
import { AddressAutocomplete } from "./address-autocomplete";
import { useDictionary } from "@/ontos/market-context";

const czechiaFlag = <Image alt="" height={40} src="/storefront/checkout/czechia.svg" width={40} />;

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
  const countries = [{ label: fields.czechia, value: "CZ" }];
  const phoneCountries = [
    { callingCode: "420", flag: czechiaFlag, label: fields.czechia, value: "CZ" as const },
  ];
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
        defaultCountry="CZ"
        id={`${prefix}-phone`}
        nativeValidation={false}
        onValueChange={({ value }) => onChange({ ...address, phone: value })}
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
  const {
    checkout: { fields },
  } = useDictionary();
  return (
    <address className="sf-checkout-compact-copy wrap-anywhere not-italic">
      <p>
        {address.firstName} {address.lastName}
      </p>
      <p>{address.street}</p>
      <p>
        {address.postalCode} {address.city}
      </p>
      <p>{fields.czechia}</p>
      <p>{address.phone}</p>
    </address>
  );
};
