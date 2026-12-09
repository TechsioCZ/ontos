import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { Effect, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { delegationNamespaceRegistryEffect } from '../../api/auth/gateway-delegation-namespaces.ts';
import { makeInstalledModuleCatalogLayer } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { enrolledModuleCredentials } from '../support/module-credential-enrolment.ts';

/** One installed module whose attested credential binds it to the delegation endpoint. */
const compositionWithPrivacy = makeCompositionSnapshot([
  makeModuleContractFixture({ appId: 'privacy', moduleId: 'privacy.core' }),
]);

/** Customer delegation adds the Commerce namespace for one resolution; the endpoint itself must never register it. */
it.effect('registers only the staff namespace for the delegation endpoint', () =>
  Effect.gen(function* staffOnly() {
    const snapshot = yield* compositionWithPrivacy;
    const [privacy] = snapshot.composition.modules;
    const registry = yield* delegationNamespaceRegistryEffect.pipe(
      Effect.provide(
        Layer.merge(
          enrolledModuleCredentials([
            {
              appId: 'privacy',
              providerKeyId: 'privacy-module-key',
              release: {
                buildMarker: privacy?.deployment.buildMarker ?? '',
                compositionRevision: snapshot.composition.revision,
              },
            },
          ]),
          makeInstalledModuleCatalogLayer(Effect.succeed(snapshot)),
        ),
      ),
    );
    expect(Option.isSome(yield* registry.lookup(STAFF_AUTHENTICATION_NAMESPACE_ID))).toBe(true);
    expect(
      Option.isNone(
        yield* registry.lookup(
          Schema.decodeUnknownSync(AuthenticationNamespaceIdSchema)(COMMERCE_AUTHENTICATION_NAMESPACE_ID),
        ),
      ),
    ).toBe(true);
  }),
);
