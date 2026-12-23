import type { TenantModuleState } from '@app/core-runtime';
import type { CoreSearchStaffUnitRegistration } from '@app/core-runtime/search/foundation/contracts';
import { DateTime, Duration, Effect, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { OntosSearchReadInputSchema } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import {
  attachShellMedia,
  makeShellResourceDetail,
  ResourceRefSchema,
  ShellRecordRefusedError,
  ShellTimelineEntrySchema,
} from '../../api/modules/shell-resources.ts';
import type { ShellProviderAssertionIssuer, ShellResourceDetailRequest } from '../../api/modules/shell-resources.ts';
import { makeShellTestAccessGate, shellTestScope } from '../support/access-decision-double.ts';
import type { ShellTestAccess } from '../support/access-decision-double.ts';

const moduleId = 'property.registry';
const resourceType = 'property.registry.unit';
const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const principalId = '30000000-0000-4000-8000-000000000001';
const context = shellTestScope({ legalEntityId, principalId, tenantId });

it('rejects oversized search input before it becomes a provider outage', () => {
  const accepts = Schema.is(OntosSearchReadInputSchema);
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
            view: { request: { unitRef: 'ref' }, title: 'title' },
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
      const authorization = Redacted.make(`Bearer test-${assertion}`);
      assertion += 1;
      return Effect.succeed({ apiBaseUrl: '/shell-super-app-api/module-api/test/release/test-api', authorization });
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
        authorizations.push(Redacted.value(authorization));
        return Effect.succeed({ fields: [], title: 'Unit 1' });
      },
      timeline: ({ authorization }) => {
        authorizations.push(Redacted.value(authorization));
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

/* ------------------------------------------------------------------------------------------------ */
/* Opening a discovery hit: a reference, then a separate, freshly authorized owner detail          */
/* ------------------------------------------------------------------------------------------------ */

const LIST_KEY = 'property.registry.unit.list';

/** The owner's staff registration of the unit, in the company scope it declares for its records. */
const staffRegistration = (legalEntityScope: 'forbidden' | 'required'): CoreSearchStaffUnitRegistration => ({
  declaration: {
    dimensions: ['record-key'],
    exactLookup: false,
    fieldGrantsInexpressible: false,
    legalEntityScope,
    searchable: true,
  },
  fields: { body: [], identifiers: [], secondary: [], title: 'name' },
  unit: { moduleId, resourceType, writerModuleKey: moduleId },
});

/** The registration slot as the manifest serializes it next to the public surface of the module. */
const withStaffSearch = <Surface extends object>(
  surface: Surface,
  staffSearch: readonly CoreSearchStaffUnitRegistration[],
): Surface => ({ ...surface, staffSearch });

/** The installed catalog with the owner's staff registration beside its decoded public surface. */
const registeredCatalog = (legalEntityScope: 'forbidden' | 'required') =>
  catalog().pipe(
    Effect.map((loaded) => {
      const contracts = loaded.contracts.map((contract) => ({
        ...contract,
        manifest: {
          ...contract.manifest,
          publicSurface: withStaffSearch(contract.manifest.publicSurface, [staffRegistration(legalEntityScope)]),
        },
      }));
      return {
        ...loaded,
        contracts,
        getByModuleId: (id: string) => contracts.find((contract) => contract.manifest.module.id === id),
      };
    }),
  );

/** A hit exactly as discovery returns it: a typed reference of the caller's tenant. */
const hit = Schema.decodeUnknownSync(ResourceRefSchema)({ moduleId, resourceId: 'unit-7', resourceType, tenantId });

/** A recording owner transport: every detail and timeline call it is asked. */
const recordingOwner = () => {
  const calls: string[] = [];
  return {
    calls,
    gateway: {
      detail: () =>
        Effect.sync(() => {
          calls.push('detail');
          return { fields: [], title: 'Unit 7' };
        }),
      timeline: () =>
        Effect.sync(() => {
          calls.push('timeline');
          return { entries: [], projectionLagging: false };
        }),
    },
  };
};

it.effect('opens an allowed hit through the owner transport only after its admission, never during it', () =>
  Effect.gen(function* allowedHitOpens() {
    const owner = recordingOwner();
    const opened = makeShellResourceDetail(dependencies({ access: 'allowed' }), owner.gateway);
    const admission = yield* opened.admit(context, hit);
    expect(admission.outcome).toBe('allowed');
    // The admission is immutable data: no owner call, no assertion, nothing to run later.
    expect(owner.calls).toEqual([]);
    const result = yield* opened.open(context, hit, admission);
    expect(result).toMatchObject({ detail: { fields: [], title: 'Unit 7' }, outcome: 'resolved' });
    expect(owner.calls).toEqual(['detail']);
  }),
);

it.effect('a hit the caller may list but not open is forbidden without an owner call', () =>
  Effect.gen(function* listAllowedDetailDenied() {
    const owner = recordingOwner();
    const listOnly = dependencies({ access: 'denied', extraAnswers: { [LIST_KEY]: 'allowed' } });
    expect(yield* makeShellResourceDetail(listOnly, owner.gateway).resolve(context, hit)).toEqual({
      outcome: 'forbidden',
    });
    // The owner's own detail declaration decided, never the list grant the hit was found under.
    expect(listOnly.access.singleDecisions.map(({ carrier }) => carrier.accessDeclaration?.key)).toEqual([
      RESOURCE_DETAIL_KEY,
    ]);
    expect(owner.calls).toEqual([]);
  }),
);

it.effect('a tenant-scoped hit opens without a selected company, decided in the tenant context', () =>
  Effect.gen(function* tenantScopedHitOpens() {
    const owner = recordingOwner();
    const tenantScoped = { ...dependencies({ access: 'allowed' }), catalog: registeredCatalog('forbidden') };
    const result = yield* makeShellResourceDetail(tenantScoped, owner.gateway).resolve(tenantContext, hit);
    expect(result.outcome).toBe('resolved');
    expect(tenantScoped.access.singleDecisions[0]?.legalEntityScope).toBe('forbidden');
    expect(owner.calls).toEqual(['detail']);
    // A company-scoped registration still needs the company: no owner call without one.
    const companyScoped = { ...dependencies({ access: 'allowed' }), catalog: registeredCatalog('required') };
    expect(yield* makeShellResourceDetail(companyScoped, owner.gateway).resolve(tenantContext, hit)).toEqual({
      outcome: 'unavailable',
    });
    expect(owner.calls).toEqual(['detail']);
  }),
);

it.effect('a hit whose owner installs no detail binding stays unsupported: not found, no owner call', () =>
  Effect.gen(function* missingBinding() {
    const owner = recordingOwner();
    const unbound = {
      ...propertyContract,
      manifest: {
        ...propertyContract.manifest,
        publicSurface: {
          ...propertyContract.manifest.publicSurface,
          shellContributions: { ...propertyContract.manifest.publicSurface.shellContributions, resourceDetails: [] },
        },
      },
    };
    const baseline = {
      ...dependencies({ access: 'allowed' }),
      catalog: makeInstalledModuleCatalogLoader(makeCompositionSnapshot([unbound])),
    };
    expect(yield* makeShellResourceDetail(baseline, owner.gateway).resolve(context, hit)).toEqual({
      outcome: 'not_found',
    });
    expect(owner.calls).toEqual([]);
    expect(baseline.access.decisions).toEqual([]);
  }),
);

/* ------------------------------------------------------------------------------------------------ */
/* The record view: the owner's detail read, asked as its view declares, rendered as it answered    */
/* ------------------------------------------------------------------------------------------------ */

/** The record view of the unit as an owner whose read answers `{ unit: { ... } }` declares it. */
const recordViewContract = {
  ...propertyContract,
  manifest: {
    ...propertyContract.manifest,
    publicSurface: {
      ...propertyContract.manifest.publicSurface,
      shellContributions: {
        ...propertyContract.manifest.publicSurface.shellContributions,
        resourceDetails: propertyContract.manifest.publicSurface.shellContributions.resourceDetails.map((detail) => ({
          ...detail,
          view: { record: 'unit', request: { unitRef: 'ref', withHistory: { value: false } }, title: 'name' },
        })),
      },
    },
  },
};

const recordViewDependencies = () => ({
  ...dependencies({ access: 'allowed' }),
  catalog: makeInstalledModuleCatalogLoader(makeCompositionSnapshot([recordViewContract])),
});

it.effect('opens the record its owner read returned to the caller, asked in the trusted tenant', () =>
  Effect.gen(function* recordViewOpens() {
    const asked: ShellResourceDetailRequest[] = [];
    const result = yield* makeShellResourceDetail(recordViewDependencies(), {
      detail: (input) =>
        Effect.sync(() => {
          asked.push(input);
          // The read withheld the owner's e-mail from this caller: it is absent, so the view cannot show it.
          return {
            unit: {
              area: 52,
              name: 'Byt 2+kk',
              owner: { displayName: 'Jana Nováková' },
              tags: ['sklep', 'balkon'],
              tenantId,
              unitRef: { moduleId, resourceId: 'unit-7', resourceType, tenantId },
            },
          };
        }),
      timeline: () => Effect.succeed({ entries: [], projectionLagging: false }),
    }).resolve(context, hit);
    expect(result).toMatchObject({
      detail: {
        fields: [
          { label: 'Area', value: '52' },
          { label: 'Owner › Display name', value: 'Jana Nováková' },
          { label: 'Tags', value: 'sklep, balkon' },
          { label: 'Unit ref › Resource id', value: 'unit-7' },
        ],
        title: 'Byt 2+kk',
      },
      outcome: 'resolved',
    });
    expect(asked.map(({ operationKey, tenantId: askedTenant, view }) => ({ askedTenant, operationKey, view }))).toEqual(
      [
        {
          askedTenant: context.tenantId,
          operationKey: 'property.registry.resource-api',
          view: { record: 'unit', request: { unitRef: 'ref', withHistory: { value: false } }, title: 'name' },
        },
      ],
    );
  }),
);

/** The record view of the unit opened against an owner read that answers `answer`. */
const answering = (answer: Effect.Effect<Schema.Json, ShellRecordRefusedError>) =>
  makeShellResourceDetail(recordViewDependencies(), {
    detail: () => answer,
    timeline: () => Effect.succeed({ entries: [], projectionLagging: false }),
  }).resolve(context, hit);

it.effect('the owner read refusing or not finding the record is the answer, never an outage or a leak', () =>
  Effect.gen(function* ownerRefusal() {
    expect(yield* answering(Effect.fail(new ShellRecordRefusedError({ outcome: 'forbidden' })))).toEqual({
      outcome: 'forbidden',
    });
    expect(yield* answering(Effect.fail(new ShellRecordRefusedError({ outcome: 'not_found' })))).toEqual({
      outcome: 'not_found',
    });
    // An answer without the record (an empty list, another shape) is a record the caller cannot see.
    expect(yield* answering(Effect.succeed({ items: [] }))).toEqual({ outcome: 'not_found' });
    // A record whose title the read withheld is titled by its resource type.
    expect(yield* answering(Effect.succeed({ unit: { area: 52 } }))).toMatchObject({
      detail: { fields: [{ label: 'Area', value: '52' }], title: 'Unit' },
      outcome: 'resolved',
    });
  }),
);
