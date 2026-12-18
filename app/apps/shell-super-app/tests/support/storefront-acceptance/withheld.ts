/*
 * Rows that wait for something no capability probe can see: a product surface the application does not have, an
 * upstream capability the composed world cannot produce, or a part of the harness this run was not asked to run. Each
 * states its exact reason; a row listed here is NOT_RUN and never anything else.
 */

/** The rows only a browser answers. */
export const BROWSER_ROWS = [
  'E1-02',
  'E1-08',
  'E1-23',
  'QD2',
  'DS-1646',
  'DS-1647',
  'DS-1647-STATES',
  'DS-1689',
] as const;

const BROWSER_OFF =
  'the composed browser project did not run: set ONTOS_STOREFRONT_ACCEPTANCE_BROWSER=on with an installed Chromium';

const WAITING: readonly (readonly [string, string])[] = [
  [
    'E1-06.listing-page',
    'the reference application serves no Product listing page: none is among the route targets of #1569, so no request of the served application can produce one. E1-06.listing observes the list of the Storefront API alone, which is no composed PASS of the application (E1-F01)',
  ],
  [
    'DS-1695',
    'the composed run installs no commerce-search deployment and no Search hit, so it asks no reverse lookup as Search. Search installs the lookup (#2233) and its hand-off is proven by the commerce-search tests (storefront-link-attach, storefront-addresses-lookup, storefront-address-lookup-runtime), which are no composed PASS',
  ],
  [
    'E1-13',
    'the 403 of the row needs a signed-in customer an owner refuses: the reference application has no sign-in (#869), so no request of this world can produce it. E1-13.guest observes the 200, 404, 410 and 503 of the row',
  ],
];

export const withheldRows = (browsed: boolean): ReadonlyMap<string, string> =>
  new Map<string, string>([...WAITING, ...(browsed ? [] : BROWSER_ROWS.map((row) => [row, BROWSER_OFF] as const))]);
