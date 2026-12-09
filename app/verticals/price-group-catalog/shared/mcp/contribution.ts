import { defineOntosMcpContribution, OntosMcpHidden } from '@app/core-runtime';

export const priceGroupCatalogMcpContribution = defineOntosMcpContribution({
  actions: {
    'create-price-group': {
      title: {
        cs: 'Vytvořit cenovou skupinu',
        en: 'Create a price group',
      },
    },
    'create-price-group-definition-revision': {
      title: {
        cs: 'Vytvořit revizi definice cenové skupiny',
        en: 'Create a price group definition revision',
      },
    },
    'retire-price-group': {
      destructive: true,
      title: {
        cs: 'Vyřadit cenovou skupinu',
        en: 'Retire a price group',
      },
    },
  },
  approvals: false,
  description: {
    cs: 'Cenové skupiny, jejich definice, revize a vyřazování.',
    en: 'Price groups, their definitions, revisions and retirement.',
  },
  keywords: 'cenová skupina ceník katalog cena definice price group catalog pricing definition',
  label: {
    cs: 'Katalog cenových skupin',
    en: 'Price group catalog',
  },
  reads: {
    'list-price-groups': {
      title: {
        cs: 'Seznam cenových skupin',
        en: 'Price groups',
      },
    },
    // Owner-to-owner or enrolled source-workload integration read; never a general agent tool.
    'price-group-catalog-head': OntosMcpHidden,
    'price-group-definition': {
      title: {
        cs: 'Definice cenové skupiny',
        en: 'Price group definition',
      },
    },
    // Owner-to-owner or enrolled source-workload integration read; never a general agent tool.
    'price-group-result-lookup': OntosMcpHidden,
    // Owner-to-owner or enrolled source-workload integration read; never a general agent tool.
    'price-group-source-associations': OntosMcpHidden,
    'validate-price-group-compatibility': 'hidden',
  },
});
