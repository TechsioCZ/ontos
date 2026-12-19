import { defineOntosMcpContribution } from '@app/core-runtime';

export const storefrontRegistryMcpContribution = defineOntosMcpContribution({
  actions: {
    'change-storefront-address': 'hidden',
    'change-storefront-language': 'hidden',
    // A host decides which public domain reaches which application across every Tenant; no agent tool performs it.
    'claim-storefront-host': 'hidden',
    'manage-storefront-reader': 'hidden',
    'register-storefront-application': {
      title: {
        cs: 'Zaregistrovat aplikaci e-shopu',
        en: 'Register a storefront application',
      },
    },
    // Writes Core workload bindings over the administrative database identity; a human operator runs
    // `pnpm storefront:client register|revoke` instead.
    'register-storefront-client-binding': 'hidden',
    'release-storefront-host': 'hidden',
    'revise-storefront-application': {
      title: {
        cs: 'Upravit registraci aplikace e-shopu',
        en: 'Revise a storefront application',
      },
    },
    'revoke-storefront-client-binding': 'hidden',
    'transfer-storefront-host': 'hidden',
    // What it states is published to anyone in the storefront's feeds; a person states it.
    'set-storefront-dispatch-time': 'hidden',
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
    // Owner-to-owner reads of the Storefront API edge and the owners serving a storefront, never an agent tool.
    'current-storefront-application': 'hidden',
    // Search uses this narrower list authority; the public MCP list is storefront-applications.
    'list-storefront-applications': 'hidden',
    'resolve-storefront-client-binding': 'hidden',
    'storefront-addresses': 'hidden',
    'storefront-application-hosts': 'hidden',
    'storefront-applications': {
      title: {
        cs: 'Registrované aplikace e-shopů',
        en: 'Registered storefront applications',
      },
    },
    'storefront-dispatch-time': 'hidden',
    'verify-current-storefront-application-v1': 'hidden',
  },
});
