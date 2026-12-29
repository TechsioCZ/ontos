import { guestProductClassificationOperation } from '@app/catalog-selection-contracts/guest-product-classification';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { OperationalScope } from '@app/core-runtime';
import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { applicabilityBindingDetailRead } from '../../src/api/applicability-binding-detail.read.ts';
import { closedAssortmentBoundaryDetailRead } from '../../src/api/closed-assortment-boundary-detail.read.ts';
import { ruleRevisionDetailRead } from '../../src/api/rule-revision-detail.read.ts';
import { stableRuleDetailRead } from '../../src/api/stable-rule-detail.read.ts';
import {
  AssortmentDecisionEvidenceSchema,
  AssortmentVisibilityRequestSchema,
  AssortmentPurchaseRequestSchema,
} from '../../shared/domain/decision-contracts.ts';
import {
  AssortmentConfigurationRequestSchema,
  AssortmentDecisionExplanationRequestSchema,
  AssortmentConfigurationResponseSchema,
} from '../../shared/domain/governed-read-contracts.ts';
import {
  AssortmentPolicyPersistenceUnavailable,
  AssortmentPolicyTargetInvariant,
} from '../../shared/domain/policy-errors.ts';
import { assortmentConfigurationReadService } from '../../src/services/governed-configuration-read.service.ts';
import { importSymmyRuleAction } from '../../src/actions/import-symmy-rule.action.ts';
import { setSourceProductVisibilityAction } from '../../src/actions/set-source-product-visibility.action.ts';
import {
  assortmentDiscoveryRequirements,
  discoveryDisclosureRequirementKeys,
} from '../../src/adapters/discovery-disclosure-calls.ts';
import { admitPurchaseCandidateRead } from '../../src/api/admit-purchase-candidate.read.ts';
import { configurationRead } from '../../src/api/configuration.read.ts';
import { decideGuestDiscoveryNowRead } from '../../src/api/decide-guest-discovery-now.read.ts';
import { decisionExplanationRead } from '../../src/api/decision-explanation.read.ts';
import { discoveryDisclosureRead } from '../../src/api/discovery-disclosure.read.ts';
import { issuePurchaseEligibilityRead } from '../../src/api/issue-purchase-eligibility.read.ts';
import { publicationDisclosureRead } from '../../src/api/publication-disclosure.read.ts';
import { purchaseRead } from '../../src/api/purchase.read.ts';
import { storefrontPurchaseEligibilityRead } from '../../src/api/storefront-purchase-eligibility.read.ts';
import { visibilityRead } from '../../src/api/visibility.read.ts';
import { verifyCounterpartyDiscoveryCoverageRead } from '../../src/api/verify-counterparty-discovery-coverage.read.ts';
import { verifyGuestDiscoveryCoverageRead } from '../../src/api/verify-guest-discovery-coverage.read.ts';
import { sealCounterpartyDiscoveryCoverageRead } from '../../src/api/seal-counterparty-discovery-coverage.read.ts';
import { verifyPurchaseEvidenceRead } from '../../src/api/verify-purchase-evidence.read.ts';
import { sealGuestDiscoveryCoverageRead } from '../../src/api/seal-guest-discovery-coverage.read.ts';
import { storefrontDefaultsRead } from '../../src/api/storefront-defaults.read.ts';
import { storefrontProductListingRead } from '../../src/api/storefront-product-listing.read.ts';
import { storefrontProductVisibilityRead } from '../../src/api/storefront-product-visibility.read.ts';
import { assortmentDecisionExplanationReadService } from '../../src/services/decision-explanation-read.service.ts';
import { assortmentManifest } from '../../vertical.manifest.ts';
import { assortmentRegistration } from '../../vertical.registration.ts';
import { getVerticalRuntimeReads } from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const scope = {
  authContextRef: 'governed-read-test',
  authMethod: 'session',
  correlationId: 'governed-read-test',
  legalEntityId,
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId,
} satisfies OperationalScope;
const ref = (moduleId: string, resourceType: string, resourceId: string, ownerTenant = tenantId) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: ownerTenant,
});
const channelRef = ref('commerce.channel', 'commerce.channel.channel', 'channel-1');
const sellingLegalEntityRef = ref('party.registry', 'party.registry.legal-entity', legalEntityId);
const productRef = ref('catalog.owner', 'catalog.owner.product', 'product-1');
const profileRef = ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', 'profile-1');
const request = Schema.decodeUnknownSync(AssortmentVisibilityRequestSchema)({
  decisionPurpose: 'VISIBILITY',
  productRef,
  subject: { kind: 'IDENTIFIED', subject: { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef } },
  trustedContext: {
    channelRef,
    operationTime: '2026-09-23T09:00:00.000Z',
    sellingLegalEntityRef,
    tenantId,
  },
});
const evidence = Schema.decodeUnknownSync(AssortmentDecisionEvidenceSchema)({
  factCurrentness: [],
  operationTime: '2026-09-23T09:00:00.000Z',
  setCompleteness: [],
  subject: request.subject,
  target: { kind: 'PRODUCT', productRef },
  trustedContext: {
    channelRef,
    operationTime: '2026-09-23T09:00:00.000Z',
    sellingLegalEntityRef,
    tenantId,
  },
});
const evidenceRef = ref('commerce.assortment', 'commerce.assortment.decision-evidence', 'evidence-1');
const explanationRequest = Schema.decodeUnknownSync(AssortmentDecisionExplanationRequestSchema)({
  evidenceRef: { evidenceRef, ownerModuleId: 'commerce.assortment' },
  request: {
    decisionPurpose: 'VISIBILITY',
    productRef,
    subject: { kind: 'IDENTIFIED', subject: { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef } },
    trustedContext: {
      channelRef,
      operationTime: '2026-09-23T09:00:00.000Z',
      sellingLegalEntityRef,
      tenantId,
    },
  },
});

