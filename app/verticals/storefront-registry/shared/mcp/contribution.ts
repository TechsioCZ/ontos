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
    cs: 'Registrace aplikací e-shopů a správa jejich aktuálních definic.',
    en: 'Storefront application registration and current definition administration.',
  },
  keywords: 'e-shop aplikace registr registrace konfigurace storefront application registry registration configuration',
  label: {
    cs: 'Registr e-shopů',
    en: 'Storefront registry',
  },
  reads: {
    // Introduced by main for search: an owner-to-owner, workload or staff list read, never a general agent tool.
    'list-storefront-applications': OntosMcpHidden,
    // Introduced by main; an owner-to-owner or workload read, never a general agent tool.
    'current-storefront-application': {
      title: {
        cs: 'Aktuální definice aplikace e-shopu',
        en: 'Current storefront application',
      },
    },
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
