import { expect, it } from 'effect-rstest';

import {
  CallLimits,
  d24PageLayer,
  D24Reader,
  RetailPriceReads,
  StorefrontTokenProvider,
} from '@app/storefront-foundation/d24';
import { OwnerResponseMismatchError } from '@app/storefront-foundation/resolution';
import { makeStorefrontProblem, StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import { Effect, Layer, Redacted, Schema } from 'effect';

import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { decodeProfile, deploymentLayer } from '../support/deployment.ts';
import { context, exampleBody, productRef, unitId, variantId, variantRef } from '../support/page.ts';

const profileId = '77777777-7777-4777-8777-777777777777';
const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const isRetail = (seen: SeenRequest) => seen.url.pathname.includes('/retail-profiles/');
const isPublicPrice = (seen: SeenRequest) =>
  seen.url.pathname.includes('/storefront/v1/products/') && seen.url.pathname.endsWith('/price');
const issued = json(200, { access_token: 'token-1', expires_in: 300, token_type: 'Bearer' });

const layer = (network: ReturnType<typeof fakeNetwork>) => {
  const base = Layer.merge(network.layer, deploymentLayer(decodeProfile()));
  const tokens = StorefrontTokenProvider.layer.pipe(Layer.provide(base));
  const reader = D24Reader.layer.pipe(Layer.provide(Layer.mergeAll(base, tokens, CallLimits.layer)));
  return Layer.merge(RetailPriceReads.layer.pipe(Layer.provide(Layer.merge(base, reader))), d24PageLayer(6, 'page-1'));
};

const query = (session: string) => ({
  context: context(),
  customerSession: Redacted.make(session),
  productRef: productRef(),
  profileId,
  quantity: '2',
  unitId,
  variantRef: variantRef(),
});

const refusedSession = (code: 'CUSTOMER_SESSION_EXPIRED' | 'CUSTOMER_SESSION_INVALID' | 'CUSTOMER_SESSION_REQUIRED') =>
  makeStorefrontProblem({ code }, 'edge-correlation').pipe(
    Effect.flatMap(Schema.encodeEffect(StorefrontProblemSchema)),
    Effect.map((body) => json(401, body, { 'www-authenticate': 'OntosCustomerSession' })),
  );

it.effect(
  'sends the server-held session on the protected read only, and answers a revoked one without any public read',
  () =>
    Effect.gen(function* revoked() {
      const network = fakeNetwork([
        [isToken, issued],
        [isRetail, yield* refusedSession('CUSTOMER_SESSION_INVALID')],
        [isPublicPrice, json(200, exampleBody('products.price', 200, { quantity: '2' }))],
      ]);
      const answer = yield* Effect.flatMap(Effect.service(RetailPriceReads), (reads) =>
        reads.read(query('revoked-session')),
      ).pipe(Effect.provideContext(yield* Layer.build(layer(network))));
      expect(answer).toMatchObject({ code: 'CUSTOMER_SESSION_INVALID', outcome: 'SESSION_REFUSED' });
      const sent = network.seen.filter(isRetail);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.headers['ontos-customer-session']).toBe('revoked-session');
      expect(sent[0]?.headers['authorization']).toBe('Bearer token-1');
      // No downgrade: neither a public price nor another identity is tried after the refusal.
      expect(network.seen.filter(isPublicPrice)).toHaveLength(0);
      expect(network.seen.filter(isToken)).toHaveLength(1);
    }),
);

it.effect('discloses the Retail price only when the answer is for the profile and the purchase asked', () =>
  Effect.gen(function* retail() {
    const body = { ...exampleBody('retail-product-price.read', 200, { quantity: '2' }), profileId };
    const network = fakeNetwork([
      [isToken, issued],
      [isRetail, json(200, body)],
    ]);
    const answer = yield* Effect.flatMap(Effect.service(RetailPriceReads), (reads) =>
      reads.read(query('good-session')),
    ).pipe(Effect.provideContext(yield* Layer.build(layer(network))));
    expect(answer).toMatchObject({ facts: { amount: '24.90' }, outcome: 'DISCLOSED' });
    const otherProfile = fakeNetwork([
      [isToken, issued],
      [isRetail, json(200, { ...body, profileId: '88888888-8888-4888-8888-888888888888' })],
    ]);
    const error = yield* Effect.flatMap(Effect.service(RetailPriceReads), (reads) =>
      reads.read(query('good-session')),
    ).pipe(Effect.provideContext(yield* Layer.build(layer(otherProfile))), Effect.flip);
    expect(error).toBeInstanceOf(OwnerResponseMismatchError);
    expect(variantId).toBeDefined();
  }),
);
