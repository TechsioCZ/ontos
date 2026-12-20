import { randomUUID } from 'node:crypto';
import { TestClock } from 'effect/testing';
import { Fiber, Effect, Match, Exit, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { referenceCheckpoint, referenceCall } from './reference-publication.mts';
import { ownerClientForSession } from './seed-client.mts';

import { expect, it } from 'effect-rstest';
import { isReferenceSearchSite, publishReferenceSearch } from './reference-search.mts';

const fixture = () => {
  const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
  const storefrontAppId = 'ontos-demo-reference';
  const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
  const storefrontApplicationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const input = {
    legalEntityId,
    readerPrincipalId: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    runId: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    shellUrl: 'https://ontos.web-revolution.cz',
    storefrontAppId,
    storefrontApplicationId,
    tenantId,
  };
  const startsAt = '2026-01-01T00:00:00.000Z';
  const app = {
    allowedChannels: ['B2C'],
    allowedOrigins: ['https://ontos-shop.web-revolution.cz'],
    effectiveInterval: { effectiveFrom: startsAt },
    lifecycle: 'ACTIVE',
    revision: 3,
    storefrontAppId,
    storefrontApplicationRef: { resourceId: storefrontApplicationId, tenantId },
  };
  const scope = {
    effectivePeriod: { startsAt },
    marketRef: { resourceId: '567de350-9c42-8454-a484-8a8a609e30e3', tenantId },
    sellingLegalEntityRef: { resourceId: legalEntityId, tenantId },
  };
  const market = {
    ...scope,
    channels: ['B2C'],
    definitionRevisionRef: { resourceId: 'revision', tenantId },
    lifecycle: 'ACTIVE',
    marketCode: 'ONTOSDEMO-CZ',
    supportedLocales: ['cs'],
  };
  const link = {
    ...scope,
    associationRef: { resourceId: '583ef395-8195-8fad-9f4e-f5b3fcb0a995', tenantId },
    channel: 'B2C',
    marketDefinitionRevisionRef: market.definitionRevisionRef,
    storefrontRef: { appId: storefrontAppId, tenantId },
  };
  const site = {
    catalog: { associations: [link], markets: [market] },
    registry: { applications: [app, { ...app, storefrontAppId: 'ontos-demo-search' }] },
  };
  return { app, check: () => isReferenceSearchSite(input, site, 1_800_000_000_000), input, link, market, site };
};
it('only the current reference Registry identity and Czech Demo market qualify alongside another shop', () => {
  expect(fixture().check()).toBe(true);
  const changes: ((f: ReturnType<typeof fixture>) => void)[] = [
    (f) => {
      f.input.shellUrl = 'https://other.invalid';
    },
    (f) => {
      f.input.storefrontAppId = 'ontos-demo-search';
    },
    (f) => {
      f.app.storefrontApplicationRef.resourceId = f.input.runId;
    },
    (f) => {
      f.link.associationRef.resourceId = f.input.runId;
    },
    (f) => {
      f.link.marketDefinitionRevisionRef = { ...f.market.definitionRevisionRef, resourceId: 'stale' };
    },
    (f) => {
      f.link.sellingLegalEntityRef.resourceId = f.input.runId;
    },
    (f) => {
      f.market.supportedLocales = ['en'];
    },
    (f) => {
      f.site.catalog.associations.push(f.link);
    },
    (f) => {
      f.app.effectiveInterval.effectiveFrom = '2036-02-01T00:00:00.000Z';
    },
    (f) => {
      f.input.tenantId = f.input.runId;
    },
  ];
  for (const change of changes) {
    const f = fixture();
    change(f);
    expect(f.check()).toBe(false);
  }
});

const assembly = (failure?: 'publish' | 'validation' | 'stale' | 'wrong' | 'lane') => {
  const { input, market } = fixture();
  const tuple = { languageTag: 'cs', marketId: market.marketRef.resourceId, storefrontAppId: input.storefrontAppId };
  const keys: string[] = [];
  const paths: string[] = [];
  const laneId = randomUUID();
  const revisionId = randomUUID();
  const sliceId = randomUUID();
  let runId = randomUUID();
  const http = HttpClient.make((request, url) => {
    const reply = (value: Schema.Json, status = 200) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(value, { status })));
    expect(request.method).toBe('POST');
    const body: unknown = Match.value(request.body).pipe(
      Match.tag('Uint8Array', (data) =>
        Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(new TextDecoder().decode(data.body)),
      ),
      Match.orElse(() => null),
    );
    if (url.pathname === '/shell-super-app-api/auth/gateway-context') {
      expect(body).toEqual({
        audience: 'commerce-search',
        compositionRevision: 'fixture',
        legalEntityId: input.legalEntityId,
      });
      return reply({ apiBaseUrl: '/owner', compositionRevision: 'fixture', token: 'token' });
    }
    expect(request.headers['authorization']).toBe('Bearer token');
    const path = url.pathname.slice('/owner'.length);
    paths.push(path);
    if (path === '/reads/search-projection-status') {
      expect(body).toEqual({});
      if (paths.length > 3 && failure && ['stale', 'wrong', 'lane'].includes(failure)) {
        return reply({}, 403);
      }
      return reply({
        groupUnits: [],
        reconciliationIntervalMs: 1000,
        slices: [
          {
            ...tuple,
            freshness: 'READY',
            lanes: [{ laneId, profileFingerprint: 'profile', state: failure === 'lane' ? 'VERIFIED' : 'SERVING' }],
            languageTag: failure === 'wrong' ? 'de' : 'cs',
            runs: [{ laneId, runId, startedAt: '2026-01-01T00:00:00.000Z', status: 'ACTIVATED' }],
            servingLaneId: laneId,
            sliceId,
            state: 'ACTIVE',
          },
        ],
      });
    }
    if (path === '/reads/search-configuration-revisions') {
      return reply({ items: [] });
    }
    const key = request.headers['idempotency-key'];
    if (key === undefined) {
      return Effect.die('Missing idempotency key');
    }
    if (path === '/commerce-search/actions/publish-storefront-search') {
      expect(body).toEqual(tuple);
      keys.push(key);
      if (failure === 'publish') {
        return reply({}, 403);
      }
      if (failure !== 'stale' && keys.length !== 2) {
        runId = randomUUID();
      }
      if (keys.length === 1 && !failure) {
        return Effect.fail(
          new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) }),
        );
      }
      return reply({ requestId: randomUUID() });
    }
    if (path === '/commerce-search/actions/save-storefront-search-configuration-draft') {
      return reply({ draftVersion: 1, revisionId });
    }
    if (path === '/commerce-search/actions/validate-storefront-search-configuration') {
      return failure === 'validation'
        ? reply({}, 403)
        : reply({
            observedGeneration: 0,
            outcome: 'READY',
            problems: [],
            revisionId,
            validationId: randomUUID(),
            warnings: [],
          });
    }
    if (path === '/commerce-search/actions/activate-storefront-search-configuration') {
      return reply({ activationId: randomUUID(), generation: 1, revisionId });
    }
    return Effect.die(`Unexpected route ${path}`);
  });
  const checkpoint = referenceCheckpoint({ ...input, homepageKey: 'home', productKey: 'product' }, (_, key) => key);
  const client = ownerClientForSession(input, input.shellUrl, 'cookie', 'fixture', checkpoint);
  const call = referenceCall(client.call, () => Effect.die('Unexpected tenant request'));
  return {
    keys,
    paths,
    program: publishReferenceSearch(call, input.runId).pipe(Effect.provideService(HttpClient.HttpClient, http)),
  };
};
it.effect(
  'seller publication replays lost acknowledgement against original baseline, then rebuilds with a new key',
  () =>
    Effect.gen(function* checkReplay() {
      const { keys, paths, program } = assembly();
      const statusStep = 'search-projection-status';
      const publishStep = 'publish-storefront-search';
      yield* program;
      expect(keys).toHaveLength(3);
      expect(keys[0]).toBe(keys[1]);
      expect(keys[2]).not.toBe(keys[0]);
      expect(paths.map((p) => p.split('/').at(-1))).toEqual([
        statusStep,
        publishStep,
        publishStep,
        statusStep,
        'search-configuration-revisions',
        'save-storefront-search-configuration-draft',
        'validate-storefront-search-configuration',
        'activate-storefront-search-configuration',
        statusStep,
        publishStep,
        statusStep,
      ]);
    }),
);
for (const failure of ['publish', 'validation', 'stale', 'wrong', 'lane'] as const) {
  it.effect(`refuses ${failure} before activation`, () =>
    Effect.gen(function* checkFailure() {
      const { paths, program } = assembly(failure);
      const fiber = yield* Effect.forkChild(program);
      yield* TestClock.adjust('3 seconds');
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
      expect(paths.some((path) => path.endsWith('/activate-storefront-search-configuration'))).toBe(false);
      expect(paths.some((path) => path.endsWith('/validate-storefront-search-configuration'))).toBe(
        failure === 'validation',
      );
      expect(paths.filter((path) => path.endsWith('/publish-storefront-search'))).toHaveLength(1);
    }),
  );
}