it.effect('requires one exact owner resource and trusted tenant for configuration reads', () =>
  Effect.gen(function* exactConfigurationResource() {
    const configRequest = yield* Schema.decodeUnknownEffect(AssortmentConfigurationRequestSchema)({
      resource: ref('commerce.assortment', 'commerce.assortment.rule-revision', 'revision-1'),
    });
    expect(configRequest.resource.resourceType).toStrictEqual('commerce.assortment.rule-revision');
    expect(
      Schema.is(AssortmentConfigurationRequestSchema)({
        resource: ref('commerce.assortment', 'commerce.assortment.admission-set-entry', 'entry-1'),
      }),
    ).toStrictEqual(false);
    const service = assortmentConfigurationReadService(
      {
        resolve: () =>
          Effect.succeed(
            Schema.decodeUnknownSync(AssortmentConfigurationResponseSchema)({
              configuration: {
                kind: 'REVISION' as const,
                value: {
                  createdAt: '2026-09-23T09:00:00.000Z',
                  decisionPurpose: 'PURCHASE' as const,
                  effect: 'ALLOW' as const,
                  meaningFingerprint: 'a'.repeat(64),
                  revision: {
                    ownerModuleId: 'commerce.assortment',
                    revision: '1',
                    sourceRef: ref('commerce.assortment', 'commerce.assortment.rule-revision', 'revision-1'),
                  },
                  selector: { kind: 'ALL' as const },
                },
              },
            }),
          ),
      },
      scope,
    );
    const result = yield* service.read(configRequest);
    expect(result.configuration.kind).toStrictEqual('REVISION');
    const foreignRequest = yield* Schema.decodeUnknownEffect(AssortmentConfigurationRequestSchema)({
      resource: ref(
        'commerce.assortment',
        'commerce.assortment.rule-revision',
        'revision-foreign',
        '90000000-0000-4000-8000-000000000009',
      ),
    });
    const foreignError = yield* Effect.flip(service.read(foreignRequest));
    expect(Schema.is(AssortmentPolicyPersistenceUnavailable)(foreignError)).toStrictEqual(true);
  }),
);

