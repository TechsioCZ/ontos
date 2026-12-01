import type { ApplicationCompositionModule } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { ModuleReleaseTransportError, moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import {
  CounterpartiesProviderRequestSchema,
  CounterpartiesProviderResponseSchema,
  PartiesProviderRequestSchema,
  PartiesProviderResponseSchema,
} from '@app/party-registry/api/client';
import { GovernedClientTransport } from '@app/shared-contracts/client-transport';
import { counterpartyResourceDescriptor } from '@app/party-registry/resources/counterparty';
import { partyResourceDescriptor } from '@app/party-registry/resources/party';
import { Deferred, Effect, Fiber, Inspectable, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';
import { HttpClientError } from 'effect/http';

import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { ShellProviderUnavailableError } from '../../api/ontos-search/provider-contracts.ts';
import type { ShellSearchProviderRequest } from '../../api/ontos-search/provider-contracts.ts';
import { OntosSearchReleaseFetch } from '../../api/ontos-search/release-fetch.ts';
import { OntosSearchGateway, OntosSearchGatewayLive } from '../../api/ontos-search/transport.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const baseContract = makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' });
const declaration = (key: string) => ({
  key,
  kind: 'read',
  modes: ['run'],
  placement: { group: 'search', level: 'basic' },
  risk: 'sensitive',
  selectors: ['all'],
});
const searchContribution = (name: string, accessKey: string) => ({
  accessDeclaration: declaration(accessKey),
  contributionKey: `party.registry.search.${name}`,
  entrypoint: {
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: `party.registry.search.${name}`,
    moduleKey: 'party.registry',
    role: 'search',
    scope: 'tenant',
  },
  searchKey: `party.registry.${name}`,
});
const contract = {
  ...baseContract,
  manifest: {
    ...baseContract.manifest,
    publicSurface: {
      ...baseContract.manifest.publicSurface,
      resourceTypes: [counterpartyResourceDescriptor, partyResourceDescriptor],
      search: [
        {
          accessFiltering: 'resource_permission',
          accessKey: 'party.registry.counterparty.search',
          key: 'party.registry.counterparties',
          legalEntityScope: 'required',
          owningModuleId: 'party.registry',
          requestFilters: ['includeArchived', 'role'],
          resourceType: 'party.registry.counterparty',
        },
        {
          accessFiltering: 'tenant_scope',
          accessKey: 'party.registry.party.search',
          key: 'party.registry.parties',
          legalEntityScope: 'optional',
          owningModuleId: 'party.registry',
          requestFilters: ['includeArchived'],
          resourceType: 'party.registry.party',
          tenantPermission: 'read_party_identity',
        },
      ],
      shellContributions: {
        ...baseContract.manifest.publicSurface.shellContributions,
        search: [
          searchContribution('counterparties', 'party.registry.counterparty.search'),
          searchContribution('parties', 'party.registry.party.search'),
        ],
      },
    },
  },
};

const fixture = Effect.fn('OntosSearchTransportTest.fixture')(function* fixture() {
  const catalog = yield* makeInstalledModuleCatalogLoader(makeCompositionSnapshot([contract]));
  const release = catalog.composition.modules.find((module) => module.moduleId === 'party.registry');
  if (release === undefined) {
    return yield* new ShellProviderUnavailableError();
  }
  const input: ShellSearchProviderRequest = {
    appId: 'party-registry',
    authorization: Redacted.make('Bearer issued-for-captured-release'),
    catalog,
    compositionRevision: catalog.composition.revision,
    contributionKey: 'party.registry.search.parties',
    correlationId: 'search-transport-test',
    includeArchived: true,
    moduleId: 'party.registry',
    query: 'canonical',
    release,
    resourceType: 'party.registry.party',
    searchKey: 'party.registry.parties',
  };
  return input;
});

interface SentRequest {
  readonly release: ApplicationCompositionModule;
  readonly request: Request;
}

