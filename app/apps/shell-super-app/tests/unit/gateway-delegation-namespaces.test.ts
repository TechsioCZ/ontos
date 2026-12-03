import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ConfigProvider, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { delegationNamespaceRegistryEffect } from '../../api/auth/gateway-delegation-namespaces.ts';

const enrolled = ConfigProvider.fromUnknown({
  ONTOS_GATEWAY_MODULE_BINDINGS: JSON.stringify([
    {
      compositionRevision: 'a'.repeat(64),
      providerKeyId: 'privacy-module-key',
      sourceAppId: 'privacy',
      sourceBuildMarker: 'privacy-build',
    },
  ]),
});

/** Customer delegation adds the Commerce namespace for one resolution; the endpoint itself must never register it. */
it.effect('registers only the staff namespace for the delegation endpoint', () =>
  Effect.gen(function* staffOnly() {
    const registry = yield* delegationNamespaceRegistryEffect.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, enrolled),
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
