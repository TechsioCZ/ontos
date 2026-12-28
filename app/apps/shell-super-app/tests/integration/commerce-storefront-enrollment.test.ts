import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeAuthenticationService } from '../../api/auth/service.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { enrollRetailCustomer } from '../support/commerce-storefront-enrollment.ts';
import { startMailSink } from '../support/commerce-storefront-enrollment-mail.ts';
import { assignedPortalRoles } from '../support/commerce-storefront-real-roles.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * A Retail customer enrolls through the owners' own public path (E29 #1906, #1998; lane w93), signs in with the account
 * the realm made, and is the Retail customer of the Storefront API: `POST /customer-enrollments`, the verification mail,
 * the owner's continuation (Party Registry, Customer Context's profile and binding) and Core's portal roles. See
 * `commerce-storefront-enrollment.ts` for the one fact that is still written by SQL.
 */
const composed = {
  makeAuthDatabase,
  makeAuthenticationService,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '900 seconds' })(
  'the Retail enrollment of the composed Commerce Storefront API',
  (suite) => {
    suite.effect(
      'enrolls a Retail customer, whose account the portal realm made, signs it in and reads its own profile',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* enrollment() {
              const mail = yield* startMailSink();
              const world = yield* makeWorld(accessCase, composed, {
                enrollment: { mailCertificateFile: mail.certificateFile, mailEndpoint: mail.endpoint },
                invitations: true,
                realPortalRoles: true,
                routeDeadlineMillis: 60_000,
                seedByActions: true,
              });
              const customer = yield* enrollRetailCustomer(world, mail);
              const roles = yield* assignedPortalRoles(accessCase, customer.principalId);
              expect(roles.length, JSON.stringify(roles)).toBeGreaterThan(0);
              const cookie = yield* signIn(world, customer.email);
              const bearer = yield* world.accessToken(world.storefront);
              const me = yield* world.storefrontCall({ bearer, cookie, path: 'me' });
              expect(me.status, me.text).toBe(200);
              expect(me.text).toContain(customer.profileId);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      900_000,
    );
  },
);