const recordingNetwork = (response: Response, sent: SentRequest[]) =>
  Layer.succeed(OntosSearchReleaseFetch, {
    fetch: Effect.fn('OntosSearchTransportTest.fetch')((request: Request, release: ApplicationCompositionModule) => {
      sent.push({ release, request });
      return Effect.succeed(response);
    }),
  });

it.effect('dispatches the published Parties endpoint to the exact captured release and preserves a hidden name', () =>
  Effect.gen(function* publishedPartiesTransport() {
    const input = yield* fixture();
    const row = {
      archived: true,
      matchedViaAlias: true,
      ref: {
        moduleId: 'party.registry',
        resourceId: '30000000-0000-4000-8000-000000000001',
        resourceType: 'party.registry.party',
        tenantId,
      },
    };
    const responseBody = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(PartiesProviderResponseSchema))([row]);
    const sent: SentRequest[] = [];
    const layer = OntosSearchGatewayLive.pipe(
      Layer.provide(
        recordingNetwork(new Response(responseBody, { headers: { 'content-type': 'application/json' } }), sent),
      ),
    );
    const gateway = yield* OntosSearchGateway.pipe(Effect.provide(layer));
    expect(
      yield* gateway
        .search(input)
        .pipe(Effect.provideService(GovernedClientTransport, gateway.nativeClientForCatalog(input.catalog))),
    ).toEqual([row]);
    expect(sent).toHaveLength(1);
    const outbound = yield* Effect.fromNullishOr(sent[0]);
    expect(outbound.release).toBe(input.release);
    expect(new URL(outbound.request.url).pathname).toBe('/party-registry-api/party.registry/search/parties');
    expect(outbound.request.method).toBe('POST');
    expect(outbound.request.headers.get('authorization')).toBe('Bearer issued-for-captured-release');
    expect(outbound.request.headers.get('x-correlation-id')).toBe(input.correlationId);
    expect(outbound.request.headers.get('x-ontos-composition-revision')).toBe(input.compositionRevision);
    expect(outbound.request.headers.get('cookie')).toBeNull();
    expect(
      yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PartiesProviderRequestSchema))(
        yield* Effect.tryPromise(() => outbound.request.text()),
      ),
    ).toEqual({ includeArchived: true, query: 'canonical' });
    expect(Inspectable.toStringUnknown(input.authorization)).not.toContain('issued-for-captured-release');
  }),
);

it.effect('uses the Counterparties contract and preserves company, roles, alias, archive and collision metadata', () =>
  Effect.gen(function* publishedCounterpartiesTransport() {
    const initial = yield* fixture();
    const input: ShellSearchProviderRequest = {
      ...initial,
      contributionKey: 'party.registry.search.counterparties',
      resourceType: 'party.registry.counterparty',
      role: 'CUSTOMER',
      searchKey: 'party.registry.counterparties',
    };
    const ref = {
      moduleId: 'party.registry',
      resourceId: '30000000-0000-4000-8000-000000000002',
      resourceType: 'party.registry.counterparty',
      tenantId,
    };
    const row = {
      collision: { counterpartyRefs: [ref], kind: 'CANONICAL_PARTY_COUNTERPARTY_COLLISION' },
      currentRoles: ['CUSTOMER', 'SUPPLIER'],
      legalEntity: { legalEntityId, tenantId },
      party: {
        archived: true,
        matchedViaAlias: true,
        ref: { ...ref, resourceId: '30000000-0000-4000-8000-000000000001', resourceType: 'party.registry.party' },
      },
      ref,
    };
    const body = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(CounterpartiesProviderResponseSchema))([row]);
    const sent: SentRequest[] = [];
    const layer = OntosSearchGatewayLive.pipe(
      Layer.provide(recordingNetwork(new Response(body, { headers: { 'content-type': 'application/json' } }), sent)),
    );
    const gateway = yield* OntosSearchGateway.pipe(Effect.provide(layer));
    expect(
      yield* gateway
        .search(input)
        .pipe(Effect.provideService(GovernedClientTransport, gateway.nativeClientForCatalog(input.catalog))),
    ).toEqual([row]);
    const outbound = yield* Effect.fromNullishOr(sent[0]);
    expect(new URL(outbound.request.url).pathname).toBe('/party-registry-api/party.registry/search/counterparties');
    expect(
      yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CounterpartiesProviderRequestSchema))(
        yield* Effect.tryPromise(() => outbound.request.text()),
      ),
    ).toEqual({ includeArchived: true, query: 'canonical', role: 'CUSTOMER' });
  }),
);

