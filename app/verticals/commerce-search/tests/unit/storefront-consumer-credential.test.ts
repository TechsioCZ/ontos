import { StorefrontAddressesRequestSchema } from '@app/storefront-url-contracts/storefront-addresses';
import { Effect, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  SearchConsumerCredential,
  searchConsumerCredentialLayer,
} from '../../src/integrations/storefront-addresses/search-consumer-credential.ts';
import { json, registryNetwork } from '../support/fake-network.ts';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const principalId = '0198c000-0000-7000-8000-000000000002';
const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId,
};
const compositionRevision = 'a'.repeat(64);
const credential = searchConsumerCredentialLayer({
  keys: [{ apiKey: Redacted.make('search-key'), principalId, tenantId }],
  shellUrl: 'https://shell.example.test/shell-super-app-api',
});
const call = {
  compositionRevision,
  payload: Schema.decodeUnknownSync(StorefrontAddressesRequestSchema)({
    application,
    query: { _tag: 'LINKS', language: 'cs', productIds: [principalId] },
  }),
  requestCorrelation: principalId,
};
const gateway = {
  apiBaseUrl: '/storefront-registry-api',
  compositionRevision,
  expiresAt: 2_000_000_000,
  token: 'assertion',
};
it.layer(credential)((suite) => {
  suite.effect('buys a new Registry assertion on every read and forwards only the assertion', () => {
    const wire = registryNetwork([
      [
        (seen) => seen.url.pathname.endsWith('/gateway-context'),
        (_seen, attempt) => json(200, { ...gateway, token: `assertion-${attempt}` }),
      ],
      [(seen) => seen.url.pathname.endsWith('/reads/storefront-addresses'), json(200, { _tag: 'UNAVAILABLE' })],
    ]);
    return Effect.gen(function* fresh() {
      const reader = yield* SearchConsumerCredential;
      yield* reader.read(call);
      yield* reader.read(call);
      expect(wire.seen).toHaveLength(4);
      expect(wire.seen[1]?.headers['authorization']).not.toBe(wire.seen[3]?.headers['authorization']);
      expect(wire.seen[1]?.headers['x-api-key']).toBeUndefined();
      expect(wire.seen[0]?.body).toContain('storefront-registry');
    }).pipe(wire.transport);
  });
  suite.effect(
    'refuses another audience, composition, missing key or raw inventory without sending the assertion',
    () =>
      Effect.gen(function* refused() {
        const reader = yield* SearchConsumerCredential;
        for (const answer of [
          { ...gateway, apiBaseUrl: '/catalog-api' },
          { ...gateway, compositionRevision: 'b'.repeat(64) },
          { ...gateway, apiBaseUrl: '//foreign.example' },
        ]) {
          const wire = registryNetwork([[() => true, json(200, answer)]]);
          yield* reader.read(call).pipe(Effect.flip, wire.transport);
          expect(wire.seen).toHaveLength(1);
        }
        const wire = registryNetwork([]);
        for (const payload of [
          { ...call.payload, query: { _tag: 'PROFILE' } as const },
          yield* Schema.decodeUnknownEffect(StorefrontAddressesRequestSchema)({
            ...call.payload,
            application: { ...application, tenantId: principalId },
          }),
        ]) {
          yield* reader.read({ ...call, payload }).pipe(Effect.flip, wire.transport);
        }
        expect(wire.seen).toHaveLength(0);
      }),
  );
});
