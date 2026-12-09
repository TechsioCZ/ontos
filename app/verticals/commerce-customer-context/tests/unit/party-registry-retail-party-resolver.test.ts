import { randomUUID } from 'node:crypto';
import { ActionPermissionCheckError } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { GatewayDelegationRequest } from '@app/shared-contracts/gateway-context-server';
import { HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { NodeCrypto } from '@effect/platform-node';
import { Context, DateTime, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { PartyDetailApi } from '@app/party-registry/api';
import { PartyDetailResponseSchema } from '@app/party-registry/api/client';
import type { PartyDetailResponse } from '@app/party-registry/api/client';
import {
  makePartyRegistryRetailPartyResolver,
  PartyRegistryRetailPartyResolverFactory,
  partyRegistryRetailPartyResolverFactoryLive,
} from '../../src/integrations/party-registry-retail-party-resolver.ts';
import { preparedRetailPartyResolution } from '../../src/integrations/prepared-retail-party-resolution.ts';
import { ProfilePersistenceDependencyFailure } from '../../src/persistence/profile-persistence.ts';
import { getActionServicePreflight } from '../../../../packages/core-runtime/src/actions/definition.ts';
import {
  bindPreparedRetailParty,
  ensureRetailCustomerProfileAction,
  prepareRetailProfileServices,
} from '../../src/actions/ensure-retail-customer-profile.action.ts';
import {
  makeRetailPartyDetailExecutor,
  RetailPartyDetailExecutor,
} from '../../src/integrations/retail-party-detail-executor.ts';
import { issuedDelegatedContext } from '../support/delegated-gateway-acquisition.fixture.ts';
import type { DelegatedAcquire } from '../support/delegated-gateway-acquisition.fixture.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const otherTenantId = '20000000-0000-4000-8000-000000000002';
const partyId = '30000000-0000-4000-8000-000000000003';
const scope = {
  legalEntityId: '40000000-0000-4000-8000-000000000004',
  principalId: '50000000-0000-4000-8000-000000000005',
  requestCorrelation: 'retail-owner-correlation',
  tenantId,
} as const;
const request = {
  actionInvocationId: '60000000-0000-4000-8000-000000000006',
  compositionRevision: 'a'.repeat(64),
  partyResourceId: partyId,
  tenantId,
} as const;
const partyRef = (resourceId: string, refTenantId = tenantId) => ({
  moduleId: 'party.registry' as const,
  resourceId,
  resourceType: 'party.registry.party' as const,
  tenantId: refTenantId,
});

const response = (overrides: Partial<PartyDetailResponse> = {}) =>
  Schema.decodeUnknownSync(PartyDetailResponseSchema)({
    currentFactAssertions: [],
    party: {
      archivedAt: null,
      businessName: null,
      createdAt: '2026-09-09T09:00:00.000Z',
      displayName: 'Retail Owner',
      firstName: 'Retail',
      lastName: 'Owner',
      partyRef: partyRef(partyId),
      partyType: 'PERSON',
      revision: 7,
      updatedAt: '2026-09-09T09:00:00.000Z',
    },
    resolution: {
      aliasChain: [],
      canonicalPartyRef: partyRef(partyId),
      kind: 'DIRECT',
      requestedPartyRef: partyRef(partyId),
    },
    ...overrides,
  });

it.effect('accepts only the exact current canonical Party and returns owner revision evidence', () =>
  makePartyRegistryRetailPartyResolver(scope, () => Effect.succeed(response()))(request).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        expect(result).toEqual({
          outcome: 'CURRENT_PARTY_RESOLVED',
          partyResourceId: partyId,
          partyResourceRevision: '7',
        });
      }),
    ),
  ),
);

