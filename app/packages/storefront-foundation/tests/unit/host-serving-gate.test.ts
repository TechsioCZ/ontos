import { StorefrontPageResponseSchema } from '@app/commerce-storefront-api-contracts/host-bindings';
import { D24HostAdmission, resourceOperation } from '@app/storefront-foundation/d24';
import {
  HostAdmission,
  HostAdmissionUnavailableError,
  StorefrontDeploymentProfileSchema,
} from '@app/storefront-foundation/host';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { NormalizedHostSchema } from '@app/storefront-url-contracts';
import { Effect, Layer, Redacted, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { decodeProfile, shopHost } from '../support/deployment.ts';

const decodeHost = Schema.decodeSync(NormalizedHostSchema);
const profile = decodeProfile();
const credentials = { clientId: Redacted.make('client'), clientSecret: Redacted.make('secret') };
const response = Schema.decodeUnknownSync(StorefrontPageResponseSchema)({
  context: { channel: 'B2C', choices: [], status: 'SELECTION_REQUIRED' },
  hostRevision: 3,
  indexable: true,
  page: { _tag: 'UNKNOWN' },
});

const resolve = (host: string, authenticated = true) => {
  const local = { credentials, profile };
  const deployment = Layer.succeed(
    StorefrontDeployment,
    authenticated ? { ...local, requestHost: shopHost, response } : local,
  );
  return Effect.flatMap(Effect.service(HostAdmission), (gate) => gate.resolve(decodeHost(host))).pipe(
    Effect.provide(D24HostAdmission.pipe(Layer.provide(deployment))),
  );
};

it.effect('admits only the approved host of this authenticated response without another network request', () =>
  Effect.gen(function* own() {
    expect(yield* resolve(shopHost)).toStrictEqual({
      binding: { application: profile.application, bindingRevision: 3, host: shopHost, state: 'CURRENT' },
      outcome: 'BOUND',
    });
    expect(yield* resolve('www.shop.example.test')).toEqual({ outcome: 'UNKNOWN_HOST' });
    expect(yield* resolve('unknown.example.test')).toEqual({ outcome: 'UNKNOWN_HOST' });
  }),
);

it.effect('fails closed without an authenticated resource response', () =>
  Effect.gen(function* missing() {
    const result = yield* Effect.result(resolve(shopHost, false));
    expect(Result.getOrThrow(Result.flip(result))).toBeInstanceOf(HostAdmissionUnavailableError);
  }),
);

it('dispatches the presentation namespace to its resource operation', () => {
  expect(resourceOperation(profile, '/cs/cs-product/drill')).toBe('products.localized');
  expect(resourceOperation(profile, '/en/en-content/about')).toBe('contents.localized');
  expect(resourceOperation(profile, '/cs')).toBe('contents.homepage');
  expect(resourceOperation(profile, '/cs/promo')).toBe('contents.homepage');
});

it('uses each configured language namespace even when two languages exchange segment names', () => {
  const tailored = Schema.decodeUnknownSync(StorefrontDeploymentProfileSchema)({
    ...profile,
    languages: profile.languages.map((route) => ({
      ...route,
      namespaces:
        route.urlSegment === 'cs'
          ? { content: 'story', product: 'shop', productCategory: 'groups' }
          : { content: 'shop', product: 'story', productCategory: 'groups' },
    })),
  });
  expect(resourceOperation(tailored, '/cs/shop/item')).toBe('products.localized');
  expect(resourceOperation(tailored, '/en/shop/story')).toBe('contents.localized');
});
