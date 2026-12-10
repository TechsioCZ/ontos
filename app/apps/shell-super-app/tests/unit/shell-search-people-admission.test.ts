// @rstest-environment node
import { ReadHandlerUnavailable, ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';

import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ShellCryptoLive } from '../../api/auth/gateway-issuer.ts';

import type { ShellGovernedReadsService } from '../../api/modules/shell-governed-reads.ts';

import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeGovernedOntosSearchTest, staffSearchRegistration } from '../support/governed-ontos-search.ts';
import { OntosSearchResponseSchema, OntosSearchResultSchema } from '../../shared/browser-api.ts';
import { OntosSearchRequestRejected } from '../../api/ontos-search/contracts.ts';

const alpha = 'admission.alpha';
const alphaType = `${alpha}.record`;
const correlationId = 'shell-people-inventory-admission';
const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const principalId = '30000000-0000-4000-8000-000000000001';
const sessionPrincipal = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:shell-people-inventory',
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId,
};

const contract = (moduleId: string, resourceType: string) => ({
  deployment: { appId: moduleId.replace('.', '-'), buildMarker: 'shell-people-inventory' },
  manifest: {
    activation: {
      defaultState: 'inactive',
      preservesHistoryWhenInactive: true,
      scope: 'tenant',
      supportedStates: ['inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'],
    },
    module: {
      description: 'Inventory admission fixture',
      displayName: moduleId,
      id: moduleId,
      implementedAs: 'ultramodern_microvertical',
      kind: 'business_module',
    },
    publicSurface: {
      actions: [],
      api: [],
      components: [],
      events: [],
      reports: [],
      resourceTypes: [
        {
          capabilities: {
            graphVisible: false,
            linkable: true,
            mediaAttachable: false,
            searchable: true,
            timelineVisible: false,
          },
          description: 'Current owner record',
          key: resourceType,
          label: resourceType,
          owningModuleId: moduleId,
        },
      ],
      search: [
        { accessFiltering: 'resource_permission', key: `${moduleId}.search`, owningModuleId: moduleId, resourceType },
      ],
      shellContributions: {
        mediaAttachments: [],
        navigation: [],
        pages: [],
        publicComponents: [],
        reports: [],
        resourceDetails: [],
        search: [
          {
            accessDeclaration: {
              key: `${moduleId}.records.read`,
              kind: 'read',
              modes: ['run'],
              placement: { group: 'records', level: 'basic' },
              risk: 'routine',
              selectors: [],
            },
            contributionKey: `${moduleId}.search.contribution`,
            entrypoint: {
              access: 'read',
              authorization: { kind: 'protected' },
              entrypointKey: `${moduleId}.search`,
              moduleKey: moduleId,
              role: 'search',
              scope: 'tenant',
            },
            searchKey: `${moduleId}.search`,
          },
        ],
        timelines: [],
      },
    },
  },
  runtime: { outboxSubscriptions: [] },
  schemaVersion: '2',
});

/** Current global discovery does not dispatch the retired Core People provider. */
const fixture = Effect.fn('test.currentPeopleAdmission')(function* fixture(
  options: {
    readonly list?: 'allowed' | 'denied' | 'unavailable';
    readonly people?: 'allowed' | 'denied' | 'unavailable';
    readonly query?: 'allowed' | 'denied';
    readonly registered?: boolean;
  } = {},
) {
  const owner = contract(alpha, alphaType);
  const snapshot = yield* makeCompositionSnapshot([
    {
      ...owner,
      manifest: {
        ...owner.manifest,
        publicSurface: {
          ...owner.manifest.publicSurface,
          staffSearch:
            options.registered === false ? [] : [staffSearchRegistration(alpha, alphaType, `${alpha}.records.read`)],
        },
      },
    },
  ]);
  let pages = 0;
  const hit = Schema.decodeUnknownSync(OntosSearchResultSchema)({
    kind: 'resource',
    ref: { moduleId: alpha, resourceId: 'record-1', resourceType: alphaType, tenantId },
    title: 'Alfa záznam',
  });
  const native = yield* makeGovernedOntosSearchTest({
    access: {
      [`${alphaType}.list.read`]: options.list ?? 'allowed',
      'core.identity.people-search.query': options.people ?? 'denied',
      'core.shell.resources.search': options.query ?? 'allowed',
    },
    page: (admission) => {
      pages += 1;
      expect(admission.authorization.units.map(({ unit }) => unit.moduleId)).toEqual([alpha]);
      return Effect.succeed(
        Schema.decodeUnknownSync(OntosSearchResponseSchema)({
          partial: false,
          reports: admission.reports,
          results: [hit],
          total: 1,
        }),
      );
    },
    principal: sessionPrincipal,
    snapshot,
  });
  const run = (overrides: Partial<Parameters<ShellGovernedReadsService['search']>[0]> = {}) =>
    native.run({
      compositionRevision: native.catalog.composition.revision,
      correlationId,
      principal: sessionPrincipal,
      query: 'Alfa',
      ...overrides,
    });
  return { ...native, hit, pages: () => pages, run };
});

