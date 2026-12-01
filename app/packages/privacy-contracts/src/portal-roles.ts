import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

/*
 * The person a Consent Subject is, as far as a portal serves them: their own Consent, nothing else. The module that
 * knows who such a person is assigns it while its own grant for them is live (Commerce Customer Context, with the
 * Retail Portal binding). The role only opens the capabilities; Privacy still asks that owner about the exact
 * profile and Consent Permission before it answers or changes a Consent. The change lookup asks no owner: Core finds
 * only the person's own invocation (#1423).
 */
export const PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: [
    'privacy.core.own-change-commit.read',
    'privacy.core.own-consent.read',
    'privacy.core.own-consent.withdraw',
  ],
  key: 'privacy.core.consent-subject',
  moduleKey: 'privacy.core',
  name: 'Správa vlastních souhlasů',
});