it.effect('rejects aliases, archived Parties, and cross-Tenant owner payloads without mutation', () =>
  Effect.gen(function* adversarialOwnerPayloads() {
    const alias = yield* makePartyRegistryRetailPartyResolver(scope, () =>
      Effect.succeed(
        response({
          resolution: {
            aliasChain: [partyRef('party-alias')],
            canonicalPartyRef: partyRef(partyId),
            kind: 'ALIAS',
            requestedPartyRef: partyRef('party-alias'),
          },
        }),
      ),
    )(request);
    expect(alias).toEqual({ outcome: 'INVALID_OR_INSUFFICIENT_EVIDENCE' });

    const archivedResponse = response();
    const archived = yield* makePartyRegistryRetailPartyResolver(scope, () =>
      Effect.succeed({
        ...archivedResponse,
        party: {
          ...archivedResponse.party,
          archivedAt: Option.some(DateTime.makeUnsafe('2026-09-09T10:00:00.000Z')),
        },
      }),
    )(request);
    expect(archived).toEqual({ outcome: 'INVALID_OR_INSUFFICIENT_EVIDENCE' });

    const crossTenantResponse = response();
    const crossTenant = yield* makePartyRegistryRetailPartyResolver(scope, () =>
      Effect.succeed({
        ...crossTenantResponse,
        party: { ...crossTenantResponse.party, partyRef: partyRef(partyId, otherTenantId) },
        resolution: {
          aliasChain: [],
          canonicalPartyRef: partyRef(partyId, otherTenantId),
          kind: 'DIRECT' as const,
          requestedPartyRef: partyRef(partyId, otherTenantId),
        },
      }),
    )(request);
    expect(crossTenant).toEqual({ outcome: 'INVALID_OR_INSUFFICIENT_EVIDENCE' });
  }),
);

it.effect('fails closed when the owner operation is unavailable or the request scope is forged', () =>
  Effect.gen(function* unavailableOwner() {
    let calls = 0;
    // @ts-expect-error -- This failure-injection double deliberately uses a generic Error so the adapter's transport-failure mapping is exercised.
    const resolver = makePartyRegistryRetailPartyResolver(scope, () => {
      calls += 1;
      return Effect.fail(new Error('owner unavailable'));
    });
    const unavailable = yield* Effect.flip(resolver(request));
    expect(Schema.is(ProfilePersistenceDependencyFailure)(unavailable)).toBe(true);
    expect(unavailable.reason).toContain('Party Detail operation is unavailable');

    const forged = yield* Effect.flip(resolver({ ...request, tenantId: otherTenantId }));
    expect(Predicate.isTagged(forged, 'ProfilePersistenceDependencyFailure')).toBe(true);
    expect(forged.reason).toBe('Retail Party resolution scope is not trusted');
    expect(calls).toBe(1);
  }),
);

it.effect('installs the owner adapter as a production-injectable factory', () =>
  Effect.gen(function* verifyLayer() {
    const factory = yield* PartyRegistryRetailPartyResolverFactory;
    expect(Predicate.isFunction(factory.make)).toBe(true);
  }).pipe(Effect.provide(partyRegistryRetailPartyResolverFactoryLive)),
);

interface OwnerHttpRequest {
  readonly body: string;
  readonly headers: Headers;
  readonly path: string;
}

/**
 * Native Party HttpApi server over the supported in-memory transport; no DOM or socket server. The Party
 * transport is the production executor; only the Shell's delegated issuance is recorded by a double.
 */
const serveNativePartyContract = (compositionRevision: string) =>
  Effect.gen(function* nativePartyContract() {
    const requests: OwnerHttpRequest[] = [];
    const delegations: GatewayDelegationRequest[] = [];
    const api = PartyDetailApi.prefix('/party-owner');
    const partyHandlers = HttpApiBuilder.group(api, 'partyDetail', (handlers) =>
      handlers.handle('execute', ({ payload, request: incoming }) => {
        requests.push({ body: JSON.stringify(payload), headers: new Headers(incoming.headers), path: incoming.url });
        return Effect.succeed(response());
      }),
    );
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(api).pipe(Layer.provide(partyHandlers), Layer.provide(HttpServer.layerServices)),
          { disableLogger: true },
        ),
      ),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    );
    const nativeFetch: typeof fetch = (input, init) => server.handler(new Request(input, init), Context.empty());
    const acquire: DelegatedAcquire = (delegation) => {
      delegations.push(delegation);
      return Effect.succeed(
        issuedDelegatedContext({
          apiBaseUrl: 'https://native-party-contract.test/party-owner',
          compositionRevision,
          token: randomUUID(),
        }),
      );
    };
    const executor = makeRetailPartyDetailExecutor(
      acquire,
      yield* SecureRandom.SecureRandom.pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
    );
    return {
      delegations,
      executor,
      layer: Layer.succeed(FetchHttpClient.Fetch, nativeFetch),
      requests,
    };
  });

