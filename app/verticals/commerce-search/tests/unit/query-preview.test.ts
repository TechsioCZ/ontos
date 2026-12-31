import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { StaffPreviewAuthorizeRequestSchema } from '@app/commerce-search-contracts/domain/preview';
import { NodeCrypto } from '@effect/platform-node';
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
import type {
  CoreSearchStructuredHit,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { Layer, ConfigProvider, DateTime, Effect, Option, Redacted, Schema } from 'effect';
import type { Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, rs } from 'effect-rstest';
import {
  CommerceSearchCapabilitiesLive,
  catalogSearchSourceAttestation,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { ConfigurationNotFound } from '../../src/configuration/lifecycle/errors.ts';
import { LexiconSectionSchema } from '../../shared/configuration/lexicon.ts';
import { MerchandisingRuleSchema } from '../../shared/configuration/merchandising.ts';
import { AttributeDefinitionRefSchema } from '../../shared/configuration/policy.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryProfileFingerprint } from '../../src/configuration/policy/profile.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { CursorKeyring, makeCursorKeyring } from '../../src/query/cursor-keyring.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { previewKeysLayer } from '../../api/preview-keys.ts';
import { issuePreviewAuthorization } from '../../src/query/preview-authorization.ts';
import { previewDiscovery } from '../../src/query/preview.ts';
import { mixedClassificationMetadata } from '../support/classification-layouts.ts';
import type { GuestPreviewServices, PreviewReads } from '../../src/query/preview.ts';
import { decodeFullSearch } from '../../src/query/request.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
  authBindingId: authMethod === 'session' ? id('8') : id('e'),
  authContextRef: 'unit:kitchen-shop',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod,
  correlationId: id('f'),
  legalEntityId: sellerId,
  principalId: authMethod === 'session' ? id('6') : principalId,
  tenantId: tenant,
  trustedStorefrontId: storefront,
});
const verified = (fields: ReturnType<typeof principalFields>) =>
  trustVerifiedGatewayPrincipalContext(
    fields,
    'a'.repeat(64),
    undefined,
    fields.authMethod === 'session'
      ? undefined
      : {
          appId: 'commerce-storefront-api',
          buildMarker: 'preview-test',
          principalId,
        },
  );
const principal = (authMethod: 'api_key' | 'session', tenant = tenantId, storefront = storefrontAppId) =>
  verified(principalFields(authMethod, tenant, storefront));
const staffScope = principal('session');
const guestScope = principal('api_key');
/** The same storefront API key fields without the Shell-verified gateway provenance. */
const unverifiedApiKeyScope = principalFields('api_key', tenantId, storefrontAppId);
const calls = discoveryQueryCalls('commerce.search.api.guest-preview');
const installedKeys = makeCursorKeyring({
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
      definitionRef: Schema.decodeUnknownSync(AttributeDefinitionRefSchema)({
        moduleId: 'commerce.catalog',
        resourceId,
        resourceType: 'commerce.catalog.attribute-definition',
        tenantId,
      }),
      kind: 'ATTRIBUTE',
    },
    typo: false,
    weightClass: 'D',
  }) as const;
const firstDefinition = id('4');
const draftDefinition = firstDefinition.replace(/4$/u, '5');
const protectedIdentityTerms = ['reserved'];
const protectedAlias = Schema.decodeUnknownSync(LexiconSectionSchema)({
  layers: [
    {
      changes: [
        {
          kind: 'ADD',
          rule: { from: 'table', kind: 'ONE_WAY', languageTag, revision: '1', ruleId: 'table', to: ['reserved'] },
        },
      ],
      kind: 'TENANT',
    },
  ],
  schemaVersion: 1,
});
const previewLayer = (revoked?: string) =>
  commerceSearchCapabilitiesLayer(
    {
      ...commerceSearchCapabilityStates,
      'preview.guest-test-scope': { adapterRevision: 'test-v1', kind: 'installed' },
    },
    [
      {
        catalog: {
          ...catalogSearchSourceAttestation,
          grants: [
            ...catalogSearchSourceAttestation.grants,
            ...[firstDefinition, draftDefinition, id('3')]
              .filter((definition) => definition !== revoked)
              .map((definition) => ({ key: field(definition).key, use: 'MATCH' as const })),
          ],
          protectedIdentityTerms,
        },
        languageTag,
        storefrontAppId,
        tenantId,
      },
    ],
  );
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
const productRef = (resourceId: string, tenant = tenantId) =>
  ({ moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId: tenant }) as const;

