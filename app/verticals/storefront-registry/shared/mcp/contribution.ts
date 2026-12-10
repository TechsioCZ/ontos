import { defineOntosMcpContribution, OntosMcpHidden } from '@app/core-runtime';

export const storefrontRegistryMcpContribution = defineOntosMcpContribution({
  actions: {
    // Introduced by main; an owner-to-owner or workload Action, never a general agent tool.
    'register-storefront-client-binding': 'hidden',
    // Introduced by main; an owner-to-owner or workload Action, never a general agent tool.
    'register-storefront-application': {
      title: {
        cs: 'Zaregistrovat aplikaci e-shopu',
        en: 'Register a storefront application',
      },
    },
    'revise-storefront-application': {
      title: {
        cs: 'Upravit registraci aplikace e-shopu',
        en: 'Revise a storefront application',
      },
    },
    'revoke-storefront-client-binding': 'hidden',
  },
  approvals: false,
  description: {
    cs: 'Registrace aplikací e-shopů, jejich kanály a povolené originy prohlížeče.',
    en: 'Storefront application registrations, their channels and allowed browser origins.',
  },
  keywords:
    'e-shop aplikace registr registrace kanál origin prohlížeč storefront application registry registration channel origin browser',
  label: {
    cs: 'Registr e-shopů',
    en: 'Storefront registry',
  },
  reads: {
    // Introduced by main for search: an owner-to-owner, workload or staff list read, never a general agent tool.
    'list-storefront-applications': OntosMcpHidden,
    // Owner-to-owner reads of the Storefront API edge and the owners serving a storefront, never an agent tool.
    'current-storefront-application': 'hidden',
    'resolve-storefront-client-binding': 'hidden',
    'storefront-applications': {
      title: {
        cs: 'Registrované aplikace e-shopů',
        en: 'Registered storefront applications',
      },
    },
    'verify-current-storefront-application-v1': 'hidden',
  },
});
