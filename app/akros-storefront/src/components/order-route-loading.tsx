"use client";
// A client module: the ui-kit's compound `Skeleton.*` parts are not reachable from a server component.
import { Skeleton } from "@techsio/ui-kit/atoms/skeleton";
import { RouteLoading } from "@/components/route-loading";
import { useDictionary } from "@/ontos/market-context";

/**
 * The loading state of the routes an order opens once placed, its confirmation and its payment page: it says what
 * opens and shows the confirmation's own shape (heading, status, e-mail receipts), never the catalogue's sidebar
 * and tiles.
 */
export const OrderRouteLoading = () => {
  const cs = useDictionary();
  return (
    <RouteLoading wide>
      <div className="mx-auto grid w-full max-w-5xl gap-8 py-8" data-order-confirmation-loading="">
        <output className="block text-center">{cs.checkout.review.opening}</output>
        <div className="grid gap-4">
          <Skeleton.Rectangle aria-hidden className="h-(--dimension-28) max-w-[70%] rounded-sm" />
          <Skeleton.Text noOfLines={2} size="sm" />
        </div>
        <Skeleton.Rectangle aria-hidden className="h-(--dimension-120) rounded-sm" />
        <Skeleton.Text noOfLines={1} size="sm" />
      </div>
    </RouteLoading>
  );
};
