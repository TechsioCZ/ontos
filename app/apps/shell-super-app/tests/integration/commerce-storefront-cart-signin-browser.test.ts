import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import { cartSignInSuite } from '../support/commerce-storefront-cart-signin-suite.ts';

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

cartSignInSuite(
  'sessions',
  [
    'i2.signin.enrollment',
    'i2.signin.lifecycle',
    'i2.signin.transfer-empty',
    'i2.signin.second-device',
    'i2.signin.old-session',
    'i2.signin.old-tab',
    'i2.signin.inactivity',
  ],
  composed,
);
