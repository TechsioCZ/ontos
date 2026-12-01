import type { ApplicationCompositionModule } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import type { moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import { ModuleReleaseTransportError } from '@app/core-runtime/unit-service-fetch';
import { counterpartyResourceDescriptor } from '@app/party-registry/resources/counterparty';
import { partyResourceDescriptor } from '@app/party-registry/resources/party';
import { PartyRegistrySearchClientLive } from '@app/party-registry/apis/search/client';
import { Context, Deferred, Effect, Fiber, Inspectable, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';

import { CapturedShellCompositionCatalog } from '../../api/modules/captured-shell-catalog.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { ShellProviderUnavailableError } from '../../api/ontos-search/provider-contracts.ts';
import type { ShellSearchProviderRequest } from '../../api/ontos-search/provider-contracts.ts';
import { OntosSearchReleaseFetch } from '../../api/ontos-search/release-fetch.ts';
import {
  OntosSearchGateway,
  OntosSearchGatewayLive,
  OntosSearchNativeHttpClientLive,
} from '../../api/ontos-search/transport.ts';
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

const emptyOwnerResponse: typeof moduleReleaseFetch = (_request, _release) => Effect.succeed(Response.json([]));

const abortableOwnerResponse =
  ({
    controller,
    entered,
    onAbort,
    response,
  }: {
    readonly controller: ReadableStreamDefaultController<Uint8Array>;
    readonly entered: Deferred.Deferred<true>;
    readonly onAbort: () => void;
    readonly response: Response;
  }): typeof moduleReleaseFetch =>
  (request) =>
    Effect.sync(() => {
      // The mocked Web body models Fetch's real request-signal cancellation contract.
      request.signal.addEventListener(
        'abort',
        () => {
          onAbort();
          controller.error(request.signal.reason);
        },
        { once: true },
      );
    }).pipe(Effect.andThen(Deferred.succeed(entered, true)), Effect.as(response));

const makeTransportFixture = Effect.gen(function* makeTransportFixture() {
  const input = yield* fixture();
  const sent: SentRequest[] = [];
  let respond: typeof moduleReleaseFetch = emptyOwnerResponse;
  const fetch: typeof moduleReleaseFetch = (request, release) => {
    sent.push({ release, request });
    return respond(request, release);
  };
  return {
    fetch,
    input,
    reset: (next: typeof moduleReleaseFetch = emptyOwnerResponse) => {
      sent.length = 0;
      respond = next;
    },
    sent,
  };
});

class SearchTransportFixture extends Context.Service<
  SearchTransportFixture,
  Effect.Success<typeof makeTransportFixture>
>()('@app/shell-super-app/tests/unit/ontos-search-transport/SearchTransportFixture') {}

const fixtureLayer = Layer.effect(SearchTransportFixture, makeTransportFixture);
const releaseLayer = Layer.effect(
  OntosSearchReleaseFetch,
  SearchTransportFixture.pipe(Effect.map((state) => ({ fetch: state.fetch }))),
);
const nativeLayer = OntosSearchNativeHttpClientLive.pipe(Layer.provide(releaseLayer));
const ownerLayer = PartyRegistrySearchClientLive.pipe(Layer.provide(nativeLayer));
const gatewayLayer = OntosSearchGatewayLive.pipe(Layer.provide(ownerLayer));
const testRoot = Layer.mergeAll(
  gatewayLayer,
  Layer.effect(
    CapturedShellCompositionCatalog,
    SearchTransportFixture.pipe(Effect.map((state) => state.input.catalog)),
  ),
  Layer.succeed(HttpClient.TracerPropagationEnabled, false),
).pipe(Layer.provideMerge(fixtureLayer));

it.layer(testRoot)('Search transport', (suite) => {
  suite.effect(
    'dispatches the published Parties endpoint to the exact captured release and preserves a hidden name',
    () =>
      Effect.gen(function* publishedPartiesTransport() {
        const { input } = yield* SearchTransportFixture;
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
        const responseBody = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))([row]);
        const state = yield* SearchTransportFixture;
        state.reset(() =>
          Effect.succeed(new Response(responseBody, { headers: { 'content-type': 'application/json' } })),
        );
        const { sent } = state;
        const gateway = yield* OntosSearchGateway;
        expect(yield* gateway.search(input)).toEqual([row]);
        expect(sent).toHaveLength(1);
        const outbound = yield* Effect.fromNullishOr(sent[0]);
        expect(outbound.release).toBe(input.release);
        expect(new URL(outbound.request.url).pathname).toBe('/party-registry-api/party.registry/search/parties');
        expect(outbound.request.method).toBe('POST');
        expect(outbound.request.headers.get('authorization')).toBe('Bearer issued-for-captured-release');
        expect(outbound.request.headers.get('x-correlation-id')).toBe(input.correlationId);
        expect(outbound.request.headers.get('x-ontos-composition-revision')).toBe(input.compositionRevision);
        expect(outbound.request.headers.get('cookie')).toBeNull();
        expect(yield* Effect.tryPromise(() => outbound.request.json())).toEqual({
          includeArchived: true,
          query: 'canonical',
        });
        expect(Inspectable.toStringUnknown(input.authorization)).not.toContain('issued-for-captured-release');
      }),
  );

  suite.effect(
    'uses the Counterparties contract and preserves company, roles, alias, archive and collision metadata',
    () =>
      Effect.gen(function* publishedCounterpartiesTransport() {
        const initial = (yield* SearchTransportFixture).input;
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
        const body = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))([row]);
        const state = yield* SearchTransportFixture;
        state.reset(() => Effect.succeed(new Response(body, { headers: { 'content-type': 'application/json' } })));
        const { sent } = state;
        const gateway = yield* OntosSearchGateway;
        expect(yield* gateway.search(input)).toEqual([row]);
        const outbound = yield* Effect.fromNullishOr(sent[0]);
        expect(new URL(outbound.request.url).pathname).toBe('/party-registry-api/party.registry/search/counterparties');
        expect(yield* Effect.tryPromise(() => outbound.request.json())).toEqual({
          includeArchived: true,
          query: 'canonical',
          role: 'CUSTOMER',
        });
      }),
  );

  suite.effect(
    'refuses stale revisions, mismatched releases and unregistered provider identities before network dispatch',
    () =>
      Effect.gen(function* rejectsUnboundSearchTransport() {
        const { input } = yield* SearchTransportFixture;
        const state = yield* SearchTransportFixture;
        state.reset(() => Effect.succeed(Response.json([])));
        const { sent } = state;
        const gateway = yield* OntosSearchGateway;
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
          const error = yield* gateway.search(invalid).pipe(Effect.flip);
          expect(Schema.is(ShellProviderUnavailableError)(error)).toBe(true);
        }
        expect(sent).toEqual([]);
      }),
  );

  suite.effect(
    'maps owner failures, redirects, malformed bodies and undeclared response fields to typed unavailable',
    () =>
      Effect.gen(function* rejectsInvalidSearchResponses() {
        const { input } = yield* SearchTransportFixture;
        const undeclaredBody = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))([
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
          new Response('[]', { headers: { 'content-type': 'application/json' }, status: 201 }),
          new Response(null, { headers: { 'content-type': 'application/json' } }),
          new Response('<html>not an API response</html>', { headers: { 'content-type': 'text/html' } }),
          new Response('{broken', { headers: { 'content-type': 'application/json' } }),
          new Response(undeclaredBody, { headers: { 'content-type': 'application/json' } }),
        ]) {
          const state = yield* SearchTransportFixture;
          state.reset(() => Effect.succeed(response));
          const { sent } = state;
          const gateway = yield* OntosSearchGateway;
          const error = yield* gateway.search(input).pipe(Effect.flip);
          expect(Schema.is(ShellProviderUnavailableError)(error)).toBe(true);
          expect(sent).toHaveLength(1);
        }
        const state = yield* SearchTransportFixture;
        state.reset(() => Effect.fail(new ModuleReleaseTransportError({ reason: 'Owner disconnected' })));
        const gateway = yield* OntosSearchGateway;
        const error = yield* gateway.search(input).pipe(Effect.flip);
        expect(Schema.is(ShellProviderUnavailableError)(error)).toBe(true);
      }),
  );

  suite.effect('keeps fresh assertion and request authority isolated when one gateway serves concurrent searches', () =>
    Effect.gen(function* concurrentGatewaySearchAuthority() {
      const first = (yield* SearchTransportFixture).input;
      const second: ShellSearchProviderRequest = {
        ...first,
        authorization: Redacted.make('Bearer second-request'),
        correlationId: 'second-request-correlation',
      };
      const state = yield* SearchTransportFixture;
      state.reset();
      const { sent } = state;
      const gateway = yield* OntosSearchGateway;
      expect(yield* Effect.all([gateway.search(first), gateway.search(second)], { concurrency: 'unbounded' })).toEqual([
        [],
        [],
      ]);
      expect(yield* gateway.search(first)).toEqual([]);
      expect(sent).toHaveLength(3);
      for (const outbound of sent) {
        const input = outbound.request.headers.get('x-correlation-id') === first.correlationId ? first : second;
        expect(outbound.request.headers.get('authorization')).toBe(Redacted.value(input.authorization));
        expect(outbound.request.headers.get('x-ontos-composition-revision')).toBe(input.compositionRevision);
        expect(outbound.release).toBe(input.release);
      }
    }),
  );

  suite.effect('bounds the whole owner response body and aborts its request even when a late chunk arrives', () =>
    Effect.gen(function* boundsOwnerResponseBody() {
      const { input } = yield* SearchTransportFixture;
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
      const state = yield* SearchTransportFixture;
      state.reset(
        abortableOwnerResponse({
          controller,
          entered,
          onAbort: () => {
            aborted = true;
          },
          response,
        }),
      );
      const gateway = yield* OntosSearchGateway;
      const fiber = yield* Effect.forkChild(gateway.search(input));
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
});
