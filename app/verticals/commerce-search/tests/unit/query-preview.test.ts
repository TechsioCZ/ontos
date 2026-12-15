import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  CoreSearchProjectionHitSchema,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  ReadPermissionDenied,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { LexicalTooComplex } from '@app/core-runtime/search/lexical/too-complex';
import {
  CoreSearchStructuredStore,
  coreSearchStructuredCursorAfter,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, rs } from 'effect-rstest';
import {
  CommerceSearchCapabilitiesLive,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { ConfigurationNotFound } from '../../src/configuration/lifecycle/errors.ts';
import { MerchandisingRuleSchema } from '../../shared/configuration/merchandising.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryProfileFingerprint } from '../../src/configuration/policy/profile.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import type { QueryConfigurationReads } from '../../src/query/configuration.ts';
import { CursorKeyring, cursorKeyringLayer } from '../../src/query/cursor-keyring.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { previewDiscovery } from '../../src/query/preview.ts';
import type { GuestPreviewServices } from '../../src/query/preview.ts';
import { decodeFullSearch } from '../../src/query/request.ts';
import type { SliceDirectory } from '../../src/query/slice-directory.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';

const id = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const tenantId = id('a');
const sellerId = id('b');
const principalId = id('c');
const liveId = id('d');
const candidateId = id('7');
const storefrontAppId = 'kitchen-shop';
const languageTag = 'en';
const revisionId = id('1');
const liveRevisionId = id('2');
const digest = `v1:${'a'.repeat(64)}`;
const wrongTenant = id('9');
const untilMs = 60_000;
const clockStart = 1_800_000_000_000;
const principalFields = (authMethod: 'api_key' | 'session', tenant: string, storefront: string) => ({
  authBindingId: id('e'),
  authContextRef: 'unit:kitchen-shop',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod,
  correlationId: id('f'),
  legalEntityId: sellerId,
  principalId,
  tenantId: tenant,
  trustedStorefrontId: storefront,
});
const principal = (authMethod: 'api_key' | 'session', tenant = tenantId, storefront = storefrontAppId) =>
  trustVerifiedGatewayPrincipalContext(principalFields(authMethod, tenant, storefront), 'a'.repeat(64), undefined, {
    appId: 'commerce-storefront-api',
    buildMarker: 'preview-test',
    principalId,
  });
const staffScope = principal('session');
const guestScope = principal('api_key');
/** The same storefront API key fields without the Shell-verified gateway provenance. */
const unverifiedApiKeyScope = principalFields('api_key', tenantId, storefrontAppId);
const calls = discoveryQueryCalls('commerce.search.api.storefront-product-search');
const previewLayer = commerceSearchCapabilitiesLayer({
  ...commerceSearchCapabilityStates,
  'preview.guest-test-scope': { adapterRevision: 'test-v1', kind: 'installed' },
});
const keyLayer = cursorKeyringLayer({
  activeKeyId: 'unit-key',
  credentials: [{ credential: Redacted.make('synthetic-preview-module-credential-0123456789'), id: 'unit-key' }],
});
const tuple = {
  channel: 'B2C',
  languageTag,
  marketId: 'online',
  sellingLegalEntityId: sellerId,
  storefrontAppId,
  tenantId,
} as const;
const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: liveId,
  inventoryEpoch: '1',
  locale: languageTag,
  schemaVersion: '1',
  sourceEpoch: '2',
  tenantId,
});
const field = (resourceId: string) =>
  ({
    enabled: true,
    key: {
      definitionRef: {
        moduleId: 'commerce.catalog',
        resourceId,
        resourceType: 'commerce.catalog.attribute-definition',
        tenantId,
      },
      kind: 'ATTRIBUTE',
    },
    typo: false,
    weightClass: 'D',
  }) as const;
const firstDefinition = id('4');
const draftDefinition = firstDefinition.replace(/4$/u, '5');
const fieldsFor = (definition: string) => [field(definition), field(id('3'))];
const bindingsFor = (definition: string, reverse = false) =>
  Object.fromEntries(
    (reverse ? fieldsFor(definition).toReversed() : fieldsFor(definition)).map(({ key }) => [
      discoveryFieldRole(key),
      key.definitionRef.resourceId,
    ]),
  );
const emptySection = { layers: [], schemaVersion: 1 } as const;
const ownerUnavailable = { _tag: 'Unavailable', reason: 'Owner unavailable', retryable: true } as const;

