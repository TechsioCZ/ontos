import { outboxWorkers } from '../../src/workers/index.ts';
import {
  CoreSearchProjectionStore,
  DatabaseConfig,
  OntosMcpHidden,
  ReadHandlerUnavailable,
  ReadInputValidationError,
  ReadRuntime,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
  getVerticalRuntimeActions,
  getVerticalRuntimeEntrypoints,
  getVerticalRuntimeOutboxWorkers,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import type { CoreSearchProjectionRegistration } from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { CoreDatabase } from '@app/core-runtime/db/client';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import { bindActionTestServices, getActionHandler, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { makeOwnerApplicationCompositionFixture } from '@app/core-runtime/testing/module-contract';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { Reactivity } from 'effect/reactivity';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { ACTION_GATEWAY_AUDIENCE } from '../../api/auth/action-principal.ts';
import { makeCommerceSearchApiRuntime } from '../../api/index.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { ConfigProvider, DateTime, Duration, Effect, Layer, Logger, Option, Schema } from 'effect';
import type { Scope } from 'effect';
import { SignedInSelectionDenied } from '../../shared/domain/signed-in-selection-denied.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED } from '../../src/integrations/storefront-addresses/link-lookup-diagnostic.ts';
import { activateStorefrontSearchConfigurationAction } from '../../src/actions/activate-storefront-search-configuration.action.ts';
import { activateTenantSearchConfigurationAction } from '../../src/actions/activate-tenant-search-configuration.action.ts';
import { SecureRandom } from 'effect/crypto';
import { validateStorefrontSearchConfigurationAction } from '../../src/actions/validate-storefront-search-configuration.action.ts';
import { validateTenantSearchConfigurationAction } from '../../src/actions/validate-tenant-search-configuration.action.ts';
import {
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesLive,
  catalogSearchSourceAttestation,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';
import { ConfigurationPersistenceUnavailable } from '../../src/configuration/lifecycle/errors.ts';
import { configurationCommandsForContext } from '../../src/configuration/lifecycle/operations.ts';
import type { ConfigurationCommandContext } from '../../src/configuration/lifecycle/operations.ts';
import type {
  ConfigurationCommandRecords,
  ConfigurationCommandSections,
} from '../../src/configuration/lifecycle/save.ts';
import type {
  ConfigurationActivation,
  ConfigurationRevision,
} from '../../src/configuration/persistence/configuration-persistence.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { effectiveCapabilityRequirements, resolveEffectivePolicy } from '../../src/configuration/policy/effective.ts';
import { discoveryProfileFingerprint, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { groupUnitsOfOptions } from '../../src/projection/groups/units.ts';
import { ConfigurationScopeSchema } from '../../shared/configuration/policy.ts';
import { guestPreviewRead } from '../../src/api/guest-preview.read.ts';
import { searchConfigurationActivationStatusRead } from '../../src/api/search-configuration-activation-status.read.ts';
import { searchConfigurationCapabilitiesRead } from '../../src/api/search-configuration-capabilities.read.ts';
import { searchConfigurationCurrentRead } from '../../src/api/search-configuration-current.read.ts';
import { searchConfigurationReadinessRead } from '../../src/api/search-configuration-readiness.read.ts';
import { searchConfigurationRevisionsRead } from '../../src/api/search-configuration-revisions.read.ts';
import { searchProjectionStatusRead } from '../../src/api/search-projection-status.read.ts';
import { staffPreviewAuthorizeRead } from '../../src/api/staff-preview-authorize.read.ts';
import {
  runStorefrontProductSearch,
  storefrontProductSearchRead,
} from '../../src/api/storefront-product-search.read.ts';
import { runStorefrontSearch, storefrontSearchRead } from '../../src/api/storefront-search.read.ts';
import {
  StorefrontAddressesLookupService,
  StorefrontLinkCorrelation,
} from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import type { ConfirmLinksRequest } from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import { withRelayedStorefrontLinks } from '../../src/query/storefront-links.ts';
import {
  runStorefrontSearchSuggestions,
  storefrontSearchSuggestionsRead,
} from '../../src/api/storefront-search-suggestions.read.ts';
import {
  discoveryQueryCalls,
  discoveryQueryRequirements,
  retailPricingCall,
} from '../../src/requirements/query-calls.ts';
import type { DiscoveryQueryCallSet } from '../../src/requirements/query-calls.ts';
import {
  CommerceSearchCategoryHitSchema,
  CommerceSearchContentHitSchema,
} from '@app/commerce-search-contracts/domain/identity';
import {
  categoryIndexHit,
  contentIndexHit,
  groupPointersOf,
  ownerGroupChecks,
  pageChoiceOf,
  TEST_STOREFRONT_REGISTRATION,
  withGroupPages,
} from '../support/group-page-fakes.ts';
import { getReadCalls, getReadRun } from '../../../../packages/core-runtime/src/reads/definition.ts';
import type { DiscoveryQueryServices } from '../../api/query-live.ts';
import { storefrontProductSearchOperation } from '@app/commerce-search-contracts/storefront-product-search';
import { storefrontSearchOperation } from '@app/commerce-search-contracts/storefront-search';
import type { SearchOptionsPatch } from '../../shared/configuration/policy.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { buildDiscoveryDocument } from '../../src/projection/document/build.ts';
import { facetOptionsOf } from '../../src/projection/lane-build/descriptor.ts';
import { discoveryProjectionUnit, discoveryProjectionWorker } from '../../src/projection/run/registration.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredGroupPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { TestClock } from 'effect/testing';
import { commerceSearchApi } from '../../shared/api.ts';
import { SearchProjectionStatusRequestSchema } from '../../shared/apis/search-projection-status.ts';
import {
  COMMERCE_SEARCH_APP_ID,
  COMMERCE_SEARCH_CONTRACT_VERSION,
  COMMERCE_SEARCH_MODULE_ID,
} from '../../src/module.ts';
import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const draftRisks = new Map([
  ['commerce.search.save-storefront-search-configuration-draft', 'routine'],
  ['commerce.search.save-storefront-search-lexicon-draft', 'sensitive'],
  ['commerce.search.save-storefront-search-merchandising-draft', 'sensitive'],
  ['commerce.search.save-tenant-search-configuration-draft', 'routine'],
  ['commerce.search.save-tenant-search-lexicon-draft', 'sensitive'],
  ['commerce.search.save-tenant-search-merchandising-draft', 'sensitive'],
]);
const actionKeys = [
  'commerce.search.activate-storefront-search-configuration',
  'commerce.search.activate-tenant-search-configuration',
  'commerce.search.publish-storefront-search',
  'commerce.search.request-search-projection-work',
  'commerce.search.save-storefront-search-configuration-draft',
  'commerce.search.save-storefront-search-lexicon-draft',
  'commerce.search.save-storefront-search-merchandising-draft',
  'commerce.search.save-tenant-search-configuration-draft',
  'commerce.search.save-tenant-search-lexicon-draft',
  'commerce.search.save-tenant-search-merchandising-draft',
  'commerce.search.validate-storefront-search-configuration',
  'commerce.search.validate-tenant-search-configuration',
];

const storefrontApiKeys = ['storefront-product-search', 'storefront-search', 'storefront-search-suggestions'];
const storefrontReads = [
  { entrypointKey: 'commerce.search.api.storefront-product-search', read: storefrontProductSearchRead },
  { entrypointKey: 'commerce.search.api.storefront-search', read: storefrontSearchRead },
  { entrypointKey: 'commerce.search.api.storefront-search-suggestions', read: storefrontSearchSuggestionsRead },
] as const;
const discoveryReads = [
  { entrypointKey: 'commerce.search.api.guest-preview', read: guestPreviewRead },
  ...storefrontReads,
] as const;
const storefrontActor = {
  callers: ['commerce-storefront-api'],
  reason: 'The Commerce Storefront API edge relays an anonymous visitor of its B2C storefront, not customer authority.',
  subject: 'rights',
  subjectWorkloads: ['commerce.storefront-client'],
};
/** Why each read admits the edge: the staff preview only an anonymous visitor, the storefront reads a buyer too. */
const companyRelay =
  'The Commerce Storefront API edge relays an anonymous visitor of its B2C storefront, or a business buyer whose company only Customer Context can admit.';
const storefrontActorReasons = new Map<string, string>([
  [
    'guest-preview',
    'The Commerce Storefront API edge relays a Guest or a real signed-in Retail shopper or business buyer; Customer Context admits the person for that stored selection, not staff authority.',
  ],
  [
    'storefront-product-search',
    'The Commerce Storefront API edge relays a B2C or B2B listing; only Customer Context can admit a Retail subject or a business buyer of one company.',
  ],
  ['storefront-search', companyRelay],
  ['storefront-search-suggestions', companyRelay],
]);
const retiredRequirementKeys = new Set([
  'commerce.search.requirement.full-search-guest-discovery-context',
  'commerce.search.requirement.guest-discovery-context',
  'commerce.search.requirement.discovery-disclosure',
  'commerce.search.requirement.product-detail',
  'commerce.search.requirement.product-inventory',
]);
const retiredProviders = new Set([
  'commerce.catalog.api.product-detail',
  'commerce.catalog.api.catalog-product-inventory',
]);

describe('native Commerce Search consumer module', () => {
  it('keeps application and semantic module identities separate', () => {
    expect(COMMERCE_SEARCH_APP_ID).toBe('commerce-search');
    expect(COMMERCE_SEARCH_CONTRACT_VERSION).toBe(1);
    expect(commerceSearchManifest.module.id).toBe(COMMERCE_SEARCH_MODULE_ID);
    expect(commerceSearchRegistration.moduleId).toBe(COMMERCE_SEARCH_MODULE_ID);
  });

  it('starts inactive and registers all configuration and projection actions and the hosted workers', () => {
    expect(commerceSearchManifest.activation.defaultState).toBe('inactive');
    expect(commerceSearchManifest.publicSurface.actions.map(({ descriptor }) => descriptor.actionKey)).toEqual(
      actionKeys,
    );
    expect(getVerticalRuntimeActions(commerceSearchRegistration).map(({ descriptor }) => descriptor.actionKey)).toEqual(
      actionKeys,
    );
    expect(commerceSearchManifest.publicSurface.resourceTypes).toEqual([]);
    expect(commerceSearchManifest.publicSurface.search).toEqual([]);
    expect(commerceSearchManifest.publicSurface.shellContributions?.pages).toEqual([]);
    expect(
      getVerticalRuntimeOutboxWorkers(commerceSearchRegistration).map(({ descriptor }) => descriptor.workerKey),
    ).toEqual(outboxWorkers.map(({ descriptor }) => descriptor.workerKey));
  });

  it('saves configuration drafts Tenant-wide, idempotently, with the risk of each section', () => {
    const drafts = getVerticalRuntimeActions(commerceSearchRegistration)
      .filter(({ descriptor }) => draftRisks.has(descriptor.actionKey))
      .map(({ descriptor }) => ({
        actionKey: descriptor.actionKey,
        idempotency: descriptor.idempotency,
        legalEntityScope: descriptor.legalEntityScope,
        risk: descriptor.accessDeclaration?.risk,
      }));
    expect(drafts).toEqual(
      [...draftRisks].map(([actionKey, risk]) => ({
        actionKey,
        idempotency: 'required',
        legalEntityScope: 'forbidden',
        risk,
      })),
    );
  });

  it('uses separate protected validation and activation declarations', () => {
    const expected = new Map([
      [
        'commerce.search.activate-storefront-search-configuration',
        ['commerce.search.storefront-search-configuration.activate', 'sensitive'],
      ],
      [
        'commerce.search.activate-tenant-search-configuration',
        ['commerce.search.tenant-search-configuration.activate', 'critical'],
      ],
      [
        'commerce.search.validate-storefront-search-configuration',
        ['commerce.search.storefront-search-configuration.validate', 'routine'],
      ],
      [
        'commerce.search.validate-tenant-search-configuration',
        ['commerce.search.tenant-search-configuration.validate', 'routine'],
      ],
    ]);
    expect(
      getVerticalRuntimeActions(commerceSearchRegistration)
        .filter(({ descriptor }) => expected.has(descriptor.actionKey))
        .map(({ descriptor }) => ({
          actionKey: descriptor.actionKey,
          authorization: descriptor.entrypoint.authorization.kind,
          declaration: [descriptor.accessDeclaration?.key, descriptor.accessDeclaration?.risk],
          legalEntityScope: descriptor.legalEntityScope,
        })),
    ).toEqual(
      [...expected].map(([actionKey, declaration]) => ({
        actionKey,
        authorization: 'protected',
        declaration,
        legalEntityScope: 'forbidden',
      })),
    );
  });

  it('publishes the governed reads without synthetic shop pages or search providers', () => {
    expect(Object.keys(commerceSearchApi.groups)).toEqual([
      'foundation',
      'activateStorefrontSearchConfigurationAction',
      'activateTenantSearchConfigurationAction',
      'guestPreview',
      'publishStorefrontSearchAction',
      'requestSearchProjectionWorkAction',
      'saveStorefrontSearchConfigurationDraftAction',
      'saveStorefrontSearchLexiconDraftAction',
      'saveStorefrontSearchMerchandisingDraftAction',
      'saveTenantSearchConfigurationDraftAction',
      'saveTenantSearchLexiconDraftAction',
      'saveTenantSearchMerchandisingDraftAction',
      'searchConfigurationActivationStatus',
      'searchConfigurationCapabilities',
      'searchConfigurationCurrent',
      'searchConfigurationReadiness',
      'searchConfigurationRevisions',
      'searchProjectionStatus',
      'staffPreviewAuthorize',
      'storefrontProductSearch',
      'storefrontSearch',
      'storefrontSearchSuggestions',
      'validateStorefrontSearchConfigurationAction',
      'validateTenantSearchConfigurationAction',
    ]);
    expect(Object.keys(commerceSearchApi.groups.foundation.endpoints)).toEqual(['readiness']);
    const readKeys = [
      'guest-preview',
      'search-configuration-activation-status',
      'search-configuration-capabilities',
      'search-configuration-current',
      'search-configuration-readiness',
      'search-configuration-revisions',
      'search-projection-status',
      'staff-preview-authorize',
      'storefront-product-search',
      'storefront-search',
      'storefront-search-suggestions',
    ];
    expect(readKeys.slice(-3)).toEqual(storefrontApiKeys);
    expect(Object.keys(commerceSearchManifest.publicSurface.api)).toEqual(readKeys);
    const mcpReads = commerceSearchManifest.publicSurface.mcp?.reads ?? {};
    expect(Object.keys(mcpReads)).toEqual(readKeys);
    expect(Object.values(mcpReads).every((visibility) => visibility === OntosMcpHidden)).toBe(true);
    expect(Object.keys(getVerticalRuntimeEntrypoints(commerceSearchRegistration).api)).toEqual(readKeys);
    expect(
      commerceSearchManifest.publicSurface.operationContracts
        ?.filter(({ apiKey }) => apiKey === 'guest-preview' || apiKey === 'staff-preview-authorize')
        .map(({ apiKey, registration }) => [apiKey, registration]),
    ).toEqual([
      ['guest-preview', guestPreviewRead],
      ['staff-preview-authorize', staffPreviewAuthorizeRead],
    ]);
    const governedReads = [
      searchConfigurationActivationStatusRead,
      searchConfigurationCapabilitiesRead,
      searchConfigurationCurrentRead,
      searchConfigurationReadinessRead,
      searchConfigurationRevisionsRead,
      searchProjectionStatusRead,
    ];
    expect(
      governedReads.map(({ descriptor }) => ({
        apiKey: descriptor.readKey.slice('commerce.search.api.'.length),
        authorization: descriptor.entrypoint.authorization.kind,
        evidence: descriptor.evidencePolicy.captureMode,
        key: descriptor.accessDeclaration?.key,
        legalEntityScope: descriptor.legalEntityScope,
        placement: descriptor.accessDeclaration?.placement,
        risk: descriptor.accessDeclaration?.risk,
      })),
    ).toEqual(
      readKeys.slice(1, 7).map((apiKey) => ({
        apiKey,
        authorization: 'protected',
        evidence: 'metadata_only',
        key: `commerce.search.${apiKey}.read`,
        legalEntityScope:
          apiKey === 'search-configuration-capabilities' || apiKey === 'search-projection-status'
            ? 'required'
            : 'forbidden',
        placement: {
          group: apiKey === 'search-projection-status' ? 'search-projection' : 'search-configuration',
          level: 'basic',
        },
        risk: 'routine',
      })),
    );
  });

  it('reserves preview authorization for staff in a legal entity without discovery calls', () => {
    const { descriptor } = staffPreviewAuthorizeRead;
    expect(descriptor.readKey).toBe('commerce.search.api.staff-preview-authorize');
    expect(descriptor.entrypoint.entrypointKey).toBe(descriptor.readKey);
    expect(descriptor.entrypoint.authorization.kind).toBe('protected');
    expect(descriptor.legalEntityScope).toBe('required');
    expect(descriptor.accessDeclaration).toEqual({
      key: 'commerce.search.preview.authorize',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'staff-preview-authorize', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all'],
    });
    expect(descriptor.accessActor).toBeUndefined();
    expect(Object.hasOwn(descriptor, 'accessWorkload')).toBe(false);
    expect(getReadCalls(staffPreviewAuthorizeRead)).toEqual({});
  });

  it('publishes all storefront reads behind the managed edge, with Retail admission only for listings', () => {
    expect(
      discoveryReads.map(({ read }) => {
        const { descriptor } = read;
        return {
          accessActor: descriptor.accessActor,
          apiKey: descriptor.readKey.slice('commerce.search.api.'.length),
          authorization: descriptor.entrypoint.authorization.kind,
          evidence: descriptor.evidencePolicy.captureMode,
          hasAccessWorkload: Object.hasOwn(descriptor, 'accessWorkload'),
          key: descriptor.accessDeclaration?.key,
          legalEntityScope: descriptor.legalEntityScope,
          placement: descriptor.accessDeclaration?.placement,
          risk: descriptor.accessDeclaration?.risk,
        };
      }),
    ).toEqual(
      ['guest-preview', ...storefrontApiKeys].map((apiKey) => ({
        accessActor: { ...storefrontActor, reason: storefrontActorReasons.get(apiKey) },
        apiKey,
        authorization: 'protected',
        // Storefront reads write no evidence row; the edge's request record stays theirs.
        evidence: 'none',
        hasAccessWorkload: false,
        key: `commerce.search.${apiKey}.read`,
        legalEntityScope: 'required',
        placement: { group: apiKey, level: 'basic' },
        risk: 'sensitive',
      })),
    );
    expect(
      commerceSearchManifest.publicSurface.operationContracts
        ?.filter(({ apiKey }) => apiKey.startsWith('storefront-'))
        .map(({ apiKey, registration }) => [apiKey, registration]),
    ).toEqual([
      ['storefront-product-search', storefrontProductSearchRead],
      ['storefront-search-suggestions', storefrontSearchSuggestionsRead],
      ['storefront-search', storefrontSearchRead],
    ]);
  });

  it('declares one manifest requirement per discovery call of each storefront read and nothing of the old path', () => {
    const operations = commerceSearchManifest.requirements?.operations ?? [];
    const manifestKeys = operations.map(({ key }) => key);
    for (const { entrypointKey, read } of discoveryReads) {
      expect(operations.filter((requirement) => requirement.entrypointKey === entrypointKey)).toEqual(
        discoveryQueryRequirements(entrypointKey),
      );
      for (const { operation, requirementKey } of Object.values(getReadCalls(read))) {
        expect(manifestKeys.filter((key) => key === requirementKey)).toEqual([requirementKey]);
        expect(operations.find(({ key }) => key === requirementKey)?.provider).toEqual(operation.provider);
      }
    }
    const storefrontEntrypoints = new Set<string>(discoveryReads.map(({ entrypointKey }) => entrypointKey));
    expect(manifestKeys.filter((key) => retiredRequirementKeys.has(key))).toEqual([]);
    expect(
      operations.filter(
        ({ entrypointKey, provider }) =>
          storefrontEntrypoints.has(entrypointKey) && retiredProviders.has(provider.entrypointKey),
      ),
    ).toEqual([]);
  });

  it('accepts only an empty object as the projection status request', () => {
    const decode = Schema.decodeUnknownOption(SearchProjectionStatusRequestSchema);
    expect(decode({})).toEqual(Option.some({}));
    expect(decode({ marketId: 'other' })).toEqual(Option.none());
    expect(decode([])).toEqual(Option.none());
    expect(decode('other')).toEqual(Option.none());
    expect(decode(null)).toEqual(Option.none());
  });
});

const tenantId = '11111111-1111-4111-8111-111111111111';
const invocationId = '22222222-2222-4222-8222-222222222222';
const revisionId = '33333333-3333-4333-8333-333333333333';
const storefrontAppId = 'shop-cz';
const otherStorefront = 'shop-en';
const tenantTarget = { kind: 'TENANT' } as const;
const identifier = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const section = { layers: [], schemaVersion: 1 } as const;
const sections: ConfigurationCommandSections = { lexicon: section, merchandising: section, options: section };
const revision: ConfigurationRevision = {
  actionInvocationId: invocationId,
  basedOnRevisionId: null,
  businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
  editedSection: 'OPTIONS',
  editedTarget: tenantTarget,
  fingerprint: 'revision',
  lexiconFingerprint: 'lexicon',
  lexiconKind: 'LEXICON',
  merchandisingFingerprint: 'merchandising',
  merchandisingKind: 'MERCHANDISING',
  optionsFingerprint: 'options',
  optionsKind: 'OPTIONS',
  principalId: invocationId,
  recordedAt: new Date(0),
  revisionId,
  revisionNumber: 1,
  tenantId,
};

const inventorySlice = (
  profileFingerprint: string,
  storefront: string,
  index: number,
  servingLaneId: string | null = null,
) => ({
  attribute_role_bindings: {},
  lane_id: identifier(index + 2),
  lane_state: 'VERIFIED',
  language_tag: 'en',
  metric_layout: { metricBindings: {}, metrics: [] },
  profile_fingerprint: profileFingerprint,
  serving_lane_id: servingLaneId,
  slice_id: identifier(index),
  slice_state: 'ACTIVE',
  storefront_app_id: storefront,
});

const unused = () => Effect.die('Unexpected records operation');

const bindingsHarness = Effect.fn('test.configurationBindingsHarness')(function* bindingsHarness() {
  const fingerprint = yield* discoveryProfileFingerprint({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: 'en',
    metrics: [],
    options: discoveryDefaultsV1.options,
  });
  const first = inventorySlice(fingerprint, storefrontAppId, 0);
  const second = inventorySlice(fingerprint, otherStorefront, 1);
  const slices = [first, second];
  // The seller's runner serves the group units of the shipped defaults for every storefront.
  const groupUnits = yield* groupUnitsOfOptions({
    analyzer: { kind: 'none' },
    installed: commerceSearchCapabilityStates,
    options: discoveryDefaultsV1.options,
    pageChoice: Option.some(pageChoiceOf(TEST_STOREFRONT_REGISTRATION)),
    scope: { languageTag: 'en', storefrontAppId },
  });
  const groupUnitRows = slices.flatMap(({ slice_id }) =>
    groupUnits.map(({ group, profileFingerprint }, index) => ({
      channel: 'B2C',
      group_kind: group,
      profile_fingerprint: profileFingerprint,
      slice_id,
      storefront_application_id: TEST_STOREFRONT_REGISTRATION,
      unit_id: `${slice_id}-${index}`,
      unit_state: 'SERVING',
    })),
  );
  const calls: string[] = [];
  const laneWrites: { readonly routine: string; readonly values: readonly unknown[] }[] = [];
  type Retirement = Effect.Success<ReturnType<ConfigurationCommandRecords['loadRetirements']>>[number];
  const retirements: Retirement[] = [];
  const activationWrites: { readonly actionInvocationId: string; readonly retirementIds: readonly string[] }[] = [];
  const activations = new Map<string, ConfigurationActivation>();
  let active: ConfigurationActivation | undefined;
  let validation:
    | {
        readonly actionInvocationId: string;
        readonly observedGeneration: number;
        readonly outcome: 'READY' | 'BLOCKED';
        readonly problems: readonly string[];
        readonly revisionId: string;
        readonly validationId: string;
        readonly warnings: readonly string[];
      }
    | undefined;
  const validations = new Map<string, NonNullable<typeof validation>>();
  let missingNonTargetEvidence = false;
  let corruptLayout = false;
  const inventoryInvoker = scopedRoutineInvokerFromTransaction(
    () =>
      Effect.sync(() => [
        first,
        {
          ...second,
          metric_layout: corruptLayout ? { metricBindings: { cost: 'price' }, metrics: [] } : second.metric_layout,
        },
      ]),
    { tenantId },
  );
  const recordRetirements = (written: ConfigurationActivation, ids: readonly string[]) => {
    retirements.push(
      ...ids.map((ruleId) => ({
        actionInvocationId: written.actionInvocationId,
        principalId: written.principalId,
        recordedAt: written.recordedAt,
        retiredInActivationId: written.activationId,
        ruleId,
        tenantId,
      })),
    );
  };
  const records: ConfigurationCommandRecords = {
    commitActivation: (request, assess) =>
      Effect.gen(function* commitActivation() {
        const replay = activations.get(request.actionInvocationId);
        if (replay !== undefined) {
          return replay;
        }
        const candidate = 'resolve' in request ? yield* request.resolve(Effect.succeed(revision), replay) : request;
        expect(candidate.validationId).toBe(validation?.validationId);
        const row = yield* assess(
          revision,
          sections,
          request.target,
          { operation: request.operation, previous: sections },
          (assessment) => {
            activationWrites.push({
              actionInvocationId: request.actionInvocationId,
              retirementIds: [...assessment.targetRetirementIds],
            });
            expect(assessment.outcome).toBe('READY');
            const written = {
              actionInvocationId: request.actionInvocationId,
              activationId: request.actionInvocationId,
              basisFingerprint: 'basis',
              generation: request.expectedGeneration + 1,
              operation: request.operation,
              previousActivationId: active?.activationId ?? null,
              previousGeneration: active?.generation ?? null,
              principalId: invocationId,
              recordedAt: revision.recordedAt,
              revisionId,
              sourceActivationId: null,
              sourceGeneration: null,
              target: request.target,
              tenantId,
              validationId: candidate.validationId,
              validationOutcome: 'READY',
            } satisfies ConfigurationActivation;
            recordRetirements(written, assessment.targetRetirementIds);
            return Effect.succeed(written);
          },
        );
        activations.set(request.actionInvocationId, row);
        active = row;
        return row;
      }),
    listActivations: unused,
    listRevisions: unused,
    loadActivation: (activationId) => {
      const activation = activations.get(activationId);
      return activation === undefined ? Effect.die(`Unknown activation ${activationId}`) : Effect.succeed(activation);
    },
    loadActivationByInvocation: unused,
    loadActive: () => Effect.sync(() => active),
    loadHead: () =>
      Effect.succeed({
        activeGeneration: active?.generation ?? 0,
        draftVersion: 1,
        initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
      }),
    loadLatestValidation: unused,
    loadRetirements: (ruleIds) =>
      Effect.sync(() => retirements.filter(({ ruleId }) => ruleIds === undefined || ruleIds.includes(ruleId))),
    loadRevision: () => Effect.succeed(revision),
    loadSections: () => Effect.succeed(sections),
    recordValidation: (request, assess) =>
      Effect.gen(function* recordValidation() {
        const verdict = yield* assess(revision, request.target);
        const row = {
          ...verdict,
          actionInvocationId: request.actionInvocationId,
          basisFingerprint: 'basis',
          observedGeneration: request.expectedGeneration,
          principalId: invocationId,
          recordedAt: revision.recordedAt,
          revisionFingerprint: revision.fingerprint,
          revisionId,
          target: request.target,
          tenantId,
          validationId: request.actionInvocationId,
        };
        validation = row;
        validations.set(request.actionInvocationId, row);
        return row;
      }),
    saveDraft: unused,
  };
  const routines: ConfigurationCommandContext['routines'] = {
    invoke: (routine, values) => {
      if (routine.name.endsWith('_configuration_lane_inventory')) {
        return inventoryInvoker.invoke(routine, values);
      }
      return Effect.sync(() => {
        if (routine.name === 'commerce_search_configuration_group_units') {
          return groupUnitRows;
        }
        if (routine.name.endsWith('_request_configuration_group_unit')) {
          return [{ unitId: values.at(1) }];
        }
        if (
          routine.name.endsWith('_request_configuration_lane') ||
          routine.name.endsWith('_promote_configuration_lane')
        ) {
          laneWrites.push({ routine: routine.name, values: [...values] });
        }
        if (routine.name.endsWith('_promote_configuration_lane')) {
          const [laneId] = values;
          const slice = slices.find((entry) => entry.lane_id === laneId);
          if (slice?.lane_id !== undefined) {
            slice.lane_state = 'SERVING';
            slice.serving_lane_id = slice.lane_id;
            calls.push(slice.storefront_app_id);
          }
        }
        return [{ applied: true }];
      }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))), Effect.orDie);
    },
  };
  const context = (actionInvocationId: string) => ({
    actionInvocationId,
    addDomainEvent: unused,
    addOutboxMessage: unused,
    compositionRevision: 'test-composition',
    recordAuditEvidence: () => Effect.void,
    recordDataAccess: () => Effect.void,
    scope: { authMethod: 'system' as const, correlationId: invocationId, principalId: invocationId, tenantId },
    services: configurationCommandsForContext({ records, routines, tenantId }),
  });
  const installed = { adapterRevision: 'v1', kind: 'installed' } as const;
  const states = {
    ...commerceSearchCapabilityStates,
    'catalog.category-public': installed,
    'catalog.search-source': installed,
    'content.publication': installed,
    'pricing.listing-price': installed,
  };
  const attestations = yield* Effect.forEach(
    [storefrontAppId, otherStorefront],
    (storefront) => {
      const scope = Schema.decodeUnknownSync(ConfigurationScopeSchema)({
        languageTag: 'en',
        storefrontAppId: storefront,
        tenantId,
      });
      return resolveEffectivePolicy({ businessDefaults: discoveryDefaultsV1, revisionId, scope, section }).pipe(
        Effect.flatMap(effectiveCapabilityRequirements),
        Effect.map(({ catalogUses }) => ({
          ...scope,
          catalog: { grants: catalogUses, protectedIdentityTerms: ['SKU-42'], revision: 'catalog-1' },
        })),
      );
    },
    { concurrency: 1 },
  );
  return {
    calls,
    context,
    corruptNonTargetLayout: () => {
      corruptLayout = true;
    },
    lanes: () => slices.map(({ serving_lane_id }) => serving_lane_id),
    omitNonTarget: () => {
      missingNonTargetEvidence = true;
    },
    registry: Layer.effect(
      CommerceSearchCapabilities,
      CommerceSearchCapabilities.pipe(
        Effect.map((service) => ({
          ...service,
          scopeEvidence: (scope) =>
            missingNonTargetEvidence && scope.storefrontAppId === otherStorefront && scope.languageTag === 'en'
              ? Option.none()
              : service.scopeEvidence(scope),
        })),
      ),
    ).pipe(Layer.provide(commerceSearchCapabilitiesLayer(states, attestations))),
    registryWithoutCatalog: commerceSearchCapabilitiesLayer(states),
    snapshot: () =>
      structuredClone({
        activations: [...activations.values()],
        activationWrites,
        active,
        generation: active?.generation ?? 0,
        laneWrites,
        retirements,
        servingPointers: slices.map(({ serving_lane_id }) => serving_lane_id),
        validations: [...validations.values()],
      }),
    validation: () => validation,
  };
});

const storefrontAction = activateStorefrontSearchConfigurationAction;
const tenantAction = activateTenantSearchConfigurationAction;
const validateStorefrontAction = validateStorefrontSearchConfigurationAction;
const validateTenantAction = validateTenantSearchConfigurationAction;
const operation = (validationId: string) => ({ kind: 'ACTIVATE' as const, revisionId, validationId });
type StorefrontTarget = Schema.Codec.Encoded<typeof validateStorefrontAction.descriptor.payloadSchema>['target'];
const validateStorefrontPayload = (expectedGeneration: number, target: StorefrontTarget) =>
  Schema.decodeUnknownSync(validateStorefrontAction.descriptor.payloadSchema)({
    expectedGeneration,
    revisionId,
    target,
  });
const validateTenantPayload = (expectedGeneration: number) =>
  Schema.decodeUnknownSync(validateTenantAction.descriptor.payloadSchema)({
    expectedGeneration,
    revisionId,
    target: tenantTarget,
  });

it.layer(SecureRandom.layerWebCrypto)((suite) => {
  suite.effect('activates only the authorized lane scopes and replays without current facts', () =>
    Effect.gen(function* verifyBindings() {
      const harness = yield* bindingsHarness();
      const registry = yield* Layer.build(harness.registry);
      const validateId = identifier(0);
      const storefrontId = identifier(1);
      const validateAllId = identifier(2);
      const tenantActivationId = identifier(3);
      const target = { kind: 'STOREFRONT', storefrontAppId } as const;
      const scoped = yield* getActionHandler(validateStorefrontAction)(
        validateStorefrontPayload(0, target),
        harness.context(validateId),
      ).pipe(Effect.provideContext(registry));
      expect(scoped).toMatchObject({ outcome: 'READY', validationId: validateId });
      const payload = { expectedGeneration: 0, operation: operation(validateId), storefrontAppId };
      const runStorefront = getActionHandler(storefrontAction)(
        yield* Schema.decodeUnknownEffect(storefrontAction.descriptor.payloadSchema)(payload),
        harness.context(storefrontId),
      ).pipe(Effect.provideContext(registry));
      const activated = yield* runStorefront;
      expect(activated).toEqual({ activationId: storefrontId, generation: 1, revisionId });
      expect(harness.calls).toEqual([storefrontAppId]);
      const all = yield* getActionHandler(validateTenantAction)(
        validateTenantPayload(1),
        harness.context(validateAllId),
      ).pipe(Effect.provideContext(registry));
      expect(all).toMatchObject({ outcome: 'READY', validationId: validateAllId });
      const tenant = yield* getActionHandler(tenantAction)(
        yield* Schema.decodeUnknownEffect(tenantAction.descriptor.payloadSchema)({
          expectedGeneration: 1,
          operation: operation(validateAllId),
        }),
        harness.context(tenantActivationId),
      ).pipe(Effect.provideContext(registry));
      expect(tenant).toEqual({ activationId: tenantActivationId, generation: 2, revisionId });
      expect(harness.calls).toEqual([storefrontAppId, otherStorefront]);
      harness.omitNonTarget();
      expect(yield* runStorefront).toEqual(activated);
      expect(
        Schema.decodeUnknownOption(storefrontAction.descriptor.payloadSchema, { onExcessProperty: 'error' })({
          ...payload,
          target: tenantTarget,
        }),
      ).toEqual(Option.none());
    }),
  );

  suite.effect('distinguishes missing non-target scope facts from missing Catalog attestation', () =>
    Effect.gen(function* verifyUnavailableEvidence() {
      const harness = yield* bindingsHarness();
      const registry = yield* Layer.build(harness.registry);
      const payload = validateStorefrontPayload(0, { kind: 'STOREFRONT', storefrontAppId });
      const validate = (id: string) => getActionHandler(validateStorefrontAction)(payload, harness.context(id));
      const blocked = yield* validate(identifier(4)).pipe(
        Effect.provideContext(yield* Layer.build(harness.registryWithoutCatalog)),
      );
      expect(blocked).toMatchObject({
        outcome: 'BLOCKED',
        problems: expect.arrayContaining(['CATALOG_USE_NOT_GRANTED']),
      });
      const ready = yield* validate(identifier(5)).pipe(Effect.provideContext(registry));
      expect(ready).toMatchObject({ outcome: 'READY', validationId: identifier(5) });
      const before = harness.snapshot();
      harness.omitNonTarget();
      expect(yield* Effect.flip(validate(identifier(6)).pipe(Effect.provideContext(registry)))).toBeInstanceOf(
        ConfigurationPersistenceUnavailable,
      );
      expect(harness.snapshot()).toEqual(before);
      const activate = getActionHandler(storefrontAction)(
        yield* Schema.decodeUnknownEffect(storefrontAction.descriptor.payloadSchema)({
          expectedGeneration: 0,
          operation: operation(identifier(5)),
          storefrontAppId,
        }),
        harness.context(identifier(7)),
      );
      expect(yield* Effect.flip(activate.pipe(Effect.provideContext(registry)))).toBeInstanceOf(
        ConfigurationPersistenceUnavailable,
      );
      expect(harness.snapshot()).toEqual(before);
      expect(harness.snapshot().laneWrites).toEqual([]);
    }),
  );

  suite.effect('rejects malformed persisted layout on a non-target slice before recording validation', () =>
    Effect.gen(function* verifyInvalidLayout() {
      const harness = yield* bindingsHarness();
      const registry = yield* Layer.build(harness.registry);
      const payload = validateStorefrontPayload(0, { kind: 'STOREFRONT', storefrontAppId });
      const validate = (id: string) =>
        getActionHandler(validateStorefrontAction)(payload, harness.context(id)).pipe(Effect.provideContext(registry));
      yield* validate(identifier(4));
      const before = harness.validation();
      const lanes = harness.lanes();
      harness.corruptNonTargetLayout();
      expect(yield* Effect.flip(validate(identifier(5)))).toBeInstanceOf(ConfigurationPersistenceUnavailable);
      expect(harness.validation()).toBe(before);
      expect(harness.lanes()).toEqual(lanes);
      expect(harness.calls).toEqual([]);
    }),
  );
});
const jsonBody = Schema.fromJsonString(Schema.Json);
const httpIssuer = 'https://shell.configuration.test';
const httpKeyId = 'configuration-http';

const mountConfigurationHttp = Effect.fn('test.mountConfigurationHttp')(function* mountConfigurationHttp(
  harness: Effect.Success<ReturnType<typeof bindingsHarness>>,
  useAttestedEvidence: boolean,
  observability: Layer.Layer<never> = Layer.empty,
) {
  const { services } = harness.context(invocationId);
  const { applicationComposition, expectedDeployment, snapshot } = yield* makeOwnerApplicationCompositionFixture({
    appId: ultramodernApiMarker.appId,
    buildMarker: ultramodernApiMarker.buildMarker,
    ownerRegistration: commerceSearchRegistration,
  });
  const actions = yield* makeActionTestHarness({
    access: 'allowed',
    applicationComposition,
    expectedDeployment,
    ownerRegistration: commerceSearchRegistration,
    services: [
      bindActionTestServices(validateStorefrontAction, services),
      bindActionTestServices(validateTenantAction, services),
      bindActionTestServices(storefrontAction, services),
      bindActionTestServices(tenantAction, services),
    ],
  });
  const compositionText = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    snapshot,
  );
  const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
  const publicJwk = yield* Effect.promise(() => exportJWK(publicKey));
  const jwks = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    keys: [{ ...publicJwk, alg: 'EdDSA', kid: httpKeyId, use: 'sig' }],
  });
  const database = scriptedPgClientLayer(
    Effect.succeed(
      testSqlConnection((sql) =>
        Effect.succeed(
          sql.includes('INSERT INTO "commerce_search"."gateway_assertion_redemptions"') ? [{ accepted: true }] : [],
        ),
      ),
    ),
  ).pipe(Layer.provide(Reactivity.layer));
  const infrastructure = Layer.mergeAll(
    makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([])),
    Layer.succeed(DatabaseConfig, {
      connectionString: 'postgres://configuration-http.invalid/test',
      expectedRole: 'test',
    }),
    Reactivity.layer,
    RequestSchemaProblemLive,
    Layer.succeed(ActiveApplicationCompositionSource, { load: Effect.succeed(compositionText) }),
    nodeCryptoLayer,
    observability,
  ).pipe(
    Layer.provideMerge(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ONTOS_GATEWAY_ISSUER: httpIssuer,
          ONTOS_GATEWAY_PUBLIC_JWKS: jwks,
        }),
      ),
    ),
  );
  const runtime = makeCommerceSearchApiRuntime(
    Layer.mock(ReadRuntime, {}),
    actions.layer,
    database,
    useAttestedEvidence ? harness.registry : CommerceSearchCapabilitiesLive,
    infrastructure,
    Layer.effect(CoreDatabase, testCoreDatabase.pipe(Effect.map((executor) => ({ executor })))).pipe(
      Layer.provide(database),
    ),
  );
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => runtime.createHandler()),
    ({ dispose }) => Effect.promise(dispose),
  );
  return Effect.fn('test.configurationHttpRequest')(function* configurationHttpRequest(
    action: string,
    index: number,
    payload: Schema.Json,
  ) {
    const issuedAt = Math.floor(DateTime.toEpochMillis(snapshot.observedAt) / 1000);
    const key = identifier(index);
    const token = yield* Effect.promise(() =>
      new SignJWT({
        compositionRevision: snapshot.composition.revision,
        principal: {
          authBindingId: identifier(10),
          authContextRef: 'better-auth-session:configuration-http',
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authMethod: 'session',
          principalId: invocationId,
          tenantId,
        },
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: 2,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: httpKeyId, typ: 'JWT' })
        .setIssuer(httpIssuer)
        .setAudience(ACTION_GATEWAY_AUDIENCE)
        .setSubject(invocationId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setJti(key)
        .sign(privateKey),
    );
    const body = yield* Schema.encodeEffect(jsonBody)(payload);
    const response = yield* Effect.promise(() =>
      server.handler(
        new Request(`https://commerce-search.test/commerce-search/actions/${action}`, {
          body,
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'idempotency-key': key,
            'x-correlation-id': key,
          },
          method: 'POST',
        }),
      ),
    );
    const result = yield* Effect.promise(() => response.text());
    expect(response.status, `${action}: ${result}`).toBe(200);
    return yield* Schema.decodeEffect(jsonBody)(result);
  });
});

