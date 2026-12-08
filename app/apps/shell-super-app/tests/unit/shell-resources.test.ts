import type { TenantModuleState } from '@app/core-runtime';
import { DateTime, Duration, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { ShellSearchPayloadSchema } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import {
  attachShellMedia,
  makeShellResourceDetail,
  ResourceRefSchema,
  ShellTimelineEntrySchema,
} from '../../api/modules/shell-resources.ts';
import type { ShellProviderAssertionIssuer } from '../../api/modules/shell-resources.ts';
import { makeShellTestAccessGate, shellTestScope } from '../support/access-decision-double.ts';
import type { ShellTestAccess } from '../support/access-decision-double.ts';

const moduleId = 'property.registry';
const resourceType = 'property.registry.unit';
const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const principalId = '30000000-0000-4000-8000-000000000001';
const context = shellTestScope({ legalEntityId, principalId, tenantId });

it('rejects oversized search input before it becomes a provider outage', () => {
  const accepts = Schema.is(ShellSearchPayloadSchema);
  const payload = { compositionRevision: 'a'.repeat(64), query: 'a'.repeat(200) };
  expect(accepts(payload)).toBe(true);
  expect(accepts({ ...payload, query: 'a'.repeat(201) })).toBe(false);
  expect(accepts({ ...payload, query: '' })).toBe(true);
});
const tenantContext = shellTestScope({ principalId, tenantId });
const ref = Schema.decodeUnknownSync(ResourceRefSchema)({
  moduleId,
  resourceId: 'unit-1',
  resourceType,
});

/** One protected contribution carrier; the key must be `<moduleKey>.<resource>.<verb>`. */
const declaration = (key: string, kind: 'action' | 'read' = 'read') => ({
  key,
  kind,
  modes: ['run'] as const,
  placement: { group: 'unit', level: 'basic' as const },
  risk: 'routine' as const,
  selectors: [],
});

const entrypoint = (role: 'api' | 'search', access: 'read' | 'write' = 'read') => ({
  access,
  authorization: { kind: 'protected' as const },
  entrypointKey: `${moduleId}.${role}.${access}`,
  moduleKey: moduleId,
  role,
  scope: 'tenant' as const,
});

const RESOURCE_DETAIL_KEY = 'property.registry.resource.open';
const SEARCH_KEY = 'property.registry.unit.search';
const TIMELINE_KEY = 'property.registry.timeline.open';

const propertyContract = {
  deployment: { appId: 'property-registry', buildMarker: 'test' },
  manifest: {
    activation: {
      defaultState: 'inactive',
      preservesHistoryWhenInactive: true,
      scope: 'tenant',
      supportedStates: ['inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'],
    },
    module: {
      description: 'Property capability.',
      displayName: 'Property',
      id: moduleId,
      implementedAs: 'ultramodern_microvertical',
      kind: 'business_module',
    },
    publicSurface: {
      actions: [
        {
          accessDeclaration: declaration('property.registry.media.attach', 'action'),
          actionKey: 'property.registry.attach-media',
          auditProfile: 'standard',
          entrypoint: {
            access: 'write',
            authorization: { kind: 'protected' },
            entrypointKey: 'property.registry.attach-media',
            moduleKey: moduleId,
            role: 'action',
            scope: 'tenant',
          },
          idempotency: 'required',
          legalEntityScope: 'required',
          owningModuleId: moduleId,
          schemaVersion: '1',
        },
      ],
      api: [
        {
          key: 'property.registry.resource-api',
          operationKeys: ['detail'],
        },
      ],
      components: [],
      events: [],
      reports: [],
      resourceTypes: [
        {
          capabilities: {
            graphVisible: false,
            linkable: true,
            mediaAttachable: true,
            searchable: true,
            timelineVisible: true,
          },
          description: 'A unit.',
          key: resourceType,
          label: 'Unit',
          owningModuleId: moduleId,
        },
      ],
      search: [
        {
          accessFiltering: 'resource_permission',
          key: 'property.registry.unit-search',
          legalEntityScope: 'required',
          owningModuleId: moduleId,
          resourceType,
        },
      ],
      shellContributions: {
        mediaAttachments: [
          {
            accessDeclaration: declaration('property.registry.media.attach', 'action'),
            actionKey: 'property.registry.attach-media',
            apiKey: 'property.registry.resource-api',
            contributionKey: 'property.registry.media.unit',
            entrypoint: entrypoint('api', 'write'),
            resourceType,
          },
        ],
        navigation: [],
        pages: [],
        publicComponents: [],
        reports: [],
        resourceDetails: [
          {
            accessDeclaration: declaration(RESOURCE_DETAIL_KEY),
            apiKey: 'property.registry.resource-api',
            contributionKey: 'property.registry.resource.unit',
            entrypoint: entrypoint('api'),
            resourceType,
          },
        ],
        search: [
          {
            accessDeclaration: declaration(SEARCH_KEY),
            contributionKey: 'property.registry.search.unit',
            entrypoint: entrypoint('search'),
            searchKey: 'property.registry.unit-search',
          },
        ],
        timelines: [
          {
            accessDeclaration: declaration('property.registry.timeline.open'),
            apiKey: 'property.registry.resource-api',
            contributionKey: 'property.registry.timeline.unit',
            entrypoint: entrypoint('api'),
            resourceType,
          },
        ],
      },
    },
  },
  runtime: { outboxSubscriptions: [] },
  schemaVersion: '2',
};

const catalog = () => makeInstalledModuleCatalogLoader(makeCompositionSnapshot([propertyContract]));

const dependencies = (input: {
  readonly access: ShellTestAccess;
  readonly extraAnswers?: Readonly<Record<string, ShellTestAccess>>;
  readonly state?: TenantModuleState;
}) => {
  let assertion = 0;
  const state = input.state ?? 'active';
  return {
    access: makeShellTestAccessGate({
      answers: { [RESOURCE_DETAIL_KEY]: input.access, ...input.extraAnswers },
    }),
    catalog: catalog(),
    issueAssertion: () => {
      const authorization = `Bearer test-${assertion}`;
      assertion += 1;
      return Effect.succeed(authorization);
    },
    moduleStates: {
      getTenantModuleStates: (_tenantId: string, moduleIds: readonly string[]) =>
        Effect.succeed(moduleIds.map((moduleKey) => ({ moduleKey, state }))),
    },
  };
};

it.effect('treats a missing tenant module-state record as hidden rather than authorization uncertainty', () =>
  Effect.gen(function* treatsAMissingTenantModuleState() {
    let calls = 0;
    const baseline = dependencies({ access: 'allowed' });
    const hiddenDependencies = {
      ...baseline,
      moduleStates: { getTenantModuleStates: () => Effect.succeed([]) },
    };
    const gateway = {
      detail: () => {
        calls += 1;
        return Effect.succeed({ fields: [], title: 'Unit 1' });
      },
      timeline: () => Effect.succeed({ entries: [], projectionLagging: false }),
    };
    expect(yield* makeShellResourceDetail(hiddenDependencies, gateway).resolve(context, ref)).toEqual({
      outcome: 'not_found',
    });
    expect(yield* attachShellMedia(context, ref)).toEqual({
      outcome: 'unavailable',
    });
    expect(calls).toBe(0);
    expect(hiddenDependencies.access.decisions).toEqual([]);
  }),
);

it.effect('expired composition authority blocks resource providers despite granted permissions', () =>
  Effect.gen(function* expiredAuthorityBlocksProviders() {
    const snapshot = yield* makeCompositionSnapshot([propertyContract], 1);
    const baseline = dependencies({ access: 'allowed' });
    const expiredDependencies = {
      ...baseline,
      catalog: makeInstalledModuleCatalogLoader(Effect.succeed(snapshot)),
    };
    let providerCalls = 0;
    yield* TestClock.adjust(Duration.millis(2));
    const detail = makeShellResourceDetail(expiredDependencies, {
      detail: () => {
        providerCalls += 1;
        return Effect.succeed({ fields: [], title: 'Unit 1' });
      },
      timeline: () => {
        providerCalls += 1;
        return Effect.succeed({ entries: [], projectionLagging: false });
      },
    });
    expect(yield* detail.resolve(context, ref)).toEqual({ outcome: 'unavailable' });
    expect(providerCalls).toBe(0);
  }),
);

it.effect('resource detail denies an unadmitted module before the gate, a tenant or provider work', () =>
  Effect.gen(function* resourceDetailDeniesAnUnadmittedModule() {
    const baseline = dependencies({ access: 'allowed' });
    let assertionCalls = 0;
    let providerCalls = 0;
    const requested = Schema.decodeUnknownSync(ResourceRefSchema)({ ...ref, moduleId: 'unknown.registry' });
    const result = yield* makeShellResourceDetail(
      {
        ...baseline,
        issueAssertion: () => {
          assertionCalls += 1;
          return baseline.issueAssertion();
        },
        moduleStates: {
          getTenantModuleStates: () => Effect.die('An unadmitted module must not read tenant state'),
        },
      },
      {
        detail: () => {
          providerCalls += 1;
          return Effect.succeed({ fields: [], title: 'Unit 1' });
        },
        timeline: () => {
          providerCalls += 1;
          return Effect.succeed({ entries: [], projectionLagging: false });
        },
      },
    ).resolve(context, requested);
    expect(result).toEqual({ outcome: 'forbidden' });
    expect(assertionCalls).toBe(0);
    expect(providerCalls).toBe(0);
    expect(baseline.access.decisions).toEqual([]);
  }),
);

it.effect('resource detail preserves not found for admitted modules with missing resource types or bindings', () =>
  Effect.gen(function* resourceDetailPreservesNotFoundForAdmittedModules() {
    const baseline = dependencies({ access: 'allowed' });
    let assertionCalls = 0;
    let providerCalls = 0;
    const admittedDependencies = {
      ...baseline,
      issueAssertion: () => {
        assertionCalls += 1;
        return baseline.issueAssertion();
      },
    };
    const provider = {
      detail: () => {
        providerCalls += 1;
        return Effect.succeed({ fields: [], title: 'Unit 1' });
      },
      timeline: () => {
        providerCalls += 1;
        return Effect.succeed({ entries: [], projectionLagging: false });
      },
    };
    const requested = Schema.decodeUnknownSync(ResourceRefSchema)({
      ...ref,
      resourceType: 'property.registry.missing',
    });
    expect(yield* makeShellResourceDetail(admittedDependencies, provider).resolve(context, requested)).toEqual({
      outcome: 'not_found',
    });
    const unboundContract = {
      ...propertyContract,
      manifest: {
        ...propertyContract.manifest,
        publicSurface: {
          ...propertyContract.manifest.publicSurface,
          shellContributions: {
            ...propertyContract.manifest.publicSurface.shellContributions,
            resourceDetails: [],
          },
        },
      },
    };
    expect(
      yield* makeShellResourceDetail(
        {
          ...admittedDependencies,
          catalog: makeInstalledModuleCatalogLoader(makeCompositionSnapshot([unboundContract])),
        },
        provider,
      ).resolve(context, ref),
    ).toEqual({ outcome: 'not_found' });
    expect(assertionCalls).toBe(0);
    expect(providerCalls).toBe(0);
    expect(baseline.access.decisions).toEqual([]);
  }),
);

it.effect('resource detail applies catalog, state and one access decision before providers', () =>
  Effect.gen(function* resourceDetailAppliesCatalogStateAndOneDecision() {
    let calls = 0;
    const provider = {
      detail: () => {
        calls += 1;
        return Effect.succeed({ fields: [], title: 'Unit 1' });
      },
      timeline: () => Effect.succeed({ entries: [], projectionLagging: false }),
    };
    expect(
      yield* makeShellResourceDetail(dependencies({ access: 'allowed', state: 'inactive' }), provider).resolve(
        context,
        ref,
      ),
    ).toEqual({ outcome: 'not_found' });
    const denied = dependencies({ access: 'denied' });
    expect(yield* makeShellResourceDetail(denied, provider).resolve(context, ref)).toEqual({
      outcome: 'forbidden',
    });
    expect(denied.access.singleDecisions).toHaveLength(1);
    expect(denied.access.singleDecisions[0]?.carrier.accessDeclaration?.key).toBe(RESOURCE_DETAIL_KEY);
    const unavailable = dependencies({ access: 'unavailable' });
    expect(yield* makeShellResourceDetail(unavailable, provider).resolve(context, ref)).toEqual({
      outcome: 'unavailable',
    });
    expect(calls).toBe(0);
  }),
);

it.effect('resource detail treats a missing company selection as an unavailable surface', () =>
  Effect.gen(function* resourceDetailTreatsMissingCompanyAsUnavailable() {
    const baseline = dependencies({ access: 'selection_required' });
    expect(
      yield* makeShellResourceDetail(baseline, {
        detail: () => Effect.die('a missing company must not reach the provider'),
        timeline: () => Effect.die('a missing company must not reach the provider'),
      }).resolve(tenantContext, ref),
    ).toEqual({ outcome: 'unavailable' });
    expect(baseline.access.singleDecisions[0]?.legalEntityScope).toBe('required');
  }),
);

it.effect('resource detail sorts an authorized timeline and exposes projection lag', () =>
  Effect.gen(function* resourceDetailSortsAnAuthorizedTimeline() {
    const result = yield* makeShellResourceDetail(
      dependencies({ access: 'allowed', extraAnswers: { [TIMELINE_KEY]: 'allowed' } }),
      {
        detail: () => Effect.succeed({ fields: [], title: 'Unit 1' }),
        timeline: () =>
          Effect.succeed({
            entries: [
              {
                occurredAt: '2026-01-01T00:00:00Z',
                summary: 'Created',
                timelineEntryId: '1',
              },
              {
                occurredAt: '2026-02-01T00:00:00Z',
                summary: 'Updated',
                timelineEntryId: '2',
              },
            ],
            projectionLagging: true,
          }),
      },
    ).resolve(context, ref);
    expect(result).toEqual({
      detail: { fields: [], title: 'Unit 1' },
      media: { enabled: false, reason: 'unavailable' },
      outcome: 'resolved',
      projectionLagging: true,
      timeline: [
        {
          occurredAt: DateTime.makeUnsafe('2026-02-01T00:00:00Z'),
          summary: 'Updated',
          timelineEntryId: '2',
        },
        {
          occurredAt: DateTime.makeUnsafe('2026-01-01T00:00:00Z'),
          summary: 'Created',
          timelineEntryId: '1',
        },
      ],
    });
    if (result.outcome !== 'resolved') {
      throw new TypeError('The authorized resource fixture must resolve');
    }
    expect(yield* Schema.encodeEffect(Schema.Array(ShellTimelineEntrySchema))(result.timeline)).toEqual([
      {
        occurredAt: '2026-02-01T00:00:00.000Z',
        summary: 'Updated',
        timelineEntryId: '2',
      },
      {
        occurredAt: '2026-01-01T00:00:00.000Z',
        summary: 'Created',
        timelineEntryId: '1',
      },
    ]);
  }),
);

it.effect('never fetches a timeline whose own declaration is denied while the detail is allowed (UNCLEAR-1)', () =>
  Effect.gen(function* timelineDenied() {
    let timelineCalls = 0;
    const result = yield* makeShellResourceDetail(dependencies({ access: 'allowed' }), {
      detail: () => Effect.succeed({ fields: [], title: 'Unit 1' }),
      timeline: () => {
        timelineCalls += 1;
        return Effect.succeed({ entries: [], projectionLagging: false });
      },
    }).resolve(context, ref);
    // The detail is allowed; the timeline's own declaration is unnamed and therefore denied, so its
    // provider never runs and the timeline is empty rather than silently fetched (O62, UNCLEAR-1).
    expect(result).toEqual({
      detail: { fields: [], title: 'Unit 1' },
      media: { enabled: false, reason: 'unavailable' },
      outcome: 'resolved',
      projectionLagging: false,
      timeline: [],
    });
    expect(timelineCalls).toBe(0);
  }),
);

it.effect('media affordance remains unavailable until a generated Action exists', () =>
  Effect.gen(function* mediaAffordanceRemainsUnavailableUntilA() {
    const provider = {
      detail: () => Effect.succeed({ fields: [], title: 'Unit 1' }),
      timeline: () => Effect.succeed({ entries: [], projectionLagging: false }),
    };
    expect(
      yield* makeShellResourceDetail(dependencies({ access: 'allowed', state: 'read_only' }), provider).resolve(
        context,
        ref,
      ),
    ).toMatchObject({
      media: { enabled: false, reason: 'read_only' },
    });
    expect(
      yield* makeShellResourceDetail(dependencies({ access: 'allowed' }), provider).resolve(context, ref),
    ).toMatchObject({
      media: { enabled: false, reason: 'unavailable' },
    });
  }),
);

it.effect('media endpoint cannot invoke a provider mutation', () =>
  Effect.gen(function* mediaEndpointCannotInvokeAProvider() {
    expect(yield* attachShellMedia(context, ref)).toEqual({
      outcome: 'unavailable',
    });
  }),
);

it.effect('acquires a fresh audience-scoped assertion for each provider attempt', () =>
  Effect.gen(function* acquiresAFreshAudienceScopedAssertion() {
    const authorizations: string[] = [];
    const assertions: Parameters<ShellProviderAssertionIssuer['issueAssertion']>[0][] = [];
    const approved = yield* catalog();
    const baseline = dependencies({ access: 'allowed', extraAnswers: { [TIMELINE_KEY]: 'allowed' } });
    let catalogLoads = 0;
    const capturedDependencies = {
      ...baseline,
      catalog: Effect.sync(() => {
        catalogLoads += 1;
        return approved;
      }),
      issueAssertion: (input: Parameters<ShellProviderAssertionIssuer['issueAssertion']>[0]) => {
        assertions.push(input);
        return baseline.issueAssertion();
      },
    };
    const result = yield* makeShellResourceDetail(capturedDependencies, {
      detail: ({ authorization }) => {
        authorizations.push(authorization);
        return Effect.succeed({ fields: [], title: 'Unit 1' });
      },
      timeline: ({ authorization }) => {
        authorizations.push(authorization);
        return Effect.succeed({ entries: [], projectionLagging: false });
      },
    }).resolve(context, ref);
    expect(result.outcome).toBe('resolved');
    expect(authorizations).toEqual(['Bearer test-0', 'Bearer test-1']);
    expect(catalogLoads).toBe(1);
    expect(assertions).toEqual([
      { appId: 'property-registry', compositionRevision: approved.composition.revision, context },
      { appId: 'property-registry', compositionRevision: approved.composition.revision, context },
    ]);
  }),
);
