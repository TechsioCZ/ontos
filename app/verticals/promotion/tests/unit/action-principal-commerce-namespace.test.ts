import { AuthenticationNamespaceRegistry } from '@app/core-runtime/auth/external-identity-admission';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ACTION_GATEWAY_AUDIENCE,
  PromotionAuthenticationNamespaceRegistryLive,
} from '../../api/auth/action-principal.ts';

// Canonical CCC-owned protocol namespace; Promotion repeats the trusted deployment value, as Catalog does, so that
// Shell's delegation of a signed-in shop customer from Pricing (ADR-0035, ADR-0036) reaches the verify Read.
const COMMERCE_NAMESPACE = 'ontos.commerce.portal.better-auth.v1';

it.layer(Layer.mergeAll(NodeCrypto.layer, PromotionAuthenticationNamespaceRegistryLive))(
  'Promotion receiving registration',
  (suite) => {
    suite.effect('registers the Commerce portal and staff namespaces for only the Promotion audience', () =>
      Effect.gen(function* registrations() {
        const registry = yield* AuthenticationNamespaceRegistry;
        const commerce = yield* registry.lookup(AuthenticationNamespaceIdSchema.make(COMMERCE_NAMESPACE));
        expect(Option.getOrUndefined(commerce)).toEqual({
          allowedAudiences: [ACTION_GATEWAY_AUDIENCE],
          authenticationNamespaceId: COMMERCE_NAMESPACE,
          provider: 'commerce-portal-better-auth',
          requiresOperationAdmission: false,
          reservationPrincipalKind: 'human',
          subjectTypes: ['user'],
          trustedAttesterPrincipalIds: [],
        });
        const staff = yield* registry.lookup(STAFF_AUTHENTICATION_NAMESPACE_ID);
        expect(Option.getOrUndefined(staff)).toMatchObject({ allowedAudiences: [ACTION_GATEWAY_AUDIENCE] });
        expect(
          Option.isNone(yield* registry.lookup(AuthenticationNamespaceIdSchema.make('ontos.unit.unregistered.v1'))),
        ).toBe(true);
      }),
    );
  },
);