it.live('says once from the assembled host that no storefront address lookup is installed', () =>
  Effect.gen(function* verifyStartDiagnostic() {
    const warnings: unknown[] = [];
    const send = yield* mountConfigurationHttp(
      yield* bindingsHarness(),
      false,
      Logger.layer([Logger.make(({ message }) => warnings.push(message))]),
    );
    const candidate = { expectedGeneration: 0, revisionId, target: { kind: 'STOREFRONT', storefrontAppId } } as const;
    yield* send('validate-storefront-search-configuration', 11, candidate);
    yield* send('validate-storefront-search-configuration', 12, candidate);
    expect(warnings.flat().filter((message) => message === STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED)).toHaveLength(1);
  }),
);

it.layer(SecureRandom.layerWebCrypto, { excludeTestServices: true })((suite) => {
  suite.effect('supplies assessment evidence on the assembled HTTP router for all configuration commands', () =>
    Effect.gen(function* verifyConfigurationHttp() {
      const validateSlug = 'validate-storefront-search-configuration';
      const validateTenantSlug = 'validate-tenant-search-configuration';
      const target = { kind: 'STOREFRONT', storefrontAppId } as const;
      const candidate = { expectedGeneration: 0, revisionId, target };
      const production = yield* bindingsHarness();
      const sendProduction = yield* mountConfigurationHttp(production, false);
      const decodeValidation = Schema.decodeUnknownEffect(validateStorefrontAction.descriptor.resultSchema);
      // The shipped capability registry validates the shipped defaults, listing prices included (I1, #1696).
      const shipped = yield* decodeValidation(yield* sendProduction(validateSlug, 11, candidate));
      expect(shipped.outcome).toBe('READY');
      expect(production.snapshot().validations).toMatchObject([
        { outcome: 'READY', validationId: shipped.validationId },
      ]);
      expect(production.snapshot().laneWrites).toEqual([]);

      const attested = yield* bindingsHarness();
      const send = yield* mountConfigurationHttp(attested, true);
      const scoped = yield* decodeValidation(yield* send(validateSlug, 12, candidate));
      expect(scoped.outcome).toBe('READY');
      const storefront = yield* Schema.decodeUnknownEffect(storefrontAction.descriptor.resultSchema)(
        yield* send('activate-storefront-search-configuration', 13, {
          expectedGeneration: 0,
          operation: operation(scoped.validationId),
          storefrontAppId,
        }),
      );
      expect(storefront).toMatchObject({ generation: 1, revisionId });
      expect(attested.lanes()).toEqual([identifier(2), null]);
      const all = yield* decodeValidation(
        yield* send(validateTenantSlug, 14, {
          expectedGeneration: 1,
          revisionId,
          target: tenantTarget,
        }),
      );
      expect(all.outcome).toBe('READY');
      const tenant = yield* Schema.decodeUnknownEffect(tenantAction.descriptor.resultSchema)(
        yield* send('activate-tenant-search-configuration', 15, {
          expectedGeneration: 1,
          operation: operation(all.validationId),
        }),
      );
      expect(tenant).toMatchObject({ generation: 2, revisionId });
      expect(attested.snapshot()).toMatchObject({
        activations: [{ activationId: storefront.activationId }, { activationId: tenant.activationId }],
        activationWrites: [
          { actionInvocationId: storefront.activationId, retirementIds: [] },
          { actionInvocationId: tenant.activationId, retirementIds: [] },
        ],
        active: { activationId: tenant.activationId, generation: 2 },
        servingPointers: [identifier(2), identifier(3)],
        validations: [{ validationId: scoped.validationId }, { validationId: all.validationId }],
      });
    }).pipe(Effect.scoped),
  );
});
const pipelineId = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const pipelineTenant = pipelineId('a');
const pipelineSeller = pipelineId('b');
const pipelinePrincipal = pipelineId('c');
const pipelineLane = pipelineId('d');
const pipelineStorefrontApplication = pipelineId('0');
const pipelineStorefront = 'shop-test';
const pipelineLanguage = 'en';
const pipelineBasisKey = `v1:${'a'.repeat(64)}`;
const pipelineParse = { onExcessProperty: 'error' } as const;
const pipelineSubject = {
  authBindingId: pipelineId('e'),
  authContextRef: 'unit:shop',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: pipelineId('f'),
  legalEntityId: pipelineSeller,
  principalId: pipelinePrincipal,
  tenantId: pipelineTenant,
  trustedStorefrontId: pipelineStorefront,
} as const;
const relayScope = (registration?: string) =>
  trustVerifiedGatewayPrincipalContext(
    registration === undefined ? pipelineSubject : { ...pipelineSubject, trustedStorefrontResourceId: registration },
    'a'.repeat(64),
    undefined,
    { appId: 'commerce-storefront-api', buildMarker: 'storefront-read-test', principalId: pipelinePrincipal },
  );
