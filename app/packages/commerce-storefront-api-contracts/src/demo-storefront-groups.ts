/**
 * Demo divergence (demo/sales-crm only): the Storefront API groups through which the demo storefronts reach owners main
 * does not have (Merchandise, Work Tasks) and the demo reads and portal routes they use. Main's inventory and REST
 * convention tests describe main's routes and leave these out by group; each demo group's own tests hold it.
 */
export const DEMO_STOREFRONT_GROUPS: ReadonlySet<string> = new Set([
  'storefront-catalog-reads',
  'storefront-inquiries',
  'storefront-live-changes',
  'storefront-merchandise',
  'storefront-orders',
]);

/** Whether a route (`<group>.<endpoint>`) belongs to a demo group. */
export const isDemoStorefrontRoute = (operationId: string): boolean =>
  DEMO_STOREFRONT_GROUPS.has(operationId.slice(0, operationId.indexOf('.')));
