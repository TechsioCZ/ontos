import { fileURLToPath } from 'node:url';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { PORTAL_PASSWORD, seedPortalIdentity } from '../support/commerce-storefront-customer.ts';
import { enrollRetailCustomer } from '../support/commerce-storefront-enrollment.ts';
import { startMailSink } from '../support/commerce-storefront-enrollment-mail.ts';
import { assignedPortalRoles, revokeRetailActivation } from '../support/commerce-storefront-real-roles.ts';
import {
  assignRetailAdministratorRole,
  changeRetailCartPermission,
} from '../support/commerce-storefront-retail-permission-actions.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { runSignInJourneys } from '../support/storefront-acceptance/cart/browser-signin.ts';
import type { OwnerCart, SignInKit } from '../support/storefront-acceptance/cart/browser-signin.ts';
import type { JourneyRecord } from '../support/storefront-acceptance/cart/cart-acceptance-model.mts';
import { checkoutRevision } from '../support/storefront-acceptance/repository.ts';

/*
 * The browser journeys of a Retail customer who signs in through the sign-in page of the reference Storefront (E29 #1906,
 * #1998; lane w85): the same world, reference Storefront, BFF and D24 as `commerce-storefront-cart-browser.test.ts`, with
 * the customer's roles assigned by Core at its binding (`realPortalRoles`: no test role is granted on top), the
 * Storefront's deployment reaching the Commerce Portal Auth of Customer Context, and the customer signing in with the
 * e-mail and the password of its portal account. A Cart right is revoked or granted through Customer Context's own
 * Actions over HTTP between the phases. Which journeys run is chosen with `ONTOS_CART_BROWSER_ONLY`; what each saw is
 * recorded in `.cache/cart-browser-w85/journeys.json` for the commit it ran on.
 *
 * The customer is made by the owners' own public enrollment (lane w93): `POST /customer-enrollments`, the realm's account and
 * its verification mail, the owner's continuation with Party Registry, Customer Context's Retail profile and binding, and
 * the roles Core assigns at it. SUBSTITUTED: the Principal and Auth Binding of that account (written by SQL: Core refuses
 * the continuation's reservation, see `commerce-storefront-enrollment.ts`), the binding's own revocation (the owner's
 * in-process service: no HTTP route carries the customer's session to that Action), the account that holds no role (SQL),
 * the owner seeds written by SQL (stock, display price, Commerce Quantity rule, TAX state), and the Guest/Retail Carts'
 * times, which run on the real clock.
 */
const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);
const nodeProcess = process.getBuiltinModule('node:process');
const ENROLLMENT_JOURNEY = 'i2.signin.enrollment';

const appRoot = fileURLToPath(new URL('../../../../', import.meta.url));

const cartsOf = (world: World, holder: string) =>
  world.accessCase.admin
    .unsafe<{
      readonly id: string;
      readonly last_change: string;
      readonly open: boolean;
      readonly revision: number;
      readonly status: string;
      readonly text: string;
    }>(
      `select c.cart_id as id, c.status, (c.open_scope_key is not null) as open, c.last_intent_change_at::text as last_change,
              r.revision_number::int as revision, r.encoded_cart::text as text
         from commerce_cart.carts c
         join commerce_cart.cart_revisions r
           on r.tenant_id = c.tenant_id and r.cart_id = c.cart_id and r.revision_id = c.current_revision_id
        where c.tenant_id = '${world.tenantA}' and ${holder}
        order by c.last_intent_change_at`,
    )
    .pipe(
      Effect.map((rows) =>
        rows.map(({ id, last_change: lastChange, open, revision, status, text }): OwnerCart => ({
          id,
          lastChange,
          open,
          revision,
          status,
          text,
        })),
      ),
      Effect.orDie,
    );