it('publishes exactly the governed Assortment reads, seller-scoped except the publication read', () => {
  const reads = [
    applicabilityBindingDetailRead,
    closedAssortmentBoundaryDetailRead,
    admitPurchaseCandidateRead,
    configurationRead,
    decideGuestDiscoveryNowRead,
    decisionExplanationRead,
    discoveryDisclosureRead,
    issuePurchaseEligibilityRead,
    publicationDisclosureRead,
    purchaseRead,
    ruleRevisionDetailRead,
    sealCounterpartyDiscoveryCoverageRead,
    sealGuestDiscoveryCoverageRead,
    stableRuleDetailRead,
    storefrontDefaultsRead,
    storefrontProductListingRead,
    storefrontProductVisibilityRead,
    storefrontPurchaseEligibilityRead,
    verifyCounterpartyDiscoveryCoverageRead,
    verifyGuestDiscoveryCoverageRead,
    verifyPurchaseEvidenceRead,
    visibilityRead,
  ];
  // Exactly these reads, in this order, are what the governed runtime registers.
  expect(getVerticalRuntimeReads(assortmentRegistration)).toStrictEqual(reads);
  expect(reads.map(({ descriptor }) => [descriptor.readKey, descriptor.legalEntityScope])).toStrictEqual(
    [
      'commerce.assortment.api.applicability-binding-detail',
      'commerce.assortment.api.closed-assortment-boundary-detail',
      'commerce.assortment.api.admit-purchase-candidate',
      'commerce.assortment.api.configuration',
      'commerce.assortment.api.decide-guest-discovery-now',
      'commerce.assortment.api.decision-explanation',
      'commerce.assortment.api.discovery-disclosure',
      'commerce.assortment.api.issue-purchase-eligibility',
      'commerce.assortment.api.publication-disclosure',
      'commerce.assortment.api.purchase',
      'commerce.assortment.api.rule-revision-detail',
      'commerce.assortment.api.seal-counterparty-discovery-coverage',
      'commerce.assortment.api.seal-guest-discovery-coverage',
      'commerce.assortment.api.stable-rule-detail',
      'commerce.assortment.api.storefront-defaults',
      'commerce.assortment.api.storefront-product-listing',
      'commerce.assortment.api.storefront-product-visibility',
      'commerce.assortment.api.storefront-purchase-eligibility',
      'commerce.assortment.api.verify-counterparty-discovery-coverage',
      'commerce.assortment.api.verify-guest-discovery-coverage',
      'commerce.assortment.api.verify-purchase-evidence',
      'commerce.assortment.api.visibility',
    ].map((readKey) => [
      readKey,
      // A sitemap spans every seller of a Storefront, so only the publication read is Tenant-scoped.
      readKey === 'commerce.assortment.api.publication-disclosure' ? 'forbidden' : 'required',
    ]),
  );
  const { api, operationContracts } = assortmentManifest.publicSurface;
  expect(Object.keys(api)).toStrictEqual([
    'admit-purchase-candidate',
    'applicability-binding-detail',
    'closed-assortment-boundary-detail',
    'configuration',
    'decide-guest-discovery-now',
    'decision-explanation',
    'discovery-disclosure',
    'import-symmy-rule-action',
    'issue-purchase-eligibility',
    // Demo divergence: the demo's owner Action approvals (0d392e6f2c).
    'owner-action-approvals',
    'publication-disclosure',
    'purchase',
    'rule-revision-detail',
    'seal-counterparty-discovery-coverage',
    'seal-guest-discovery-coverage',
    'set-source-product-visibility-action',
    'stable-rule-detail',
    'storefront-defaults',
    'storefront-product-listing',
    'storefront-product-visibility',
    'storefront-purchase-eligibility',
    'verify-counterparty-discovery-coverage',
    'verify-guest-discovery-coverage',
    'verify-purchase-evidence',
    'visibility',
  ]);
  expect(operationContracts.map(({ apiKey, registration }) => [apiKey, registration])).toStrictEqual([
    ['applicability-binding-detail', applicabilityBindingDetailRead],
    ['closed-assortment-boundary-detail', closedAssortmentBoundaryDetailRead],
    ['decide-guest-discovery-now', decideGuestDiscoveryNowRead],
    ['admit-purchase-candidate', admitPurchaseCandidateRead],
    ['discovery-disclosure', discoveryDisclosureRead],
    ['import-symmy-rule-action', importSymmyRuleAction],
    ['issue-purchase-eligibility', issuePurchaseEligibilityRead],
    ['publication-disclosure', publicationDisclosureRead],
    ['rule-revision-detail', ruleRevisionDetailRead],
    ['seal-counterparty-discovery-coverage', sealCounterpartyDiscoveryCoverageRead],
    ['seal-guest-discovery-coverage', sealGuestDiscoveryCoverageRead],
    ['stable-rule-detail', stableRuleDetailRead],
    ['storefront-defaults', storefrontDefaultsRead],
    ['set-source-product-visibility-action', setSourceProductVisibilityAction],
    ['storefront-product-listing', storefrontProductListingRead],
    ['storefront-product-visibility', storefrontProductVisibilityRead],
    ['storefront-purchase-eligibility', storefrontPurchaseEligibilityRead],
    ['verify-counterparty-discovery-coverage', verifyCounterpartyDiscoveryCoverageRead],
    ['verify-guest-discovery-coverage', verifyGuestDiscoveryCoverageRead],
    ['verify-purchase-evidence', verifyPurchaseEvidenceRead],
  ]);
});

