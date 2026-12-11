import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Context, Effect, Inspectable, Layer, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  PartyRegistrySearchClient,
  PartyRegistrySearchClientLive,
  SearchInvocationAuthoritySchema,
} from '../../src/api/search-client.ts';
import type { SearchInvocationAuthority } from '../../src/api/search-client.ts';

const authority = (name: string): SearchInvocationAuthority => ({
  authorization: Redacted.make(`Bearer ${name}`),
  'x-ontos-composition-revision': name === 'first' ? 'a'.repeat(64) : 'b'.repeat(64),
  'x-correlation-id': `${name}-correlation`,
});

const emptySearchResponse = (_request: HttpClientRequest.HttpClientRequest): Response => Response.json([]);

const makeNetwork = Effect.sync(() => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const fetchRequests: Request[] = [];
  const responses: HttpClientResponse.HttpClientResponse[] = [];
  const sources: Response[] = [];
  let respond = emptySearchResponse;
  const httpClient = HttpClient.make((request) => {
    requests.push(request);
    const source = respond(request);
    sources.push(source);
    const response = HttpClientResponse.fromWeb(request, source);
    responses.push(response);
    return response.arrayBuffer.pipe(Effect.as(response));
  }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl('https://owner.example/owner-api')));
  const fetch: typeof globalThis.fetch = (input, init) => {
    fetchRequests.push(new Request(input, init));
    return Promise.resolve(Response.json({ value: 'default-fetch' }));
  };
  return {
    fetch,
    fetchRequests,
    httpClient,
    requests,
    responses,
    sources,
    reset: (next: typeof respond = emptySearchResponse) => {
      requests.length = 0;
      fetchRequests.length = 0;
      responses.length = 0;
      sources.length = 0;
      respond = next;
    },
  };
});

class SearchClientNetwork extends Context.Service<SearchClientNetwork, Effect.Success<typeof makeNetwork>>()(
  '@app/party-registry/tests/unit/search-client.test/SearchClientNetwork',
) {}

const networkLayer = Layer.effect(SearchClientNetwork, makeNetwork);
const transports = Layer.mergeAll(
  Layer.effect(HttpClient.HttpClient, SearchClientNetwork.pipe(Effect.map((network) => network.httpClient))),
  Layer.effect(FetchHttpClient.Fetch, SearchClientNetwork.pipe(Effect.map((network) => network.fetch))),
  Layer.succeed(HttpClient.TracerPropagationEnabled, false),
).pipe(Layer.provideMerge(networkLayer));
const searchRoot = PartyRegistrySearchClientLive.pipe(Layer.provideMerge(transports));

const UnrelatedApi = HttpApi.make('UnrelatedApi').add(
  HttpApiGroup.make('unrelated').add(
    HttpApiEndpoint.get('read', '/read', { success: Schema.Struct({ value: Schema.String }) }),
  ),
);

const party = {
  archived: false,
  matchedViaAlias: false,
  ref: {
    moduleId: 'party.registry',
    resourceId: '30000000-0000-4000-8000-000000000001',
    resourceType: 'party.registry.party',
    tenantId: '10000000-0000-4000-8000-000000000001',
  },
  title: 'Party',
};
const counterparty = {
  currentRoles: ['CUSTOMER'],
  legalEntity: { legalEntityId: '20000000-0000-4000-8000-000000000001', tenantId: party.ref.tenantId },
  party,
  ref: { ...party.ref, resourceType: 'party.registry.counterparty' },
};