const pipelineScope = relayScope(pipelineStorefrontApplication);
const pipelineTuple = {
  channel: 'B2C',
  languageTag: pipelineLanguage,
  marketId: 'online',
  sellingLegalEntityId: pipelineSeller,
  storefrontAppId: pipelineStorefront,
  tenantId: pipelineTenant,
} as const;
const catalogRef = <Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: pipelineId(digit),
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId: pipelineTenant,
});
const pipelineCategories = [catalogRef('product-category', '2'), catalogRef('product-category', '3')];
const pipelineUses = ['DISPLAY', 'MATCH'];
const pipelineFacetOptions = { attributes: [], axes: [], brand: true, categories: true, variantAxes: true };
const colorAxis = catalogRef('attribute-definition', '6');
const lengthAxis = catalogRef('attribute-definition', '7');
const lengthUnit = catalogRef('unit', '8');
// The same lengths in millimetres, as Catalog converted them along the merchant's Unit conversions.
const millimetreUnit = catalogRef('unit', 'e');
const millimetres = (amount: string) => [
  { amount: `${amount}0`, dimension: 'length', unit: { revision: 1, unitRef: millimetreUnit } },
];
const red = { kind: 'text', text: 'red' } as const;
const blue = { kind: 'text', text: 'blue' } as const;
const lengthValue = (amount: string, withEquivalents: boolean) => {
  const value = { amount, dimension: 'length', kind: 'MEASUREMENT', unit: { revision: 3, unitRef: lengthUnit } };
  return withEquivalents ? { ...value, equivalents: millimetres(amount) } : value;
};
/** A further color a Variant carries, with its own grant: a MATCH-only one never becomes a facet value. */
interface ExtraColor {
  readonly text: string;
  readonly uses: readonly string[];
}
const pipelineVariants = (
  productRef: ReturnType<typeof catalogRef<'product'>>,
  index: number,
  withEquivalents: 'all' | 'none' | 'partial',
  extraColor?: ExtraColor,
) =>
  (index === 0 ? ['10', '20'] : ['30']).map((amount, ordinal) => ({
    axes: [
      {
        definitionRef: colorAxis,
        definitionRevision: 1,
        values: [
          {
            uses: ['FACET'],
            value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: ordinal === 0 ? red.text : blue.text },
          },
          ...(extraColor === undefined || ordinal !== 0
            ? []
            : [
                {
                  uses: extraColor.uses,
                  value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: extraColor.text },
                },
              ]),
        ],
      },
      {
        definitionRef: lengthAxis,
        definitionRevision: 1,
        values: [
          {
            uses: ['FACET'],
            // 30 cm is the value Catalog could not convert when only some values carry equivalents.
            value: lengthValue(amount, withEquivalents === 'all' || (withEquivalents === 'partial' && amount !== '30')),
          },
        ],
      },
    ],
    codes: [],
    effectiveValues: [
      {
        definitionRef: colorAxis,
        definitionRevision: 1,
        scope: 'B2C_GUEST_DISCOVERY',
        sourceLevel: 'VARIANT',
        sourceRevision: 1,
        uses: ['FACET'],
        value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: red.text },
      },
    ],
    identityUses: ['DISPLAY'],
    lifecycle: 'ACTIVE',
    packages: [],
    productRef,
    revision: 1,
    variantRef: catalogRef('variant', String(1 + index * 2 + ordinal)),
  }));