const prepareResolution = (
  snapshot: Effect.Success<ReturnType<typeof makeApplicationCompositionSnapshotFixture>>,
  executor: typeof RetailPartyDetailExecutor.Service,
) =>
  preparedRetailPartyResolution.pipe(
    Effect.provideService(
      ActiveApplicationCompositionService,
      makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    ),
    Effect.provideService(RetailPartyDetailExecutor, executor),
    Effect.provide(partyRegistryRetailPartyResolverFactoryLive),
  );

const nativePreflight = {
  actionInvocationId: request.actionInvocationId,
  actionKey: 'commerce.customer-context.ensure-retail-customer-profile',
  correlationId: scope.requestCorrelation,
  payload: {
    effectiveAt: '2026-10-23T12:00:00.000Z',
    subject: {
      kind: 'RETAIL',
      partyRef: partyRef(partyId),
      sellingLegalEntityRef: {
        moduleId: 'core.identity',
        resourceId: scope.legalEntityId,
        resourceType: 'core.identity.legal-entity',
        tenantId,
      },
    },
    trigger: 'AUTHORIZED_ONBOARDING',
  },
  principal: {
    authBindingId: '70000000-0000-4000-8000-000000000007',
    authContextRef: 'api-key:contract-test-commerce',
    authMethod: 'api_key' as const,
    legalEntityId: scope.legalEntityId,
    principalId: scope.principalId,
    tenantId,
  },
  scope: {
    authBindingId: '70000000-0000-4000-8000-000000000007',
    authContextRef: 'api-key:contract-test-commerce',
    authMethod: 'api_key' as const,
    correlationId: scope.requestCorrelation,
    legalEntityId: scope.legalEntityId,
    principalId: scope.principalId,
    tenantId,
  },
};