it.layer(searchRoot)('native Search-only client', (suite) => {
  suite.effect('the owning boundary rejects missing or malformed authority with zero outbound requests', () =>
    Effect.gen(function* missingSearchAuthority() {
      const network = yield* SearchClientNetwork;
      network.reset();
      const client = yield* PartyRegistrySearchClient;
      const absent = yield* Schema.decodeUnknownEffect(SearchInvocationAuthoritySchema)({}).pipe(Effect.flip);
      expect(Schema.isSchemaError(absent)).toBe(true);
      const missingCredential = { ...authority('first'), authorization: Redacted.make('') };
      const partiesFailure = yield* client
        .parties({ payload: { query: 'canonical' } }, missingCredential)
        .pipe(Effect.scoped, Effect.flip);
      const counterpartiesFailure = yield* client
        .counterparties({ payload: { query: 'canonical' } }, missingCredential)
        .pipe(Effect.scoped, Effect.flip);
      expect(Schema.isSchemaError(partiesFailure)).toBe(true);
      expect(Schema.isSchemaError(counterpartiesFailure)).toBe(true);
      expect(network.requests).toHaveLength(0);
      expect(network.fetchRequests).toHaveLength(0);
    }),
  );

  suite.effect('reuses generated accessors with fresh credentials and revisions across concurrent invocations', () =>
    Effect.gen(function* freshSearchAuthority() {
      const network = yield* SearchClientNetwork;
      network.reset();
      const client = yield* PartyRegistrySearchClient;
      const first = authority('first');
      const second = authority('second');
      const invoke = (invocation: SearchInvocationAuthority) =>
        Effect.all(
          [
            client.parties({ payload: { query: 'canonical' } }, invocation),
            client.counterparties({ payload: { query: 'canonical', role: 'CUSTOMER' } }, invocation),
          ],
          { concurrency: 'unbounded' },
        ).pipe(Effect.scoped);
      expect(yield* Effect.all([invoke(first), invoke(second)], { concurrency: 'unbounded' })).toEqual([
        [[], []],
        [[], []],
      ]);
      expect(yield* invoke(first)).toEqual([[], []]);
      expect(network.requests).toHaveLength(6);
      for (const request of network.requests) {
        const invocation = request.headers['x-correlation-id'] === first['x-correlation-id'] ? first : second;
        expect(request.url.startsWith('https://owner.example/owner-api')).toBe(true);
        expect(request.headers['authorization']).toBe(Redacted.value(invocation.authorization));
        expect(request.headers['x-correlation-id']).toBe(invocation['x-correlation-id']);
        expect(request.headers['x-ontos-composition-revision']).toBe(invocation['x-ontos-composition-revision']);
        expect(request.headers['traceparent']).toBeUndefined();
      }
      expect(Inspectable.toStringUnknown(first)).not.toContain('Bearer first');
      expect(Inspectable.toStringUnknown(second)).not.toContain('Bearer second');
    }),
  );

  suite.effect('keeps an unrelated generated call on default Fetch in the same request and native-client scope', () =>
    Effect.gen(function* unrelatedGeneratedCallStaysIndependent() {
      const network = yield* SearchClientNetwork;
      network.reset();
      const client = yield* PartyRegistrySearchClient;
      yield* client.parties({ payload: { query: 'canonical' } }, authority('first')).pipe(Effect.scoped);
      const unrelated = yield* makeGovernedEffectBffClient(
        {
          api: UnrelatedApi,
          credential: Redacted.make('Bearer unrelated'),
          defaultApiPrefix: 'https://unrelated.example/api',
          requestCorrelation: 'unrelated-correlation',
        },
        { compositionRevision: 'c'.repeat(64) },
      );
      expect(yield* unrelated.unrelated.read({})).toEqual({ value: 'default-fetch' });
      expect(network.requests).toHaveLength(1);
      expect(network.fetchRequests).toHaveLength(1);
      const request = yield* Effect.fromNullishOr(network.fetchRequests[0]);
      expect(request.url).toBe('https://unrelated.example/api/read');
      expect(request.headers.get('authorization')).toBe('Bearer unrelated');
      expect(request.headers.get('x-correlation-id')).toBe('unrelated-correlation');
      expect(request.headers.get('x-ontos-composition-revision')).toBe('c'.repeat(64));
    }),
  );

  suite.effect('preserves the native and original Web responses after priming bytes for generated decoding', () =>
    Effect.gen(function* preservesNativeResponse() {
      const network = yield* SearchClientNetwork;
      network.reset();
      const client = yield* PartyRegistrySearchClient;
      const [decoded, response] = yield* client
        .parties(
          {
            payload: { query: 'canonical' },
            responseMode: 'decoded-and-response',
          },
          authority('first'),
        )
        .pipe(Effect.scoped);
      expect(decoded).toEqual([]);
      expect(response).toBe(network.responses[0]);
      expect(Option.getOrUndefined(HttpClientResponse.toWeb(response))).toBe(network.sources[0]);
    }),
  );

  suite.effect('decodes valid Party and Counterparty rows with the strict generated contracts', () =>
    Effect.gen(function* validSearchRows() {
      const network = yield* SearchClientNetwork;
      network.reset((request) => Response.json(request.url.endsWith('/counterparties') ? [counterparty] : [party]));
      const client = yield* PartyRegistrySearchClient;
      const rows = yield* Effect.all(
        [
          client.parties({ payload: { query: 'canonical' } }, authority('first')),
          client.counterparties({ payload: { query: 'canonical' } }, authority('first')),
        ],
        { concurrency: 1 },
      ).pipe(Effect.scoped);
      expect(rows).toEqual([[party], [counterparty]]);
    }),
  );

  const excessCases = [
    { operation: 'parties', location: 'row', row: { ...party, privateEvidence: 'Do not expose' } },
    {
      operation: 'parties',
      location: 'reference',
      row: { ...party, ref: { ...party.ref, privateEvidence: 'Do not expose' } },
    },
    { operation: 'counterparties', location: 'row', row: { ...counterparty, privateEvidence: 'Do not expose' } },
    {
      operation: 'counterparties',
      location: 'party',
      row: { ...counterparty, party: { ...party, privateEvidence: 'Do not expose' } },
    },
  ];
  for (const { operation, location, row } of excessCases) {
    suite.effect(`rejects excess ${operation} ${location} fields rather than stripping them`, () =>
      Effect.gen(function* strictGeneratedSearchDecoding() {
        const network = yield* SearchClientNetwork;
        network.reset(() => Response.json([row]));
        const client = yield* PartyRegistrySearchClient;
        const failure =
          operation === 'parties'
            ? yield* client
                .parties({ payload: { query: 'canonical' } }, authority('first'))
                .pipe(Effect.scoped, Effect.flip)
            : yield* client
                .counterparties({ payload: { query: 'canonical' } }, authority('first'))
                .pipe(Effect.scoped, Effect.flip);
        expect(Schema.isSchemaError(failure)).toBe(true);
      }),
    );
  }
});
