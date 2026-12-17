import type { Metadata } from "next";
import { getDictionary } from "@/ontos/active-market";
import { readCheckoutAddressBook } from "@/ontos/address-book";
import { AddressStep } from "@/features/checkout/address-step";

export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { title: checkout.steps.address };
};
const AddressPage = async () => {
  const addresses = await readCheckoutAddressBook().catch(() => null);
  return <AddressStep addresses={addresses ?? undefined} />;
};

export default AddressPage;