it('declares the discovery-disclosure owner requirements outside the read, classification first', () => {
  const disclosureEntrypoint = 'commerce.assortment.api.discovery-disclosure';
  expect(assortmentDiscoveryRequirements).toStrictEqual([
    {
      callers: [{ kind: 'person', legalEntityScope: 'subject' }],
      condition: 'commerce.assortment.condition.discovery-requires-classification',
      entrypointKey: disclosureEntrypoint,
      evidence: ['commerce.catalog.evidence.discovery.product-classification-current'],
      key: 'commerce.assortment.requirement.guest-catalog-classification',
      provider: guestProductClassificationOperation.provider,
    },
    {
      callers: [{ kind: 'person', legalEntityScope: 'subject' }],
      condition: 'commerce.assortment.condition.guest-discovery-disclosure',
      entrypointKey: disclosureEntrypoint,
      evidence: ['commerce.customer-context.evidence.discovery.selection-current'],
      key: 'commerce.assortment.requirement.guest-discovery-admission',
      provider: guestStorefrontDiscoveryContextOperation.provider,
    },
    {
      callers: [{ kind: 'person', legalEntityScope: 'subject' }],
      condition: 'commerce.assortment.condition.signed-in-discovery-disclosure',
      entrypointKey: disclosureEntrypoint,
      evidence: ['commerce.customer-context.evidence.discovery.signed-in-selection-current'],
      key: 'commerce.assortment.requirement.signed-in-discovery-admission',
      provider: signedInStorefrontDiscoveryContextOperation.provider,
    },
  ]);
  expect(assortmentDiscoveryRequirements.map(({ key }) => key)).toStrictEqual(
    Object.values(discoveryDisclosureRequirementKeys),
  );
  const { operations } = assortmentManifest.requirements;
  expect(
    assortmentDiscoveryRequirements.every((requirement) =>
      operations.some(
        ({ entrypointKey, key }) => key === requirement.key && entrypointKey === requirement.entrypointKey,
      ),
    ),
  ).toBe(true);
});

