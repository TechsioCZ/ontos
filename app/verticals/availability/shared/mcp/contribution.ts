import { defineOntosMcpContribution, OntosMcpHidden } from '@app/core-runtime';

export const availabilityMcpContribution = defineOntosMcpContribution({
  actions: {},
  approvals: false,
  description: {
    cs: 'Rozhodnutí o dostupnosti přesného výběru, množství a nákupního kontextu; nic nerezervuje ani nemění.',
    en: 'Availability decisions for one exact selection, quantity and purchasing context; reserves and changes nothing.',
  },
  keywords: 'dostupnost zboží produkt sklad zásoba availability product stock inventory',
  label: {
    cs: 'Dostupnost zboží',
    en: 'Product availability',
  },
  // The request carries references only a consuming application can issue, so it is not an agent tool.
  reads: { 'current-availability': OntosMcpHidden },
});