it.effect('prepares real server Party HTTP for the Action actor in Node, then consumes once without HTTP', () =>
  Effect.gen(function* nativeServerPreflight() {
    expect(globalThis).not.toHaveProperty('document');
    const snapshot = yield* makeApplicationCompositionSnapshotFixture();
    const server = yield* serveNativePartyContract(snapshot.composition.revision);
    const execution = yield* prepareResolution(snapshot, server.executor);
    const ready = yield* execution.preflight.prepare(nativePreflight).pipe(Effect.provide(server.layer));
    expect(ready).toEqual({ outcome: 'not_applicable' });
    // Commerce's module credential asks the Shell to act for the Action's own verified actor.
    expect(server.delegations).toEqual([
      {
        audience: 'party-registry',
        callingAppId: 'commerce-customer-context',
        legalEntityScope: 'subject',
        requestCorrelation: scope.requestCorrelation,
        subject: { _tag: 'Assertion', scope: nativePreflight.scope },
      },
    ]);
    expect(server.requests).toHaveLength(1);
    const [owner] = server.requests;
    expect(owner?.path).toBe('/party-owner/reads/party-detail');
    expect(owner?.headers.get('x-ontos-composition-revision')).toBe(snapshot.composition.revision);
    expect(owner?.headers.get('x-correlation-id')).toBe(scope.requestCorrelation);
    expect(owner?.headers.get('authorization')).toMatch(/^Bearer /u);
    expect(owner?.headers.get('x-api-key')).toBeNull();
    expect(JSON.parse(owner?.body ?? '{}')).toEqual({ partyRef: partyRef(partyId) });
    const resolve = execution.factory.make(scope);
    const exactRequest = { ...request, compositionRevision: snapshot.composition.revision };
    expect(yield* resolve(exactRequest)).toEqual({
      outcome: 'CURRENT_PARTY_RESOLVED',
      partyResourceId: partyId,
      partyResourceRevision: '7',
    });
    expect(Schema.is(ProfilePersistenceDependencyFailure)(yield* Effect.flip(resolve(exactRequest)))).toBe(true);
    expect(server.requests).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect('binds prepared owner evidence to invocation, revision, Party, Tenant, company and principal', () =>
  Effect.gen(function* isolatedPreparedOwnerEvidence() {
    const snapshot = yield* makeApplicationCompositionSnapshotFixture();
    const server = yield* serveNativePartyContract(snapshot.composition.revision);
    const exactRequest = { ...request, compositionRevision: snapshot.composition.revision };
    for (const mismatch of [
      { request: { ...exactRequest, actionInvocationId: randomUUID() }, scope },
      { request: { ...exactRequest, compositionRevision: 'b'.repeat(64) }, scope },
      { request: { ...exactRequest, partyResourceId: randomUUID() }, scope },
      { request: { ...exactRequest, tenantId: otherTenantId }, scope },
      { request: exactRequest, scope: { ...scope, legalEntityId: randomUUID() } },
      { request: exactRequest, scope: { ...scope, principalId: randomUUID() } },
      { request: exactRequest, scope: { ...scope, requestCorrelation: 'another-request' } },
    ]) {
      const execution = yield* prepareResolution(snapshot, server.executor);
      yield* execution.preflight.prepare(nativePreflight).pipe(Effect.provide(server.layer));
      expect(
        Schema.is(ProfilePersistenceDependencyFailure)(
          yield* Effect.flip(execution.factory.make(mismatch.scope)(mismatch.request)),
        ),
      ).toBe(true);
      expect(
        Schema.is(ProfilePersistenceDependencyFailure)(yield* Effect.flip(execution.factory.make(scope)(exactRequest))),
      ).toBe(true);
    }
    const ownerRequests = server.requests.filter(({ path }) => path === '/party-owner/reads/party-detail');
    expect(ownerRequests).toHaveLength(7);
    expect(new Set(ownerRequests.map(({ headers }) => headers.get('authorization'))).size).toBe(7);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect('does no owner I/O for unrelated, malformed or forged preflight input', () =>
  Effect.gen(function* failClosedBeforeOwnerIo() {
    const snapshot = yield* makeApplicationCompositionSnapshotFixture();
    const server = yield* serveNativePartyContract(snapshot.composition.revision);
    const execution = yield* prepareResolution(snapshot, server.executor);
    expect(
      yield* execution.preflight.prepare({ ...nativePreflight, actionKey: 'commerce.customer-context.other-action' }),
    ).toEqual({ outcome: 'not_applicable' });
    for (const forged of [
      { ...nativePreflight, scope: { ...nativePreflight.scope, legalEntityId: randomUUID() } },
      { ...nativePreflight, scope: { ...nativePreflight.scope, tenantId: otherTenantId } },
      { ...nativePreflight, scope: { ...nativePreflight.scope, principalId: randomUUID() } },
      { ...nativePreflight, correlationId: 'another-request' },
    ]) {
      expect(yield* execution.preflight.prepare(forged)).toEqual({ outcome: 'denied' });
    }
    const malformed = yield* Effect.flip(execution.preflight.prepare({ ...nativePreflight, payload: {} }));
    expect(Schema.is(ActionPermissionCheckError)(malformed)).toBe(true);
    expect(server.delegations).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect(
  'prepares no actor-bound Party read for a source Ensure, which proves its Party in the owner transaction',
  () =>
    Effect.gen(function* sourceEnsureSkipsRetailRead() {
      const snapshot = yield* makeApplicationCompositionSnapshotFixture();
      const server = yield* serveNativePartyContract(snapshot.composition.revision);
      const execution = yield* prepareResolution(snapshot, server.executor);
      const sourcePreflight = {
        ...nativePreflight,
        payload: {
          ...nativePreflight.payload,
          partySourceReference: {
            occurrenceId: 'person-001-r1',
            recordId: 'person-001',
            source: { issuer: 'internal-party-source', namespace: 'identity', recordType: 'person', routeRef: 'party' },
          },
          source: {
            effectId: 'profile-effect-1',
            issuer: 'internal-ebs',
            mappingRevision: 'mapping-1',
            namespace: 'customers',
            occurrenceId: 'customer-001-r1',
            order: 1,
            recordId: 'customer-001',
            recordType: 'customer',
            revision: 'r1',
            route: { id: 'source-profiles', revision: 'route-1' },
          },
        },
      };
      expect(yield* execution.preflight.prepare(sourcePreflight).pipe(Effect.provide(server.layer))).toEqual({
        outcome: 'not_applicable',
      });
      // The same scope fences still deny a forged source invocation before any owner I/O.
      expect(
        yield* execution.preflight.prepare({
          ...sourcePreflight,
          scope: { ...sourcePreflight.scope, tenantId: otherTenantId },
        }),
      ).toEqual({ outcome: 'denied' });
      expect(server.delegations).toHaveLength(0);
      expect(server.requests).toHaveLength(0);
      // Nothing was prepared, so the in-transaction persistence path still fails closed for a Retail read.
      expect(
        Schema.is(ProfilePersistenceDependencyFailure)(
          yield* Effect.flip(
            execution.factory.make(scope)({ ...request, compositionRevision: snapshot.composition.revision }),
          ),
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect('fails closed without an actor-bound Party transport instead of reading as a workload', () =>
  Effect.gen(function* failClosedWithoutTransport() {
    const snapshot = yield* makeApplicationCompositionSnapshotFixture();
    const execution = yield* preparedRetailPartyResolution.pipe(
      Effect.provideService(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      ),
      Effect.provide(partyRegistryRetailPartyResolverFactoryLive),
    );
    const failure = yield* Effect.flip(execution.preflight.prepare(nativePreflight));
    expect(Schema.is(ActionPermissionCheckError)(failure)).toBe(true);
    expect(failure.reason).toBe('The current Retail Party owner evidence is unavailable');
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect('clears unconsumed prepared evidence when the owning invocation scope closes', () =>
  Effect.gen(function* cleanupPreparedOwnerEvidence() {
    const snapshot = yield* makeApplicationCompositionSnapshotFixture();
    const server = yield* serveNativePartyContract(snapshot.composition.revision);
    const execution = yield* Effect.scoped(
      Effect.gen(function* completedInvocation() {
        const prepared = yield* prepareResolution(snapshot, server.executor);
        yield* prepared.preflight.prepare(nativePreflight).pipe(Effect.provide(server.layer));
        return prepared;
      }),
    );
    const failure = yield* Effect.flip(
      execution.factory.make(scope)({ ...request, compositionRevision: snapshot.composition.revision }),
    );
    expect(Schema.is(ProfilePersistenceDependencyFailure)(failure)).toBe(true);
    expect(server.requests).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect('production fallback never performs owner HTTP inside persistence without prepared evidence', () =>
  Effect.gen(function* failClosedWithoutPreflight() {
    const factory = yield* PartyRegistryRetailPartyResolverFactory;
    const failure = yield* Effect.flip(factory.make(scope)(request));
    expect(failure.reason).toBe('No matching invocation-scoped Retail Party resolution is prepared');
  }).pipe(Effect.provide(partyRegistryRetailPartyResolverFactoryLive)),
);

it.effect('prepares the exact Retail Party before SQL and rejects a changed selector', () =>
  Effect.gen(function* retailActionPreflight() {
    expect(getActionServicePreflight(ensureRetailCustomerProfileAction)).toBe(prepareRetailProfileServices);
    let calls = 0;
    let transactions = 0;
    const payload = {
      effectiveAt: '2026-09-09T10:00:00.000Z',
      subject: {
        kind: 'RETAIL' as const,
        partyRef: partyRef(partyId),
        sellingLegalEntityRef: {
          moduleId: 'core.identity' as const,
          resourceId: scope.legalEntityId,
          resourceType: 'core.identity.legal-entity' as const,
          tenantId,
        },
      },
      trigger: 'ENSURE_BEFORE_ORDER_ACCEPTANCE' as const,
    };
    const context = {
      actionInvocationId: request.actionInvocationId,
      compositionRevision: request.compositionRevision,
      evaluatePolicy: () => Effect.die('This owner evidence preparation must not evaluate unrelated policy'),
      scope: {
        authMethod: 'session' as const,
        correlationId: scope.requestCorrelation,
        legalEntityId: scope.legalEntityId,
        principalId: scope.principalId,
        tenantId,
      },
      transaction: () => {
        transactions += 1;
        return Effect.die('Unexpected SQL snapshot');
      },
    };
    // The owner preflight prepared this Party for the actor; the Action consumes that evidence and reads nothing.
    const factory: typeof PartyRegistryRetailPartyResolverFactory.Service = {
      make: (preparedScope) => (preparedRequest) => {
        expect(preparedScope).toEqual(scope);
        expect(preparedRequest).toEqual(request);
        calls += 1;
        return Effect.succeed({
          outcome: 'CURRENT_PARTY_RESOLVED' as const,
          partyResourceId: partyId,
          partyResourceRevision: '7',
        });
      },
    };
    yield* prepareRetailProfileServices(payload, context).pipe(
      Effect.provideService(PartyRegistryRetailPartyResolverFactory, factory),
    );
    // Without prepared evidence it reads Party once itself, for the same actor, through the delegated transport.
    let reads = 0;
    const executor: typeof RetailPartyDetailExecutor.Service = {
      execute: (selector, correlation, authority) => {
        expect(selector).toEqual({ partyRef: partyRef(partyId) });
        expect(correlation).toBe(scope.requestCorrelation);
        expect(authority.scope).toBe(context.scope);
        reads += 1;
        return Effect.succeed(response());
      },
    };
    yield* prepareRetailProfileServices(payload, context).pipe(
      Effect.provideService(RetailPartyDetailExecutor, executor),
      Effect.provide(partyRegistryRetailPartyResolverFactoryLive),
    );
    expect(reads).toBe(1);
    // With prepared evidence and a transport it still reads nothing more.
    yield* prepareRetailProfileServices(payload, context).pipe(
      Effect.provideService(PartyRegistryRetailPartyResolverFactory, factory),
      Effect.provideService(RetailPartyDetailExecutor, executor),
    );
    expect(reads).toBe(1);
    // Neither prepared evidence nor a transport: it fails closed.
    const unprepared = yield* Effect.flip(
      prepareRetailProfileServices(payload, context).pipe(Effect.provide(partyRegistryRetailPartyResolverFactoryLive)),
    );
    expect(unprepared.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(calls).toBe(2);
    expect(transactions).toBe(0);
    const prepared = bindPreparedRetailParty(request, {
      outcome: 'CURRENT_PARTY_RESOLVED',
      partyResourceId: partyId,
      partyResourceRevision: '7',
    });
    expect(yield* prepared(request)).toMatchObject({ partyResourceRevision: '7' });
    for (const changed of [
      { ...request, tenantId: otherTenantId },
      { ...request, partyResourceId: 'other-party' },
      { ...request, actionInvocationId: randomUUID() },
      { ...request, compositionRevision: 'b'.repeat(64) },
    ]) {
      expect(yield* Effect.flip(prepared(changed))).toBeInstanceOf(ProfilePersistenceDependencyFailure);
    }
    expect(calls).toBe(2);
  }),
);
