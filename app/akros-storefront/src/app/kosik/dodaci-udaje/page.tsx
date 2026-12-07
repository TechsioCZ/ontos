import type { Metadata } from "next";
import { getDictionary } from "@/ontos/active-market";
import { AddressStep } from "@/features/checkout/address-step";

export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { title: checkout.steps.address };
};
const AddressPage = () => <AddressStep />;

export default AddressPage;
