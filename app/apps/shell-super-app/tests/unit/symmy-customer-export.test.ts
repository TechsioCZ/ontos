// @rstest-environment node
import { Deferred, Effect, Fiber, Option, Redacted, Schema, Struct } from 'effect';
import { TestClock } from 'effect/testing';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import {
  CustomerProfileExportPageForbiddenProblemSchema,
  CustomerProfileExportPageResponseSchema,
  CustomerProfileExportPageUnavailableProblemSchema,
} from '@app/commerce-customer-context/api/customer-profile-export-page';
import { CustomerProfileSourcePageUnavailableProblemSchema } from '@app/commerce-customer-context/api/customer-profile-source-page';
import { projectSymmyCustomerExport } from '../../api/symmy/customer-export-projections.ts';
import type { SymmySourceReadScope } from '../../api/symmy/source-read-projections.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import {
  symmyCustomerExportNotEnabledProblem,
  symmyCustomerExportReadOptions,
  SymmyUnavailableProblemSchema,
} from '../../api/symmy/contract.ts';
import { SymmyCustomerExportResponseSchema } from '../../api/symmy/customer-export-public-contract.ts';
import { problemDetailsContentType } from '@app/shared-contracts/problem-details';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '10000000-0000-4000-8000-000000000002';
const scope: SymmySourceReadScope = {
  allowedOwnerOperations: [
    {
      entrypointKey: 'commerce.customer-context.api.customer-profile-export-page',
      moduleId: 'commerce.customer-context',
      schemaVersion: '1',
    },
  ],
  issuerId: 'synthetic-export',
  legalEntityId,
  mappingVersion: '1',
  routeId: '10000000-0000-4000-8000-000000000003',
  routeRevision: '1',
  sourceEntityKind: 'CUSTOMER',
  sourceNamespace: 'customers',
  tenantId,
};
const revision = 'a'.repeat(64);
const partyRef = {
  moduleId: 'party.registry',
  resourceId: 'synthetic-local-shop',
  resourceType: 'party.registry.party',
  tenantId,
};
const item = {
  exportRef: {
    partyRef,
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
  },
  party: {
    contacts: [{ type: 'EMAIL', value: 'local@example.test' }],
    firstName: 'Synthetic',
    outcome: 'AVAILABLE',
    partyRef,
    partyType: 'PERSON',
    profileExportValidUntil: '1970-01-01T00:01:00.000Z',
    revision: 1,
  },
  profileRef: {
    kind: 'RETAIL',
    moduleId: 'commerce.customer-context',
    resourceId: 'synthetic-local-profile',
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
};
const exportContext = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
  ...scope,
  sourceMappingVersion: '1',
  sourceRouteId: scope.routeId,
  sourceRouteRevision: '1',
});
const oldSourceContext = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
  ...scope,
  allowedOwnerOperations: [
    {
      entrypointKey: 'commerce.customer-context.api.customer-profile-source-page',
      moduleId: 'commerce.customer-context',
      schemaVersion: '1',
    },
  ],
  issuerId: 'synthetic-abra',
  routeId: '20000000-0000-4000-8000-000000000003',
  sourceMappingVersion: '1',
  sourceRouteId: '30000000-0000-4000-8000-000000000003',
  sourceRouteRevision: '1',
});
const sourceItem = {
  partyRef,
  partySourceReference: {
    occurrenceId: 'party-occurrence-1',
    recordId: 'original-party-admission',
    source: {
      issuer: 'independent-party-source',
      namespace: 'party-identities',
      recordType: 'PERSON',
      routeRef: 'party-source-route',
    },
  },
  profile: {
    profileRef: item.profileRef,
    revision: 1,
    state: 'ACTIVE',
    subject: { kind: 'RETAIL', partyRef, sellingLegalEntityRef: item.exportRef.sellingLegalEntityRef },
  },
  source: {
    effectId: 'original-import-effect',
    issuer: oldSourceContext.issuerId,
    mappingRevision: oldSourceContext.sourceMappingVersion,
    namespace: oldSourceContext.sourceNamespace,
    occurrenceId: 'customer-import-1',
    order: 1,
    recordId: 'ORIGINAL-ABRA-KEY',
    recordType: 'CUSTOMER',
    revision: '1',
    route: { id: oldSourceContext.sourceRouteId, revision: oldSourceContext.sourceRouteRevision },
  },
};
const unavailableSource = CustomerProfileSourcePageUnavailableProblemSchema.make({
  detail: 'Synthetic owner dependency unavailable',
  retryable: true,
  status: 503,
  title: 'Unavailable',
  type: 'https://ontos.dev/problems/source-page-unavailable',
});
const fixture = (
  body: Schema.Json,
  source: 'denied' | 'available' | 'unavailable' | 'malformed' = 'denied',
  sourceBody?: Schema.Json,
) => {
  const requests: Request[] = [];
  const acquisitions: object[] = [];
  const routes: string[] = [];
  let selected = 'adminCustomerExport';
  const admission: SymmyIngressAdmission = {
    acquireOwnerAssertion: (input) =>
      Effect.sync(() => {
        acquisitions.push(input);
        return {
          apiBaseUrl:
            '/shell-super-app-api/module-api/commerce-customer-context/synthetic-release/commerce-customer-context-api',
          assertion: Redacted.make(`synthetic-assertion-${acquisitions.length}`),
          compositionRevision: revision,
        };
      }),
    acquireRouteAssertion: ({ routeKey }) =>
      Effect.gen(function* routeScope() {
        routes.push(routeKey);
        if (routeKey === 'adminCustomers' && source === 'denied') {
          return yield* Effect.fail(
            GatewayForbiddenProblemSchema.make({
              detail: 'Synthetic source read not granted',
              status: 403,
              title: 'Forbidden',
              type: 'https://ontos.dev/problems/gateway-forbidden',
            }),
          );
        }
        selected = routeKey;
        return {
          apiBaseUrl: '/unused',
          assertion: Redacted.make('synthetic-route'),
          compositionRevision: revision,
          route: routeKey === 'adminCustomers' ? oldSourceContext : exportContext,
        };
      }),
    apiBaseUrl: 'https://shell.example.test',
    assertion: Redacted.make('synthetic-never-live'),
    compositionRevision: revision,
  };
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (new URL(request.url).pathname.endsWith('/reads/customer-profile-source-page')) {
      if (source === 'unavailable') {
        return Promise.resolve(
          Response.json(unavailableSource, { headers: { 'content-type': problemDetailsContentType }, status: 503 }),
        );
      }
      if (source === 'malformed') {
        return Promise.resolve(
          Response.json({}, { headers: { 'content-type': problemDetailsContentType }, status: 503 }),
        );
      }
      return Promise.resolve(Response.json(sourceBody));
    }
    return Promise.resolve(Response.json(body));
  };
  return { acquisitions, admission, fetch, requests, routes, selected: () => selected };
};
it.effect(
  'calls the canonical company owner API, not source inspection, with a fresh company assertion per request',
  () =>
    Effect.gen(function* canonicalRoute() {
      const ownerWirePage = {
        customers: [item],
        hasMore: false,
        limit: 50,
        offset: 0,
        profileExportValidUntil: item.party.profileExportValidUntil,
      };
      const ownerPage = yield* Schema.decodeUnknownEffect(CustomerProfileExportPageResponseSchema)(ownerWirePage);
      const expected = {
        ...Struct.omit(ownerPage, ['profileExportValidUntil']),
        customers: [{ ...item, party: Struct.omit(item.party, ['profileExportValidUntil']) }],
      };
      const current = fixture(ownerWirePage);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = yield* projectSymmyCustomerExport(
          scope,
          {},
          current.admission,
          Effect.succeed('synthetic-customer-export'),
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fetch));
        expect(result).toEqual(expected);
        expect(result).not.toHaveProperty('count');
        expect(JSON.stringify(result)).not.toContain('profileExportValidUntil');
        expect(Schema.is(SymmyCustomerExportResponseSchema)(result)).toBe(true);
        expect(symmyCustomerExportReadOptions.success).toBe(SymmyCustomerExportResponseSchema);
        expect(result.customers[0]?.sourceCorrelation).toBeUndefined();
      }
      expect(current.acquisitions).toEqual([
        { audience: 'commerce-customer-context', legalEntityId },
        { audience: 'commerce-customer-context', legalEntityId },
      ]);
      expect(current.requests).toHaveLength(2);
      for (const request of current.requests) {
        expect(new URL(request.url).pathname.endsWith('/reads/customer-profile-export-page')).toBe(true);
        expect(request.headers.has('x-api-key')).toBe(false);
        expect(yield* Effect.promise(() => request.clone().json())).toEqual({ limit: 50, offset: 0 });
      }
      expect(new Set(current.requests.map((request) => request.headers.get('authorization'))).size).toBe(2);
      expect(current.routes).toEqual([
        'adminCustomers',
        'adminCustomerExport',
        'adminCustomers',
        'adminCustomerExport',
      ]);
      expect(current.selected()).toBe('adminCustomerExport');
    }),
);
it.effect(
  'uses independent old-source realm/reader proof to retain the exact upstream key and restores export scope',
  () =>
    Effect.gen(function* independentSourceProof() {
      const page = {
        customers: [item],
        hasMore: false,
        limit: 50,
        offset: 0,
        profileExportValidUntil: item.party.profileExportValidUntil,
      };
      const sourceCorrelation = {
        issuer: oldSourceContext.issuerId,
        namespace: oldSourceContext.sourceNamespace,
        recordId: 'ORIGINAL-ABRA-KEY',
        recordType: 'CUSTOMER',
      };
      const current = fixture(page, 'available', { count: 1, items: [sourceItem] });
      const result = yield* projectSymmyCustomerExport(
        scope,
        {},
        current.admission,
        Effect.succeed('synthetic-independent-source'),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fetch));
      expect(result.customers[0]?.sourceCorrelation).toEqual(sourceCorrelation);
      expect(result.customers[0]?.exportRef).toEqual(item.exportRef);
      expect(result).toEqual({
        ...Struct.omit(page, ['profileExportValidUntil']),
        customers: [{ ...item, party: Struct.omit(item.party, ['profileExportValidUntil']), sourceCorrelation }],
      });
      expect(JSON.stringify(result)).not.toContain('profileExportValidUntil');
      const request = current.requests.find((entry) =>
        new URL(entry.url).pathname.endsWith('/reads/customer-profile-source-page'),
      );
      if (request === undefined) {
        return yield* Effect.die('The independently authorized source request must occur');
      }
      expect(yield* Effect.promise(() => request.clone().json())).toMatchObject({
        issuer: oldSourceContext.issuerId,
        limit: 1,
        offset: 0,
        route: { id: oldSourceContext.sourceRouteId, revision: '1' },
        targets: [{ partyRef, profileRef: item.profileRef }],
      });
      expect(oldSourceContext.sourceRouteId).not.toBe(exportContext.sourceRouteId);
      expect(current.routes).toEqual(['adminCustomers', 'adminCustomerExport']);
      expect(current.selected()).toBe('adminCustomerExport');
      return yield* Effect.void;
    }),
);
it.effect(
  'source dependency failure, ambiguous metadata and wrong Party fail closed AFTER restoring the original export scope',
  () =>
    Effect.gen(function* restoredFailures() {
      const page = {
        customers: [item],
        hasMore: false,
        limit: 50,
        offset: 0,
        profileExportValidUntil: item.party.profileExportValidUntil,
      };
      const fixtures = [
        fixture(page, 'unavailable'),
        fixture(page, 'available', { count: 2, items: [sourceItem, sourceItem] }),
        fixture(page, 'available', {
          count: 1,
          items: [{ ...sourceItem, partyRef: { ...partyRef, resourceId: 'another-party' } }],
        }),
      ];
      for (const current of fixtures) {
        const failure = yield* Effect.flip(
          projectSymmyCustomerExport(scope, {}, current.admission, Effect.succeed('synthetic-source-refusal')).pipe(
            Effect.provideService(FetchHttpClient.Fetch, current.fetch),
          ),
        );
        expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
        expect(current.routes).toEqual(['adminCustomers', 'adminCustomerExport']);
        expect(current.selected()).toBe('adminCustomerExport');
        expect(JSON.stringify(failure)).not.toContain('local@example.test');
      }
    }),
);
it.effect(
  'a malformed source error cannot become an empty or successful canonical export and still restores scope',
  () =>
    Effect.gen(function* malformedSourceError() {
      const current = fixture(
        {
          customers: [item],
          hasMore: false,
          limit: 50,
          offset: 0,
          profileExportValidUntil: item.party.profileExportValidUntil,
        },
        'malformed',
      );
      const failure = yield* Effect.flip(
        projectSymmyCustomerExport(scope, {}, current.admission, Effect.succeed('synthetic-malformed-source')).pipe(
          Effect.provideService(FetchHttpClient.Fetch, current.fetch),
        ),
      );
      expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
      expect(current.routes).toEqual(['adminCustomers', 'adminCustomerExport']);
      expect(current.selected()).toBe('adminCustomerExport');
    }),
);
const failExportWith = (problem: Schema.Json, status: number) => {
  const current = fixture({});
  return projectSymmyCustomerExport(scope, {}, current.admission, Effect.succeed('synthetic-export-refusal')).pipe(
    Effect.provideService(FetchHttpClient.Fetch, () =>
      Promise.resolve(Response.json(problem, { headers: { 'content-type': problemDetailsContentType }, status })),
    ),
    Effect.flip,
  );
};
it.effect('answers a missing authority as a clear refusal and a real owner outage as retryable', () =>
  Effect.gen(function* refusalOrOutage() {
    const refused = yield* failExportWith(
      yield* Schema.encodeEffect(CustomerProfileExportPageForbiddenProblemSchema)(
        CustomerProfileExportPageForbiddenProblemSchema.make({
          detail: 'Synthetic owner detail that must not reach the caller',
          status: 403,
          title: 'Forbidden',
          type: 'https://ontos.dev/problems/forbidden',
        }),
      ),
      403,
    );
    expect(refused).toEqual(symmyCustomerExportNotEnabledProblem);
    expect(refused).toMatchObject({ reason: 'customer_export_not_enabled', status: 403 });
    expect(refused).not.toHaveProperty('retryable');
    const outage = yield* failExportWith(
      yield* Schema.encodeEffect(CustomerProfileExportPageUnavailableProblemSchema)(
        CustomerProfileExportPageUnavailableProblemSchema.make({
          detail: 'Synthetic owner outage',
          retryable: true,
          status: 503,
          title: 'Unavailable',
          type: 'https://ontos.dev/problems/unavailable',
        }),
      ),
      503,
    );
    expect(Schema.is(SymmyUnavailableProblemSchema)(outage)).toBe(true);
    expect(outage).toMatchObject({ retryable: true, status: 503 });
  }),
);
it.effect('interruption while old-source assertion is pending restores the export scope before completing', () =>
  Effect.gen(function* interruptedSourceScope() {
    const current = fixture(
      {
        customers: [item],
        hasMore: false,
        limit: 50,
        offset: 0,
        profileExportValidUntil: item.party.profileExportValidUntil,
      },
      'available',
    );
    const entered = yield* Deferred.make<boolean>();
    const pending = yield* Deferred.make<never>();
    const acquireOwner = current.admission.acquireOwnerAssertion;
    if (acquireOwner === undefined) {
      return yield* Effect.die('The transport fixture must provide owner assertion acquisition');
    }
    const admission: SymmyIngressAdmission = {
      ...current.admission,
      acquireOwnerAssertion: (input) =>
        current.selected() === 'adminCustomers'
          ? Deferred.succeed(entered, true).pipe(Effect.andThen(Deferred.await(pending)))
          : acquireOwner(input),
    };
    const fiber = yield* projectSymmyCustomerExport(
      scope,
      {},
      admission,
      Effect.succeed('synthetic-interrupted-source'),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fetch), Effect.forkChild);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);
    expect(current.routes).toEqual(['adminCustomers', 'adminCustomerExport']);
    expect(current.selected()).toBe('adminCustomerExport');
    return yield* Effect.void;
  }),
);
it.effect('rechecks exclusive expiry after asynchronous source enrichment and export-route restoration', () =>
  Effect.gen(function* disclosureDeadline() {
    for (const remainingMillis of [1, 0]) {
      yield* TestClock.setTime(0);
      const current = fixture(
        {
          customers: [item],
          hasMore: false,
          limit: 50,
          offset: 0,
          profileExportValidUntil: item.party.profileExportValidUntil,
        },
        'available',
        { count: 1, items: [sourceItem] },
      );
      const entered = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<boolean>();
      const acquireOwner = current.admission.acquireOwnerAssertion;
      if (acquireOwner === undefined) {
        return yield* Effect.die('The transport fixture must provide owner assertion acquisition');
      }
      const admission: SymmyIngressAdmission = {
        ...current.admission,
        acquireOwnerAssertion: (input) =>
          Effect.gen(function* delayedSourceRead() {
            if (current.selected() === 'adminCustomers') {
              yield* Deferred.succeed(entered, true);
              yield* Deferred.await(release);
            }
            return yield* acquireOwner(input);
          }),
      };
      const fiber = yield* projectSymmyCustomerExport(
        scope,
        {},
        admission,
        Effect.succeed('synthetic-delayed-source'),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fetch), Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.setTime(Date.parse(item.party.profileExportValidUntil) - remainingMillis);
      yield* Deferred.succeed(release, true);
      if (remainingMillis === 0) {
        const failure = yield* Effect.flip(Fiber.join(fiber));
        expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
        expect(JSON.stringify(failure)).not.toContain('local@example.test');
        expect(JSON.stringify(failure)).not.toContain('ORIGINAL-ABRA-KEY');
      } else {
        const result = yield* Fiber.join(fiber);
        expect(result.customers[0]?.sourceCorrelation?.recordId).toBe('ORIGINAL-ABRA-KEY');
        expect(result.customers[0]?.party).toEqual(Struct.omit(item.party, ['profileExportValidUntil']));
        expect(JSON.stringify(result)).not.toContain('profileExportValidUntil');
      }
      expect(current.requests).toHaveLength(2);
      expect(current.routes).toEqual(['adminCustomers', 'adminCustomerExport']);
      expect(current.selected()).toBe('adminCustomerExport');
    }
    return yield* Effect.void;
  }),
);
it.effect('keeps the earlier inspected lookahead deadline through source reads and uninterruptible restoration', () =>
  Effect.gen(function* aggregateDisclosureDeadline() {
    const inspectedLookaheadParty = {
      ...item.party,
      partyRef: { ...partyRef, resourceId: 'synthetic-inspected-lookahead' },
      profileExportValidUntil: '1970-01-01T00:00:10.000Z',
    };
    for (const delayAt of ['source', 'restoration']) {
      for (const remainingMillis of [1, 0]) {
        yield* TestClock.setTime(0);
        const current = fixture(
          {
            customers: [item],
            hasMore: true,
            limit: 1,
            offset: 0,
            profileExportValidUntil: inspectedLookaheadParty.profileExportValidUntil,
          },
          'available',
          { count: 1, items: [sourceItem] },
        );
        const entered = yield* Deferred.make<boolean>();
        const release = yield* Deferred.make<boolean>();
        const acquireOwner = current.admission.acquireOwnerAssertion;
        const acquireRoute = current.admission.acquireRouteAssertion;
        if (acquireOwner === undefined || acquireRoute === undefined) {
          return yield* Effect.die('The transport fixture must provide owner and route assertion acquisition');
        }
        const admission: SymmyIngressAdmission = {
          ...current.admission,
          acquireOwnerAssertion: (input) =>
            Effect.gen(function* delayedSourceRead() {
              if (delayAt === 'source' && current.selected() === 'adminCustomers') {
                yield* Deferred.succeed(entered, true);
                yield* Deferred.await(release);
              }
              return yield* acquireOwner(input);
            }),
          acquireRouteAssertion: (input) =>
            Effect.gen(function* delayedRestoration() {
              if (delayAt === 'restoration' && input.routeKey === 'adminCustomerExport') {
                yield* Deferred.succeed(entered, true);
                yield* Deferred.await(release);
              }
              return yield* acquireRoute(input);
            }),
        };
        const fiber = yield* projectSymmyCustomerExport(
          scope,
          { limit: 1 },
          admission,
          Effect.succeed('synthetic-lookahead-deadline'),
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fetch), Effect.forkChild);
        yield* Deferred.await(entered);
        yield* TestClock.setTime(Date.parse(inspectedLookaheadParty.profileExportValidUntil) - remainingMillis);
        yield* Deferred.succeed(release, true);
        if (remainingMillis === 0) {
          const failure = yield* Effect.flip(Fiber.join(fiber));
          expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
          expect(JSON.stringify(failure)).not.toContain('local@example.test');
          expect(JSON.stringify(failure)).not.toContain('ORIGINAL-ABRA-KEY');
        } else {
          const result = yield* Fiber.join(fiber);
          expect(result.hasMore).toBe(true);
          expect(result.customers[0]?.sourceCorrelation?.recordId).toBe('ORIGINAL-ABRA-KEY');
          expect(JSON.stringify(result)).not.toContain('profileExportValidUntil');
          expect(
            Option.isSome(
              Schema.decodeUnknownOption(SymmyCustomerExportResponseSchema, { onExcessProperty: 'error' })(result),
            ),
          ).toBe(true);
        }
        expect(current.requests).toHaveLength(2);
        expect(current.routes).toEqual(['adminCustomers', 'adminCustomerExport']);
        expect(current.selected()).toBe('adminCustomerExport');
      }
    }
    return yield* Effect.void;
  }),
);
it.effect('missing or invalid private disclosure deadlines fail closed before source enrichment', () =>
  Effect.gen(function* malformedDisclosureDeadline() {
    for (const party of [
      Struct.omit(item.party, ['profileExportValidUntil']),
      { ...item.party, profileExportValidUntil: 'not-a-timestamp' },
    ]) {
      const current = fixture({
        customers: [{ ...item, party }],
        hasMore: false,
        limit: 50,
        offset: 0,
        profileExportValidUntil: item.party.profileExportValidUntil,
      });
      const failure = yield* Effect.flip(
        projectSymmyCustomerExport(scope, {}, current.admission, Effect.succeed('synthetic-invalid-deadline')).pipe(
          Effect.provideService(FetchHttpClient.Fetch, current.fetch),
        ),
      );
      expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
      expect(current.routes).toEqual([]);
      expect(JSON.stringify(failure)).not.toContain('local@example.test');
    }
  }),
);
it.effect('missing, malformed or contradictory aggregate deadlines fail closed before source enrichment', () =>
  Effect.gen(function* invalidAggregateDeadline() {
    const page = {
      customers: [item],
      hasMore: false,
      limit: 50,
      offset: 0,
      profileExportValidUntil: item.party.profileExportValidUntil,
    };
    for (const invalidPage of [
      Struct.omit(page, ['profileExportValidUntil']),
      { ...page, profileExportValidUntil: 'not-a-timestamp' },
      { ...page, profileExportValidUntil: '1970-01-01T00:01:00+00:00' },
      { ...page, profileExportValidUntil: null },
      { ...page, customers: [], hasMore: true, profileExportValidUntil: null },
      { ...page, profileExportValidUntil: '1970-01-01T00:01:00.001Z' },
    ]) {
      const current = fixture(invalidPage);
      const failure = yield* Effect.flip(
        projectSymmyCustomerExport(scope, {}, current.admission, Effect.succeed('synthetic-invalid-aggregate')).pipe(
          Effect.provideService(FetchHttpClient.Fetch, current.fetch),
        ),
      );
      expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
      expect(current.routes).toEqual([]);
      expect(current.requests).toHaveLength(1);
      expect(JSON.stringify(failure)).not.toContain('local@example.test');
    }
  }),
);
it.effect(
  'checks inspected disclosure expiry for empty search and past-end pages after the asynchronous owner read',
  () =>
    Effect.gen(function* emptyInspectedPage() {
      const inspectedNonmatchingParty = {
        ...item.party,
        profileExportValidUntil: '1970-01-01T00:00:10.000Z',
      };
      for (const query of [{ offset: 0, q: 'no matching customer' }, { offset: 100 }]) {
        for (const remainingMillis of [1, 0]) {
          yield* TestClock.setTime(0);
          const current = fixture({
            customers: [],
            hasMore: false,
            limit: 50,
            offset: query.offset,
            profileExportValidUntil: inspectedNonmatchingParty.profileExportValidUntil,
          });
          const entered = Promise.withResolvers<null>();
          const release = Promise.withResolvers<null>();
          const delayedFetch: typeof globalThis.fetch = (input, init) => {
            const response = current.fetch(input, init);
            entered.resolve(null);
            return release.promise.then(() => response);
          };
          const fiber = yield* projectSymmyCustomerExport(
            scope,
            query,
            current.admission,
            Effect.succeed('synthetic-empty-owner-delay'),
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, delayedFetch), Effect.forkChild);
          yield* Effect.promise(() => entered.promise);
          yield* TestClock.setTime(Date.parse(inspectedNonmatchingParty.profileExportValidUntil) - remainingMillis);
          release.resolve(null);
          if (remainingMillis === 0) {
            const failure = yield* Effect.flip(Fiber.join(fiber));
            expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
            expect(JSON.stringify(failure)).not.toContain('local@example.test');
          } else {
            const result = yield* Fiber.join(fiber);
            expect(result).toEqual({ customers: [], hasMore: false, limit: 50, offset: query.offset });
            expect(JSON.stringify(result)).not.toContain('profileExportValidUntil');
          }
          expect(current.requests).toHaveLength(1);
          expect(current.routes).toEqual([]);
        }
      }
      return yield* Effect.void;
    }),
);
it.effect('allows a genuinely unobserved empty private page only with an explicit null aggregate deadline', () =>
  Effect.gen(function* noInspectedDisclosures() {
    const current = fixture({ customers: [], hasMore: false, limit: 50, offset: 0, profileExportValidUntil: null });
    yield* TestClock.setTime(1_000_000);
    const result = yield* projectSymmyCustomerExport(
      scope,
      {},
      current.admission,
      Effect.succeed('synthetic-no-observations'),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fetch));
    expect(result).toEqual({ customers: [], hasMore: false, limit: 50, offset: 0 });
    expect(JSON.stringify(result)).not.toContain('profileExportValidUntil');
    expect(current.requests).toHaveLength(1);
    expect(current.routes).toEqual([]);
  }),
);
it.effect('the public export codec retains Party name and contact constraints without private authority', () =>
  Effect.sync(() => {
    const party = Struct.omit(item.party, ['profileExportValidUntil']);
    const page = { customers: [{ ...item, party }], hasMore: false, limit: 50, offset: 0 };
    const isPublicPage = Schema.is(SymmyCustomerExportResponseSchema);
    expect(isPublicPage(page)).toBe(true);
    for (const invalidParty of [
      { ...party, businessName: 'Cannot substitute an organization' },
      { ...party, partyType: 'ORGANIZATION' },
      { ...party, contacts: Array.from({ length: 257 }, () => ({ type: 'EMAIL', value: 'extra@example.test' })) },
    ]) {
      expect(isPublicPage({ ...page, customers: [{ ...item, party: invalidParty }] })).toBe(false);
    }
    const validatePublicWire = Schema.decodeUnknownOption(SymmyCustomerExportResponseSchema, {
      onExcessProperty: 'error',
    });
    expect(Option.isNone(validatePublicWire({ ...page, customers: [item] }))).toBe(true);
    expect(
      Option.isNone(validatePublicWire({ ...page, profileExportValidUntil: item.party.profileExportValidUntil })),
    ).toBe(true);
  }),
);
it.effect('rejects cross-company, duplicate or wrong-source owner responses instead of disclosing them', () =>
  Effect.gen(function* invalidOwnerOutput() {
    for (const customers of [
      [
        {
          ...item,
          exportRef: {
            ...item.exportRef,
            sellingLegalEntityRef: {
              ...item.exportRef.sellingLegalEntityRef,
              resourceId: '20000000-0000-4000-8000-000000000002',
            },
          },
        },
      ],
      [item, item],
      [
        {
          ...item,
          sourceCorrelation: {
            issuer: 'foreign-source',
            namespace: 'customers',
            recordId: 'never-authorized',
            recordType: 'CUSTOMER',
          },
        },
      ],
    ]) {
      const current = fixture({
        customers,
        hasMore: false,
        limit: 50,
        offset: 0,
        profileExportValidUntil: item.party.profileExportValidUntil,
      });
      const refused = yield* Effect.flip(
        projectSymmyCustomerExport(scope, {}, current.admission, Effect.succeed('synthetic-refusal')).pipe(
          Effect.provideService(FetchHttpClient.Fetch, current.fetch),
        ),
      );
      expect(Schema.is(SymmyUnavailableProblemSchema)(refused)).toBe(true);
      expect(JSON.stringify(refused)).not.toContain('local@example.test');
    }
  }),
);
