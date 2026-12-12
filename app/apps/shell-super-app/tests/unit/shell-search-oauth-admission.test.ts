// @rstest-environment node
import { ReadHandlerUnavailable, ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';

import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ShellCryptoLive } from '../../api/auth/gateway-issuer.ts';
import { connectionPrincipalContext } from '../../api/mcp/connection.ts';
import { toGrantRow } from '../../api/oauth-connections/grant-store.ts';

import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';

import type { ShellGovernedReadsService } from '../../api/modules/shell-governed-reads.ts';
import { resolveShellOAuthSearchResourceTypes } from '../../api/modules/shell-resources.ts';

import { OntosSearchResponseSchema, OntosSearchResultSchema } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeGovernedOntosSearchTest, staffSearchRegistration } from '../support/governed-ontos-search.ts';
import { connectionDescription } from './mcp/fixture-vertical.ts';
import { retainedGrant } from './oauth-connections/grant-registry-fixture.ts';

const alpha = 'admission.alpha';
const beta = 'admission.beta';
const alphaType = `${alpha}.record`;
const betaType = `${beta}.record`;
const peopleType = 'core.identity.person';
const correlationId = 'governed-oauth-business-search';

const contract = (moduleId: string, resourceType: string) => ({
  deployment: { appId: moduleId.replace('.', '-'), buildMarker: 'oauth-host-admission' },
  manifest: {
    activation: {
      defaultState: 'inactive',
      preservesHistoryWhenInactive: true,
      scope: 'tenant',
      supportedStates: ['inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'],
    },
    module: {
      description: 'Admission fixture',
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

const hit = (moduleId: string) =>
  Schema.decodeUnknownSync(OntosSearchResultSchema)({
    kind: 'resource',
    ref: {
      moduleId,
      resourceId: `${moduleId}-current-record`,
      resourceType: `${moduleId}.record`,
      tenantId: retainedGrant.tenantId,
    },
    title: `${moduleId} Kotel`,
  });

/** Real host registration and governed lifecycle; Core Access and the post-transaction corpus page are scripted ports. */
const fixture = Effect.fn('test.currentOAuthSearch')(function* fixture(
  modules: readonly string[] | 'all' = [alpha],
  options: {
    readonly inactive?: boolean;
    readonly list?: 'allowed' | 'denied' | 'unavailable';
    readonly query?: 'allowed' | 'denied';
  } = {},
) {
  const contracts = [contract(alpha, alphaType), contract(beta, betaType)].map((owner) => ({
    ...owner,
    manifest: {
      ...owner.manifest,
      publicSurface: {
        ...owner.manifest.publicSurface,
        staffSearch: [
          staffSearchRegistration(
            owner.manifest.module.id,
            owner.manifest.publicSurface.resourceTypes[0]?.key ?? '',
            `${owner.manifest.module.id}.record.list`,
          ),
        ],
      },
    },
  }));
  const snapshot = yield* makeCompositionSnapshot(contracts);
  const catalog = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const description = connectionDescription({
    acting: { displayName: 'Jana Testerová', kind: 'human', principalId: retainedGrant.actingPrincipalId },
    client: {
      clientId: retainedGrant.clientId,
      host: retainedGrant.clientHost,
      kind: retainedGrant.clientKind,
      logoUri: null,
      name: retainedGrant.clientName,
    },
    compositionRevision: catalog.composition.revision,
    grantId: retainedGrant.grantId,
    legalEntityId: retainedGrant.legalEntityId,
    modules: (modules === 'all' ? [alpha, beta] : modules).map((moduleId) => ({
      label: moduleId,
      moduleId,
      read: true,
      write: false,
    })),
    profileId: retainedGrant.profileId,
    tenantId: retainedGrant.tenantId,
    writePolicy: 'read_only',
  });
  const bridge = connectionPrincipalContext({ description, grant: toGrantRow(retainedGrant) });
  // `all` is a supported existing verified-principal wire shape. It is a fixture input to the real Core resolver,
  // never a production principal rewrite, signed credential, or business/system authority added by the host.
  const principal =
    modules === 'all'
      ? yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          ...bridge,
          connection: { ...bridge.connection, modules: 'all' },
        })
      : bridge;
  let pages = 0;
  const permissions = {
    [`${alphaType}.list.read`]: modules === 'all' || modules.includes(alpha) ? (options.list ?? 'allowed') : 'denied',
    [`${betaType}.list.read`]: modules === 'all' || modules.includes(beta) ? (options.list ?? 'allowed') : 'denied',
    'core.shell.resources.search': options.query ?? 'allowed',
  } satisfies Record<string, 'allowed' | 'denied' | 'unavailable'>;
  const native = yield* makeGovernedOntosSearchTest({
    access: permissions,
    page: (admission) => {
      pages += 1;
      expect(admission.scope).toMatchObject(principal);
      const results = admission.authorization.units.map(({ unit }) => hit(unit.moduleId));
      return Effect.succeed(
        Schema.decodeUnknownSync(OntosSearchResponseSchema)({
          partial: false,
          reports: admission.reports,
          results,
          total: results.length,
        }),
      );
    },
    principal,
    snapshot,
    states: options.inactive === true ? { [alpha]: 'inactive', [beta]: 'inactive' } : {},
  });
  const run = (overrides: Partial<Parameters<ShellGovernedReadsService['search']>[0]> = {}) =>
    native.run({
      compositionRevision: catalog.composition.revision,
      correlationId,
      principal,
      query: 'Kotel',
      ...overrides,
    });
  return { ...native, pages: () => pages, permissions, principal, run };
});
const withRuntime = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(Effect.scoped, Effect.provide(ShellCryptoLive));

describe('current governed OAuth discovery', () => {
  it.effect('keeps the verified connection principal unchanged through admission and the Core page', () =>
    withRuntime(
      Effect.gen(function* unchangedAuthority() {
        const f = yield* fixture();
        expect(yield* f.run()).toEqual({ partial: false, reports: [], results: [hit(alpha)], total: 1 });
        expect(f.pages()).toBe(1);
        expect(f.harness.snapshot().evidenceWrites).toBe(1);
        expect(f.harness.snapshot().ownerQueries).toEqual([]);
      }),
    ),
  );

  it.effect('supports the existing all-modules principal wire shape without inventing a system People branch', () =>
    withRuntime(
      Effect.gen(function* allModules() {
        const f = yield* fixture('all');
        const answer = yield* f.run();
        expect(answer).toMatchObject({ results: [hit(alpha), hit(beta)], total: 2 });
        expect(answer).not.toHaveProperty('presentation');
        expect(f.principal.connection?.modules).toBe('all');
      }),
    ),
  );

  it.effect('uses the current LIST gate on every request and observes revocation on the next call', () =>
    withRuntime(
      Effect.gen(function* liveAccess() {
        const f = yield* fixture();
        yield* f.run();
        f.permissions[`${alphaType}.list.read`] = 'denied';
        expect(yield* f.run()).toEqual({ partial: false, reports: [], results: [], total: 0 });
        expect(f.pages()).toBe(1);
      }),
    ),
  );

  it.effect('an indeterminate LIST decision is unavailable and cannot release an empty success or a page', () =>
    withRuntime(
      Effect.gen(function* unavailableList() {
        const f = yield* fixture([alpha], { list: 'unavailable' });
        expect(Schema.is(ReadHandlerUnavailable)(yield* f.run().pipe(Effect.flip))).toBe(true);
        expect(f.pages()).toBe(0);
      }),
    ),
  );

  it.effect.each([[], ['not.composed']] as const)('no admitted LIST unit (%s) cannot widen the search', (modules) =>
    withRuntime(
      Effect.gen(function* noAdmittedUnit() {
        const f = yield* fixture(modules);
        expect(yield* f.run()).toEqual({ partial: false, reports: [], results: [], total: 0 });
        expect(f.pages()).toBe(0);
      }),
    ),
  );

  it.effect('inactive installed modules never reach a Core page', () =>
    withRuntime(
      Effect.gen(function* inactive() {
        const f = yield* fixture('all', { inactive: true });
        expect(yield* f.run()).toEqual({ partial: false, reports: [], results: [], total: 0 });
        expect(f.pages()).toBe(0);
      }),
    ),
  );

  it.effect('search itself requires its own current capability even when the owner LIST is granted', () =>
    withRuntime(
      Effect.gen(function* noSearchRight() {
        const f = yield* fixture([alpha], { query: 'denied' });
        expect(Schema.is(ReadPermissionDenied)(yield* f.run().pipe(Effect.flip))).toBe(true);
        expect(f.pages()).toBe(0);
      }),
    ),
  );

  it.effect('wrong tenant, principal, binding and composition are refused by the actual scope/lifecycle', () =>
    withRuntime(
      Effect.gen(function* invalidScope() {
        const f = yield* fixture();
        for (const principal of [
          { ...f.principal, tenantId: '00000000-0000-4000-8000-000000000099' },
          { ...f.principal, principalId: '00000000-0000-4000-8000-000000000099' },
          { ...f.principal, authBindingId: 'not-a-binding' },
        ]) {
          yield* f.run({ principal }).pipe(Effect.flip);
        }
        yield* f.run({ compositionRevision: '0'.repeat(64) }).pipe(Effect.flip);
        expect(f.pages()).toBe(0);
      }),
    ),
  );

  it.effect(
    'the retained legacy provider selector resolver still refuses unknown, system and ungranted selectors',
    () =>
      withRuntime(
        Effect.gen(function* legacySelectors() {
          const f = yield* fixture();
          for (const resourceTypes of [[peopleType], [betaType], ['unknown.record']]) {
            yield* resolveShellOAuthSearchResourceTypes(
              { ...f.principal, correlationId },
              { query: 'Kotel', resourceTypes },
              f.catalog,
              [
                { moduleKey: alpha, state: 'active' },
                { moduleKey: beta, state: 'active' },
              ],
            ).pipe(Effect.flip);
          }
          expect(f.pages()).toBe(0);
        }),
      ),
  );
});