it.effect(
  'refuses stale revisions, mismatched releases and unregistered provider identities before network dispatch',
  () =>
    Effect.gen(function* rejectsUnboundSearchTransport() {
      const input = yield* fixture();
      const sent: SentRequest[] = [];
      const layer = OntosSearchGatewayLive.pipe(
        Layer.provide(recordingNetwork(new Response('[]', { headers: { 'content-type': 'application/json' } }), sent)),
      );
      const gateway = yield* OntosSearchGateway.pipe(Effect.provide(layer));
      const invalidInputs: readonly ShellSearchProviderRequest[] = [
        { ...input, compositionRevision: '0'.repeat(64) },
        {
          ...input,
          release: { ...input.release, deployment: { ...input.release.deployment, buildMarker: 'old-release' } },
        },
        {
          ...input,
          release: { ...input.release, backend: { ...input.release.backend, baseUrl: 'https://foreign.example/' } },
        },
        { ...input, contributionKey: 'party.registry.search.unregistered' },
        { ...input, searchKey: 'party.registry.not-a-route' },
        { ...input, resourceType: 'party.registry.counterparty' },
        { ...input, moduleId: 'other.registry' },
        { ...input, appId: 'other-registry' },
        { ...input, role: 'CUSTOMER' },
      ];
      for (const invalid of invalidInputs) {
        const error = yield* gateway
          .search(invalid)
          .pipe(
            Effect.provideService(GovernedClientTransport, gateway.nativeClientForCatalog(input.catalog)),
            Effect.flip,
          );
        expect(Schema.is(ShellProviderUnavailableError)(error)).toBe(true);
      }
      expect(sent).toEqual([]);
    }),
);

it.effect('native captured-catalog admission rejects stale revision and build paths before any outbound request', () =>
  Effect.gen(function* rejectsUnboundNativeRequests() {
    const input = yield* fixture();
    const sent: SentRequest[] = [];
    const gateway = yield* OntosSearchGateway.pipe(
      Effect.provide(
        OntosSearchGatewayLive.pipe(
          Layer.provide(
            recordingNetwork(new Response('[]', { headers: { 'content-type': 'application/json' } }), sent),
          ),
        ),
      ),
    );
    const client = gateway.nativeClientForCatalog(input.catalog);
    const capturedBaseUrl = moduleReleaseApiBaseUrl(input.appId, input.release.deployment.buildMarker);
    const staleBaseUrl = moduleReleaseApiBaseUrl(input.appId, `${input.release.deployment.buildMarker}-stale`);
    for (const { baseUrl, revision } of [
      { baseUrl: capturedBaseUrl, revision: '0'.repeat(64) },
      { baseUrl: staleBaseUrl, revision: input.compositionRevision },
    ]) {
      const error = yield* client
        .post(`${baseUrl}/party.registry/search/parties`, {
          headers: {
            authorization: Redacted.value(input.authorization),
            'x-ontos-composition-revision': revision,
          },
        })
        .pipe(Effect.flip);
      expect(HttpClientError.isHttpClientError(error)).toBe(true);
      expect(sent).toHaveLength(0);
    }
  }),
);

