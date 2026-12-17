"use client";

import { RouteLoading } from "@/components/route-loading";
import { useDictionary } from "@/ontos/market-context";

/** The loading state of the routes an order opens once placed: its confirmation and its payment page. */
export const OrderRouteLoading = () => {
  const cs = useDictionary();
  return <RouteLoading message={cs.checkout.review.opening} />;
};
