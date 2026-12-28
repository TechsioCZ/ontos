import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import { cartBrowserSuite } from '../support/commerce-storefront-cart-browser-suite.ts';

const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
  makeWorld,
};

cartBrowserSuite(
  'base',
  [
    'i1.browse',
    'i1.first-add',
    'i1.guest-path',
    'i1.guest-recap',
    'i1.refused-add',
    'i1.change-reload-remove',
    'i1.second-session',
    'i1.session-lost',
    'i4.stale-revision',
    'i2.signin-add-read',
    'i2.retail-lifecycle',
    'i2.revoked',
  ],
  composed,
);
