import type { Metadata } from "next";
import { getDictionary } from "@/ontos/active-market";
import { DeliveryPaymentStep } from "@/features/checkout/delivery-payment-step";

export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { title: checkout.steps.delivery };
};
const DeliveryPaymentPage = () => <DeliveryPaymentStep />;

export default DeliveryPaymentPage;
