import { SignedInDiscoveryDisclosureResponseSchema } from '@app/assortment-contracts/discovery-disclosure';
import type { SignedInDiscoveryDisclosureRequest } from '@app/assortment-contracts/discovery-disclosure';
import { verifyCounterpartyDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-counterparty-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  SignedInStorefrontDiscoveryContextSchema,
  signedInStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import {
  GuestPreviewRequestSchema,
  GuestPreviewResultSchema,
  StaffPreviewAuthorizeRequestSchema,
} from '@app/commerce-search-contracts/domain/preview';
import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  CoreSearchProjectionHitSchema,
  CoreSearchProjectionStore,
  ReadPermissionDenied,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import {
  CoreSearchStructuredStore,
  coreSearchStructuredCursorAfter,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredHit,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ExecutionStandInAnswers } from '@app/core-runtime/testing/sdk';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, ConfigProvider, DateTime, Effect, Option, Schema } from 'effect';
import type { Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { previewKeysLayer } from '../../api/preview-keys.ts';
import {
  catalogSearchSourceAttestation,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryProfileFingerprint } from '../../src/configuration/policy/profile.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { issuePreviewAuthorization } from '../../src/query/preview-authorization.ts';
import { previewDiscovery } from '../../src/query/preview.ts';
import type { GuestPreviewServices, PreviewReads } from '../../src/query/preview.ts';
import { decodeFullSearch } from '../../src/query/request.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { mixedClassificationMetadata } from '../support/classification-layouts.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * A staff preview of a proposed revision under a real signed-in Retail shopper or business buyer. The customer
 * context is the opaque Customer Context proof carried on the internal storefront hop; Search admits it through the
 * same owner reads as storefront search, never as the Guest and never with staff authority.
 */

const id = (digit: string) => {
  const hex = digit.repeat(32).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const tenantId = id('a');
const sellerId = id('b');
const principalId = id('c');
const staffId = id('d');
const liveId = id('e');
const storefrontAppId = 'kitchen-shop';
const languageTag = 'en';
const marketId = 'online';
const liveRevisionId = id('2');
const revisionId = id('1');
const digest = `v1:${'a'.repeat(64)}`;
const proofOf = (letter: string) => `ccc:discovery:v1:${letter.repeat(16)}.${'q'.repeat(24)}`;
const retailProof = proofOf('r');
const companyProof = proofOf('b');
const counterpartyId = id('3');
const companyBId = id('99');
const proofB = proofOf('z');
const encodePreview = Schema.encodeUnknownSync(Schema.fromJsonString(GuestPreviewResultSchema), {
  onExcessProperty: 'error',
});
const clockStart = 1_800_000_000_000;
const untilMs = 60_000;

const principalFields = (authMethod: 'api_key' | 'session') => ({
  authBindingId: authMethod === 'session' ? id('8') : id('9'),
  authContextRef: authMethod === 'session' ? 'unit:preview-staff' : 'unit:preview-storefront',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod,
  correlationId: id('f'),
  legalEntityId: sellerId,
  principalId: authMethod === 'session' ? staffId : principalId,
  tenantId,
  trustedStorefrontId: storefrontAppId,
});
const verified = (fields: ReturnType<typeof principalFields>) =>
  trustVerifiedGatewayPrincipalContext(
    fields,
    'a'.repeat(64),
    undefined,
    fields.authMethod === 'session'
      ? undefined
      : { appId: 'commerce-storefront-api', buildMarker: 'preview-signed-in-test', principalId },
  );
const staffScope = verified(principalFields('session'));
const guestScope = verified(principalFields('api_key'));
const calls = discoveryQueryCalls('commerce.search.api.guest-preview');
const productRef = (resourceId: string): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const liveProduct = productRef(id('4'));
const proposedProduct = productRef(id('5'));
const privateB = [productRef(id('96')), productRef(id('97'))];
const tuple = {
  channel: 'B2C',
  languageTag,
  marketId,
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
const classification = { assignments: 1, hierarchy: 1 };
const classificationBasis = formatDiscoveryClassificationBasis(classification);
const policyGeneration = id('25');
const deniedAdmission = Schema.decodeUnknownSync(signedInStorefrontDiscoveryContextOperation.response)({
  outcome: 'DENIED',
});

interface Scenario {
  readonly audience?: 'retail' | 'b2b';
  readonly b2bCapability?: 'installed' | 'not_installed';
  readonly companyB?: boolean;
  readonly denied?: boolean;
  readonly edge?: 'same' | 'other';
  readonly excludeProposedProduct?: boolean;
  readonly merchandisingRules?: boolean;
  readonly retailCapability?: 'installed' | 'not_installed';
}

const fixture = Effect.fnUntraced(function* fixture(scenario: Scenario = {}) {
  const audience = scenario.audience ?? 'retail';
  yield* TestClock.setTime(clockStart);
  const now = yield* DateTime.now;
  const until = DateTime.add(now, { milliseconds: untilMs });
  const fingerprint = yield* discoveryProfileFingerprint({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options: discoveryDefaultsV1.options,
  });
  const laneRow = {
    analyzerIdentity: 'none',
    attributeRoleBindings: {},
    catalogBasis,
    classificationBasis,
    coreActiveRevision: 1n,
    coreInvalidationRevision: 0n,
    coverageDigest: `v1-${'b'.repeat(64)}`,
    coverageSetId: id('6'),
    laneId: liveId,
    policyEpoch: policyGeneration,
    profileFingerprint: fingerprint,
    reclaimFailedAttempts: 0,
    reclaimFailure: null,
    reclaimRetryAt: null,
    reclamation: null,
    releaseDeadline: null,
    sealRevision: 1n,
    sliceBasisKey: digest,
    sliceId: id('7'),
    state: 'SERVING',
    successor: null,
    tenantId,
    validFrom: DateTime.toDateUtc(now),
    validUntil: DateTime.toDateUtc(until),
  };
  const entry = Option.some({
    configurationGeneration: 1,
    lane: laneRow,
    marketId,
    sliceState: 'ACTIVE',
  });
  const generation = {
    activeGenerationKey: id('8'),
    activeRevision: '1',
    coverageVerified: true,
    coveredInvalidationRevision: '0',
    invalidationRevision: '0',
    latestProjectionVersion: '1',
    rebuildVersion: '1',
  };
  const ownProducts = [liveProduct, proposedProduct];
  const companies = new Map([[counterpartyId, ownProducts]]);
  if (scenario.companyB === true) {
    companies.set(companyBId, privateB);
  }
  let products = ownProducts;
  const requests: CoreSearchStructuredPageRequestInput[] = [];
  const lookups: string[] = [];
  const disclosed: { readonly productIds: readonly string[]; readonly proof: string }[] = [];
  const companyChecks: {
    readonly counterpartyId: string;
    readonly productIds: readonly string[];
    readonly proof: string;
  }[] = [];
  const steps: string[] = [];
  const schemaInstalled = { adapterRevision: 'test', kind: 'installed' } as const;
  const capabilities = commerceSearchCapabilitiesLayer(
    {
      ...commerceSearchCapabilityStates,
      'customer.b2b-discovery':
        scenario.b2bCapability === 'not_installed' ? { kind: 'not_installed' } : schemaInstalled,
      'customer.retail-discovery':
        scenario.retailCapability === 'not_installed' ? { kind: 'not_installed' } : schemaInstalled,
      'preview.guest-test-scope': schemaInstalled,
    },
    [],
    catalogSearchSourceAttestation,
  );
  const emptySection = { layers: [], schemaVersion: 1 } as const;
  const configurationReads: string[] = [];
  const configuration = {
    loadActive: () => Effect.succeed(Option.some({ generation: 1, revisionId: liveRevisionId })),
    loadHead: () => Effect.succeed({ activeGeneration: 1, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
    loadRetirements: () => Effect.succeed([]),
    loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
    loadSections: (selected: string) =>
      Effect.sync(() => {
        configurationReads.push(selected);
        return {
          lexicon: emptySection,
          merchandising: emptySection,
          options:
            selected === revisionId
              ? {
                  layers: [{ kind: 'TENANT' as const, options: { defaultSort: 'TITLE_ASC' as const } }],
                  schemaVersion: 1 as const,
                }
              : emptySection,
        };
      }),
  };
  const retailInput = {
    channel: 'B2C',
    evaluatedAt: DateTime.formatIso(now),
    evidenceRef: `v1:${'c'.repeat(64)}`,
    languageTag,
    marketId,
    nextApplicabilityBoundary: DateTime.formatIso(until),
    principalId: id('20'),
    retailProfileId: id('21'),
    sellingLegalEntityId: sellerId,
    storefrontAppId,
    storefrontApplicationId: id('0'),
    subject: { bindingId: id('22'), kind: 'RETAIL', profileId: id('21') },
    tenantId,
    visibility: 'PUBLIC',
  };
  const companyInput = {
    channel: 'B2B',
    evaluatedAt: DateTime.formatIso(now),
    evidenceRef: `v1:${'d'.repeat(64)}`,
    languageTag,
    marketId,
    materialBasis: {
      basisKey: digest,
      interval: { validUntil: DateTime.formatIso(until) },
      revisions: {
        marketAssociationId: 'association-1',
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: 'definition-1',
        registryOwnerRevision: 'registry-1',
      },
      storefrontApplicationId: id('0'),
      tuple: { ...tuple, channel: 'B2B' },
    },
    nextApplicabilityBoundary: DateTime.formatIso(until),
    principalId: id('23'),
    sellingLegalEntityId: sellerId,
    storefrontAppId,
    storefrontApplicationId: id('0'),
    subject: { counterpartyId, kind: 'COUNTERPARTY', profileId: id('24') },
    tenantId,
  };
  const retailer = yield* Schema.decodeUnknownEffect(SignedInStorefrontDiscoveryContextSchema)(retailInput);
  const retailAdmission = yield* Schema.decodeUnknownEffect(signedInStorefrontDiscoveryContextOperation.response)({
    context: retailInput,
    outcome: 'ADMITTED',
  });
  const companyAdmission = yield* Schema.decodeUnknownEffect(signedInStorefrontDiscoveryContextOperation.response)({
    context: companyInput,
    outcome: 'ADMITTED',
  });
  const admissionB = yield* Schema.decodeUnknownEffect(signedInStorefrontDiscoveryContextOperation.response)({
    context: {
      ...companyInput,
      principalId: id('91'),
      subject: { ...companyInput.subject, counterpartyId: companyBId, profileId: id('92') },
    },
    outcome: 'ADMITTED',
  });
  const disclosure = (request: SignedInDiscoveryDisclosureRequest) => {
    const context = {
      decisionPurpose: 'VISIBILITY',
      subject: {
        kind: 'IDENTIFIED',
        subject: {
          kind: 'RETAIL_CUSTOMER_PROFILE',
          profileRef: {
            moduleId: 'commerce.customer-context',
            resourceId: retailer.retailProfileId,
            resourceType: 'commerce.customer-context.retail-customer-profile',
            tenantId,
          },
        },
      },
      trustedContext: {
        channelRef: {
          moduleId: 'commerce.channel',
          resourceId: 'B2C',
          resourceType: 'commerce.channel.channel',
          tenantId,
        },
        commerceMarketRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: retailer.marketId,
          resourceType: 'commerce.market-catalog.market',
          tenantId,
        },
        operationTime: now,
        sellingLegalEntityRef: {
          moduleId: 'core.identity',
          resourceId: sellerId,
          resourceType: 'core.identity.legal-entity',
          tenantId,
        },
        storefrontRef: {
          moduleId: 'commerce.storefront-registry',
          resourceId: retailer.storefrontApplicationId,
          resourceType: 'commerce.storefront-registry.storefront-application',
          tenantId,
        },
        tenantId,
      },
    };
    const excluded = scenario.excludeProposedProduct === true ? [proposedProduct] : [];
    const included = request.productRefs.filter(
      ({ resourceId }) => !excluded.some((candidate) => candidate.resourceId === resourceId),
    );
    return Schema.decodeUnknownSync(Schema.toType(SignedInDiscoveryDisclosureResponseSchema))({
      admission: retailer,
      context,
      excludedProductRefs: excluded,
      inclusions: included.map((ref, index) => ({
        context,
        coverage: {
          context,
          productRef: ref,
          proof: {
            evidenceRef: {
              moduleId: 'commerce.assortment',
              resourceId: id(String(index + 6)),
              resourceType: 'commerce.assortment.decision-evidence',
              tenantId,
            },
            ownerModuleId: 'commerce.assortment',
          },
          state: 'ESTABLISHED' as const,
        },
        decision: 'INCLUDE' as const,
        productRef: ref,
      })),
      policyGeneration,
    });
  };
  const answers: ExecutionStandInAnswers<typeof calls> = {
    companyCoverage: (request) => {
      steps.push('companyCoverage');
      companyChecks.push({
        counterpartyId: request.counterpartyId,
        productIds: request.productRefs.map(({ resourceId }) => resourceId),
        proof: request.discoveryProof,
      });
      const at = now;
      return Effect.succeed({
        _tag: 'Ok',
        value: Schema.decodeUnknownSync(verifyCounterpartyDiscoveryCoverageOperation.response)({
          status: 'CURRENT',
          validFrom: DateTime.formatIso(at),
          validUntil: DateTime.formatIso(until),
        }),
      } as const);
    },
    disclosure: (request) => {
      if (!('discoveryProof' in request)) {
        return Effect.die('A signed-in preview must never disclose a Guest');
      }
      steps.push('disclosure');
      disclosed.push({
        productIds: request.productRefs.map(({ resourceId }) => resourceId),
        proof: request.discoveryProof,
      });
      return Effect.succeed({ _tag: 'Ok', value: disclosure(request) } as const);
    },
    guest: () => Effect.die('A signed-in preview must never admit the Guest'),
    signedIn: (request) => {
      steps.push('signedIn');
      if (scenario.denied === true) {
        return Effect.succeed({
          _tag: 'Ok',
          value: deniedAdmission,
        } as const);
      }
      if (request.channel === 'B2B' && request.discoveryProof === proofB) {
        return Effect.succeed({ _tag: 'Ok', value: admissionB } as const);
      }
      return Effect.succeed({
        _tag: 'Ok',
        value: audience === 'retail' && request.channel === 'B2C' ? retailAdmission : companyAdmission,
      } as const);
    },
  };
  const standIn = makeExecutionStandIn<PreviewReads, typeof calls>(calls, {
    answers,
    operationAt: now,
    services: () => ({
      configuration,
      directory: {
        lookup: (key) =>
          Effect.sync(() => {
            lookups.push('lookup');
            steps.push(`lookup:${key.channel}`);
            if (key.channel === 'B2B') {
              products = companies.get(key.counterpartyId) ?? [];
              if (products.length === 0) {
                return Option.none();
              }
            }
            return entry;
          }),
      },
      readPreviewProfile: () => Effect.succeed({ candidates: [], metrics: [] }),
      releasedPopulation: {
        read: () =>
          Effect.succeed(
            Option.some({
              indexedResourceIds: products.map(({ resourceId }) => resourceId),
              pin: {
                activeGenerationKey: generation.activeGenerationKey,
                activeRevision: generation.activeRevision,
                digest: 'v1:digest',
                documentCount: 2,
                invalidationRevision: generation.invalidationRevision,
                rebuildVersion: generation.rebuildVersion,
              },
              productRefs: products,
            }),
          ),
      },
      storefrontFence: {
        generations: () => Effect.die('A signed-in preview is never served on the fast path'),
        observe: () =>
          Effect.succeed({
            catalog: {
              fence: classification,
              impacts: null,
              incarnation: catalogBasis.incarnation,
              inventoryEpoch: catalogBasis.inventoryEpoch,
              nextBoundary: null,
              sourceEpoch: catalogBasis.sourceEpoch,
            },
            entry,
            generations: Option.none(),
            policyEpoch: Option.some(policyGeneration),
          }),
      },
    }),
  });
  const documents = new Map(
    yield* Effect.forEach(
      [...companies.values()].flatMap((refs) => refs.slice(0, 2).map((ref, index) => ({ index, ref }))),
      ({ index, ref }) =>
        Schema.decodeUnknownEffect(CoreSearchProjectionHitSchema)({
          archived: false,
          facets: [],
          metadata: mixedClassificationMetadata(index + 1),
          ref,
          title: 'Table',
        }).pipe(Effect.map((document) => [ref, document] as const)),
    ),
  );
  const core = CoreSearchStructuredStore.of({
    queryPage: (input, scope, constraint) =>
      Effect.gen(function* queryPage() {
        expect(scope).toBe(guestScope);
        steps.push('queryPage');
        requests.push(input);
        if (input.pageSize > 24) {
          return yield* Effect.die('unexpected page size');
        }
        const allowed = new Set(constraint?.resourceIds ?? products.map((product) => product.resourceId));
        const ref = products[(requests.length - 1) % 2];
        const document = ref === undefined ? undefined : documents.get(ref);
        if (ref === undefined || document === undefined) {
          return yield* Effect.die('No company product');
        }
        const hit = {
          codeMatches: [],
          document,
          key: { rowId: ref.resourceId },
          matchedMembers: [],
          pinned: false,
          protected: false,
        } satisfies CoreSearchStructuredHit;
        const hits = allowed.has(ref.resourceId)
          ? [input.include.adjustments === true ? { ...hit, adjustments: [] } : hit]
          : [];
        const basis = { activeRevision: '1', fingerprint, invalidationRevision: '0', scopeId: '1' };
        if (hits.length === 0) {
          return { basis, counts: [], hits, total: 0 };
        }
        return {
          basis,
          counts: [],
          hits,
          next: coreSearchStructuredCursorAfter(basis, hit.key),
          total: hits.length,
        };
      }),
    readFacetDictionary: () => Effect.die('Unexpected facet dictionary read'),
    retireGenerations: () => Effect.die('Unexpected retirement'),
  });
  const projection = CoreSearchProjectionStore.of({
    ...makeInMemoryCoreSearchProjectionStore([]),
    readGeneration: () => Effect.succeed(generation),
  });
  const intent = yield* decodeFullSearch({ languageTag, query: 'table' });
  const services: GuestPreviewServices<never, never> = {
    context: { call: standIn.call, scope: guestScope, transaction: standIn.transaction },
    resolveTerms: () =>
      Effect.sync(
        () =>
          ({
            analyzer: { capability: { kind: 'not_installed' } },
            metrics: {},
            protectedIdentityTerms: [],
          }) as const,
      ),
  };
  const run = (explain?: ReturnType<typeof productRef>, company = counterpartyId) =>
    Effect.scopedWith(
      Effect.fnUntraced(function* withPreviewKeys(keyScope: Scope.Scope) {
        const previewServices = yield* Layer.buildWithScope(
          Layer.mergeAll(capabilities, EffectiveConfigurationCacheLive, NodeCrypto.layer, previewKeysLayer),
          keyScope,
        );
        return yield* Effect.gen(function* runPreview() {
          const selection =
            audience === 'retail'
              ? { retail: { discoveryProof: retailProof, marketId } }
              : {
                  b2b: {
                    counterpartyId: company,
                    discoveryProof: company === companyBId ? proofB : companyProof,
                    marketId,
                  },
                };
          const other = scenario.edge === 'other';
          const selected =
            audience === 'b2b'
              ? { channel: 'B2B', counterpartyId: other ? companyBId : company, marketId }
              : { channel: 'B2C', marketId, retailProfileId: other ? id('99') : retailer.retailProfileId };
          const request = {
            audience: selected,
            executionNonce: company === companyBId ? id('93') : id('9'),
            intent,
            revisionId,
            storefrontAppId,
          };

          const question = yield* Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema)(
            explain === undefined ? request : { ...request, explain },
          );
          const target = yield* Schema.decodeUnknownEffect(GuestPreviewRequestSchema.fields.request)({
            ...question,
            ...selection,
          });
          const receipt = yield* issuePreviewAuthorization(question, staffScope, scenario.merchandisingRules === true);
          return yield* previewDiscovery(target, receipt, services);
        }).pipe(Effect.provideContext(previewServices));
      }),
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({
          COMMERCE_SEARCH_PREVIEW_KEYS: JSON.stringify([{ id: 'test', key: 'A'.repeat(43) }]),
        }),
      ),
      Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
      Effect.provideService(CoreSearchProjectionStore, projection),
      Effect.provideService(DiscoveryReadStores, DiscoveryReadStores.of({ forLane: () => Effect.succeed(core) })),
    );
  return { companyChecks, configurationReads, disclosed, lookups, requests, run, steps };
});

describe('signed-in real-customer configuration preview', () => {
  it.effect('previews as a real signed-in Retail shopper with Retail disclosure and no Guest fallback', () =>
    Effect.gen(function* retailPreview() {
      const test = yield* fixture();
      const result = yield* test.run();
      expect(result).toMatchObject({
        kind: 'comparison',
        live: { productRefs: [{ resourceId: liveProduct.resourceId }], total: 1 },
        proposed: { productRefs: [{ resourceId: proposedProduct.resourceId }], total: 1 },
      });
      expect(test.lookups).toHaveLength(3);
      expect(test.steps).toContain('lookup:B2C');
      expect(test.steps).toContain('signedIn');
      expect(test.steps).toContain('disclosure');
      expect(test.steps).not.toContain('guest');
      expect(test.steps).not.toContain('lookup:B2B');
      // The disclosure is asked for the signed-in Retail proof, never the Guest identity or staff authority.
      expect(test.disclosed.map(({ proof }) => proof)).toEqual([retailProof, retailProof, retailProof, retailProof]);
      expect(test.disclosed.every(({ productIds }) => productIds.length === 2)).toBe(true);
      // The active configuration is cached for the live side; the proposal is read for the exact draft and again
      // when the proposed side rechecks its release.
      expect(test.configurationReads).toEqual([liveRevisionId, revisionId, revisionId]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps a Product the Retail disclosure excludes out of the proposal page', () =>
    Effect.gen(function* excluded() {
      const test = yield* fixture({ excludeProposedProduct: true });
      const result = yield* test.run();
      expect(result).toMatchObject({
        kind: 'comparison',
        live: { productRefs: [{ resourceId: liveProduct.resourceId }] },
        proposed: { productRefs: [] },
      });
      expect(test.requests).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('accepts fresh owner proofs only for the exact staff-authorized profile or company', () =>
    Effect.gen(function* edgePreview() {
      for (const audience of ['retail', 'b2b'] as const) {
        const allowed = yield* fixture({ audience, edge: 'same' });
        expect(yield* allowed.run()).toMatchObject({
          kind: 'comparison',
          live: { productRefs: [{ resourceId: liveProduct.resourceId }] },
          proposed: { productRefs: [{ resourceId: proposedProduct.resourceId }] },
        });
        const refused = yield* fixture({ audience, edge: 'other' });
        expect(yield* Effect.flip(refused.run())).toBeInstanceOf(ReadPermissionDenied);
        expect(refused.requests).toEqual([]);
      }
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('adding another company’s private products changes neither page nor count for buyer A', () =>
    Effect.gen(function* isolated() {
      const alone = yield* fixture({ audience: 'b2b', edge: 'same' });
      const baseline = yield* alone.run();
      expect(baseline).toMatchObject({ live: { total: 1 }, proposed: { total: 1 } });
      const together = yield* fixture({ audience: 'b2b', companyB: true, edge: 'same' });
      const a = yield* together.run();
      expect(a).toEqual(baseline);
      // Strict wire encoding also excludes fields the preview does not publish (facets and suggestions).
      expect(encodePreview(a)).toBe(encodePreview(baseline));
      expect(together.companyChecks).toEqual(alone.companyChecks);
      // Same directory, same “table” query and title, but B's own receipt, proof and company key.
      const b = yield* together.run(undefined, companyBId);
      expect(b).toMatchObject({
        kind: 'comparison',
        live: { productRefs: [privateB[0]], total: 1 },
        proposed: { productRefs: [privateB[1]], total: 1 },
      });
      expect(together.companyChecks.at(-1)).toMatchObject({ counterpartyId: companyBId, proof: proofB });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('previews as a real signed-in business buyer only on the admitted company lane', () =>
    Effect.gen(function* companyPreview() {
      const test = yield* fixture({ audience: 'b2b' });
      const result = yield* test.run();
      expect(result).toMatchObject({
        kind: 'comparison',
        live: { productRefs: [{ resourceId: liveProduct.resourceId }], total: 1 },
        proposed: { productRefs: [{ resourceId: proposedProduct.resourceId }], total: 1 },
      });
      expect(test.steps.filter((step) => step === 'lookup:B2B')).toHaveLength(3);
      expect(test.steps).toContain('companyCoverage');
      expect(test.companyChecks.every(({ counterpartyId: checked }) => checked === counterpartyId)).toBe(true);
      expect(test.companyChecks.every(({ proof }) => proof === companyProof)).toBe(true);
      expect(test.steps).not.toContain('disclosure');
      expect(test.steps).not.toContain('guest');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'explains a signed-in Product from the posted pages and names rules only when the staff may manage them',
    () =>
      Effect.gen(function* explain() {
        const withoutRules = yield* fixture({ merchandisingRules: false });
        const shown = yield* withoutRules.run(liveProduct);
        expect(shown).toEqual({
          kind: 'explanation',
          live: {
            kind: 'in_answer',
            matches: [],
            pinned: false,
            position: 1,
          },
          proposed: { kind: 'not_in_answer' },
        });
        expect(withoutRules.requests.every(({ include }) => !('adjustments' in include))).toBe(true);
        const withRules = yield* fixture({ merchandisingRules: true });
        yield* withRules.run(liveProduct);
        expect(withRules.requests.every(({ include }) => 'adjustments' in include)).toBe(true);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses a denied or revoked real customer proof without a Guest answer or query plan', () =>
    Effect.gen(function* denied() {
      for (const audience of ['retail', 'b2b'] as const) {
        const test = yield* fixture({ audience, denied: true });
        const failure = yield* Effect.flip(test.run());
        expect(failure).toBeInstanceOf(ReadPermissionDenied);
        expect(test.requests).toEqual([]);
        expect(test.lookups).toEqual([]);
        expect(test.steps).toEqual(['signedIn']);
      }
    }),
  );

  it.effect('refuses a signed-in selection when that owner contract is not installed before admitting anyone', () =>
    Effect.gen(function* unavailableCapability() {
      const retail = yield* fixture({ retailCapability: 'not_installed' });
      expect(yield* Effect.flip(retail.run())).toBeInstanceOf(QueryUnavailable);
      expect(retail.steps).toEqual([]);
      expect(retail.requests).toEqual([]);
      const b2b = yield* fixture({ audience: 'b2b', b2bCapability: 'not_installed' });
      expect(yield* Effect.flip(b2b.run())).toBeInstanceOf(QueryUnavailable);
      expect(b2b.steps).toEqual([]);
    }),
  );
});