const pipelineFamily = { digest: 'c'.repeat(64), state: 'PRESENT' };
const pipelineEmpty = { ...pipelineFamily, state: 'ESTABLISHED_EMPTY' };
const pipelineSection = { layers: [], schemaVersion: 1 } as const;

/** The Category and Content hits the owners hold for the pipeline's query. */
const pipelineGroupHits = {
  categories: [
    Schema.decodeUnknownSync(CommerceSearchCategoryHitSchema)({
      identity: { categoryRef: pipelineCategories[0], kind: 'category' },
      title: 'Tables',
    }),
  ],
  content: [
    Schema.decodeUnknownSync(CommerceSearchContentHitSchema)({
      identity: {
        contentRef: {
          moduleId: 'commerce.content',
          resourceId: pipelineId('7'),
          resourceType: 'commerce.content.content',
          tenantId: pipelineTenant,
        },
        kind: 'content',
        language: pipelineLanguage,
        pageUse: 'table-care',
        publicationRevision: pipelineId('8'),
        publicationScope: { kind: 'TENANT' },
        representationId: pipelineId('9'),
      },
      title: 'Table care',
    }),
  ],
};

const pipelineGroupPages = (group: 'CATEGORIES' | 'CONTENT') =>
  group === 'CATEGORIES'
    ? pipelineGroupHits.categories.map((hit) => categoryIndexHit(hit))
    : pipelineGroupHits.content.map(contentIndexHit);

