// AREA: imports — owned by the crm-imports lane. Demo imports of Velkoobchod Hanák: the approved external customer
// links scripts/demo/seed-crm-demo.mts creates (LinkExternalCustomer) before it imports the `initial` sample file
// (ImportOrdersCsv), both through the CRM's own Action.

const accountingSource = 'Účetní systém';

/** Approved correlations source customer id -> client key (crm.client demo ids). */
export const demoCustomerLinks: readonly { clientKey: string; externalCustomerId: string; source: string }[] = [
  { clientKey: 'pekarna-mala', externalCustomerId: 'ESH-1001', source: 'E-shop' },
  { clientKey: 'zlata-husa', externalCustomerId: 'ESH-1002', source: 'E-shop' },
  { clientKey: 'hotel-podhradi', externalCustomerId: 'ESH-1003', source: 'E-shop' },
  { clientKey: 'bistro-kral', externalCustomerId: 'ESH-1004', source: 'E-shop' },
  { clientKey: 'lazensky-hotel', externalCustomerId: 'ESH-1005', source: 'E-shop' },
  { clientKey: 'zamecka-restaurace', externalCustomerId: 'ESH-1006', source: 'E-shop' },
  { clientKey: 'potraviny-cerna', externalCustomerId: 'ESH-1007', source: 'E-shop' },
  { clientKey: 'kavarna-na-rohu', externalCustomerId: 'ESH-1008', source: 'E-shop' },
  { clientKey: 'catering-vsetin', externalCustomerId: 'UCT-501', source: accountingSource },
  { clientKey: 'minimarket-hodonin', externalCustomerId: 'UCT-502', source: accountingSource },
  { clientKey: 'zs-blansko', externalCustomerId: 'UCT-503', source: accountingSource },
];
