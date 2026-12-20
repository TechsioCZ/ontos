import { randomUUID } from 'node:crypto';
import { Effect, Exit, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { provisionBusinessStorefront } from './business-storefront.mts';
import { demoId } from './fixture-ids.mts';
import type { SeedClient } from './seed-client.mts';

const namespace = 'dev-order-buyer-v1';
const catalog = 'commerce.market-catalog';
const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const marketId = demoId(namespace, 'market-b2b-cz');
const storefrontAppId = 'ontos-demo-b2b';
const origin = 'https://ontos-shop.web-revolution.cz';
const observedAt = '2026-12-20T00:00:00.000Z';
const startsAt = '2026-12-01T00:00:00.000Z';
const ref = (moduleId: string, kind: string, resourceId: string = randomUUID()) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${kind}`,
  tenantId,
});
const storefrontApplicationRef = ref('commerce.storefront-registry', 'storefront-application');
const marketRef = ref(catalog, 'market', marketId);
const definitionRevisionRef = ref(catalog, 'market-definition-revision');
const associationRef = ref(catalog, 'storefront-association', demoId(namespace, 'market-storefront'));
const sellingLegalEntityRef = ref('core.identity', 'legal-entity', legalEntityId);
const app = {
  allowedChannels: ['B2B'],
  allowedOrigins: [origin],
  effectiveInterval: { effectiveFrom: startsAt },
  lifecycle: 'ACTIVE',
  revision: 1,
  storefrontAppId,
  storefrontApplicationRef,
};
const b2c = {
  ...app,
  allowedChannels: ['B2C'],
  storefrontAppId: 'ontos-demo-reference',
  storefrontApplicationRef: ref('commerce.storefront-registry', 'storefront-application'),
};
const market = {
  channels: ['B2B'],
  definitionRevisionRef,
  effectivePeriod: { startsAt },
  jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
  lifecycle: 'ACTIVE',
  marketCode: 'ONTOS-DEMO-B2B-CZ',
  marketRef,
  purpose: 'Demo',
  revision: 1,
  sellingLegalEntityRef,
  supportedLocales: ['cs'],
};
const link = {
  associationRef,
  channel: 'B2B',
  effectivePeriod: { startsAt },
  marketDefinitionRevisionRef: definitionRevisionRef,
  marketRef,
  provenance: { kind: 'CONFIGURATION_ACTION', reference: namespace },
  revision: 1,
  sellingLegalEntityRef,
  storefrontRef: { appId: storefrontAppId, tenantId },
};
const fixture = () => {
  const writes: string[] = [];
  const state = { apps: [app], ignoreRevision: false, links: [link], markets: [market] };
  const client = (tenant: boolean) => {
    const call: SeedClient['call'] = (audience, path, schema, payload, response, write) =>
      Effect.gen(function* handle() {
        const body = yield* Schema.encodeEffect(schema)(payload);
        expect(tenant).toBe(write === true && audience === 'storefront-registry');
        if (write === true) {
          writes.push(path);
        }

        if (path === '/reads/storefront-applications') {
          return yield* Schema.decodeUnknownEffect(response)({ applications: [b2c, ...state.apps], observedAt });
        }
        if (path === '/reads/current-market-catalog') {
          return yield* Schema.decodeUnknownEffect(response)({
            associations: state.links,
            completenessEvidence: {
              observedAt,
              ownerRevision: '1',
              scope: { kind: 'EXACT_PREDICATE', predicateRef: 'catalog' },
            },
            markets: state.markets,
            observedAt,
          });
        }
        if (path === '/storefront-registry/actions/register-storefront-application') {
          expect(body).toMatchObject({ allowedChannels: ['B2B'], allowedOrigins: [origin], storefrontAppId });
          state.apps = [app];
          return yield* Schema.decodeUnknownEffect(response)({
            created: true,
            generation: 1,
            revision: 1,
            storefrontApplicationRef,
          });
        }
        if (path === '/storefront-registry/actions/revise-storefront-application') {
          expect(body).toMatchObject({
            allowedChannels: ['B2B'],
            allowedOrigins: [origin],
            effectiveInterval: app.effectiveInterval,
            expectedRevision: 1,
            storefrontApplicationRef,
          });
          if (!state.ignoreRevision) {
            state.apps = [{ ...app, revision: 2 }];
          }
          return yield* Schema.decodeUnknownEffect(response)({
            changed: true,
            generation: 2,
            previousRevision: 1,
            revision: 2,
            storefrontApplicationRef,
          });
        }
        if (path === '/commerce-market-catalog/actions/create-market') {
          expect(body).toMatchObject({
            channels: ['B2B'],
            marketCode: market.marketCode,
            marketId,
            sellingLegalEntityRef,
            supportedLocales: ['cs'],
          });
          state.markets = [market];
          return yield* Schema.decodeUnknownEffect(response)({
            created: true,
            definitionRevisionRef,
            marketRef,
            revision: 1,
          });
        }
        if (path === '/commerce-market-catalog/actions/associate-storefront') {
          expect(body).toMatchObject({
            channel: 'B2B',
            expectedMarketDefinitionRevisionRef: definitionRevisionRef,
            marketRef,
            storefrontRef: link.storefrontRef,
          });
          state.links = [link];
          return yield* Schema.decodeUnknownEffect(response)({
            associationRef,
            changed: true,
            marketRef,
            revision: 1,
          });
        }
        return yield* Effect.die(`Unexpected route ${path}`);
      });
    return { call };
  };
  return {
    run: provisionBusinessStorefront(client(false), client(true)).pipe(Effect.provide(FetchHttpClient.layer)),
    state,
    writes,
  };
};
it.effect('shares the approved browser origin without claiming the B2C host and reuses verified owners', () =>
  Effect.gen(function* create() {
    const { run, state, writes } = fixture();
    state.apps = [];
    state.markets = [];
    state.links = [];
    const result = yield* run;
    expect(result).toEqual({
      channel: 'B2B',
      legalEntityId,
      locale: 'cs',
      marketCode: market.marketCode,
      marketId,
      origin,
      storefrontAppId,
      storefrontApplicationId: storefrontApplicationRef.resourceId,
      tenantId,
    });
    expect(yield* run).toEqual(result);
    expect(writes).toHaveLength(3);
  }),
);
it.effect('revises only empty admission and resumes an interrupted association', () =>
  Effect.gen(function* revise() {
    const { run, state, writes } = fixture();
    state.apps = [{ ...app, allowedOrigins: [] }];
    state.links = [];
    yield* run;
    yield* run;
    expect(writes).toEqual([
      '/storefront-registry/actions/revise-storefront-application',
      '/commerce-market-catalog/actions/associate-storefront',
    ]);
  }),
);
it.effect('refuses ambiguous or drifted owners before writes', () =>
  Effect.gen(function* reject() {
    for (const drift of [
      { apps: [app, app] },
      { apps: [{ ...app, lifecycle: 'SUSPENDED' }] },
      { apps: [{ ...app, allowedChannels: ['B2C', 'B2B'] }] },
      { apps: [{ ...app, allowedOrigins: ['https://other.example'] }] },
      { apps: [{ ...app, allowedOrigins: [origin, 'https://other.example'] }] },
      { markets: [market, market] },
      { markets: [{ ...market, supportedLocales: ['en'] }] },
      { markets: [{ ...market, sellingLegalEntityRef: { ...sellingLegalEntityRef, resourceId: randomUUID() } }] },
      { links: [link, link] },
      { links: [{ ...link, channel: 'B2C' }] },
      { links: [{ ...link, marketDefinitionRevisionRef: { ...definitionRevisionRef, resourceId: randomUUID() } }] },
    ]) {
      const { run, state, writes } = fixture();
      Object.assign(state, drift);
      expect(Exit.isFailure(yield* Effect.exit(run))).toBe(true);
      expect(writes).toEqual([]);
    }
  }),
);
it.effect('requires owner readback even after a successful revision receipt', () =>
  Effect.gen(function* stale() {
    const { run, state } = fixture();
    state.apps = [{ ...app, allowedOrigins: [] }];
    state.ignoreRevision = true;
    expect(Exit.isFailure(yield* Effect.exit(run))).toBe(true);
  }),
);
