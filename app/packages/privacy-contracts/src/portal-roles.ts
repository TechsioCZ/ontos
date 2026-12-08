import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

/*
 * What a signed-in shop customer may ask Privacy: their own Consent, nothing else. The module that knows who such a
 * person is assigns it while its own grant for them is live (Commerce Customer Context, with each Retail Portal binding
 * activation). The role only opens the capabilities; Privacy still asks that owner about the exact profile and its
 * `retail.consent.manage` permission before it answers or changes a Consent, and refuses everyone but the signed-in
 * customer themselves (#332, #1412).
 */
export const PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['privacy.core.consent.self-service', 'privacy.core.own-consent.read'],
  key: 'privacy.core.consent-subject',
  moduleKey: 'privacy.core',
  name: 'Správa vlastních souhlasů',
});
