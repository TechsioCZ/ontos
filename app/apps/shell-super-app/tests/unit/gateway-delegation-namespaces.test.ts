import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import { AuthenticationNamespaceRegistry } from '@app/core-runtime/auth/external-identity-admission';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { loadDelegationCaller } from '../../api/auth/gateway-delegation-namespaces.ts';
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
    const { namespaceContext } = yield* loadDelegationCaller('privacy-module-key', 'caller').pipe(
      Effect.provideContext(
        yield* Layer.build(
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
      ),
    );
    const registry = Context.get(namespaceContext, AuthenticationNamespaceRegistry);
    expect(Option.isSome(yield* registry.lookup(STAFF_AUTHENTICATION_NAMESPACE_ID))).toBe(true);
    expect(
      Option.isNone(
        yield* registry.lookup(
          yield* Schema.decodeUnknownEffect(AuthenticationNamespaceIdSchema)(COMMERCE_AUTHENTICATION_NAMESPACE_ID),
        ),
      ),
    ).toBe(true);
  }),
);

/** A delegated mint reads only its caller's credential: a key that is no bound module credential registers nothing. */
it.effect('registers the staff namespace for a mint only when its own key is a bound module credential', () =>
  Effect.gen(function* ownKeyOnly() {
    const snapshot = yield* compositionWithPrivacy;
    const [privacy] = snapshot.composition.modules;
    const catalog = makeInstalledModuleCatalogLayer(Effect.succeed(snapshot));
    const environment = yield* Layer.build(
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
        catalog,
      ),
    );
    const readCaller = loadDelegationCaller('privacy-module-key', 'caller');
    const { binding, namespaceContext: own } = yield* readCaller.pipe(Effect.provideContext(environment));
    expect(binding.sourceAppId).toBe('privacy');
    expect(
      Option.getOrThrow(
        yield* Context.get(own, AuthenticationNamespaceRegistry).lookup(STAFF_AUTHENTICATION_NAMESPACE_ID),
      ).allowedAudiences,
    ).toEqual([binding.sourceAppId]);
    const other = yield* loadDelegationCaller('integration-key', 'caller').pipe(
      Effect.provideContext(environment),
      Effect.flip,
    );
    expect(other).toMatchObject({ code: 'forbidden', reason: 'module_credential_unbound' });
    // The next mint must see withdrawal even with the same verified key and the same installed release.
    const withdrawn = yield* readCaller.pipe(
      Effect.provideContext(yield* Layer.build(Layer.merge(enrolledModuleCredentials([]), catalog))),
      Effect.flip,
    );
    expect(withdrawn).toMatchObject({ code: 'forbidden', reason: 'module_credential_unbound' });
  }),
);

it.effect('keeps Privacy originator revalidation separate from the Symmy mint audience', () =>
  Effect.gen(function* separateAudiences() {
    const snapshot = yield* makeCompositionSnapshot([
      makeModuleContractFixture({ appId: 'symmy-integration', moduleId: 'integration.symmy' }),
    ]);
    const [symmy] = snapshot.composition.modules;
    const environment = yield* Layer.build(
      Layer.merge(
        enrolledModuleCredentials([
          {
            appId: 'symmy-integration',
            providerKeyId: 'symmy-key',
            release: {
              buildMarker: symmy?.deployment.buildMarker ?? '',
              compositionRevision: snapshot.composition.revision,
            },
          },
        ]),
        makeInstalledModuleCatalogLayer(Effect.succeed(snapshot)),
      ),
    );
    const { namespaceContext: mint } = yield* loadDelegationCaller('symmy-key', 'caller').pipe(
      Effect.provideContext(environment),
    );
    const { binding, namespaceContext: originator } = yield* loadDelegationCaller(
      'symmy-key',
      'privacy-originator',
    ).pipe(Effect.provideContext(environment));
    expect(binding.sourceAppId).toBe('symmy-integration');
    expect(
      Option.getOrThrow(
        yield* Context.get(originator, AuthenticationNamespaceRegistry).lookup(STAFF_AUTHENTICATION_NAMESPACE_ID),
      ).allowedAudiences,
    ).toEqual(['privacy']);
    expect(
      Option.getOrThrow(
        yield* Context.get(mint, AuthenticationNamespaceRegistry).lookup(STAFF_AUTHENTICATION_NAMESPACE_ID),
      ).allowedAudiences,
    ).toEqual(['symmy-integration']);
  }),
);
