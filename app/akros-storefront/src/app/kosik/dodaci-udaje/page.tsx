import type { Metadata } from "next";
import { getDictionary } from "@/ontos/active-market";
import { readCheckoutAddressBook } from "@/ontos/address-book";
import { AddressStep } from "@/features/checkout/address-step";

export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { title: checkout.steps.address };
};

const readAddresses = async () => {
  try {
    const addresses = await readCheckoutAddressBook();
    return addresses ?? null;
  } catch {
    return null;
  }
};

// The form never waits for the saved addresses: they stream into it, and without them it stays complete.
const AddressPage = () => <AddressStep addresses={readAddresses()} />;
export default AddressPage;
