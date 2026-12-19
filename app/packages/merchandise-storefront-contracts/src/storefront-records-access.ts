/**
 * The records views the AKROS storefront's own key (an API key of an AKROS company) may read: storefront views only,
 * never a guest's receipt (`orderClientRequestId`, which carries the buyer's contact and addresses) nor a staff order
 * filter (`orderStatus`). Merchandise enforces it on its records read; the storefront reaches an order of its shopper
 * only by the order's proof (`storefrontOrderStatus`, `StartStorefrontPayment`).
 */
export const akrosStorefrontKeyMayRead = (
  view:
    | {
        readonly orderClientRequestId?: unknown;
        readonly orderStatus?: unknown;
        readonly storefront?: boolean | undefined;
      }
    | undefined,
): boolean => view?.storefront === true && view.orderClientRequestId === undefined && view.orderStatus === undefined;
