/**
 * What a browser asks a Product page for to be told the price and availability of one Variant, in place: the same address
 * the page has, with the Variant named by the deployment's own query parameter. The gate decides the request as it decides
 * a page, so the answer comes from the one verified view and never from a read the route made by itself.
 */
export const PURCHASE_MEDIA_TYPE = 'application/vnd.ontos.purchase+json';

/**
 * The request header of a purchase ask that names how many units of the Variant are asked about, as an exact decimal. It
 * is a header and not a query parameter: no address of a storefront carries a quantity, and a page request is for one.
 */
export const PURCHASE_QUANTITY_HEADER = 'storefront-quantity';