interface Settings {
  readonly authorizedScope?: typeof guestScope;
  readonly candidate?: 'absent' | 'expired' | 'foreign-slice' | 'foreign-tenant' | 'future';
  readonly cursor?: boolean;
  readonly draft?: 'missing' | 'scheduled';
  readonly draftCondition?: { readonly languageTag: string; readonly manuallyAuthoredText: string };
  readonly fail?: 'catalog' | 'core' | 'coverage' | 'lexical';
  readonly failSide?: number;
  readonly guest?: 'denied' | 'outage' | 'past' | 'boundary';
  readonly live?: 'expired' | 'retired' | 'deadline';
  readonly reread?: 'promoted' | 'retired' | 'revision';
  readonly reuse?: boolean;
}

const fixture = Effect.fnUntraced(function* fixture(settings: Settings = {}) {
  yield* TestClock.setTime(clockStart);
  const now = yield* DateTime.now;
  const until = DateTime.add(now, { milliseconds: untilMs });
  const boundaries = { boundary: now, past: DateTime.subtract(now, { milliseconds: 1 }) };
  const boundary = settings.guest === 'past' || settings.guest === 'boundary' ? boundaries[settings.guest] : until;
  const guest = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema)({
    ...tuple,
    evaluatedAt: DateTime.formatIso(now),
    guestEvidence: {
      evidenceRef: {
        moduleId: guestDiscoveryOwner,
        resourceId: digest,
        resourceType: guestDiscoveryEvidenceType,
        tenantId,
      },
      ownerModuleId: guestDiscoveryOwner,
    },
    materialBasis: {
      basisKey: digest,
      interval: { validUntil: DateTime.formatIso(until) },
      revisions: {
        marketAssociationId: liveId,
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: liveId,
        registryOwnerRevision: '1',
      },
      storefrontApplicationId: id('0'),
      tuple,
    },
    nextApplicabilityBoundary: DateTime.formatIso(boundary),
    subject: { kind: 'GUEST', subjectRef: digest },
  });
  const fingerprint = yield* discoveryProfileFingerprint({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options: {
      ...discoveryDefaultsV1.options,
      fields: [...discoveryDefaultsV1.options.fields, ...fieldsFor(firstDefinition)],
    },
  });
  const live = {
    analyzerIdentity: 'none',
    attributeRoleBindings: bindingsFor(firstDefinition, true),
    catalogBasis,
    classificationBasis: 'classifications-1',
    coreActiveRevision: 1n,
    coreInvalidationRevision: 0n,
    coverageDigest: `v1-${'a'.repeat(64)}`,
    coverageSetId: id('5'),
    laneId: liveId,
    policyEpoch: '1',
    profileFingerprint: fingerprint,
    releaseDeadline: settings.live === 'deadline' ? DateTime.toDateUtc(DateTime.add(now, { milliseconds: 1 })) : null,
    sealRevision: 1n,
    sliceBasisKey: digest,
    sliceId: id('6'),
    state: settings.live === 'retired' ? 'RETIRED' : 'SERVING',
    successor: null,
    tenantId,
    validFrom: DateTime.toDateUtc(now),
    validUntil: DateTime.toDateUtc(settings.live === 'expired' ? now : until),
  };
  const candidate = {
    ...live,
    attributeRoleBindings: bindingsFor(draftDefinition),
    laneId: candidateId,
    releaseDeadline: null,
    sliceId: settings.candidate === 'foreign-slice' ? id('8') : live.sliceId,
    state: 'VERIFIED',
    tenantId: settings.candidate === 'foreign-tenant' ? wrongTenant : tenantId,
    validFrom: DateTime.toDateUtc(settings.candidate === 'future' ? DateTime.add(now, { milliseconds: 1 }) : now),
    validUntil: DateTime.toDateUtc(settings.candidate === 'expired' ? now : until),
  };
  const asPreviewLane = (lane: typeof live) => ({
    ...lane,
    releaseDeadline: null,
    validFrom: DateTime.fromDateUnsafe(lane.validFrom),
    validUntil: DateTime.fromDateUnsafe(lane.validUntil),
  });
  const steps: string[] = [];
  const configurationReads: string[] = [];
  const plans: string[] = [];
  const requests: CoreSearchStructuredPageRequestInput[] = [];
  const failNow = (stage: Settings['fail']) => settings.fail === stage && settings.failSide === requests.length;
  const generation = {
    activeGenerationKey: id('8'),
    activeRevision: '1',
    coverageVerified: true,
    coveredInvalidationRevision: '0',
    invalidationRevision: '0',
    latestProjectionVersion: '1',
    rebuildVersion: '1',
  };
  const pin = {
    id: 'preview-table-pin',
    kind: 'PIN',
    position: 1,
    priority: 1,
    revision: '1',
    selector: {
      kind: 'PRODUCT',
      ref: { moduleId: 'commerce.catalog', resourceId: id('4'), resourceType: 'commerce.catalog.product', tenantId },
    },
    startsAt: clockStart + 2,
  };
  const scheduledDraft = Schema.decodeUnknownSync(MerchandisingRuleSchema)(
    settings.draftCondition === undefined ? pin : { ...pin, condition: settings.draftCondition },
  );
  const draftSort = settings.draft === 'scheduled' ? 'RELEVANCE' : 'TITLE_DESC';
  const standIn = makeExecutionStandIn<
    { readonly configuration: QueryConfigurationReads; readonly directory: SliceDirectory },
    typeof calls
  >(calls, {
    answers: {
      // The combined verifier: Assortment's admission, then Catalog's nested fence observation.
      coverage: () =>
        Effect.sync(() => {
          steps.push('coverage');
          if (failNow('coverage')) {
            return ownerUnavailable;
          }
          steps.push('catalog');
          return failNow('catalog')
            ? ownerUnavailable
            : ({ _tag: 'Ok', value: { status: 'CURRENT', validFrom: now, validUntil: until } } as const);
        }),
      guest: () =>
        Effect.sync(() => {
          steps.push('guest');
          if (settings.guest === 'outage') {
            return ownerUnavailable;
          }
          if (settings.guest === 'denied') {
            return { _tag: 'Forbidden', reason: 'Denied' } as const;
          }
          return { _tag: 'Ok', value: { context: guest, outcome: 'ADMITTED' } } as const;
        }),
    },
    operationAt: now,
    services: () => ({
      configuration: {
        loadActive: () =>
          Effect.sync(() => {
            configurationReads.push('active');
            return Option.some({ generation: 1, revisionId: liveRevisionId });
          }),
        loadHead: () => Effect.succeed({ activeGeneration: 1 }),
        loadRetirements: () => Effect.die('Unexpected retirements'),
        loadRevision: (selected) =>
          selected === revisionId && settings.draft === 'missing'
            ? Effect.fail(new ConfigurationNotFound({ id: selected }))
            : Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadSections: (selected) =>
          Effect.succeed({
            lexicon: emptySection,
            merchandising:
              selected === revisionId && settings.draft === 'scheduled'
                ? { layers: [{ kind: 'TENANT', rules: [scheduledDraft] }] }
                : emptySection,
            options: {
              layers: [
                {
                  kind: 'TENANT',
                  options: {
                    defaultSort:
                      selected === revisionId && !(requests.length === 2 && settings.reread === 'revision')
                        ? draftSort
                        : 'TITLE_ASC',
                    fields: fieldsFor(
                      selected === revisionId && settings.reuse !== true ? draftDefinition : firstDefinition,
                    ),
                  },
                },
              ],
              schemaVersion: 1,
            },
          }),
      },
      directory: {
        lookup: (_guest, selection) =>
          Effect.sync(() => {
            steps.push('lane');
            const lane = selection?.laneId === candidateId ? candidate : live;
            const changedState = settings.reread === 'promoted' ? 'SERVING' : 'RETIRED';
            const state =
              lane === candidate &&
              requests.length === 2 &&
              (settings.reread === 'promoted' || settings.reread === 'retired')
                ? changedState
                : lane.state;
            return Option.some({
              configurationGeneration: 1,
              lane: { ...lane, state },
              marketId: tuple.marketId,
              sliceState: 'ACTIVE',
            });
          }),
      },
    }),
  });
  const core = CoreSearchStructuredStore.of({
    queryPage: (input, scope) =>
      Effect.gen(function* queryPage() {
        expect(scope).toBe(guestScope);
        steps.push('core');
        requests.push(input);
        if (failNow('lexical')) {
          return yield* new LexicalTooComplex({ code: 'expansions' });
        }
        if (failNow('core')) {
          return yield* new CoreSearchProjectionUnavailable({
            code: 'core_search_projection_unavailable',
            reason: 'Core unavailable',
          });
        }
        if (settings.live === 'deadline' && requests.length === 2) {
          yield* TestClock.setTime(clockStart + 1);
        }
        if (settings.draft === 'scheduled' && requests.length === 2) {
          yield* TestClock.setTime(clockStart + 4);
        }
        const basis = { activeRevision: '1', fingerprint, invalidationRevision: '0', scopeId: '1' };
        const resourceId = requests.length === 1 ? id('4') : id('5');
        const ref = { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId };
        const key = { rowId: resourceId };
        return {
          basis,
          counts: [],
          hits: [
            {
              codeMatches: [],
              document: Schema.decodeUnknownSync(CoreSearchProjectionHitSchema)({
                archived: false,
                facets: [],
                metadata: [],
                ref,
                title: 'Table',
              }),
              key,
              matchedMembers: [],
              pinned: false,
              protected: false,
            },
          ],
          next: coreSearchStructuredCursorAfter(basis, key),
          total: requests.length + 24,
        };
      }),
    readFacetDictionary: () => Effect.die('Unexpected facet dictionary read'),
    retireGenerations: () => Effect.die('Unexpected retirement'),
  });
  const projection = CoreSearchProjectionStore.of({
    ...makeInMemoryCoreSearchProjectionStore([]),
    readGeneration: () => Effect.succeed(generation),
  });
  const keyring = yield* CursorKeyring.pipe(Effect.provide(keyLayer));
  const keys = {
    get active() {
      steps.push('keyring');
      return keyring.active;
    },
  };
  const services: GuestPreviewServices<never, never> = {
    authorizeGuestTest: (tenant, storefront) =>
      Effect.sync(() => {
        expect([tenant, storefront]).toEqual([tenantId, storefrontAppId]);
        steps.push('authorize');
        return Option.some({
          call: standIn.call,
          scope: settings.authorizedScope ?? guestScope,
          transaction: standIn.transaction,
        });
      }),
    readSliceProfile: () =>
      Effect.sync(() => {
        steps.push('profile');
        return {
          candidates: [
            asPreviewLane({ ...candidate, attributeRoleBindings: bindingsFor(firstDefinition), laneId: id('0') }),
            ...(settings.candidate === 'absent' ? [] : [asPreviewLane(candidate)]),
          ],
          metrics: [],
        };
      }),
    resolveTerms: (_discovery, configuration) =>
      Effect.sync(() => {
        plans.push(configuration.revisionId);
        return {
          analyzer: { capability: { kind: 'not_installed' } },
          metrics: {},
          protectedIdentityTerms: [],
        } as const;
      }),
  };
  const intent = yield* decodeFullSearch({ languageTag, query: 'table' });
  const request = {
    intent: settings.cursor === true ? { ...intent, cursor: 'client-cursor' } : intent,
    revisionId,
    storefrontAppId,
  };
  const run = (installed = true) =>
    previewDiscovery(request, staffScope, services).pipe(
      Effect.provide([installed ? previewLayer : CommerceSearchCapabilitiesLive, EffectiveConfigurationCacheLive]),
      Effect.provideService(CoreSearchProjectionStore, projection),
      Effect.provideService(DiscoveryReadStores, DiscoveryReadStores.of({ forLane: () => Effect.succeed(core) })),
      Effect.provideService(CursorKeyring, keys),
    );
  return { configurationReads, plans, requests, run, steps };
});

