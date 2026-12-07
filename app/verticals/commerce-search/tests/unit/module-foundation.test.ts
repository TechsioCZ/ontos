import {
  CoreSearchQueryRuntime,
  DatabaseConfig,
  OntosMcpHidden,
  ReadRuntime,
  getVerticalRuntimeActions,
  getVerticalRuntimeEntrypoints,
  getVerticalRuntimeOutboxWorkers,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import { describe, expect, it } from 'effect-rstest';

import { CoreDatabase } from '@app/core-runtime/db/client';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import { bindActionTestServices, getActionHandler, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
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
import { ConfigProvider, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { activateStorefrontSearchConfigurationAction } from '../../src/actions/activate-storefront-search-configuration.action.ts';
import { activateTenantSearchConfigurationAction } from '../../src/actions/activate-tenant-search-configuration.action.ts';
import { SecureRandom } from 'effect/crypto';
import { validateSearchConfigurationAction } from '../../src/actions/validate-search-configuration.action.ts';
import {
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesLive,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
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
import { discoveryProfileFingerprint } from '../../src/configuration/policy/profile.ts';
import { ConfigurationScopeSchema } from '../../shared/configuration/policy.ts';
import { searchConfigurationActivationStatusRead } from '../../src/api/search-configuration-activation-status.read.ts';
import { searchConfigurationCapabilitiesRead } from '../../src/api/search-configuration-capabilities.read.ts';
import { searchConfigurationCurrentRead } from '../../src/api/search-configuration-current.read.ts';
import { searchConfigurationRevisionsRead } from '../../src/api/search-configuration-revisions.read.ts';
import { searchProjectionStatusRead } from '../../src/api/search-projection-status.read.ts';
import { commerceSearchApi } from '../../shared/api.ts';
import { SearchProjectionStatusRequestSchema } from '../../shared/apis/search-projection-status.ts';
import {
  COMMERCE_SEARCH_APP_ID,
  COMMERCE_SEARCH_CONTRACT_VERSION,
  COMMERCE_SEARCH_MODULE_ID,
} from '../../src/module.ts';
import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

const draftRisks = new Map([
  ['commerce.search.save-search-configuration-draft', 'routine'],
  ['commerce.search.save-search-lexicon-draft', 'sensitive'],
  ['commerce.search.save-search-merchandising-draft', 'sensitive'],
]);
const actionKeys = [
  'commerce.search.activate-storefront-search-configuration',
  'commerce.search.activate-tenant-search-configuration',
  'commerce.search.rebuild-product-title-projection',
  'commerce.search.save-search-configuration-draft',
  'commerce.search.save-search-lexicon-draft',
  'commerce.search.save-search-merchandising-draft',
  'commerce.search.validate-search-configuration',
];

describe('native Commerce Search consumer module', () => {
  it('keeps application and semantic module identities separate', () => {
    expect(COMMERCE_SEARCH_APP_ID).toBe('commerce-search');
    expect(COMMERCE_SEARCH_CONTRACT_VERSION).toBe(1);
    expect(commerceSearchManifest.module.id).toBe(COMMERCE_SEARCH_MODULE_ID);
    expect(commerceSearchRegistration.moduleId).toBe(COMMERCE_SEARCH_MODULE_ID);
  });

  it('starts inactive and registers all configuration and projection actions and the worker', () => {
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
    ).toEqual(['commerce.search.rebuild-product-title-projection-worker']);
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
      ['commerce.search.validate-search-configuration', ['commerce.search.search-configuration.validate', 'routine']],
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
      'rebuildProductTitleProjectionAction',
      'saveSearchConfigurationDraftAction',
      'saveSearchLexiconDraftAction',
      'saveSearchMerchandisingDraftAction',
      'searchConfigurationActivationStatus',
      'searchConfigurationCapabilities',
      'searchConfigurationCurrent',
      'searchConfigurationRevisions',
      'searchProjectionStatus',
      'storefrontProductSearch',
      'storefrontSearch',
      'validateSearchConfigurationAction',
    ]);
    expect(Object.keys(commerceSearchApi.groups.foundation.endpoints)).toEqual(['readiness']);
    const readKeys = [
      'search-configuration-activation-status',
      'search-configuration-capabilities',
      'search-configuration-current',
      'search-configuration-revisions',
      'search-projection-status',
      'storefront-product-search',
      'storefront-search',
    ];
    expect(Object.keys(commerceSearchManifest.publicSurface.api)).toEqual(readKeys);
    expect(commerceSearchManifest.publicSurface.mcp?.reads).toEqual(
      Object.fromEntries(readKeys.map((key) => [key, OntosMcpHidden])),
    );
    expect(Object.keys(getVerticalRuntimeEntrypoints(commerceSearchRegistration).api)).toEqual(readKeys);
    const governedReads = [
      searchConfigurationActivationStatusRead,
      searchConfigurationCapabilitiesRead,
      searchConfigurationCurrentRead,
      searchConfigurationRevisionsRead,
      searchProjectionStatusRead,
    ];
    expect(
      governedReads.map(({ descriptor }) => ({
        apiKey: descriptor.readKey.slice('commerce.search.api.'.length),
        authorization: descriptor.entrypoint.authorization.kind,
        evidence: descriptor.evidencePolicy.captureMode,
        legalEntityScope: descriptor.legalEntityScope,
        placement: descriptor.accessDeclaration?.placement,
        risk: descriptor.accessDeclaration?.risk,
      })),
    ).toEqual(
      readKeys.slice(0, 5).map((apiKey) => ({
        apiKey,
        authorization: 'protected',
        evidence: 'metadata_only',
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
    loadActivation: unused,
    loadActivationByInvocation: unused,
    loadActive: () => Effect.sync(() => active),
    loadHead: unused,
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
    'storefront.route': installed,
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
const validateAction = validateSearchConfigurationAction;
const operation = (validationId: string) => ({ kind: 'ACTIVATE' as const, revisionId, validationId });
const validatePayload = (
  expectedGeneration: number,
  target: Schema.Codec.Encoded<typeof validateAction.descriptor.payloadSchema>['target'],
) => Schema.decodeUnknownSync(validateAction.descriptor.payloadSchema)({ expectedGeneration, revisionId, target });

it.effect('activates only the authorized lane scopes and replays without current facts', () =>
  Effect.gen(function* verifyBindings() {
    const harness = yield* bindingsHarness();
    const validateId = identifier(0);
    const storefrontId = identifier(1);
    const validateAllId = identifier(2);
    const tenantActivationId = identifier(3);
    const target = { kind: 'STOREFRONT', storefrontAppId } as const;
    const scoped = yield* getActionHandler(validateAction)(
      validatePayload(0, target),
      harness.context(validateId),
    ).pipe(Effect.provide(harness.registry));
    expect(scoped).toMatchObject({ outcome: 'READY', validationId: validateId });
    const payload = { expectedGeneration: 0, operation: operation(validateId), storefrontAppId };
    const runStorefront = getActionHandler(storefrontAction)(
      Schema.decodeUnknownSync(storefrontAction.descriptor.payloadSchema)(payload),
      harness.context(storefrontId),
    ).pipe(Effect.provide(harness.registry));
    const activated = yield* runStorefront;
    expect(activated).toEqual({ activationId: storefrontId, generation: 1, revisionId });
    expect(harness.calls).toEqual([storefrontAppId]);
    const all = yield* getActionHandler(validateAction)(
      validatePayload(1, tenantTarget),
      harness.context(validateAllId),
    ).pipe(Effect.provide(harness.registry));
    expect(all).toMatchObject({ outcome: 'READY', validationId: validateAllId });
    const tenant = yield* getActionHandler(tenantAction)(
      Schema.decodeUnknownSync(tenantAction.descriptor.payloadSchema)({
        expectedGeneration: 1,
        operation: operation(validateAllId),
      }),
      harness.context(tenantActivationId),
    ).pipe(Effect.provide(harness.registry));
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
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
);

it.effect('distinguishes missing non-target scope facts from missing Catalog attestation', () =>
  Effect.gen(function* verifyUnavailableEvidence() {
    const harness = yield* bindingsHarness();
    const payload = validatePayload(0, { kind: 'STOREFRONT', storefrontAppId });
    const validate = (id: string) => getActionHandler(validateAction)(payload, harness.context(id));
    const blocked = yield* validate(identifier(4)).pipe(Effect.provide(harness.registryWithoutCatalog));
    expect(blocked).toMatchObject({
      outcome: 'BLOCKED',
      problems: expect.arrayContaining(['CATALOG_USE_NOT_GRANTED']),
    });
    const ready = yield* validate(identifier(5)).pipe(Effect.provide(harness.registry));
    expect(ready).toMatchObject({ outcome: 'READY', validationId: identifier(5) });
    const before = harness.snapshot();
    harness.omitNonTarget();
    expect(yield* Effect.flip(validate(identifier(6)).pipe(Effect.provide(harness.registry)))).toBeInstanceOf(
      ConfigurationPersistenceUnavailable,
    );
    expect(harness.snapshot()).toEqual(before);
    const activate = getActionHandler(storefrontAction)(
      Schema.decodeUnknownSync(storefrontAction.descriptor.payloadSchema)({
        expectedGeneration: 0,
        operation: operation(identifier(5)),
        storefrontAppId,
      }),
      harness.context(identifier(7)),
    );
    expect(yield* Effect.flip(activate.pipe(Effect.provide(harness.registry)))).toBeInstanceOf(
      ConfigurationPersistenceUnavailable,
    );
    expect(harness.snapshot()).toEqual(before);
    expect(harness.snapshot().laneWrites).toEqual([]);
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
);

it.effect('rejects malformed persisted layout on a non-target slice before recording validation', () =>
  Effect.gen(function* verifyInvalidLayout() {
    const harness = yield* bindingsHarness();
    const payload = validatePayload(0, { kind: 'STOREFRONT', storefrontAppId });
    const validate = (id: string) =>
      getActionHandler(validateAction)(payload, harness.context(id)).pipe(Effect.provide(harness.registry));
    yield* validate(identifier(4));
    const before = harness.validation();
    const lanes = harness.lanes();
    harness.corruptNonTargetLayout();
    expect(yield* Effect.flip(validate(identifier(5)))).toBeInstanceOf(ConfigurationPersistenceUnavailable);
    expect(harness.validation()).toBe(before);
    expect(harness.lanes()).toEqual(lanes);
    expect(harness.calls).toEqual([]);
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
);

const jsonBody = Schema.fromJsonString(Schema.Json);
const httpIssuer = 'https://shell.configuration.test';
const httpKeyId = 'configuration-http';

const mountConfigurationHttp = Effect.fn('test.mountConfigurationHttp')(function* mountConfigurationHttp(
  harness: Effect.Success<ReturnType<typeof bindingsHarness>>,
  useAttestedEvidence: boolean,
) {
  const { services } = harness.context(invocationId);
  const actions = yield* makeActionTestHarness({
    access: 'allowed',
    ownerRegistration: commerceSearchRegistration,
    services: [
      bindActionTestServices(validateAction, services),
      bindActionTestServices(storefrontAction, services),
      bindActionTestServices(tenantAction, services),
    ],
  });
  const composition = makeApplicationCompositionSnapshotFixture(
    [ultramodernApiMarker.appId],
    ultramodernApiMarker.buildMarker,
  );
  const snapshot = yield* composition;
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
      testSqlConnection((sql) => Effect.succeed(sql.startsWith('insert into') ? [{ jti: invocationId }] : [])),
    ),
  ).pipe(Layer.provide(Reactivity.layer));
  const infrastructure = Layer.mergeAll(
    Layer.succeed(DatabaseConfig, {
      connectionString: 'postgres://configuration-http.invalid/test',
      database: 'test',
      host: 'configuration-http.invalid',
      port: 5432,
      user: 'test',
    }),
    Reactivity.layer,
    RequestSchemaProblemLive,
    Layer.succeed(ActiveApplicationCompositionSource, { load: Effect.succeed(compositionText) }),
    nodeCryptoLayer,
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
    Layer.mock(CoreSearchQueryRuntime, {}),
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
          authMethod: 'session',
          principalId: invocationId,
          tenantId,
        },
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: 1,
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

it.live('supplies assessment evidence on the assembled HTTP router for all configuration commands', () =>
  Effect.gen(function* verifyConfigurationHttp() {
    const validateSlug = 'validate-search-configuration';
    const target = { kind: 'STOREFRONT', storefrontAppId } as const;
    const candidate = { expectedGeneration: 0, revisionId, target };
    const production = yield* bindingsHarness();
    const sendProduction = yield* mountConfigurationHttp(production, false);
    const decodeValidation = Schema.decodeUnknownEffect(validateAction.descriptor.resultSchema);
    const blocked = yield* decodeValidation(yield* sendProduction(validateSlug, 11, candidate));
    expect(blocked.outcome).toBe('BLOCKED');
    expect(production.snapshot().validations).toMatchObject([
      { outcome: 'BLOCKED', validationId: blocked.validationId },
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
      yield* send(validateSlug, 14, {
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
  }).pipe(Effect.scoped, Effect.provide(SecureRandom.layerWebCrypto)),
);
