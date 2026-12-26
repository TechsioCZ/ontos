import { defineOntosMcpContribution, OntosMcpHidden } from '@app/core-runtime';

export const availabilityMcpContribution = defineOntosMcpContribution({
  actions: {},
  approvals: false,
  description: {
    cs: 'Dostupnost jednoho či více přesných výběrů v zadaném množství a nákupním kontextu; nic nerezervuje ani nemění.',
    en: 'Availability for one or more exact selections and their quantities in a purchasing context; reserves and changes nothing.',
  },
  keywords: 'dostupnost zboží produkt sklad zásoba availability product stock inventory',
  label: {
    cs: 'Dostupnost zboží',
    en: 'Product availability',
  },
  // The requests carry references only a consuming application, publication or the Cart can issue, so none is an agent tool.
  reads: {
    // The customer's own admission of one Cart candidate, called by the Storefront API edge; never an agent tool.
    'admit-purchase-candidate': OntosMcpHidden,
    'current-availability': OntosMcpHidden,
    'current-availability-set': OntosMcpHidden,
    'publication-availability': OntosMcpHidden,
    'verify-cart-availability-evidence': OntosMcpHidden,
  },
});
