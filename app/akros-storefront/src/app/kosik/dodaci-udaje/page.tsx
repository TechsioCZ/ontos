import { Suspense } from "react";
import type { Metadata } from "next";
import { getDictionary } from "@/ontos/active-market";
import { readCheckoutAddressBook } from "@/ontos/address-book";
import { AddressStep } from "@/features/checkout/address-step";

export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { title: checkout.steps.address };
};
const Addresses = async () => {
  const addresses = await readCheckoutAddressBook().catch(() => null);
  return <AddressStep addresses={addresses ?? undefined} />;
};

const AddressPage = async () => {
  const { account } = await getDictionary();
  return (
    <Suspense fallback={<output className="block min-h-96">{account.addresses.loading}</output>}>
      <Addresses />
    </Suspense>
  );
};
export default AddressPage;
