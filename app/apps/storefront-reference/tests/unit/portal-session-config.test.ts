import { PortalSessionRelay } from '@app/storefront-foundation/d24';
import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import { Context, ConfigProvider, Effect, Exit, Layer, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { PORTAL_AUTH_BASE_URL_ENV, portalAuthEndpointLayer } from '../../src/bff/portal-session-config.ts';

const signedIn = (env: Record<string, string>, network = fakeNetwork([[() => true, json(503, { code: 'x' })]])) =>
  Layer.build(PortalSessionRelay.layer.pipe(Layer.provide(portalAuthEndpointLayer), Layer.provide(network.layer))).pipe(
    Effect.map(Context.get(PortalSessionRelay)),
    Effect.flatMap((relay) =>
      relay.signIn({
        email: 'jana@example.test',
        origin: 'https://shop.example.test',
        password: Redacted.make('correct horse'),
      }),
    ),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
  );

it.effect('signs nobody in, and calls nothing, when the deployment states no portal', () => {
  const network = fakeNetwork([]);
  return Effect.gen(function* unstated() {
    expect(yield* signedIn({}, network)).toEqual({ outcome: 'UNAVAILABLE' });
    expect(yield* signedIn({ [PORTAL_AUTH_BASE_URL_ENV]: '  ' }, network)).toEqual({ outcome: 'UNAVAILABLE' });
    expect(network.seen).toHaveLength(0);
  });
});

it.effect('calls the portal the deployment states, and only that one', () => {
  const network = fakeNetwork([[() => true, json(401, { code: 'authentication_failed', status: 401 })]]);
  return Effect.gen(function* stated() {
    const result = yield* signedIn(
      { [PORTAL_AUTH_BASE_URL_ENV]: 'https://portal.example.test/ccc/api/portal-auth' },
      network,
    );
    expect(result).toEqual({ outcome: 'REFUSED', reason: 'AUTHENTICATION_FAILED' });
    expect(network.seen[0]?.url.toString()).toBe('https://portal.example.test/ccc/api/portal-auth/sign-in/email');
  });
});

it.effect('refuses to start with a portal base that is not a public base URL', () =>
  Effect.gen(function* refused() {
    for (const bad of ['not a url', 'ftp://portal.example.test', 'https://portal.example.test/a?x=1']) {
      const exit = yield* Effect.exit(signedIn({ [PORTAL_AUTH_BASE_URL_ENV]: bad }));
      expect(Exit.isFailure(exit)).toBe(true);
    }
  }),
);