interface Settings {
  readonly authorizedScope?: typeof guestScope;
  readonly caller?: typeof staffScope;
  readonly candidate?: 'absent' | 'expired' | 'foreign-slice' | 'foreign-tenant' | 'future';
  readonly cursor?: boolean;
  readonly draft?: 'missing' | 'protected-alias' | 'scheduled' | 'semantic' | 'unsupported-sort';
  readonly draftCondition?: { readonly languageTag: string; readonly manuallyAuthoredText: string };
  /** A group order only the draft sets; the active revision keeps the default. */
  readonly draftOrder?: readonly ('CATEGORIES' | 'CONTENT' | 'PRODUCTS')[];
  readonly expireReceipt?: boolean;
  /** The Product the staff read authorizes Explain for. */
  readonly explain?: ReturnType<typeof productRef>;
  readonly fail?: 'catalog' | 'core' | 'coverage' | 'lexical' | 'partial' | 'rejected';
  readonly failSide?: number;
  readonly guest?: 'denied' | 'outage' | 'past' | 'boundary';
  readonly live?: 'expired' | 'retired' | 'deadline';
  /** The access gate allows the staff caller to manage merchandising rules, so Explain may name them. */
  readonly merchandisingRules?: boolean;
  readonly noMatch?: boolean;
  readonly ownerChange?: 'catalog' | 'classification' | 'policy' | 'slice';
  /** The Explain target the Guest read presents instead of the authorized one; `none` presents a comparison. */
  readonly presentedExplain?: ReturnType<typeof productRef> | 'none';
  /** A configuration activation now refuses, on the active revision (activated before the rule) or on the draft. */
  readonly refused?: { readonly rule: 'UNSUPPORTED_LIMIT' | 'UNMATCHABLE_GROUP'; readonly side: 'live' | 'draft' };
  readonly reread?: 'live-retired' | 'promoted' | 'retired' | 'revision';
  readonly reuse?: boolean;
  readonly revoked?: string;
}

const presentedTarget = ({ explain, presentedExplain }: Settings) => {
  if (presentedExplain === undefined) {
    return explain;
  }
  return presentedExplain === 'none' ? undefined : presentedExplain;
};

const pageDocument = (resourceId: string, position: number) =>
  Schema.decodeUnknownEffect(CoreSearchProjectionHitSchema)({
    archived: false,
    facets: [],
    // Consecutive pages of both classification stamps, as a generation can hold them until rebuilt.
    metadata: mixedClassificationMetadata(position),
    ref: { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId },
    title: 'Table',
  });

