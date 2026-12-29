import { referenceClientId } from '@app/storefront-foundation/testing';
import { Layer, Effect, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { decideStorefrontRequest } from '../../src/bff/storefront-guard.ts';
import { isToken, storefrontWorld } from '../support/world.ts';

const request = {
  headers: new Headers({ host: 'shop.example.test' }),
  method: 'GET',
  rawPath: '/cs',
  rawQuery: '',
};

const REFERENCE_SECRET = 'test-only-secret-value';

const basic = (clientId: string, clientSecret: string) =>
  ['Basic', Buffer.from([clientId, clientSecret].join(':')).toString('base64')].join(' ');

const otherApplication = {
  storefrontAppId: 'second-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000013',
  tenantId: '0198c000-0000-7000-8000-000000000011',
};

it.effect('serves two deployments side by side, each with its own credentials, Tenant and token cache', () =>
  Effect.gen(function* twoDeployments() {
    const first = storefrontWorld();
    const second = storefrontWorld({
      application: otherApplication,
      clientId: 'second-client',
      clientSecret: Redacted.make('second-secret'),
    });
    const one = yield* decideStorefrontRequest(request).pipe(Effect.provideContext(yield* Layer.build(first.layer)));
    const two = yield* decideStorefrontRequest(request).pipe(Effect.provideContext(yield* Layer.build(second.layer)));
    expect(one.kind).toBe('RENDER');
    expect(two.kind).toBe('RENDER');
    expect(first.network.seen.filter(isToken).map((seen) => seen.headers['authorization'])).toEqual([
      basic(referenceClientId, REFERENCE_SECRET),
      basic(referenceClientId, REFERENCE_SECRET),
    ]);
    expect(second.network.seen.filter(isToken).map((seen) => seen.headers['authorization'])).toEqual([
      basic('second-client', 'second-secret'),
      basic('second-client', 'second-secret'),
    ]);
  }),
);

it.effect('keeps one deployment serving while the other one’s credential is refused', () =>
  Effect.gen(function* oneRevoked() {
    const revoked = storefrontWorld({}, [[isToken, Response.json({ error: 'invalid_client' }, { status: 401 })]]);
    const healthy = storefrontWorld();
    const refused = yield* decideStorefrontRequest(request).pipe(
      Effect.provideContext(yield* Layer.build(revoked.layer)),
    );
    const served = yield* decideStorefrontRequest(request).pipe(
      Effect.provideContext(yield* Layer.build(healthy.layer)),
    );
    expect(refused).toMatchObject({ kind: 'ANSWER', response: { status: 503 } });
    expect(served.kind).toBe('RENDER');
  }),
);
