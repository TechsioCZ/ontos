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

cartBrowserSuite('recovery', ['i4.lost-reply', 'i4.owner-outage', 'i4.parallel'], composed);