const fixture = Effect.fnUntraced(function* fixture(settings: Settings = {}) {
  yield* TestClock.setTime(clockStart);
  const now = yield* DateTime.now;
  const until = DateTime.add(now, { milliseconds: untilMs });
  const boundaries = { boundary: now, past: DateTime.subtract(now, { milliseconds: 1 }) };
  const boundary = settings.guest === 'past' || settings.guest === 'boundary' ? boundaries[settings.guest] : until;
  const guest = yield* Schema.decodeUnknownEffect(GuestStorefrontDiscoveryContextSchema)({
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
    reclaimFailedAttempts: 0,
    reclaimFailure: null,
    reclaimRetryAt: null,
    reclamation: null,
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
    catalogBasis: settings.ownerChange === 'catalog' ? { ...catalogBasis, sourceEpoch: '3' } : catalogBasis,
    classificationBasis: settings.ownerChange === 'classification' ? 'classifications-2' : live.classificationBasis,
    coverageDigest: `v1-${'b'.repeat(64)}`,
    coverageSetId: id('9'),
    laneId: candidateId,
    policyEpoch: settings.ownerChange === 'policy' ? '2' : live.policyEpoch,
    releaseDeadline: null,
    sliceBasisKey: settings.ownerChange === 'slice' ? `v1:${'b'.repeat(64)}` : live.sliceBasisKey,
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
  const scheduledDraft = yield* Schema.decodeUnknownEffect(MerchandisingRuleSchema)(
    settings.draftCondition === undefined ? pin : { ...pin, condition: settings.draftCondition },
  );
  const draftSort = settings.draft === 'scheduled' ? 'RELEVANCE' : 'TITLE_DESC';
  const refusedRule = (selected: string) =>
    settings.refused !== undefined && (settings.refused.side === 'draft') === (selected === revisionId)
      ? settings.refused.rule
      : undefined;
  const standIn = makeExecutionStandIn<PreviewReads, typeof calls>(calls, {
    answers: {
      // The combined verifier: Assortment's admission, then Catalog's nested fence observation.
      coverage: ({ productRefs }) =>
        Effect.sync(() => {
          steps.push('coverage');
          if (failNow('coverage')) {
            return ownerUnavailable;
          }
          steps.push('catalog');
          if (failNow('partial') || failNow('rejected')) {
            return {
              _tag: 'Ok',
              value: {
                rejectedProductRefs: failNow('rejected') ? productRefs : [],
                status: 'CATCHING_UP',
                validFrom: now,
                validUntil: until,
              },
            } as const;
          }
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
        loadHead: () => Effect.succeed({ activeGeneration: 1, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadRetirements: () => Effect.succeed([]),
        loadRevision: (selected) =>
          selected === revisionId && settings.draft === 'missing'
            ? Effect.fail(new ConfigurationNotFound({ id: selected }))
            : Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadSections: (selected) =>
          Effect.succeed({
            lexicon: selected === revisionId && settings.draft === 'protected-alias' ? protectedAlias : emptySection,
            merchandising:
              selected === revisionId && settings.draft === 'scheduled'
                ? { layers: [{ kind: 'TENANT', rules: [scheduledDraft] }] }
                : emptySection,
            options: {
              layers: [
                {
                  kind: 'TENANT',
                  options: {
                    allowedSorts:
                      settings.draft === 'unsupported-sort' && selected === revisionId
                        ? (['TITLE_DESC', 'RATING'] as const)
                        : discoveryDefaultsV1.options.allowedSorts,
                    autocompleteLimits: { products: refusedRule(selected) === 'UNSUPPORTED_LIMIT' ? 25 : 5 },
                    defaultSort:
                      selected === revisionId && !(requests.length === 2 && settings.reread === 'revision')
                        ? draftSort
                        : 'TITLE_ASC',
                    fields: [
                      ...fieldsFor(
                        selected === revisionId && settings.reuse !== true ? draftDefinition : firstDefinition,
                      ),
                      ...(refusedRule(selected) === 'UNMATCHABLE_GROUP'
                        ? [{ enabled: false, key: { kind: 'CONTENT_TITLE' } } as const]
                        : []),
                    ],
                    groupOrder:
                      selected === revisionId && settings.draftOrder !== undefined
                        ? settings.draftOrder
                        : discoveryDefaultsV1.options.groupOrder,
                    priceAvailabilityPolicy: 'PRODUCT_LEVEL',
                    semanticEnabled: selected === revisionId && settings.draft === 'semantic',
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
            const changed =
              lane === candidate
                ? settings.reread === 'promoted' || settings.reread === 'retired'
                : settings.reread === 'live-retired';
            const state = requests.length === 2 && changed ? changedState : lane.state;
            return Option.some({
              configurationGeneration: 1,
              lane: { ...lane, state },
              marketId: tuple.marketId,
              sliceState: 'ACTIVE',
            });
          }),
      },
      readPreviewProfile: () =>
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
    }),
  });
  const firstDocument = yield* pageDocument(id('4'), 1);
  const evenDocument = yield* pageDocument(id('5'), 2);
  const oddDocument = yield* pageDocument(id('5'), 3);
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
        if (settings.expireReceipt === true && requests.length === 2) {
          yield* TestClock.setTime(clockStart + 30_000);
        }
        if (settings.live === 'deadline' && requests.length === 2) {
          yield* TestClock.setTime(clockStart + 1);
        }
        if (settings.draft === 'scheduled' && requests.length === 2) {
          yield* TestClock.setTime(clockStart + 4);
        }
        const basis = { activeRevision: '1', fingerprint, invalidationRevision: '0', scopeId: '1' };
        if (settings.noMatch === true) {
          return { basis, counts: [], hits: [], total: 0 };
        }
        const resourceId = requests.length === 1 ? id('4') : id('5');
        const subsequentDocument = requests.length % 2 === 0 ? evenDocument : oddDocument;
        const document = requests.length === 1 ? firstDocument : subsequentDocument;
        const key = { rowId: resourceId };
        const hit = {
          codeMatches: [],
          document,
          key,
          matchedMembers: [],
          pinned: false,
          protected: false,
        } satisfies CoreSearchStructuredHit;
        return {
          basis,
          counts: [],
          // As Core: the boosts and buries of the hit only when the read asks for them.
          hits: [input.include.adjustments === true ? { ...hit, adjustments: [] } : hit],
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
  const keyring = yield* installedKeys;
  const keys = {
    get active() {
      steps.push('keyring');
      return keyring.active;
    },
  };
  const services: GuestPreviewServices<never, never> = {
    context: { call: standIn.call, scope: settings.authorizedScope ?? guestScope, transaction: standIn.transaction },
    resolveTerms: (_discovery, configuration) =>
      Effect.sync(() => {
        plans.push(configuration.revisionId);
        return {
          analyzer: { capability: { kind: 'not_installed' } },
          metrics: {},
          protectedIdentityTerms,
        } as const;
      }),
  };
  const intent = yield* decodeFullSearch({ languageTag, query: 'table' });
  const decodeRequest = Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema);
  const fields = { executionNonce: id('3'), intent, revisionId, storefrontAppId };
  const explained = (explain: Settings['explain']) =>
    decodeRequest(explain === undefined ? fields : { ...fields, explain });
  const request = yield* explained(settings.explain);
  const presented = yield* explained(presentedTarget(settings));
  const target =
    settings.cursor === true ? { ...request, intent: { ...request.intent, cursor: 'client-cursor' } } : presented;
  const run = (installed = true) =>
    Effect.scopedWith(
      Effect.fnUntraced(function* withPreviewKeys(keyScope: Scope.Scope) {
        const previewServices = yield* Layer.buildWithScope(
          Layer.mergeAll(
            installed ? previewLayer(settings.revoked) : CommerceSearchCapabilitiesLive,
            EffectiveConfigurationCacheLive,
            NodeCrypto.layer,
            previewKeysLayer,
          ),
          keyScope,
        );
        return yield* issuePreviewAuthorization(
          request,
          settings.caller ?? staffScope,
          settings.merchandisingRules === true,
        ).pipe(
          Effect.flatMap((receipt) => previewDiscovery(target, receipt, services)),

          Effect.provideService(CoreSearchProjectionStore, projection),
          Effect.provideService(DiscoveryReadStores, DiscoveryReadStores.of({ forLane: () => Effect.succeed(core) })),
          Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
          Effect.provideContext(previewServices),
        );
      }),
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({
          COMMERCE_SEARCH_PREVIEW_KEYS: JSON.stringify([{ id: 'test', key: 'A'.repeat(43) }]),
        }),
      ),
      Effect.provideService(CursorKeyring, keys),
    );
  return { configurationReads, plans, requests, run, steps };
});

describe('Guest configuration preview', () => {
  it.effect('withholds both pages when the receipt expires during comparison', () =>
    Effect.gen(function* expired() {
      const test = yield* fixture({ expireReceipt: true });
      expect(yield* Effect.flip(test.run())).toBeInstanceOf(ReadPermissionDenied);
      expect(test.requests).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('checks the capability before Guest admission', () =>
    Effect.gen(function* disabled() {
      const test = yield* fixture();
      expect(yield* Effect.flip(test.run(false))).toBeInstanceOf(QueryUnavailable);
      expect(test.steps).toEqual([]);
    }),
  );

  it.effect('requires a verified staff caller and a separate Guest principal', () =>
    Effect.gen(function* independentPrincipals() {
      const unsigned = yield* fixture({ caller: principalFields('session', tenantId, storefrontAppId) });
      expect(yield* Effect.flip(unsigned.run())).toBeInstanceOf(ReadPermissionDenied);
      expect(unsigned.steps).toEqual([]);
      const storefrontCaller = yield* fixture({ caller: guestScope });
      expect(yield* Effect.flip(storefrontCaller.run())).toBeInstanceOf(ReadPermissionDenied);
      expect(storefrontCaller.steps).toEqual([]);
      const reused = yield* fixture({
        caller: verified({ ...principalFields('session', tenantId, storefrontAppId), principalId }),
      });
      expect(yield* Effect.flip(reused.run())).toBeInstanceOf(ReadPermissionDenied);
      expect(reused.steps).toEqual([]);
    }),
  );

  it.effect('rejects verified staff and unverified storefront API-key scopes without admission', () =>
    Effect.gen(function* invalidGuest() {
      yield* Effect.all(
        [staffScope, unverifiedApiKeyScope].map((authorizedScope) =>
          Effect.gen(function* check() {
            const test = yield* fixture({ authorizedScope });
            expect(yield* Effect.flip(test.run())).toBeInstanceOf(ReadPermissionDenied);
            expect(test.steps).toEqual([]);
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
      expect(denied.steps).toEqual(['guest']);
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
      expect(test.requests.map(({ counts }) => counts)).toEqual([[], []]);
      expect(result).not.toHaveProperty('live.facets');
      expect(result).not.toHaveProperty('proposed.facets');
      expect(test.requests[0]?.order).not.toEqual(test.requests[1]?.order);
      expect(test.requests.every(({ after }) => after === undefined)).toBe(true);
      expect(test.steps.filter((step) => step !== 'lane')).toEqual([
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
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('explains a Product from the two released pages with the reads of the comparison', () =>
    Effect.gen(function* explain() {
      const compared = yield* fixture();
      yield* compared.run();
      // A comparison never asks Core for the boosts and buries of its hits, whoever asked for it.
      expect(compared.requests.some(({ include }) => 'adjustments' in include)).toBe(false);
      const merchandiser = yield* fixture({ merchandisingRules: true });
      yield* merchandiser.run();
      expect(merchandiser.requests).toEqual(compared.requests);
      const attributed = compared.requests.map((request) => ({
        ...request,
        include: { ...request.include, adjustments: true },
      }));
      const absent = { kind: 'not_in_answer' } as const;
      const first = { kind: 'in_answer', matches: [], pinned: false, position: 1 } as const;
      const merchandised = { ...first, merchandising: { boosts: [], buries: [], clamped: false } } as const;
      for (const merchandisingRules of [false, true]) {
        // Only a staff member who may manage the merchandising rules learns which applied, and only then does Core
        // attribute them; anyone else gets the answer and the Core reads of an Explain without rules.
        const shown = merchandisingRules ? merchandised : first;
        const cases = [
          [productRef(id('4')), { live: shown, proposed: absent }],
          [productRef(id('5')), { live: absent, proposed: shown }],
          // Unknown, and the live hit's identity under another tenant: the same answer as any Product not shown.
          [productRef(id('0')), { live: absent, proposed: absent }],
          [productRef(id('4'), wrongTenant), { live: absent, proposed: absent }],
        ] as const;
        for (const [target, sides] of cases) {
          const test = yield* fixture({ explain: target, merchandisingRules });
          expect(yield* test.run()).toStrictEqual({ kind: 'explanation', ...sides });
          expect(test.steps).toEqual(compared.steps);
          expect(test.configurationReads).toEqual(compared.configurationReads);
          expect(test.requests).toEqual(merchandisingRules ? attributed : compared.requests);
        }
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('binds the staff grant to the explained Product before Guest admission', () =>
    Effect.gen(function* boundExplain() {
      const cases: readonly Settings[] = [
        { explain: productRef(id('4')), presentedExplain: productRef(id('5')) },
        { presentedExplain: productRef(id('4')) },
        { explain: productRef(id('4')), presentedExplain: 'none' },
      ];
      for (const settings of cases) {
        const test = yield* fixture(settings);
        expect(yield* Effect.flip(test.run())).toBeInstanceOf(ReadPermissionDenied);
        expect(test.steps).toEqual([]);
      }
    }),
  );

  it.effect('shows each side in the group order of its own configuration, with the reads of the default order', () =>
    Effect.gen(function* draftOrder() {
      const control = yield* fixture();
      const controlled = yield* control.run();
      const reordered = ['CONTENT', 'PRODUCTS', 'CATEGORIES'] as const;
      const test = yield* fixture({ draftOrder: reordered });
      const result = yield* test.run();
      expect(result).toMatchObject({
        kind: 'comparison',
        live: { groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'] },
        proposed: { groupOrder: reordered },
      });
      // Only the proposed order differs; the pages, the reads and the Core requests are the default order's.
      expect(controlled).toMatchObject({ proposed: { groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'] } });
      const sides = (answer: typeof result) => (answer.kind === 'comparison' ? [answer.live, answer.proposed] : []);
      const [live, proposed] = sides(result);
      const [controlLive, controlProposed] = sides(controlled);
      expect(live).toEqual(controlLive);
      expect(proposed).toEqual({ ...controlProposed, groupOrder: reordered });
      expect(test.steps).toEqual(control.steps);
      expect(test.requests).toEqual(control.requests);
    }).pipe(withStandInDatabaseClock),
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
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('distinguishes a verified no-match from incomplete owner evidence', () =>
    Effect.gen(function* confirmedEmpty() {
      const test = yield* fixture({ noMatch: true });
      const empty = { groupOrder: discoveryDefaultsV1.options.groupOrder, productRefs: [], total: 0 };
      expect(yield* test.run()).toEqual({ kind: 'comparison', live: empty, proposed: empty });
      expect(test.steps.filter((step) => step === 'coverage')).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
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
        { draft: 'protected-alias' },
        { draft: 'semantic' },
        { draft: 'unsupported-sort' },
        { revoked: firstDefinition },
        { revoked: draftDefinition },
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
            expect(yield* Effect.flip(test.run())).toBeInstanceOf(
              settings.authorizedScope === undefined ? QueryUnavailable : ReadPermissionDenied,
            );
            expect(test.plans).toEqual([]);
            expect(test.requests).toEqual([]);
            if (settings.authorizedScope !== undefined) {
              expect(test.steps).toEqual([]);
            }
            if (settings.guest !== undefined) {
              expect(test.steps).toEqual(['guest']);
              expect(test.configurationReads).toEqual([]);
            }
            if (settings.live !== undefined) {
              expect(test.steps).toEqual(['guest', 'lane']);
              expect(test.configurationReads).toEqual([]);
            }
            if (settings.cursor === true) {
              expect(test.steps).toEqual([]);
            }
          }),
        ),
        { concurrency: 1 },
      );
    }).pipe(withStandInDatabaseClock),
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
    }).pipe(withStandInDatabaseClock),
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
              .mockImplementation(<E, R>(...args: Parameters<typeof run<E, R>>) =>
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
    }).pipe(withStandInDatabaseClock),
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
        expect(test.steps).toEqual(['guest', 'lane']);
        expect(test.plans).toEqual([]);
        expect(test.requests).toEqual([]);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            spy.mockRestore();
          }),
        ),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('previews the fix of an active revision activation now refuses, and withholds the refused draft', () =>
    Effect.gen(function* refusedRules() {
      yield* Effect.forEach(
        ['UNSUPPORTED_LIMIT', 'UNMATCHABLE_GROUP'] as const,
        (rule) =>
          Effect.gen(function* check() {
            const live = yield* fixture({ refused: { rule, side: 'live' } });
            expect(yield* live.run()).toMatchObject({ kind: 'comparison' });
            expect(live.plans).toEqual([liveRevisionId, revisionId]);
            const draft = yield* fixture({ refused: { rule, side: 'draft' } });
            expect(yield* Effect.flip(draft.run())).toBeInstanceOf(QueryUnavailable);
            expect(draft.requests).toEqual([]);
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('never reports a change of owner evidence as a configuration effect', () =>
    Effect.gen(function* changedOwnerEvidence() {
      yield* Effect.forEach(
        ['catalog', 'classification', 'policy', 'slice'] as const,
        (ownerChange) =>
          Effect.gen(function* check() {
            const test = yield* fixture({ ownerChange });
            expect(yield* Effect.flip(test.run())).toBeInstanceOf(QueryUnavailable);
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds a comparison while either owner proof is catching up, even without rejected page hits', () =>
    Effect.gen(function* partialComparison() {
      const cases: readonly Settings[] = [
        { fail: 'partial', failSide: 1 },
        { fail: 'partial', failSide: 2 },
        { fail: 'rejected', failSide: 1 },
        { fail: 'rejected', failSide: 2 },
      ];
      for (const settings of cases) {
        const test = yield* fixture(settings);
        expect(yield* Effect.flip(test.run())).toBeInstanceOf(QueryUnavailable);
      }
    }).pipe(withStandInDatabaseClock),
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
        { reread: 'live-retired' },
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
    }).pipe(withStandInDatabaseClock),
  );
});