describe('Guest configuration preview', () => {
  it.effect('checks the capability before authorization', () =>
    Effect.gen(function* disabled() {
      const test = yield* fixture();
      expect(yield* Effect.flip(test.run(false))).toBeInstanceOf(QueryUnavailable);
      expect(test.steps).toEqual([]);
    }),
  );

  it.effect('rejects verified staff and unverified storefront API-key scopes without admission', () =>
    Effect.gen(function* invalidGuest() {
      yield* Effect.all(
        [staffScope, unverifiedApiKeyScope].map((authorizedScope) =>
          Effect.gen(function* check() {
            const test = yield* fixture({ authorizedScope });
            expect(yield* Effect.flip(test.run())).toBeInstanceOf(ReadPermissionDenied);
            expect(test.steps).toEqual(['authorize']);
          }),
        ),
        { concurrency: 1 },
      );
    }),
  );

  it.effect('distinguishes Guest owner outage from denial before lane access', () =>
    Effect.gen(function* mappedAdmission() {
      const denied = yield* fixture({ guest: 'denied' });
      expect(yield* Effect.flip(denied.run())).toBeInstanceOf(ReadPermissionDenied);
      const unavailable = yield* fixture({ guest: 'outage' });
      expect(yield* Effect.flip(unavailable.run())).toBeInstanceOf(QueryUnavailable);
      expect(denied.steps).toEqual(['authorize', 'guest']);
      expect(unavailable.steps).toEqual(denied.steps);
    }),
  );

  it.effect('uses one Guest admission, two named plans, and two verifier pairs without continuations', () =>
    Effect.gen(function* comparison() {
      expect(discoveryFieldRole(field(firstDefinition).key)).toBe(discoveryFieldRole(field(draftDefinition).key));
      const test = yield* fixture();
      const result = yield* test.run();
      expect(result).toMatchObject({
        kind: 'comparison',
        live: { productRefs: [{ resourceId: id('4') }], total: 25 },
        proposed: { productRefs: [{ resourceId: id('5') }], total: 26 },
      });
      expect(test.plans).toEqual([liveRevisionId, revisionId]);
      expect(test.requests.map(({ unit }) => unit.projection.sliceKey)).toEqual([liveId, candidateId]);
      expect(test.requests[0]?.order).not.toEqual(test.requests[1]?.order);
      expect(test.requests.every(({ after }) => after === undefined)).toBe(true);
      expect(test.steps.filter((step) => step !== 'lane')).toEqual([
        'authorize',
        'guest',
        'profile',
        'core',
        'coverage',
        'catalog',
        'core',
        'coverage',
        'catalog',
      ]);
      expect(result.kind === 'comparison' && ('next' in result.live || 'next' in result.proposed)).toBe(false);
    }),
  );

  it.effect('reuses serving when full role bindings differ only by key order', () =>
    Effect.gen(function* reuseServing() {
      const test = yield* fixture({ reuse: true });
      const cursors = yield* Effect.promise(() => import('../../src/query/cursor.ts'));
      const open = rs.spyOn(cursors, 'openDiscoveryCursor');
      const seal = rs.spyOn(cursors, 'sealDiscoveryCursor');
      yield* Effect.gen(function* check() {
        const result = yield* test.run();
        expect(result.kind).toBe('comparison');
        expect(test.plans).toEqual([liveRevisionId, revisionId]);
        expect(test.requests.map(({ unit }) => unit.projection.sliceKey)).toEqual([liveId, liveId]);
        expect(test.requests.every(({ after }) => after === undefined)).toBe(true);
        expect(test.steps).not.toContain('keyring');
        expect(open).not.toHaveBeenCalled();
        expect(seal).not.toHaveBeenCalled();
        expect(result.kind === 'comparison' && ('next' in result.live || 'next' in result.proposed)).toBe(false);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            open.mockRestore();
            seal.mockRestore();
          }),
        ),
      );
    }),
  );

  it.effect('rejects unbound or stale comparisons before any query plan runs', () =>
    Effect.gen(function* failClosed() {
      const cases: readonly Settings[] = [
        { authorizedScope: principal('api_key', wrongTenant) },
        { authorizedScope: principal('api_key', tenantId, 'wrong-shop') },
        { candidate: 'absent' },
        { candidate: 'expired' },
        { candidate: 'future' },
        { candidate: 'foreign-tenant' },
        { candidate: 'foreign-slice' },
        { cursor: true },
        { draft: 'missing' },
        { draft: 'scheduled', draftCondition: { languageTag, manuallyAuthoredText: 'TABLE' } },
        { draft: 'scheduled', reuse: true },
        { guest: 'boundary' },
        { guest: 'past' },
        { live: 'expired' },
        { live: 'retired' },
      ];
      yield* Effect.all(
        cases.map((settings) =>
          Effect.gen(function* check() {
            const test = yield* fixture(settings);
            expect(yield* Effect.flip(test.run())).toBeInstanceOf(QueryUnavailable);
            expect(test.plans).toEqual([]);
            expect(test.requests).toEqual([]);
            if (settings.authorizedScope !== undefined) {
              expect(test.steps).toEqual(['authorize']);
            }
            if (settings.guest !== undefined) {
              expect(test.steps).toEqual(['authorize', 'guest']);
              expect(test.configurationReads).toEqual([]);
            }
            if (settings.live !== undefined) {
              expect(test.steps).toEqual(['authorize', 'guest', 'lane']);
              expect(test.configurationReads).toEqual([]);
            }
            if (settings.cursor === true) {
              expect(test.steps).toEqual([]);
            }
          }),
        ),
        { concurrency: 1 },
      );
    }),
  );

  it.effect('ignores future draft pins outside the admitted whole-query condition', () =>
    Effect.gen(function* unrelatedPin() {
      yield* Effect.forEach(
        [
          { languageTag: 'cs', manuallyAuthoredText: 'table' },
          { languageTag, manuallyAuthoredText: 'table lamp' },
        ],
        (draftCondition) =>
          Effect.gen(function* check() {
            const test = yield* fixture({ draft: 'scheduled', draftCondition });
            expect((yield* test.run()).kind).toBe('comparison');
            expect(test.requests).toHaveLength(2);
          }),
        { discard: true },
      );
    }),
  );

  it.effect('withholds a draft read sampled before the schedule preflight on either lane', () =>
    Effect.gen(function* scheduleRollback() {
      const pipeline = yield* Effect.promise(() => import('../../src/query/discovery-pipeline.ts'));
      const run = pipeline.runBoundDiscoveryQuery;
      yield* Effect.forEach(
        [false, true],
        (reuse) =>
          Effect.gen(function* checkLane() {
            const settings = { draft: 'scheduled', reuse } as const;
            const control = yield* fixture(settings);
            yield* TestClock.setTime(clockStart + 3);
            expect((yield* control.run()).kind).toBe('comparison');

            const test = yield* fixture(settings);
            yield* TestClock.setTime(clockStart + 3);
            const spy = rs
              .spyOn(pipeline, 'runBoundDiscoveryQuery')
              .mockImplementation((...args) =>
                args[1].configurationSelector.kind === 'revision'
                  ? TestClock.setTime(clockStart + 1).pipe(Effect.andThen(run(...args)))
                  : run(...args),
              );
            yield* Effect.gen(function* check() {
              expect(yield* Effect.flip(test.run())).toBeInstanceOf(QueryUnavailable);
              expect(test.requests).toHaveLength(2);
              expect(control.requests[1]?.order).toMatchObject({ adjustments: [{ kind: 'pin' }] });
              expect(test.requests[1]?.order).toMatchObject({ adjustments: [] });
              expect(test.steps).toEqual(control.steps);
              expect(spy).toHaveBeenCalledTimes(2);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  spy.mockRestore();
                }),
              ),
            );
          }),
        { discard: true },
      );
    }),
  );

  it.effect('rejects a successful named configuration read with the wrong revision ID', () =>
    Effect.gen(function* wrongRevision() {
      const test = yield* fixture();
      const configurationModule = yield* Effect.promise(() => import('../../src/query/configuration.ts'));
      const read = configurationModule.readEffectiveConfiguration;
      let returnedLiveRevision: Effect.Success<ReturnType<typeof read>>['revisionId'] | undefined;
      const spy = rs.spyOn(configurationModule, 'readEffectiveConfiguration').mockImplementation((...args) =>
        read(...args).pipe(
          Effect.map((configuration) => {
            if (args[4]?.kind !== 'revision') {
              returnedLiveRevision = configuration.revisionId;
              return configuration;
            }
            expect(configuration.revisionId).toBe(revisionId);
            expect(returnedLiveRevision).toBe(liveRevisionId);
            return returnedLiveRevision === undefined
              ? configuration
              : { ...configuration, revisionId: returnedLiveRevision };
          }),
        ),
      );
      yield* Effect.gen(function* check() {
        expect(yield* Effect.flip(test.run())).toBeInstanceOf(QueryUnavailable);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(test.steps).toEqual(['authorize', 'guest', 'lane']);
        expect(test.plans).toEqual([]);
        expect(test.requests).toEqual([]);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            spy.mockRestore();
          }),
        ),
      );
    }),
  );

  it.effect('withholds both sides on independent failures or later publication changes', () =>
    Effect.gen(function* withholdBoth() {
      const cases: readonly Settings[] = [
        { fail: 'core', failSide: 1 },
        { fail: 'core', failSide: 2 },
        { fail: 'lexical', failSide: 2 },
        { fail: 'coverage', failSide: 1 },
        { fail: 'coverage', failSide: 2 },
        { fail: 'catalog', failSide: 1 },
        { fail: 'catalog', failSide: 2 },
        { reread: 'promoted' },
        { reread: 'retired' },
        { reread: 'revision' },
        { live: 'deadline' },
      ];
      yield* Effect.all(
        cases.map((settings) =>
          Effect.gen(function* check() {
            const test = yield* fixture(settings);
            expect(yield* Effect.flip(test.run())).toBeInstanceOf(QueryUnavailable);
            expect(test.requests).toHaveLength(settings.failSide ?? 2);
          }),
        ),
        { concurrency: 1 },
      );
    }),
  );
});
