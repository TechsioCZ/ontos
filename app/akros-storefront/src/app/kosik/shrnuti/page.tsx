import type { Metadata } from "next";
import { getDictionary } from "@/ontos/active-market";
import { ReviewStep } from "@/features/checkout/review-step";

export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { title: checkout.steps.summary };
};
const ReviewPage = () => <ReviewStep />;

export default ReviewPage;
