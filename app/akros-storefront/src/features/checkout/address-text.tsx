"use client";
// Shown addresses, apart from the address form: its phone field brings the phone-number library.
import type { PickupLocation } from "@/brand/types";
import type { CheckoutAddress } from "@/features/checkout/checkout-state";
import { useMarket } from "@/ontos/market-context";
import { formatCountry } from "./checkout-format";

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
