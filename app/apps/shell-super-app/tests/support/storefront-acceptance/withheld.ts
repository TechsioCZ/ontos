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
    'E1-06.listing exercises the D24 list and Product detail. No runner checks the separate listing HTML or its incomplete-page response (#2373).',
  ],
  [
    'E1-07.media',
    'No granted Content image or Core Media byte request in this world. Repeat grant, render, anonymous GET and revocation together (#2293, #2357).',
  ],
  [
    'E1-10.media',
    'No granted image fixture checks og:image and JSON-LD against a public id and its withdrawal. Rendering a Content image alone cannot establish metadata (#2369).',
  ],
  [
    'DS-1695',
    'This world has no commerce-search deployment. Follow a real Search hit for the same target and language through to first HTML (#2367) and compare the issued sitemap (#2374).',
  ],
  [
    'E1-13',
    'Search has sign-in, but no approved example permits disclosing a 403 on a served page to an authenticated customer. PO and Identity must specify one within scope (#2377, #869 stays deferred). Hidden targets remain masked.',
  ],
  [
    'E1-15.positive',
    'The E1 deployments use B2C. D24 b2b-products serves a public B2B channel. Exercise it separately from protected buyer data and the Retail session in E1-15.',
  ],
  [
    'E1-16.availability',
    'This world omits Availability and Inventory. Repeat with owner evidence for the selected quantity and unit (#2354). INDETERMINATE establishes no stock level.',
  ],
];

export const withheldRows = (browsed: boolean): ReadonlyMap<string, string> =>
  new Map<string, string>([...WAITING, ...(browsed ? [] : BROWSER_ROWS.map((row) => [row, BROWSER_OFF] as const))]);