const withRuntime = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(Effect.scoped, Effect.provide(ShellCryptoLive));

it.effect.each(['allowed', 'denied', 'unavailable'] as const)(
  'the retired People query permission (%s) cannot add a system branch to the current staff corpus',
  (people) =>
    withRuntime(
      Effect.gen(function* retiredPeopleGrant() {
        const f = yield* fixture({ people });
        const result = yield* f.run();
        expect(result).toMatchObject({ partial: false, results: [f.hit], total: 1 });
        expect(result).not.toHaveProperty('presentation');
        expect(f.pages()).toBe(1);
        expect(f.harness.snapshot().ownerQueries).toEqual([]);
      }),
    ),
);

it.effect(
  'a legacy provider without a staff registration is not an indexed discovery unit, even with People permission',
  () =>
    withRuntime(
      Effect.gen(function* noLegacyFallback() {
        const f = yield* fixture({ people: 'allowed', registered: false });
        expect(yield* f.run()).toEqual({ partial: false, reports: [], results: [], total: 0 });
        expect(f.pages()).toBe(0);
      }),
    ),
);

it.effect('denied staff LIST access hides the unit and never pages its corpus', () =>
  withRuntime(
    Effect.gen(function* deniedUnit() {
      const f = yield* fixture({ list: 'denied', people: 'allowed' });
      expect(yield* f.run()).toEqual({ partial: false, reports: [], results: [], total: 0 });
      expect(f.pages()).toBe(0);
    }),
  ),
);

it.effect('an indeterminate staff LIST answer is unavailable rather than an authorized empty answer', () =>
  withRuntime(
    Effect.gen(function* uncertainUnit() {
      const f = yield* fixture({ list: 'unavailable' });
      expect(Schema.is(ReadHandlerUnavailable)(yield* f.run().pipe(Effect.flip))).toBe(true);
      expect(f.pages()).toBe(0);
    }),
  ),
);

it.effect('the global search capability is checked before admission or a corpus page', () =>
  withRuntime(
    Effect.gen(function* noGlobalRight() {
      const f = yield* fixture({ query: 'denied' });
      expect(Schema.is(ReadPermissionDenied)(yield* f.run().pipe(Effect.flip))).toBe(true);
      expect(f.pages()).toBe(0);
    }),
  ),
);

it.effect('another tenant or principal and a stale composition cannot page the captured release', () =>
  withRuntime(
    Effect.gen(function* wrongScope() {
      const f = yield* fixture();
      for (const principal of [
        { ...sessionPrincipal, tenantId: '10000000-0000-4000-8000-000000000099' },
        { ...sessionPrincipal, principalId: '30000000-0000-4000-8000-000000000099' },
      ]) {
        yield* f.run({ principal }).pipe(Effect.flip);
      }
      yield* f.run({ compositionRevision: '0'.repeat(64) }).pipe(Effect.flip);
      expect(f.pages()).toBe(0);
    }),
  ),
);

it.effect('a retired Party-only filter is refused before a page and cannot produce fake search coverage', () =>
  withRuntime(
    Effect.gen(function* obsoleteFilter() {
      const f = yield* fixture();
      const failure = yield* f.run({ role: 'CUSTOMER' }).pipe(Effect.flip);
      expect(Schema.is(OntosSearchRequestRejected)(failure)).toBe(true);
      expect(f.pages()).toBe(0);
    }),
  ),
);
