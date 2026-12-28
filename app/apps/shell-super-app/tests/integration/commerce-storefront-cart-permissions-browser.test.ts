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
  'permissions',
  [
    'i2.signin.rights',
    'i2.signin.revoked-write-reply',
    'i2.signin.transfer-keep',
    'i2.signin.transfer-use-guest',
    'i2.signin.no-role',
    'i2.signin.binding-revoked',
  ],
  composed,
);