it.effect('resolves protected explanation only from owner-loaded exact evidence', () =>
  Effect.gen(function* exactEvidence() {
    const service = assortmentDecisionExplanationReadService(scope, () =>
      Effect.succeed({ evidence, outcome: 'ELIGIBLE' as const, request }),
    );
    const result = yield* service.explain(explanationRequest);
    expect(result.outcome).toStrictEqual('ELIGIBLE');
    expect(result.evidence.target).toStrictEqual(evidence.target);
  }),
);

it.effect('rejects forged, cross-tenant, and wrong-request explanation inputs', () =>
  Effect.gen(function* rejectsForgedEvidence() {
    const service = assortmentDecisionExplanationReadService(scope, () =>
      Effect.succeed({ evidence, outcome: 'ELIGIBLE' as const, request }),
    );
    const foreignReference = yield* Schema.decodeUnknownEffect(AssortmentDecisionExplanationRequestSchema)({
      evidenceRef: {
        evidenceRef: ref(
          'commerce.assortment',
          'commerce.assortment.decision-evidence',
          'evidence-foreign',
          '90000000-0000-4000-8000-000000000009',
        ),
        ownerModuleId: 'commerce.assortment',
      },
      request: {
        decisionPurpose: 'VISIBILITY',
        productRef,
        subject: { kind: 'IDENTIFIED', subject: { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef } },
        trustedContext: {
          channelRef,
          operationTime: '2026-09-23T09:00:00.000Z',
          sellingLegalEntityRef,
          tenantId,
        },
      },
    });
    const foreignError = yield* Effect.flip(service.explain(foreignReference));
    expect(Schema.is(AssortmentPolicyTargetInvariant)(foreignError)).toStrictEqual(true);
    const wrongRequest = yield* Schema.decodeUnknownEffect(AssortmentDecisionExplanationRequestSchema)({
      evidenceRef: { evidenceRef, ownerModuleId: 'commerce.assortment' },
      request: {
        decisionPurpose: 'VISIBILITY',
        productRef: ref('catalog.owner', 'catalog.owner.product', 'product-2'),
        subject: { kind: 'IDENTIFIED', subject: { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef } },
        trustedContext: {
          channelRef,
          operationTime: '2026-09-23T09:00:00.000Z',
          sellingLegalEntityRef,
          tenantId,
        },
      },
    });
    const wrongError = yield* Effect.flip(service.explain(wrongRequest));
    expect(Schema.is(AssortmentPolicyTargetInvariant)(wrongError)).toStrictEqual(true);
  }),
);

it.effect('keeps explanation bound to the stored component role as well as its selection', () =>
  Effect.gen(function* explainsComponentIdentity() {
    const componentRequest = yield* Schema.decodeUnknownEffect(AssortmentPurchaseRequestSchema)({
      constituent: {
        catalogSelection: {
          configuration: { kind: 'NONE' },
          productRef,
          variantKind: 'ATOMIC',
          variantRef: ref('catalog.owner', 'catalog.variant', 'component-1'),
        },
        role: 'REQUIRED_COMPONENT',
      },
      decisionPurpose: 'PURCHASE',
      subject: request.subject,
      trustedContext: {
        ...request.trustedContext,
        operationTime: '2026-09-23T09:00:00.000Z',
      },
    });
    const componentEvidence = {
      ...evidence,
      target: { kind: 'CATALOG_SELECTION' as const, selection: componentRequest.constituent.catalogSelection },
    };
    const service = assortmentDecisionExplanationReadService(scope, () =>
      Effect.succeed({
        evidence: componentEvidence,
        outcome: 'ELIGIBLE',
        request: componentRequest,
      }),
    );
    const input = { evidenceRef: explanationRequest.evidenceRef, request: componentRequest };
    expect((yield* service.explain(input)).outcome).toBe('ELIGIBLE');
    const forged = {
      ...input,
      request: { ...componentRequest, constituent: { ...componentRequest.constituent, role: 'TOP_LEVEL' as const } },
    };
    const refused = yield* Effect.exit(service.explain(forged));
    expect(Exit.isFailure(refused)).toBe(true);
  }),
);