const storefrontPipeline = Effect.fnUntraced(function* storefrontPipeline(
  entrypointKey: (typeof storefrontReads)[number]['entrypointKey'],
  {
    admission = 'ADMITTED',
    colors = {},
    coverage = 'CURRENT',
    lane = 'SERVING',
    legacy = false,
    patch,
    relations = false,
    siblings,
    states = commerceSearchCapabilityStates,
    withAxes = false,
    withEquivalents = 'none',
  }: {
    readonly admission?: 'ADMITTED' | 'DENIED' | 'UNAVAILABLE';
    /** With axes: a MATCH-only color on the first released Product, a color only an unreleased Product carries. */
    readonly colors?: { readonly hidden?: string; readonly matchOnly?: string };
    readonly coverage?: 'CATCHING_UP' | 'CURRENT' | 'STALE';
    readonly lane?: 'SERVING' | 'VERIFIED' | 'missing';
    readonly legacy?: boolean;
    readonly patch?: SearchOptionsPatch;
    /**
     * Category c and Brand c only an unreleased Product carries, Category d a MATCH-only Category of the first released
     * Product and Brand d a FACET Brand of the second one.
     */
    readonly relations?: boolean;
    readonly siblings?: boolean;
    readonly states?: CommerceSearchCapabilityStates;
    readonly withAxes?: boolean;
    readonly withEquivalents?: 'all' | 'none' | 'partial';
  } = {},
) {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const until = DateTime.add(now, { minutes: 1 });
  // Capture the order across Search's transactions and the intervening Assortment call.
  const releaseSteps: (readonly [string, readonly unknown[]])[] = [];
  let contentPublished = true;
  const groupRequests: CoreSearchStructuredGroupPageRequestInput[] = [];
  const guest = yield* Schema.decodeUnknownEffect(
    GuestStorefrontDiscoveryContextSchema,
    pipelineParse,
  )({
    ...pipelineTuple,
    evaluatedAt: DateTime.formatIso(now),
    guestEvidence: {
      evidenceRef: {
        moduleId: guestDiscoveryOwner,
        resourceId: pipelineBasisKey,
        resourceType: guestDiscoveryEvidenceType,
        tenantId: pipelineTenant,
      },
      ownerModuleId: guestDiscoveryOwner,
    },
    materialBasis: {
      basisKey: pipelineBasisKey,
      interval: { validUntil: DateTime.formatIso(until) },
      revisions: {
        marketAssociationId: pipelineLane,
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: pipelineLane,
        registryOwnerRevision: '1',
      },
      storefrontApplicationId: pipelineStorefrontApplication,
      tuple: pipelineTuple,
    },
    nextApplicabilityBoundary: DateTime.formatIso(until),
    subject: { kind: 'GUEST', subjectRef: pipelineBasisKey },
  });
  const lexicalScope = yield* Schema.decodeUnknownEffect(
    LexicalScopeSchema,
    pipelineParse,
  )({
    actualLanguage: pipelineLanguage,
    consumer: 'commerce-search',
    storefrontId: pipelineStorefront,
    tenantId: pipelineTenant,
  });
  const optionsSection =
    patch === undefined
      ? pipelineSection
      : ({ layers: [{ kind: 'TENANT', options: patch }], schemaVersion: 1 } as const);
  const { options } = yield* resolveEffectivePolicy({
    businessDefaults: discoveryDefaultsV1,
    revisionId: 'options',
    scope: { languageTag: pipelineLanguage, storefrontAppId: pipelineStorefront, tenantId: pipelineTenant },
    section: optionsSection,
  });
  const facetOptions = yield* facetOptionsOf(options);
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: pipelineLanguage,
    metrics: [],
    options,
  });
  const pointers = yield* groupPointersOf(pipelineLanguage, options, pageChoiceOf(pipelineStorefrontApplication));
  const groupHits = ownerGroupChecks(
    {
      categories: () => pipelineGroupHits.categories,
      content: () => (contentPublished ? pipelineGroupHits.content : []),
      observed: (question) =>
        Effect.sync(() => {
          releaseSteps.push(['groupHits', [question]]);
        }),
    },
    pointers,
  );
  const unit = yield* discoveryProjectionUnit({ laneId: pipelineLane, tenantId: pipelineTenant });
  const {
    moduleId,
    projection: { projectionKey, writerModuleKey },
    resourceType,
  } = unit;
  const { topic, workerKey } = discoveryProjectionWorker;
  const laneProfile = { lexicalScope: () => lexicalScope, profile: () => profile };
  const registrations: readonly CoreSearchProjectionRegistration[] = [
    {
      projectionKey,
      sources: [{ moduleId, resourceType }],
      structured: legacy ? laneProfile : { ...laneProfile, facetDictionaryBinding: facetMappingBinding(facetOptions) },
      validateCoverage: () => Effect.void,
      workers: [{ producerModuleKey: moduleId, topic, workerKey }],
      writerModuleKey,
    },
  ];
  const memory = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  const worker = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: pipelineLane,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: writerModuleKey,
    deliveryId: pipelineLane,
    domainEventId: pipelineLane,
    legalEntityScope: 'required',
    messageId: pipelineLane,
    producerModuleKey: moduleId,
    tenantId: pipelineTenant,
    tenantSequenceNo: 1n,
    topic,
    workerKey,
  });
  const fence = { expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
  const generation = { ...unit, generationKey: pipelineId('1') };
  yield* memory.projectionStore.rebuildGeneration(
    { ...generation, ...fence, kind: 'begin', rebuildVersion: '1' },
    worker,
  );
  const buildId = yield* Schema.decodeUnknownEffect(GuestCoverageBuildIdSchema)(pipelineLane);
  // An unreleased Product (Assortment did not include it) is built like the others but never becomes a document.
  const [firstCategory = catalogRef('product-category', '2'), ...otherCategories] = pipelineCategories;
  const facetUses = ['DISPLAY', 'MATCH', 'FACET'];
  const matchOnlyBrand = { brandRef: catalogRef('brand', '9'), uses: pipelineUses };
  interface PipelineProduct {
    readonly brand: { readonly brandRef: ReturnType<typeof catalogRef<'brand'>>; readonly uses: readonly string[] };
    readonly categoryRef: typeof firstCategory;
    readonly extraCategory?:
      | { readonly categoryRef: typeof firstCategory; readonly uses: readonly string[] }
      | undefined;
    readonly extraColor?: ExtraColor | undefined;
    readonly released: boolean;
  }
  const sibling = catalogRef('product-category', '3');
  const released = (siblings === true ? [firstCategory] : [firstCategory, ...otherCategories]).map(
    (categoryRef, index): PipelineProduct => {
      if (siblings === true) {
        return {
          brand: matchOnlyBrand,
          categoryRef,
          extraCategory: { categoryRef: sibling, uses: facetUses },
          released: true,
        };
      }
      if (index === 0) {
        return {
          brand: matchOnlyBrand,
          categoryRef,
          extraCategory: relations ? { categoryRef: catalogRef('product-category', 'd'), uses: ['MATCH'] } : undefined,
          extraColor: colors.matchOnly === undefined ? undefined : { text: colors.matchOnly, uses: ['MATCH'] },
          released: true,
        };
      }
      const brand = relations && index === 1 ? { brandRef: catalogRef('brand', 'd'), uses: facetUses } : matchOnlyBrand;
      return { brand, categoryRef, released: true };
    },
  );
  const unreleased: readonly PipelineProduct[] =
    colors.hidden === undefined && !relations
      ? []
      : [
          {
            brand: relations ? { brandRef: catalogRef('brand', 'c'), uses: facetUses } : matchOnlyBrand,
            categoryRef: relations ? catalogRef('product-category', 'c') : firstCategory,
            extraColor: colors.hidden === undefined ? undefined : { text: colors.hidden, uses: ['FACET'] },
            released: false,
          },
        ];
  const products = [...released, ...unreleased];
  const built = yield* Effect.forEach(
    products,
    ({ brand, categoryRef, extraCategory, extraColor, released: isReleased }, index) =>
      Effect.gen(function* buildPipelineDocument() {
        const productRef = catalogRef('product', String(index + 4));
        const document = yield* buildDiscoveryDocument({
          binding: {
            fingerprint: coreSearchStructuredProfileFingerprint(profile),
            lexicalScope,
            profile,
            slicePin: coreSearchStableJson(lexicalScope),
          },
          coverage: {
            buildId,
            pageOrdinal: 0,
            receipt: yield* Schema.decodeUnknownEffect(GuestCoverageBuildResponseSchema)({
              buildId,
              includedProductRefs: isReleased ? [productRef] : [],
              outcome: 'STAGED',
              pageOrdinal: 0,
              step: 'PAGE',
            }),
            step: 'PAGE',
          },
          facetOptions,
          languageTag: pipelineLanguage,
          lexicalAttributeRefs: [],
          projectionVersion: '1',
          row: {
            _tag: 'CANDIDATE',
            brand: {
              brandRef: brand.brandRef,
              kind: 'ASSIGNED',
              label: { locale: pipelineLanguage, revision: 1, text: 'table', uses: pipelineUses },
              revision: 1,
              uses: brand.uses,
            },
            categories: {
              ancestors:
                siblings === true
                  ? [
                      {
                        ancestorRef: catalogRef('product-category', '4'),
                        uses: ['FACET'],
                        viaDirectCategories: [categoryRef, sibling],
                      },
                    ]
                  : [],
              direct: [
                {
                  categoryRef,
                  label: { locale: pipelineLanguage, revision: 1, text: `Category ${index}`, uses: ['FACET'] },
                  uses: ['FACET'],
                },
                ...(extraCategory === undefined
                  ? []
                  : [
                      {
                        categoryRef: extraCategory.categoryRef,
                        label: { locale: pipelineLanguage, revision: 1, text: 'Odd', uses: extraCategory.uses },
                        uses: extraCategory.uses,
                      },
                    ]),
              ],
            },
            docDigest: 'b'.repeat(64),
            lifecycle: 'ACTIVE',
            locale: pipelineLanguage,
            productRef,
            productValues: [],
            title: { locale: pipelineLanguage, revision: 1, text: `Table ${index}`, uses: ['DISPLAY', 'MATCH'] },
            validUntil: { kind: 'UNBOUNDED' },
            variants: withAxes ? pipelineVariants(productRef, index, withEquivalents, extraColor) : [],
            vector: {
              attributes: withAxes ? pipelineFamily : pipelineEmpty,
              brand: pipelineFamily,
              classification: pipelineFamily,
              codes: pipelineEmpty,
              localized: { revision: 1, state: 'PRESENT' },
              measurementUnits: withAxes ? pipelineFamily : pipelineEmpty,
              members: withAxes ? pipelineFamily : pipelineEmpty,
              packages: pipelineEmpty,
              product: 1,
              publicFields: pipelineFamily,
            },
          },
        });
        if (!isReleased) {
          return document === null ? [] : yield* Effect.die('An unreleased Product must not become a document');
        }
        if (document?.structured === undefined) {
          return yield* Effect.die('Fixture must build a structured Product');
        }
        if (legacy && index === 0) {
          const { facetDictionary: _dictionary, ...structured } = document.structured;
          return [{ ...document, structured }];
        }
        return [document];
      }),
    { concurrency: 1 },
  );
  const documents = built.flat();
  const staged = yield* memory.projectionStore.rebuildGeneration(
    { ...generation, documents, kind: 'stage', page: 0 },
    worker,
  );
  yield* memory.projectionStore.rebuildGeneration(
    {
      ...generation,
      ...fence,
      coverage: { current: true },
      expectedDigest: staged.digest,
      expectedDocumentCount: staged.documentCount,
      kind: 'activate',
    },
    worker,
  );
  const publication = yield* memory.projectionStore.readGeneration(unit, pipelineScope);
  const configurationGeneration = Number(patch !== undefined);
  const catalogBasis = yield* Schema.decodeUnknownEffect(
    CatalogSearchBasisSchema,
    pipelineParse,
  )({
    incarnation: pipelineLane,
    inventoryEpoch: '1',
    locale: pipelineLanguage,
    schemaVersion: '1',
    sourceEpoch: '2',
    tenantId: pipelineTenant,
  });
  // The shared harness supports the listing call set, but a Retail call in these Guest tests has no answer.
  const standIn = makeExecutionStandIn<DiscoveryQueryServices, DiscoveryQueryCallSet & typeof retailPricingCall>(
    { ...discoveryQueryCalls(entrypointKey), ...retailPricingCall },
    {
      answers: {
        coverage: () => {
          releaseSteps.push(['coverage', []]);
          return Effect.succeed({
            _tag: 'Ok',
            value: (
              {
                CATCHING_UP: { rejectedProductRefs: [], status: 'CATCHING_UP', validFrom: now, validUntil: until },
                CURRENT: { status: 'CURRENT', validFrom: now, validUntil: until },
                STALE: { status: 'STALE' },
              } as const
            )[coverage],
          });
        },
        guest: () =>
          Effect.succeed({
            _tag: 'Ok',
            value: (
              {
                ADMITTED: { context: guest, outcome: 'ADMITTED' },
                DENIED: { outcome: 'DENIED' },
                UNAVAILABLE: { outcome: 'UNAVAILABLE', retryable: true },
              } as const
            )[admission],
          }),
      },
      operationAt: now,
      services: () => ({
        configuration: {
          loadActive: () => Effect.succeed(Option.some({ generation: configurationGeneration, revisionId: 'options' })),
          loadHead: () =>
            Effect.succeed({
              activeGeneration: configurationGeneration,
              initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
            }),
          loadRetirements: () => Effect.succeed([]),
          loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
          loadSections: () =>
            Effect.succeed({
              lexicon: pipelineSection,
              merchandising: pipelineSection,
              options: optionsSection,
            }),
        },
        directory: {
          lookup: () =>
            Effect.succeed(
              Option.liftPredicate(
                {
                  configurationGeneration,
                  groupUnits: pointers,
                  lane: {
                    analyzerIdentity: 'none',
                    attributeRoleBindings: {},
                    catalogBasis,
                    classificationBasis: formatDiscoveryClassificationBasis({ assignments: 1, hierarchy: 1 }),
                    coreActiveRevision: BigInt(publication.activeRevision),
                    coreInvalidationRevision: BigInt(publication.invalidationRevision),
                    coverageDigest: `v1-${'a'.repeat(64)}`,
                    coverageSetId: pipelineId('5'),
                    laneId: pipelineLane,
                    policyEpoch: '1',
                    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
                    reclaimFailedAttempts: 0,
                    reclaimFailure: null,
                    reclaimRetryAt: null,
                    reclamation: null,
                    releaseDeadline: null,
                    sealRevision: 1n,
                    sliceBasisKey: pipelineBasisKey,
                    sliceId: pipelineId('6'),
                    state: lane === 'VERIFIED' ? lane : 'SERVING',
                    successor: null,
                    tenantId: pipelineTenant,
                    validFrom: DateTime.toDateUtc(DateTime.subtract(now, { seconds: 1 })),
                    validUntil: DateTime.toDateUtc(until),
                  },
                  marketId: pipelineTuple.marketId,
                  sliceState: 'ACTIVE',
                },
                () => lane !== 'missing',
              ),
            ),
        },
        groupHits,
        storefrontFence: {
          generations: () => Effect.die('Unexpected memoized admission'),
          observe: () => Effect.die('Unexpected fast-path release'),
        },
      }),
    },
  );
  // The production host's capabilities: Catalog's search source attests every storefront scope.
  const capabilities = commerceSearchCapabilitiesLayer(states, [], catalogSearchSourceAttestation);
  const searchCapabilities = yield* Layer.build(capabilities);
  return {
    calls: () => standIn.steps.flatMap((step) => (step.kind === 'call' ? [step.name] : [])),
    context: { call: standIn.call, scope: pipelineScope, transaction: standIn.transaction },
    groupQuestions: () => releaseSteps.flatMap(([name, values]) => (name === 'groupHits' ? values : [])),
    groupRequests,
    index: { memory, profileFingerprint: coreSearchStructuredProfileFingerprint(profile), unit, worker },
    inputs: (name: string) =>
      standIn.steps.flatMap((step) => (step.kind === 'call' && step.name === name ? [step.input] : [])),
    provide: <A, E, R>(read: Effect.Effect<A, E, R>) =>
      Effect.scopedWith(
        Effect.fnUntraced(function* readWithFreshCache(cacheScope: Scope.Scope) {
          return yield* read.pipe(
            Effect.provideService(CoreSearchProjectionStore, memory.projectionStore),
            Effect.provideService(
              DiscoveryReadStores,
              DiscoveryReadStores.of({
                forLane: () =>
                  Effect.succeed(withGroupPages(memory.structuredStore, pipelineGroupPages, groupRequests)),
              }),
            ),
            Effect.provideContext(searchCapabilities),
            Effect.provideContext(yield* Layer.buildWithScope(EffectiveConfigurationCacheLive, cacheScope)),
          );
        }),
      ),
    releaseReads: () => releaseSteps.map(([name]) => name),
    withdrawContent: Effect.sync(() => {
      contentPublished = false;
    }),
  };
});

const listingKey = 'commerce.search.api.storefront-product-search';
const fullSearchKey = 'commerce.search.api.storefront-search';
const suggestionsKey = 'commerce.search.api.storefront-search-suggestions';
const pipelineCalls = ['coverage'];
const groupedReleaseReads = ['coverage', 'groupHits'];
const tableQuery = { languageTag: pipelineLanguage, query: 'table' };
const isListingResponse = Schema.is(storefrontProductSearchOperation.response);
const captureGuestTiming = () => {
  const entries: unknown[] = [];
  const logger = Logger.make((options) => {
    const { annotations } = Logger.formatStructured.log(options);
    if ('totalMillis' in annotations && 'operation' in annotations) {
      entries.push(annotations);
    }
  });
  return { entries, record: Effect.provideService(Logger.CurrentLoggers, new Set([logger])) };
};