const journeyRun = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* browserJourneys() {
      const mail = yield* startMailSink();
      const world = yield* makeWorld(accessCase, composed, {
        ...cartWorldOptions(true, true),
        enrollment: { mailCertificateFile: mail.certificateFile, mailEndpoint: mail.endpoint },
        invitations: true,
      });
      const bw = yield* bootBrowserWorld(accessCase, world, 'https', { directGrants: false, portalSignIn: true });
      yield* assignRetailAdministratorRole(accessCase, world);
      // The customer is the one the owners' own public enrollment makes (`commerce-storefront-enrollment.ts`): its account
      // by the portal realm, its Retail profile and binding by Customer Context, its roles by Core.
      const enrolled = yield* enrollRetailCustomer(world, mail);
      const enrolledWorld = { ...world, customer: { ...world.customer, ...enrolled } };
      const other = yield* seedPortalIdentity(accessCase, { legalEntityId: world.companyA, tenantId: world.tenantA });
      const kit: SignInKit = {
        carts: cartsOf(world, `c.creator_principal_id = '${enrolled.principalId}'`),
        change: (code, change) =>
          changeRetailCartPermission(enrolledWorld, bw.staff, { change, code }).pipe(
            Effect.map(({ status, text }) => ({ status, text })),
            Effect.orDie,
          ),
        customer: { email: enrolled.email, password: enrolled.password },
        guestCarts: cartsOf(world, 'c.guest_session_ref is not null'),
        other: { email: other.email, password: PORTAL_PASSWORD },
        // The binding's own revocation is the bound Principal's alone (`profile-persistence.ts`: "Only the bound Principal
        // may change its own binding"); no HTTP route carries the customer's own session to that Action, so the owner's
        // service runs in process, as in `cart-real-roles-retail.test.ts`.
        revokeBinding: revokeRetailActivation(
          accessCase,
          { legalEntityId: world.companyA, tenantId: world.tenantA },
          enrolled.profileId,
          enrolled,
        ).pipe(
          Effect.map((committed) => ({ status: 200, text: JSON.stringify(committed.outcome) })),
          Effect.provide(platform),
        ),
        roles: assignedPortalRoles(accessCase, enrolled.principalId).pipe(
          Effect.map((roles) => roles.map(({ roleKey }) => roleKey)),
        ),
      };
      // The roles Core holds for the customer right after the enrollment: a later journey revokes the binding.
      const roles = yield* kit.roles;
      const journeys = yield* runSignInJourneys(bw, kit);
      // The enrollment is the first step of every journey above; it is recorded as the journey it is.
      const enrollment: JourneyRecord = {
        calls: enrolled.calls,
        id: ENROLLMENT_JOURNEY,
        observed: `the customer enrolled through POST /customer-enrollments of D24 and the verification link of the realm's mail: the owners made the account (portal realm), the Party (Party Registry), the Retail profile and its binding (Customer Context), and Core assigned ${String(roles.length)} portal roles (${roles.join(', ')}); the Principal and its Auth Binding of the account were written by SQL`,
        outcome: roles.length > 0 ? 'PASSED' : 'FAILED',
      };
      const only = (nodeProcess.env['ONTOS_CART_BROWSER_ONLY'] ?? '').split(',').filter((id) => id !== '');
      const records =
        only.length === 0 || only.some((prefix) => ENROLLMENT_JOURNEY.startsWith(prefix))
          ? [enrollment, ...journeys]
          : journeys;
      const fileSystem = yield* FileSystem.FileSystem;
      const sha = (yield* checkoutRevision).trim();
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-browser-w85`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-browser-w85/journeys.json`,
        JSON.stringify({ journeys: records, sha }, undefined, 2),
      );
      const failed = records.filter(({ outcome }) => outcome === 'FAILED');
      expect(
        failed.map(({ firstFailingStep, id }) => `${id}: ${firstFailingStep ?? ''}`),
        JSON.stringify(failed),
      ).toEqual([]);
      expect(records.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '3600 seconds' })(
  'the composed Cart browser journeys of a Retail customer who signs in through the sign-in page',
  (suite) => {
    suite.effect(
      'signs in through the page with a real portal account and drives the Cart, the rights, the revocations and the transfer over the real D24',
      () => journeyRun,
      3_600_000,
    );
  },
);
