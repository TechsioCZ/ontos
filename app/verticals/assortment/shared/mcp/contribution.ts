import { defineOntosMcpContribution, OntosMcpHidden } from '@app/core-runtime';

export const assortmentMcpContribution = defineOntosMcpContribution({
  actions: {
    'create-applicability-binding': {
      title: {
        cs: 'Přiřadit pravidlo sortimentu k obchodnímu kontextu',
        en: 'Bind an assortment rule to a commercial context',
      },
    },
    'create-closed-assortment-boundary': {
      title: {
        cs: 'Vytvořit uzavřené vymezení sortimentu',
        en: 'Create a closed assortment boundary',
      },
    },
    'create-rule': {
      title: {
        cs: 'Vytvořit pravidlo sortimentu',
        en: 'Create an assortment rule',
      },
    },
    'create-rule-revision': {
      title: {
        cs: 'Vytvořit revizi pravidla sortimentu',
        en: 'Create an assortment rule revision',
      },
    },
    'end-applicability-binding': {
      destructive: true,
      title: {
        cs: 'Ukončit přiřazení pravidla sortimentu',
        en: 'End an assortment rule binding',
      },
    },
    'end-closed-assortment-boundary': {
      destructive: true,
      title: {
        cs: 'Ukončit uzavřené vymezení sortimentu',
        en: 'End a closed assortment boundary',
      },
    },
    // Owner-to-owner or enrolled source-workload integration action; never a general agent tool.
    'import-symmy-rule': OntosMcpHidden,
    'issue-assortment-commitment-confirmation': 'hidden',
    'replace-applicability-binding': {
      title: {
        cs: 'Nahradit přiřazení pravidla sortimentu',
        en: 'Replace an assortment rule binding',
      },
    },
    'replace-closed-assortment-boundary': {
      title: {
        cs: 'Nahradit uzavřené vymezení sortimentu',
        en: 'Replace a closed assortment boundary',
      },
    },
    'retire-rule': {
      destructive: true,
      title: {
        cs: 'Vyřadit pravidlo sortimentu',
        en: 'Retire an assortment rule',
      },
    },
    // Writes what an enrolled source states about its e-shops; never a general agent tool.
    'set-source-product-visibility': OntosMcpHidden,
  },
  approvals: false,
  description: {
    cs: 'Pravidla viditelnosti a nákupu produktů, vymezení sortimentu a vysvětlení rozhodnutí.',
    en: 'Product visibility and purchasing rules, assortment boundaries and decision explanations.',
  },
  keywords:
    'sortiment pravidlo prodej viditelnost nákup omezení zákazník produkt assortment rule visibility purchase boundary',
  label: {
    cs: 'Sortiment a pravidla prodeje',
    en: 'Assortment and sales rules',
  },
  reads: {
    'applicability-binding-detail': {
      title: {
        cs: 'Detail přiřazení pravidla sortimentu',
        en: 'Assortment rule binding details',
      },
    },
    'closed-assortment-boundary-detail': {
      title: {
        cs: 'Detail uzavřeného vymezení sortimentu',
        en: 'Closed assortment boundary details',
      },
    },
    // The customer's own admission of one Cart candidate, called by the Storefront API edge; never an agent tool.
    'admit-purchase-candidate': OntosMcpHidden,
    configuration: {
      title: {
        cs: 'Nastavení sortimentu',
        en: 'Assortment configuration',
      },
    },
    'decision-explanation': {
      title: {
        cs: 'Vysvětlení rozhodnutí o sortimentu',
        en: 'Assortment decision explanation',
      },
    },
    'discovery-disclosure': OntosMcpHidden,
    // First-hop read of the Storefront API edge for one verified purchasing context; never an agent tool.
    'issue-purchase-eligibility': OntosMcpHidden,
    // Owner-to-owner read of Channel Publication's public feeds and sitemaps; never an agent tool.
    'publication-disclosure': OntosMcpHidden,
    purchase: {
      title: {
        cs: 'Posouzení možnosti nákupu sortimentu',
        en: 'Assortment purchase assessment',
      },
    },
    'rule-revision-detail': {
      title: {
        cs: 'Detail revize pravidla sortimentu',
        en: 'Assortment rule revision details',
      },
    },
    // System-workload build read of Search's discovery projection worker; never an agent tool.
    'seal-counterparty-discovery-coverage': OntosMcpHidden,
    'seal-guest-discovery-coverage': OntosMcpHidden,
    'stable-rule-detail': {
      title: {
        cs: 'Detail pravidla sortimentu',
        en: 'Assortment rule details',
      },
    },
    'storefront-defaults': {
      title: { cs: 'Výchozí pravidlo sortimentu pro e-shop', en: 'Storefront assortment default' },
    },
    // Owner-to-owner reads of the storefront channel; they answer only a verified storefront, never an agent.
    'storefront-product-listing': OntosMcpHidden,
    'storefront-product-visibility': OntosMcpHidden,
    'storefront-purchase-eligibility': OntosMcpHidden,
    // Storefront Guest verification of a sealed discovery coverage set; never an agent tool.
    'verify-counterparty-discovery-coverage': OntosMcpHidden,
    'verify-guest-discovery-coverage': OntosMcpHidden,
    // Search's live Guest policy decision for a page of a resealing lane; never an agent tool.
    'decide-guest-discovery-now': OntosMcpHidden,
    // Verification of an issued PURCHASE evidence by the Cart and Availability workloads; never an agent tool.
    'verify-purchase-evidence': OntosMcpHidden,
    visibility: {
      title: {
        cs: 'Posouzení viditelnosti sortimentu',
        en: 'Assortment visibility assessment',
      },
    },
  },
});