describe('storefront reads on the discovery pipeline', () => {
  it('registers the run functions exercised below', () => {
    expect(getReadRun(storefrontProductSearchRead)).toBe(runStorefrontProductSearch);
    expect(getReadRun(storefrontSearchRead)).toBe(runStorefrontSearch);
    expect(getReadRun(storefrontSearchSuggestionsRead)).toBe(runStorefrontSearchSuggestions);
  });

  it.effect('answers a text listing on a current lane after exactly one owner call', () =>
    Effect.gen(function* textListing() {
      const pipeline = yield* storefrontPipeline(listingKey);
      const { evidence, result } = yield* pipeline.provide(runStorefrontProductSearch(tableQuery, pipeline.context));
      expect(isListingResponse(result)).toBe(true);
      expect(result).toMatchObject({ appliedSort: 'RELEVANCE', products: { total: { value: 2 } }, state: 'results' });
      expect(evidence).toEqual({ resultCount: 2 });
      expect(pipeline.calls()).toEqual(pipelineCalls);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('admits a Retail listing even before an empty result and never retries a refused proof as Guest', () =>
    Effect.gen(function* signedInListing() {
      const timing = captureGuestTiming();
      const pipeline = yield* storefrontPipeline(listingKey);
      const now = yield* DateTime.now;
      const marketId = pipelineId('1');
      const retail = { discoveryProof: `ccc:discovery:v1:${'a'.repeat(16)}.${'b'.repeat(32)}`, marketId };
      const request = { languageTag: 'en-gb', query: '  ', retail };
      const context = {
        ...pipelineTuple,
        evaluatedAt: now,
        evidenceRef: pipelineBasisKey,
        languageTag: 'en-GB',
        marketId,
        nextApplicabilityBoundary: DateTime.add(now, { seconds: 5 }),
        principalId: pipelineId('2'),
        retailProfileId: pipelineId('3'),
        storefrontApplicationId: pipelineStorefrontApplication,
        subject: { bindingId: pipelineId('4'), kind: 'RETAIL', profileId: pipelineId('3') },
        visibility: 'PUBLIC',
      } as const;
      for (const value of [{ context, outcome: 'ADMITTED' }, { outcome: 'DENIED' }] as const) {
        const { call, steps } = makeExecutionStandIn(discoveryQueryCalls(listingKey), {
          answers: { signedIn: () => Effect.succeed({ _tag: 'Ok', value }) },
          operationAt: now,
          services: () => ({}),
        });
        const read = pipeline
          .provide(runStorefrontProductSearch(request, { ...pipeline.context, call }))
          .pipe(timing.record);
        if (value.outcome === 'ADMITTED') {
          expect(yield* read).toEqual({ evidence: { resultCount: 0 }, result: { state: 'empty_query' } });
        } else {
          // Customer Context's denial is the shopper's own refusal, typed apart from the storefront's 403.
          expect(yield* Effect.flip(read)).toBeInstanceOf(SignedInSelectionDenied);
        }
        expect(steps).toEqual([
          {
            input: {
              ...retail,
              channel: 'B2C',
              languageTag: 'en-GB',
              storefrontAppId: pipelineStorefront,
              tenantId: pipelineTenant,
            },
            kind: 'call',
            name: 'signedIn',
          },
        ]);
      }
      expect(timing.entries).toEqual([]);
      expect(pipeline.calls()).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('browses a Category filter without a query as results, not empty_query', () =>
    Effect.gen(function* filterBrowse() {
      const pipeline = yield* storefrontPipeline(listingKey);
      const { evidence, result } = yield* pipeline.provide(
        runStorefrontProductSearch(
          { filters: { categories: pipelineCategories.slice(0, 1) }, languageTag: pipelineLanguage },
          pipeline.context,
        ),
      );
      expect(result.state).toBe('results');
      expect(evidence).toEqual({ resultCount: 1 });
      expect(pipeline.calls()).toEqual(pipelineCalls);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers a listing with facets included and every facet disabled without any count', () =>
    Effect.gen(function* allFacetsDisabled() {
      const pipeline = yield* storefrontPipeline(listingKey, {
        patch: {
          facetSelections: (['BRAND', 'CATEGORY', 'VARIANT_AXES'] as const).map((kind) => ({
            enabled: false,
            key: { kind },
          })),
        },
      });
      const { evidence, result } = yield* pipeline.provide(
        runStorefrontProductSearch({ ...tableQuery, facets: 'include' }, pipeline.context),
      );
      expect(isListingResponse(result)).toBe(true);
      expect(result).toMatchObject({ facets: { groups: [], state: 'ready' }, state: 'results' });
      expect(evidence).toEqual({ resultCount: 2 });
      expect(pipeline.calls()).toEqual(pipelineCalls);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers the Products of a listing whose enabled facets have no facet dictionary, facets unavailable', () =>
    Effect.gen(function* enabledFacetCounts() {
      const pipeline = yield* storefrontPipeline(listingKey, { legacy: true });
      const { memory, unit, worker } = pipeline.index;
      expect(
        (yield* memory.projectionStore.readGenerationForWorker(unit, worker)).facetDictionaryBinding,
      ).toBeUndefined();
      const { evidence, result } = yield* pipeline.provide(
        runStorefrontProductSearch({ ...tableQuery, facets: 'include' }, pipeline.context),
      );
      expect(isListingResponse(result)).toBe(true);
      expect(result).toMatchObject({
        facets: { state: 'unavailable' },
        products: { total: { value: 2 } },
        state: 'results',
      });
      expect(evidence).toEqual({ resultCount: 2 });
      expect(pipeline.calls()).toEqual(pipelineCalls);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('counts a Product assigned to two siblings once under their shared parent', () =>
    Effect.gen(function* siblingCategories() {
      const pipeline = yield* storefrontPipeline(listingKey, { siblings: true });
      const parent = catalogRef('product-category', '4');
      const { result } = yield* pipeline.provide(
        runStorefrontProductSearch(
          { ...tableQuery, facets: 'include', filters: { categories: [parent] } },
          pipeline.context,
        ),
      );
      expect(result).toMatchObject({
        facets: {
          groups: [
            {
              key: { kind: 'category' },
              values: expect.arrayContaining(
                [...pipelineCategories, parent].map((categoryRef) => ({
                  count: 1,
                  value: { categoryRef, kind: 'category' },
                })),
              ),
            },
          ],
          state: 'ready',
        },
        products: { hits: [expect.anything()], total: { value: 1 } },
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('counts off-page FACET grants and prospective OR additions, never the MATCH-only Brand', () =>
    Effect.gen(function* prospectiveCounts() {
      const pipeline = yield* storefrontPipeline(listingKey);
      const listing = { ...tableQuery, facets: 'include', pageSize: 1 } as const;
      const { evidence, result } = yield* pipeline.provide(runStorefrontProductSearch(listing, pipeline.context));
      expect(evidence).toEqual({ resultCount: 1 });
      const categoryValues = pipelineCategories.map((categoryRef) => ({
        count: 1,
        value: { categoryRef, kind: 'category' },
      }));
      expect(result).toMatchObject({
        facets: {
          groups: [{ key: { kind: 'category' }, kind: 'values', values: expect.arrayContaining(categoryValues) }],
          state: 'ready',
        },
        products: { total: { value: 2 } },
      });
      const selected = yield* pipeline.provide(
        runStorefrontProductSearch(
          { ...listing, filters: { categories: pipelineCategories.slice(0, 1) } },
          pipeline.context,
        ),
      );
      expect(selected.result).toMatchObject({
        facets: { groups: [{ values: [{ ...categoryValues[1], count: 2 }, categoryValues[0]] }], state: 'ready' },
        products: { total: { value: 1 } },
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('names for each counted value exactly the Products its own filtered answer has (#1599 B5)', () =>
    Effect.gen(function* facetHypotheses() {
      const pipeline = yield* storefrontPipeline(listingKey);
      const listing = { ...tableQuery, facets: 'include', metricFacets: 'evaluate' } as const;
      const { result } = yield* pipeline.provide(runStorefrontProductSearch(listing, pipeline.context));
      // The same question asked with each Category added: what each hypothesis must name, read the ordinary way.
      const answered = (categoryRef: (typeof pipelineCategories)[number]) =>
        pipeline
          .provide(runStorefrontProductSearch({ ...listing, filters: { categories: [categoryRef] } }, pipeline.context))
          .pipe(
            Effect.map(({ result: filtered }) =>
              filtered.state === 'results' ? filtered.products.hits.map(({ identity }) => identity.productRef) : [],
            ),
          );
      const values = yield* Effect.all(
        pipelineCategories.map((categoryRef) =>
          answered(categoryRef).pipe(
            Effect.map((productRefs) => ({
              products: productRefs.map((productRef) => ({ productRef })),
              value: { categoryRef, kind: 'category' },
            })),
          ),
        ),
      );
      expect(result).toMatchObject({
        metricFacets: [{ key: { kind: 'category' }, state: 'evaluated', values: expect.arrayContaining(values) }],
        products: { total: { value: 2 } },
      });
      // With one Category ticked, the other brings in a Product of another Category: no count stands on this page.
      const ticked = yield* pipeline.provide(
        runStorefrontProductSearch(
          { ...listing, filters: { categories: pipelineCategories.slice(0, 1) } },
          pipeline.context,
        ),
      );
      expect(ticked.result).toMatchObject({
        metricFacets: [{ key: { kind: 'category' }, state: 'uncounted' }],
        products: { total: { value: 1 } },
      });
      // Only a faceted first page names hypotheses at all.
      const unasked = yield* pipeline.provide(
        runStorefrontProductSearch({ ...tableQuery, facets: 'include' }, pipeline.context),
      );
      expect(unasked.result).not.toHaveProperty('metricFacets');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers hidden-only, MATCH-only and unknown Brands and Categories with byte-identical empty pages', () =>
    Effect.gen(function* unseenRelation() {
      // Category c and Brand c only an unreleased Product carries; Category d and Brand 9 are granted MATCH only;
      // Category 4 and Brand f do not exist. None may tell an outsider why it shows nothing (#1625, #1628, #1684).
      const pipeline = yield* storefrontPipeline(listingKey, { relations: true });
      type Filters = NonNullable<Parameters<typeof runStorefrontProductSearch>[0]['filters']>;
      const ask = (filters: Filters) =>
        pipeline
          .provide(runStorefrontProductSearch({ ...tableQuery, facets: 'include', filters }, pipeline.context))
          .pipe(Effect.map(({ result }) => JSON.stringify(result)));
      const category = (digit: string) => ask({ categories: [catalogRef('product-category', digit)] });
      const brand = (digit: string) => ask({ brands: [catalogRef('brand', digit)] });
      for (const [hidden, matchOnly, unknown, visible] of [
        [yield* category('c'), yield* category('d'), yield* category('4'), yield* category('2')],
        [yield* brand('c'), yield* brand('9'), yield* brand('f'), yield* brand('d')],
      ]) {
        expect(JSON.parse(hidden ?? '')).toMatchObject({
          products: { hits: [], total: { value: 0 } },
          state: 'results',
        });
        expect(matchOnly).toBe(hidden);
        expect(unknown).toBe(hidden);
        expect(JSON.parse(visible ?? '')).toMatchObject({ products: { total: { value: 1 } }, state: 'results' });
      }
      expect(yield* category('c')).not.toContain(pipelineId('c'));
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers hidden-only, MATCH-only and unknown attribute values with byte-identical empty pages', () =>
    Effect.gen(function* unseenAttributeValue() {
      // Green is FACET-granted on a Product Assortment does not release; olive is a MATCH-only color of a released one.
      const pipeline = yield* storefrontPipeline(listingKey, {
        colors: { hidden: 'green', matchOnly: 'olive' },
        withAxes: true,
      });
      type Attribute = NonNullable<
        NonNullable<Parameters<typeof runStorefrontProductSearch>[0]['filters']>['attributes']
      >[number];
      const ask = (attribute: Attribute) =>
        pipeline
          .provide(
            runStorefrontProductSearch(
              { ...tableQuery, facets: 'include', filters: { attributes: [attribute] } },
              pipeline.context,
            ),
          )
          .pipe(Effect.map(({ result }) => JSON.stringify(result)));
      const color = (text: string) => ask({ definitionRef: colorAxis, values: [{ kind: 'text', text }] });
      const hidden = yield* color('green');
      const matchOnly = yield* color('olive');
      const unknown = yield* color('teal');
      const visible = yield* color('red');
      expect(JSON.parse(hidden)).toMatchObject({ products: { hits: [], total: { value: 0 } }, state: 'results' });
      expect(matchOnly).toBe(hidden);
      expect(unknown).toBe(hidden);
      expect(hidden).not.toContain('green');
      expect(JSON.parse(visible)).toMatchObject({ products: { total: { value: 2 } }, state: 'results' });
      // A range no released length falls into is the same kind of empty page, in a Unit every length is indexed in.
      const range = yield* ask({ definitionRef: lengthAxis, range: { min: '500', unitRef: lengthUnit } });
      expect(JSON.parse(range)).toMatchObject({ products: { hits: [], total: { value: 0 } }, state: 'results' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps Products but refuses ambiguous facets and filters when an axis is also descriptive', () =>
    Effect.gen(function* ambiguousFacetRoles() {
      const pipeline = yield* storefrontPipeline(listingKey, {
        patch: {
          facetSelections: [
            { enabled: true, key: { definitionRef: colorAxis, kind: 'DESCRIPTIVE_ATTRIBUTE' }, order: 5 },
          ],
        },
        withAxes: true,
      });
      const listing = { ...tableQuery, facets: 'include' } as const;
      const { result } = yield* pipeline.provide(runStorefrontProductSearch(listing, pipeline.context));
      expect(result).toMatchObject({
        facets: { state: 'unavailable' },
        products: { hits: [expect.anything(), expect.anything()], total: { value: 2 } },
        state: 'results',
      });
      expect(result).not.toHaveProperty('facets.groups');
      // The second Product has only red in both roles. Equal counts still cannot identify the role.
      const selected = yield* pipeline.provide(
        runStorefrontProductSearch(
          { ...listing, filters: { categories: pipelineCategories.slice(1) } },
          pipeline.context,
        ),
      );
      expect(selected.result).toMatchObject({ facets: { state: 'unavailable' }, products: { total: { value: 1 } } });
      const filters = { attributes: [{ definitionRef: colorAxis, values: [red] }] };
      const failure = yield* Effect.flip(
        pipeline.provide(runStorefrontProductSearch({ ...tableQuery, filters }, pipeline.context)),
      );
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('binds exact units and coherent member paths, counting each Product only once', () =>
    Effect.gen(function* typedFacets() {
      const pipeline = yield* storefrontPipeline(listingKey, { withAxes: true });
      const color = { definitionRef: colorAxis, values: [red] };
      const length = { definitionRef: lengthAxis, range: { max: '20.00', min: '20', unitRef: lengthUnit } };
      const { result } = yield* pipeline.provide(
        runStorefrontProductSearch(
          { ...tableQuery, facets: 'include', filters: { attributes: [color, length] } },
          pipeline.context,
        ),
      );
      expect(result).toMatchObject({
        facets: {
          groups: expect.arrayContaining([
            {
              key: { definitionRef: colorAxis, kind: 'attribute' },
              kind: 'values',
              values: [{ count: 1, value: blue }],
            },
            {
              key: { definitionRef: lengthAxis, kind: 'attribute' },
              kind: 'range',
              max: '30',
              min: '10',
              unitRef: lengthUnit,
            },
          ]),
          state: 'ready',
        },
        products: { hits: [], total: { value: 0 } },
      });
      const or = yield* pipeline.provide(
        runStorefrontProductSearch(
          { ...tableQuery, facets: 'include', filters: { attributes: [color, { ...color, values: [blue] }] } },
          pipeline.context,
        ),
      );
      expect(or.result).toMatchObject({
        facets: {
          groups: expect.arrayContaining([
            {
              key: { definitionRef: colorAxis, kind: 'attribute' },
              kind: 'values',
              values: expect.arrayContaining([
                { count: 2, value: red },
                { count: 2, value: blue },
              ]),
            },
          ]),
        },
        products: { total: { value: 2 } },
      });
      const measured = { amount: '20.0', kind: 'measurement', unitRef: lengthUnit } as const;
      const exact = yield* pipeline.provide(
        runStorefrontProductSearch(
          { ...tableQuery, filters: { attributes: [{ definitionRef: lengthAxis, values: [measured] }] } },
          pipeline.context,
        ),
      );
      expect(exact.result).toMatchObject({ products: { total: { value: 1 } } });
      expect(exact.result).not.toHaveProperty('facets');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('finds a range asked in a Unit Catalog converted to, still counting each quantity once', () =>
    Effect.gen(function* convertedRange() {
      const pipeline = yield* storefrontPipeline(listingKey, { withAxes: true, withEquivalents: 'all' });
      const inMillimetres = { definitionRef: lengthAxis, range: { max: '250', min: '150', unitRef: millimetreUnit } };
      const { result } = yield* pipeline.provide(
        runStorefrontProductSearch(
          { ...tableQuery, facets: 'include', filters: { attributes: [inMillimetres] } },
          pipeline.context,
        ),
      );
      // 20 cm is 200 mm: the one Product with that length matches the millimetre range.
      expect(result).toMatchObject({ facets: { state: 'ready' }, products: { total: { value: 1 } } });
      const groups = result.state === 'results' && result.facets?.state === 'ready' ? result.facets.groups : [];
      const lengthGroups = groups.filter(
        ({ key }) => 'definitionRef' in key && key.definitionRef.resourceId === lengthAxis.resourceId,
      );
      // The converted Unit adds no bucket and no second range: each length is listed once, in its own Unit.
      expect(JSON.stringify(groups)).not.toContain(millimetreUnit.resourceId);
      const inCentimetres = yield* pipeline.provide(
        runStorefrontProductSearch(
          {
            ...tableQuery,
            facets: 'include',
            filters: {
              attributes: [{ definitionRef: lengthAxis, range: { max: '25', min: '15', unitRef: lengthUnit } }],
            },
          },
          pipeline.context,
        ),
      );
      expect(inCentimetres.result).toMatchObject({ products: { total: { value: 1 } } });
      const centimetreGroups =
        inCentimetres.result.state === 'results' && inCentimetres.result.facets?.state === 'ready'
          ? inCentimetres.result.facets.groups
          : [];
      const lengthKey = { definitionRef: lengthAxis, kind: 'attribute' };
      // The stored-Unit range count lifts the range asked in the equivalent Unit: both answers match.
      expect(lengthGroups).toEqual([
        {
          key: lengthKey,
          kind: 'values',
          values: [{ count: 1, value: { amount: '20', kind: 'measurement', unitRef: lengthUnit } }],
        },
        { key: lengthKey, kind: 'range', max: '30', min: '10', unitRef: lengthUnit },
      ]);
      expect(lengthGroups).toEqual(
        centimetreGroups.filter(
          ({ key }) => 'definitionRef' in key && key.definitionRef.resourceId === lengthAxis.resourceId,
        ),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses two range selections for one definition as an invalid request', () =>
    Effect.gen(function* duplicateRange() {
      const pipeline = yield* storefrontPipeline(listingKey, { withAxes: true, withEquivalents: 'all' });
      const failure = yield* Effect.flip(
        pipeline.provide(
          runStorefrontProductSearch(
            {
              ...tableQuery,
              filters: {
                attributes: [
                  { definitionRef: lengthAxis, range: { max: '25', min: '15', unitRef: lengthUnit } },
                  { definitionRef: lengthAxis, range: { max: '250', min: '150', unitRef: millimetreUnit } },
                ],
              },
            },
            pipeline.context,
          ),
        ),
      );
      expect(failure).toBeInstanceOf(ReadInputValidationError);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a second range on one definition in an unindexed Unit before any data lookup', () =>
    Effect.gen(function* duplicateRangeUnindexedUnit() {
      const pipeline = yield* storefrontPipeline(listingKey, { withAxes: true });
      const unindexedUnit = catalogRef('unit', '9');
      const failure = yield* Effect.flip(
        pipeline.provide(
          runStorefrontProductSearch(
            {
              ...tableQuery,
              filters: {
                attributes: [
                  { definitionRef: lengthAxis, range: { max: '25', min: '15', unitRef: lengthUnit } },
                  { definitionRef: lengthAxis, range: { max: '250', min: '150', unitRef: unindexedUnit } },
                ],
              },
            },
            pipeline.context,
          ),
        ),
      );
      expect(failure).toBeInstanceOf(ReadInputValidationError);
      expect(failure).not.toBeInstanceOf(ReadHandlerUnavailable);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a range in a Unit that some listed value is not indexed in, instead of missing it', () =>
    Effect.gen(function* partialRange() {
      const pipeline = yield* storefrontPipeline(listingKey, { withAxes: true, withEquivalents: 'partial' });
      // 30 cm is inside 250-350 mm, but only 10 cm and 20 cm carry a millimetre equivalent.
      const inMillimetres = { definitionRef: lengthAxis, range: { max: '350', min: '250', unitRef: millimetreUnit } };
      const failure = yield* Effect.flip(
        pipeline.provide(
          runStorefrontProductSearch({ ...tableQuery, filters: { attributes: [inMillimetres] } }, pipeline.context),
        ),
      );
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
      // The listed centimetre Unit holds every value, so the same range there stays exact.
      const inCentimetres = { definitionRef: lengthAxis, range: { max: '35', min: '25', unitRef: lengthUnit } };
      const { result } = yield* pipeline.provide(
        runStorefrontProductSearch({ ...tableQuery, filters: { attributes: [inCentimetres] } }, pipeline.context),
      );
      expect(result).toMatchObject({ products: { total: { value: 1 } } });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps a Unit without a Catalog conversion distinct instead of guessing', () =>
    Effect.gen(function* unconvertedRange() {
      const pipeline = yield* storefrontPipeline(listingKey, { withAxes: true });
      const inMillimetres = { definitionRef: lengthAxis, range: { max: '250', min: '150', unitRef: millimetreUnit } };
      const failure = yield* Effect.flip(
        pipeline.provide(
          runStorefrontProductSearch({ ...tableQuery, filters: { attributes: [inMillimetres] } }, pipeline.context),
        ),
      );
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds counts, total and continuation while catching up even if no on-page Product was rejected', () =>
    Effect.gen(function* pendingCounts() {
      const pipeline = yield* storefrontPipeline(listingKey, { coverage: 'CATCHING_UP' });
      const { result } = yield* pipeline.provide(
        runStorefrontProductSearch({ ...tableQuery, facets: 'include', pageSize: 1 }, pipeline.context),
      );
      expect(result).toMatchObject({ facets: { state: 'unavailable' }, products: { hits: [expect.anything()] } });
      expect(result).not.toHaveProperty('products.total');
      expect(result).not.toHaveProperty('products.next');
      expect(result).not.toHaveProperty('facets.groups');
      // A complete page reads its hypotheses before the release is decided; one that catches up names none of them.
      const complete = { ...tableQuery, facets: 'include' } as const;
      const plain = yield* pipeline.provide(runStorefrontProductSearch(complete, pipeline.context));
      const asked = yield* pipeline.provide(
        runStorefrontProductSearch({ ...complete, metricFacets: 'evaluate' }, pipeline.context),
      );
      expect(asked.result).toStrictEqual(plain.result);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reads only live dictionary entries and refuses a publication that moved past the lane', () =>
    Effect.gen(function* withdrawnFacet() {
      const pipeline = yield* storefrontPipeline(listingKey);
      const { memory, profileFingerprint, unit, worker } = pipeline.index;
      const request = { binding: facetMappingBinding(pipelineFacetOptions), profileFingerprint, unit };
      expect((yield* memory.projectionStore.readGenerationForWorker(unit, worker)).facetDictionaryBinding).toBe(
        request.binding,
      );
      const read = memory.structuredStore.readFacetDictionary(request, pipelineScope);
      expect((yield* read).entries).toHaveLength(2);
      const mismatch = yield* memory.structuredStore.readFacetDictionary(
        { ...request, binding: facetMappingBinding({ ...pipelineFacetOptions, brand: false }) },
        pipelineScope,
      );
      expect(mismatch.entries).toBeNull();
      yield* memory.projectionStore.applyChange(
        {
          changeKey: 'remove-category-product',
          mutation: {
            kind: 'delete',
            projection: unit.projection,
            projectionVersion: '2',
            ref: catalogRef('product', '4'),
          },
        },
        worker,
      );
      expect(yield* Effect.flip(read)).toMatchObject({ code: 'core_search_projection_unavailable' });
      yield* memory.projectionStore.checkpoint(
        { ...unit, coverage: { current: true }, expectedActiveRevision: '2', expectedInvalidationRevision: '1' },
        worker,
      );
      expect((yield* read).entries).toMatchObject([
        { facet: 'category', payload: coreSearchStableJson({ categoryRef: pipelineCategories[1], kind: 'category' }) },
      ]);
      const failure = yield* Effect.flip(
        pipeline.provide(runStorefrontProductSearch({ ...tableQuery, facets: 'include' }, pipeline.context)),
      );
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers a listing that leaves facets out without any facets', () =>
    Effect.gen(function* facetsLeftOut() {
      const pipeline = yield* storefrontPipeline(listingKey, { legacy: true });
      const { result } = yield* pipeline.provide(runStorefrontProductSearch(tableQuery, pipeline.context));
      expect(result).toMatchObject({ products: { total: { value: 2 } }, state: 'results' });
      expect(result).not.toHaveProperty('facets');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers a blank query with empty_query after the Guest admission only', () =>
    Effect.gen(function* blankQuery() {
      const pipeline = yield* storefrontPipeline(listingKey);
      const answer = yield* pipeline.provide(
        runStorefrontProductSearch({ languageTag: pipelineLanguage, query: '   ' }, pipeline.context),
      );
      expect(answer).toEqual({ evidence: { resultCount: 0 }, result: { state: 'empty_query' } });
      expect(pipeline.calls()).toEqual(['guest']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers Full Search with Products and explicitly disabled Categories and Content', () =>
    Effect.gen(function* explicitFullSearch() {
      const pipeline = yield* storefrontPipeline(fullSearchKey, {
        patch: { fullSearch: { categories: false, content: false } },
      });
      const { result } = yield* pipeline.provide(runStorefrontSearch(tableQuery, pipeline.context));
      expect(result).toMatchObject({
        categories: { state: 'disabled' },
        content: { state: 'disabled' },
        products: { state: 'ready' },
        state: 'results',
      });
      expect(Schema.is(storefrontSearchOperation.response)(result)).toBe(true);
      expect(pipeline.calls()).toEqual(pipelineCalls);
      expect(pipeline.releaseReads()).toEqual(['coverage']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers default Full Search with Products, Categories and Content from their owners', () =>
    Effect.gen(function* defaultFullSearch() {
      const pipeline = yield* storefrontPipeline(fullSearchKey);
      const { result } = yield* pipeline.provide(runStorefrontSearch(tableQuery, pipeline.context));
      expect(result).toMatchObject({
        categories: {
          hits: [{ identity: { categoryRef: pipelineCategories[0], kind: 'category' }, title: 'Tables' }],
          state: 'ready',
        },
        content: {
          hits: [
            {
              identity: {
                kind: 'content',
                language: pipelineLanguage,
                pageUse: 'table-care',
                publicationRevision: pipelineId('8'),
                representationId: pipelineId('9'),
              },
              title: 'Table care',
            },
          ],
          state: 'ready',
        },
        products: { state: 'ready' },
        state: 'results',
      });
      expect(Schema.is(storefrontSearchOperation.response)(result)).toBe(true);
      expect(pipeline.calls()).toEqual(['coverage']);
      expect(pipeline.releaseReads()).toEqual(groupedReleaseReads);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reads both group pages with the effective word-prefix setting and checks them with the owners', () =>
    Effect.gen(function* groupMatchingPolicy() {
      const pipeline = yield* storefrontPipeline(fullSearchKey, {
        patch: { fields: [{ enabled: false, key: { kind: 'CONTENT_TITLE' } }], wordPrefixEnabled: false },
      });
      const { result } = yield* pipeline.provide(runStorefrontSearch(tableQuery, pipeline.context));
      expect(pipeline.groupRequests.map(({ pageSize }) => pageSize)).toEqual([24, 24]);
      expect(pipeline.groupRequests.every(({ lexical }) => !lexical.request.policy.prefix)).toBe(true);
      expect(pipeline.groupQuestions()[0]).toMatchObject({
        categories: { ids: [pipelineCategories[0]?.resourceId], labelRevisions: [1] },
        languageTag: pipelineLanguage,
      });
      expect(pipeline.releaseReads()).toEqual(groupedReleaseReads);
      expect(result).toMatchObject({ content: { state: 'ready' } });
      expect(pipeline.calls()).toEqual(['coverage']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers default suggestions with every group in the configured order', () =>
    Effect.gen(function* defaultSuggestions() {
      const pipeline = yield* storefrontPipeline(suggestionsKey);
      const { result } = yield* pipeline.provide(runStorefrontSearchSuggestions(tableQuery, pipeline.context));
      expect(result).toMatchObject({
        groups: [
          expect.objectContaining({ group: 'PRODUCTS' }),
          { group: 'CATEGORIES', hits: [expect.objectContaining({ title: 'Tables' })] },
          { group: 'CONTENT', hits: [expect.objectContaining({ title: 'Table care' })] },
        ],
      });
      expect(pipeline.calls()).toEqual(['coverage']);
      expect(pipeline.releaseReads()).toEqual(groupedReleaseReads);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fails the listing as unavailable when Assortment coverage is stale', () =>
    Effect.gen(function* staleCoverage() {
      const pipeline = yield* storefrontPipeline(listingKey, { coverage: 'STALE' });
      const failure = yield* Effect.flip(pipeline.provide(runStorefrontProductSearch(tableQuery, pipeline.context)));
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('offers a Guest exactly the allowed orders it may ask, never a price order (#1687 E5-F16)', () =>
    Effect.gen(function* offeredSorts() {
      for (const [allowedSorts, sorts] of [
        [
          ['RELEVANCE', 'TITLE_ASC'],
          ['RELEVANCE', 'TITLE_ASC'],
        ],
        [
          ['RELEVANCE', 'PRICE_ASC', 'TITLE_DESC'],
          ['RELEVANCE', 'TITLE_DESC'],
        ],
      ] as const) {
        const pipeline = yield* storefrontPipeline(listingKey, {
          patch: { allowedSorts, priceAvailabilityPolicy: 'PRODUCT_LEVEL' },
        });
        const { result } = yield* pipeline.provide(runStorefrontProductSearch(tableQuery, pipeline.context));
        expect(result).toMatchObject({ metricScope: 'PRODUCT_LEVEL', sorts, state: 'results' });
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a sort the effective configuration does not allow as invalid input', () =>
    Effect.gen(function* unsupportedSort() {
      const pipeline = yield* storefrontPipeline(listingKey, { patch: { allowedSorts: ['RELEVANCE'] } });
      const failure = yield* Effect.flip(
        pipeline.provide(runStorefrontProductSearch({ ...tableQuery, sort: 'TITLE_ASC' }, pipeline.context)),
      );
      expect(failure).toBeInstanceOf(ReadInputValidationError);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers disabled suggestions when autocomplete is explicitly switched off', () =>
    Effect.gen(function* disabledSuggestions() {
      const pipeline = yield* storefrontPipeline(suggestionsKey, { patch: { autocompleteEnabled: false } });
      const answer = yield* pipeline.provide(runStorefrontSearchSuggestions(tableQuery, pipeline.context));
      expect(answer).toEqual({ evidence: { resultCount: 0 }, result: { state: 'disabled' } });
    }).pipe(withStandInDatabaseClock),
  );

  /*
   * P-5 equivalence: an unambiguous lane skips the first admission only where Assortment's fresh admission answered
   * CURRENT. Every early exit answers exactly what the admitted-first path answers: the owner's denial or
   * unavailability decides first, otherwise the admitted outcome, and the first admission is paid whenever coverage
   * is not CURRENT.
   */
  type Pipeline = Effect.Success<ReturnType<typeof storefrontPipeline>>;
  type PublicOutcome = { readonly failure: string } | { readonly state: string };
  interface EarlyExit {
    readonly calls: readonly ('coverage' | 'guest')[];
    readonly entrypointKey: typeof listingKey | typeof fullSearchKey | typeof suggestionsKey;
    readonly name: string;
    readonly options?: Omit<NonNullable<Parameters<typeof storefrontPipeline>[1]>, 'admission'>;
    readonly outcome: PublicOutcome;
    readonly read: (pipeline: Pipeline) => Effect.Effect<PublicOutcome>;
  }

  const publicOutcome = <
    A extends { readonly result: { readonly state: string } },
    E extends { readonly _tag: string },
  >(
    read: Effect.Effect<A, E>,
  ): Effect.Effect<PublicOutcome> =>
    read.pipe(
      Effect.match({
        onFailure: (failure): PublicOutcome => ({ failure: failure._tag }),
        onSuccess: ({ result }): PublicOutcome => ({ state: result.state }),
      }),
    );
  const listing =
    (request: Parameters<typeof runStorefrontProductSearch>[0]) =>
    (pipeline: Pipeline): Effect.Effect<PublicOutcome> =>
      publicOutcome(pipeline.provide(runStorefrontProductSearch(request, pipeline.context)));
  const unavailableOutcome = { failure: 'ReadHandlerUnavailable' };

  const earlyExits: readonly EarlyExit[] = [
    {
      calls: ['guest'],
      entrypointKey: listingKey,
      name: 'blank query',
      outcome: { state: 'empty_query' },
      read: listing({ languageTag: pipelineLanguage, query: '   ' }),
    },
    {
      calls: ['coverage'],
      entrypointKey: listingKey,
      name: 'filter-only browse',
      outcome: { state: 'results' },
      read: listing({ filters: { categories: pipelineCategories.slice(0, 1) }, languageTag: pipelineLanguage }),
    },
    {
      calls: ['guest'],
      entrypointKey: listingKey,
      name: 'invalid continuation',
      outcome: { state: 'restart_required' },
      read: listing({ ...tableQuery, cursor: 'x' }),
    },
    {
      calls: ['guest'],
      entrypointKey: listingKey,
      name: 'stale lane',
      options: { lane: 'VERIFIED' },
      outcome: unavailableOutcome,
      read: listing(tableQuery),
    },
    {
      calls: ['guest'],
      entrypointKey: listingKey,
      name: 'missing lane',
      options: { lane: 'missing' },
      outcome: unavailableOutcome,
      read: listing(tableQuery),
    },
    {
      calls: ['guest'],
      entrypointKey: fullSearchKey,
      name: 'missing adapter',
      options: { states: { ...commerceSearchCapabilityStates, 'catalog.category-public': { kind: 'not_installed' } } },
      outcome: unavailableOutcome,
      read: (pipeline) => publicOutcome(pipeline.provide(runStorefrontSearch(tableQuery, pipeline.context))),
    },
    {
      calls: ['guest'],
      entrypointKey: suggestionsKey,
      name: 'disabled group',
      options: { patch: { autocompleteEnabled: false } },
      outcome: { state: 'disabled' },
      read: (pipeline) => publicOutcome(pipeline.provide(runStorefrontSearchSuggestions(tableQuery, pipeline.context))),
    },
    {
      calls: ['coverage', 'guest'],
      entrypointKey: listingKey,
      name: 'refusal',
      options: { coverage: 'STALE' },
      outcome: unavailableOutcome,
      read: listing(tableQuery),
    },
  ];
  const admissions = ['ADMITTED', 'DENIED', 'UNAVAILABLE'] as const;
  const admissionOutcome = { DENIED: { failure: 'ReadPermissionDenied' }, UNAVAILABLE: unavailableOutcome };

  it.effect('answers every early exit of a deferred admission exactly as the admitted-first path', () =>
    Effect.forEach(
      earlyExits.flatMap((exit) => admissions.map((admission) => ({ admission, exit }))),
      ({ admission, exit }) =>
        Effect.gen(function* earlyExit() {
          const pipeline = yield* storefrontPipeline(exit.entrypointKey, { ...exit.options, admission });
          const outcome = yield* exit.read(pipeline);
          // Without the first admission only a CURRENT coverage answer decides, and it carries Assortment's fresh one.
          const decidedByAdmission = admission !== 'ADMITTED' && exit.calls.includes('guest');
          expect({ admission, name: exit.name, outcome }).toEqual({
            admission,
            name: exit.name,
            outcome: decidedByAdmission ? admissionOutcome[admission] : exit.outcome,
          });
          expect(pipeline.calls()).toEqual(exit.calls);
        }),
      { concurrency: 1, discard: true },
    ).pipe(withStandInDatabaseClock),
  );
});

interface AskedLinks {
  readonly correlation: Option.Option<string>;
  readonly request: ConfirmLinksRequest;
}

/** The application, scripted: it records what it was asked and answers every target with an address of its own. */
const scriptedApplication = () => {
  const asked: AskedLinks[] = [];
  const lookup = StorefrontAddressesLookupService.of({
    confirm: (request) =>
      StorefrontLinkCorrelation.pipe(
        Effect.map((correlation) => {
          asked.push({ correlation, request });
          return new Map(
            request.targets.map(
              ({ reference }) =>
                [
                  reference,
                  { state: 'available', url: `https://shop.example.test/${reference.replace(':', '/')}` },
                ] as const,
            ),
          );
        }),
      ),
  });
  return { asked, lookup };
};

type ReadPipeline = Effect.Success<ReturnType<typeof storefrontPipeline>>;

/** The three reads, each answering its public result as text, so one test covers them alike. */
const linkedReads = [
  {
    deadline: Duration.millis(250),
    entrypointKey: fullSearchKey,
    name: 'Full Search',
    operation: 'full',
    run: (pipeline: ReadPipeline) =>
      pipeline
        .provide(runStorefrontSearch(tableQuery, pipeline.context))
        .pipe(Effect.map(({ result }) => JSON.stringify(result))),
  },
  {
    deadline: Duration.millis(250),
    entrypointKey: listingKey,
    name: 'listing',
    operation: 'listing',
    run: (pipeline: ReadPipeline) =>
      pipeline
        .provide(runStorefrontProductSearch(tableQuery, pipeline.context))
        .pipe(Effect.map(({ result }) => JSON.stringify(result))),
  },
  {
    deadline: Duration.millis(120),
    entrypointKey: suggestionsKey,
    name: 'suggestions',
    operation: 'suggestions',
    run: (pipeline: ReadPipeline) =>
      pipeline
        .provide(runStorefrontSearchSuggestions(tableQuery, pipeline.context))
        .pipe(Effect.map(({ result }) => JSON.stringify(result))),
  },
] as const;

/**
 * The three storefront reads give each eligible hit the address the owning application confirmed: the real
 * `run*` functions, over the real pipeline, with only the application scripted.
 */
describe('storefront reads and the confirmed address of their hits', () => {
  const privateTiming =
    /(?:page|release)Calls|(?:admission|lane|links|memoWait|page|publication|recheck|release|total)Millis/u;

  it.effect.each(linkedReads)(
    'answers the $name hits with their confirmed address, asked in the page language, Market and deadline',
    ({ deadline, entrypointKey, operation: route, run }) =>
      Effect.gen(function* confirmed() {
        const application = scriptedApplication();
        const pipeline = yield* storefrontPipeline(entrypointKey);
        const timing = captureGuestTiming();
        const result = yield* run(pipeline).pipe(
          Effect.provideService(StorefrontAddressesLookupService, application.lookup),
          timing.record,
        );
        expect(timing.entries).toEqual([
          {
            correlationId: pipelineSubject.correlationId,
            laneMillis: expect.any(Number),
            linksMillis: expect.any(Number),
            operation: route,
            pageCalls: 1,
            pageMillis: expect.any(Number),
            recheckMillis: expect.any(Number),
            releaseCalls: 1,
            releaseMillis: expect.any(Number),
            totalMillis: expect.any(Number),
          },
        ]);
        expect(result).not.toMatch(privateTiming);
        expect(application.asked).toHaveLength(1);
        expect(application.asked[0]?.correlation).toStrictEqual(Option.some(pipelineId('f')));
        expect(application.asked[0]?.request).toMatchObject({
          deadline,
          language: pipelineLanguage,
          market: { marketId: pipelineTuple.marketId, sellingLegalEntityId: pipelineSeller },
          storefrontAppId: pipelineStorefront,
          storefrontApplicationId: pipelineStorefrontApplication,
          tenantId: pipelineTenant,
        });
        const references = application.asked[0]?.request.targets.map(({ reference }) => reference) ?? [];
        expect(references).toContain(`product:${pipelineId('4')}`);
        const content = `content:${pipelineId('7')}/table-care/tenant`;
        expect(references.filter((reference) => reference.startsWith('content:'))).toEqual(
          route === 'listing' ? [] : [content],
        );
        if (route !== 'listing') {
          expect(references).toContain(`category:${pipelineId('2')}`);
          const hits = [
            expect.objectContaining({
              identity: expect.objectContaining({ pageUse: 'table-care' }),
              link: {
                state: 'available',
                url: `https://shop.example.test/content/${pipelineId('7')}/table-care/tenant`,
              },
            }),
          ];
          expect(JSON.parse(result)).toMatchObject(
            route === 'full'
              ? { content: { hits } }
              : { groups: expect.arrayContaining([expect.objectContaining({ group: 'CONTENT', hits })]) },
          );
        }
        expect(result).toContain(`"url":"https://shop.example.test/product/${pipelineId('4')}"`);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect.each(linkedReads)(
    'answers the $name hits as unavailable when no application is installed, and still answers',
    ({ entrypointKey, operation: route, run }) =>
      Effect.gen(function* notInstalled() {
        const timing = captureGuestTiming();
        const pipeline = yield* storefrontPipeline(entrypointKey);
        const result = yield* run(pipeline).pipe(timing.record);
        expect(timing.entries).toEqual([
          {
            correlationId: pipelineSubject.correlationId,
            laneMillis: expect.any(Number),
            operation: route,
            pageCalls: 1,
            pageMillis: expect.any(Number),
            releaseCalls: 1,
            releaseMillis: expect.any(Number),
            totalMillis: expect.any(Number),
          },
        ]);
        expect(result).not.toMatch(privateTiming);
        expect(result).toContain('"link":{"reason":"TEMPORARILY_UNAVAILABLE","state":"unavailable"}');
        expect(result).not.toContain('"state":"available"');
      }).pipe(withStandInDatabaseClock),
  );

  it.effect.each(linkedReads.filter(({ name }) => name === 'listing'))(
    'withholds $name links without a signed registration even when the storefront name is present',
    ({ entrypointKey, run }) =>
      Effect.gen(function* missingRegistration() {
        const application = scriptedApplication();
        const pipeline = yield* storefrontPipeline(entrypointKey);
        const result = yield* run({ ...pipeline, context: { ...pipeline.context, scope: relayScope() } }).pipe(
          Effect.provideService(StorefrontAddressesLookupService, application.lookup),
        );
        expect(application.asked).toHaveLength(0);
        expect(result).toContain('TEMPORARILY_UNAVAILABLE');
      }).pipe(withStandInDatabaseClock),
  );

  it.effect.each(linkedReads.filter(({ name }) => name !== 'listing'))(
    'asks no address and reads no Content for $name without a signed registration even when the storefront name is present',
    ({ entrypointKey, run }) =>
      Effect.gen(function* missingContentRegistration() {
        const application = scriptedApplication();
        const pipeline = yield* storefrontPipeline(entrypointKey);
        const result = yield* run({ ...pipeline, context: { ...pipeline.context, scope: relayScope() } }).pipe(
          Effect.provideService(StorefrontAddressesLookupService, application.lookup),
          Effect.flip,
        );
        expect(application.asked).toHaveLength(0);
        // Without the registration the Shell verified, the storefront's pages are unknown: the Content group answers
        // the not-ready outcome, never another storefront's pages or the Tenant's alone.
        expect(result).toBeInstanceOf(ReadHandlerUnavailable);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects Guest admission naming a different registration of the same storefront', () =>
    Effect.gen(function* wrongRegistration() {
      const pipeline = yield* storefrontPipeline(listingKey);
      const failure = yield* pipeline
        .provide(
          runStorefrontProductSearch(
            { languageTag: pipelineLanguage, query: '   ' },
            {
              ...pipeline.context,
              scope: relayScope(pipelineId('1')),
            },
          ),
        )
        .pipe(Effect.flip);
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
      expect(pipeline.calls()).toContain('guest');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks nothing when the caller is not the relayed storefront, and runs the query as it is', () =>
    Effect.gen(function* unrelayed() {
      const application = scriptedApplication();
      const pipeline = yield* storefrontPipeline(fullSearchKey);
      const foreign = { ...pipeline.context, scope: { ...pipelineScope } };
      const answer = yield* withRelayedStorefrontLinks(
        foreign,
        pipelineLanguage,
        Duration.millis(250),
      )(() => Effect.succeed({ state: 'empty_query' } as const)).pipe(
        Effect.provideService(StorefrontAddressesLookupService, application.lookup),
      );
      expect(answer).toStrictEqual({ state: 'empty_query' });
      expect(application.asked).toHaveLength(0);
    }),
  );
});

// Move the boundary inside confirmation, not before the owner has released the page.
const expectRefusal = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  target: 'product' | 'category',
  move: Effect.Effect<unknown> = TestClock.adjust(60_000),
) =>
  Effect.gen(function* checkRefusal() {
    let confirmed = false;

    const failure = yield* read.pipe(
      Effect.provideService(StorefrontAddressesLookupService, {
        confirm: ({ targets }) =>
          Effect.gen(function* confirm() {
            expect(targets).toContainEqual(
              expect.objectContaining({ reference: expect.stringMatching(`^${target}:`) }),
            );
            yield* move;
            confirmed = true;
            return new Map();
          }),
      }),
      Effect.flip,
    );
    expect(confirmed).toBe(true);
    expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
  });

describe('owner release after Registry confirmation', () => {
  it.effect.each(linkedReads)('refuses $name when coverage expires during confirmation', ({ entrypointKey, run }) =>
    Effect.gen(function* expired() {
      const pipeline = yield* storefrontPipeline(entrypointKey);
      yield* expectRefusal(run(pipeline), 'product');
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('refuses category-only suggestions when their release expires during confirmation', () =>
    Effect.gen(function* optionalOnly() {
      const pipeline = yield* storefrontPipeline(suggestionsKey, {
        patch: { autocompleteLimits: { content: 0, products: 0 } },
      });
      yield* expectRefusal(linkedReads[2].run(pipeline), 'category');
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('discards the entire Full Search result when Content is withdrawn during confirmation', () =>
    Effect.gen(function* withdrawnContent() {
      const pipeline = yield* storefrontPipeline(fullSearchKey);
      yield* expectRefusal(linkedReads[0].run(pipeline), 'product', pipeline.withdrawContent);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a listing withdrawn during confirmation even when no time passes', () =>
    Effect.gen(function* withdrawn() {
      const [, { entrypointKey, run }] = linkedReads;
      const pipeline = yield* storefrontPipeline(entrypointKey);
      const { memory, unit, worker } = pipeline.index;
      const remove = Effect.gen(function* remove() {
        yield* memory.projectionStore.applyChange(
          {
            changeKey: 'withdraw-during-confirmation',
            mutation: {
              kind: 'delete',
              projection: unit.projection,
              projectionVersion: '2',
              ref: catalogRef('product', '4'),
            },
          },
          worker,
        );
      }).pipe(Effect.orDie);
      yield* expectRefusal(run(pipeline), 'product', remove);
    }).pipe(withStandInDatabaseClock),
  );
});