it.effect('maps owner failures, redirects, malformed bodies and undeclared response fields to typed unavailable', () =>
  Effect.gen(function* rejectsInvalidSearchResponses() {
    const input = yield* fixture();
    const undeclaredBody = yield* Schema.encodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            ...PartiesProviderResponseSchema.value.fields,
            privateEvidence: Schema.String,
          }),
        ),
      ),
    )([
      {
        archived: false,
        matchedViaAlias: false,
        privateEvidence: 'Never disclose',
        ref: {
          moduleId: 'party.registry',
          resourceId: '30000000-0000-4000-8000-000000000001',
          resourceType: 'party.registry.party',
          tenantId,
        },
        title: 'Party',
      },
    ]);
    for (const response of [
      new Response('owner failure', { status: 503 }),
      new Response(null, { headers: { location: 'https://foreign.example/' }, status: 302 }),
      new Response('<html>not an API response</html>', { headers: { 'content-type': 'text/html' } }),
      new Response('{broken', { headers: { 'content-type': 'application/json' } }),
      new Response(undeclaredBody, { headers: { 'content-type': 'application/json' } }),
    ]) {
      const sent: SentRequest[] = [];
      const gateway = yield* OntosSearchGateway.pipe(
        Effect.provide(OntosSearchGatewayLive.pipe(Layer.provide(recordingNetwork(response, sent)))),
      );
      const error = yield* gateway
        .search(input)
        .pipe(
          Effect.provideService(GovernedClientTransport, gateway.nativeClientForCatalog(input.catalog)),
          Effect.flip,
        );
      expect(Schema.is(ShellProviderUnavailableError)(error)).toBe(true);
      expect(sent).toHaveLength(1);
    }
    const gateway = yield* OntosSearchGateway.pipe(
      Effect.provide(
        OntosSearchGatewayLive.pipe(
          Layer.provide(
            Layer.succeed(OntosSearchReleaseFetch, {
              fetch: () => Effect.fail(new ModuleReleaseTransportError({ reason: 'Owner disconnected' })),
            }),
          ),
        ),
      ),
    );
    const error = yield* gateway
      .search(input)
      .pipe(Effect.provideService(GovernedClientTransport, gateway.nativeClientForCatalog(input.catalog)), Effect.flip);
    expect(Schema.is(ShellProviderUnavailableError)(error)).toBe(true);
  }),
);

it.effect('bounds the whole owner response body and aborts its request even when a late chunk arrives', () =>
  Effect.gen(function* boundsOwnerResponseBody() {
    const input = yield* fixture();
    const entered = yield* Deferred.make<true>();
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    let aborted = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controllers.push(controller);
      },
    });
    const controller = yield* Effect.fromNullishOr(controllers[0]);
    const response = new Response(body, { headers: { 'content-type': 'application/json' } });
    const gateway = yield* OntosSearchGateway.pipe(
      Effect.provide(
        OntosSearchGatewayLive.pipe(
          Layer.provide(
            Layer.succeed(OntosSearchReleaseFetch, {
              fetch: (request) =>
                Effect.sync(() => {
                  // Fetch owns network cancellation. A raw mocked Response has no connection
                  // to its Request signal, so model that transport contract explicitly.
                  request.signal.addEventListener(
                    'abort',
                    () => {
                      aborted = true;
                      controller.error(request.signal.reason);
                    },
                    { once: true },
                  );
                }).pipe(Effect.andThen(Deferred.succeed(entered, true)), Effect.as(response)),
            }),
          ),
        ),
      ),
    );
    const fiber = yield* Effect.forkChild(
      gateway
        .search(input)
        .pipe(Effect.provideService(GovernedClientTransport, gateway.nativeClientForCatalog(input.catalog))),
    );
    yield* Deferred.await(entered);
    yield* TestClock.adjust('29 seconds');
    expect(aborted).toBe(false);
    controller.enqueue(new TextEncoder().encode('[]'));
    yield* TestClock.adjust('1 second');
    const error = yield* Fiber.join(fiber).pipe(Effect.flip);
    expect(Schema.is(ShellProviderUnavailableError)(error)).toBe(true);
    expect(aborted).toBe(true);
  }),
);
