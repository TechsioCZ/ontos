import { selectionOfCookie, visitorSelection } from '@app/storefront-foundation/bff';

/**
 * The Market a page request asks the owners for: the one its visitor chose, else the one the deployment itself states.
 * A deployment that states a seller serves only that seller's Markets, so a choice of another seller is no choice. A
 * deployment that states none leaves the seller to the visitor's choice, which the Market owner still decides on.
 */
export const pageMarketSelection = (
  stated: { readonly marketId?: unknown; readonly sellingLegalEntityId?: unknown },
  cookieHeader: string | null,
) => {
  const visitor = selectionOfCookie(cookieHeader);
  return visitor !== undefined &&
    (stated.sellingLegalEntityId === undefined || visitor.sellingLegalEntityId === stated.sellingLegalEntityId)
    ? visitor
    : visitorSelection(stated);
};
