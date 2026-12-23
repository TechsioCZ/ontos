import { createHash, randomUUID } from 'node:crypto';

import {
  executeCreateApplicabilityBindingWithAuthorization,
  executeCreateRuleRevisionWithAuthorization,
  executeCreateRuleWithAuthorization,
  executeReplaceApplicabilityBindingWithAuthorization,
} from '@app/assortment/api/client';
import {
  executeAssociateStorefrontWithAuthorization,
  executeCreateMarketWithAuthorization,
  executeSuspendMarketWithAuthorization,
} from '@app/commerce-market-catalog/api/client';
import { DateTime, Effect, Redacted, Schema } from 'effect';

import {
  CreateApplicabilityBindingPayloadSchema,
  CreateApplicabilityBindingResultSchema,
} from '../../../verticals/assortment/shared/actions/create-applicability-binding.ts';
import {
  CreateRulePayloadSchema,
  CreateRuleResultSchema,
} from '../../../verticals/assortment/shared/actions/create-rule.ts';
import {
  CreateRuleRevisionPayloadSchema,
  CreateRuleRevisionResultSchema,
} from '../../../verticals/assortment/shared/actions/create-rule-revision.ts';
import {
  ReplaceApplicabilityBindingPayloadSchema,
  ReplaceApplicabilityBindingResultSchema,
} from '../../../verticals/assortment/shared/actions/replace-applicability-binding.ts';
import { assortmentMeaningFingerprint } from '../../../verticals/assortment/shared/domain/policy-fingerprint.ts';
import {
  ASSORTMENT_CANONICAL_REFERENCES,
  isCanonicalAssortmentOwnerId,
} from '../../../verticals/assortment/shared/domain/canonical-references.ts';
import { ACTION_GATEWAY_AUDIENCE as assortment } from '../../../verticals/assortment/src/api/action-gateway.ts';
import { AssociateStorefrontResultSchema } from '../../../verticals/commerce-market-catalog/shared/actions/associate-storefront.ts';
import { CreateMarketResultSchema } from '../../../verticals/commerce-market-catalog/shared/actions/create-market.ts';
import { SuspendMarketResultSchema } from '../../../verticals/commerce-market-catalog/shared/actions/suspend-market.ts';
import { ACTION_GATEWAY_AUDIENCE as marketCatalog } from '../../../verticals/commerce-market-catalog/src/api/action-gateway.ts';
import {
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryMaximumCorpus,
  discoveryRankingCorpus,
} from './commerce-search-discovery-expected.mts';
import { expectDiscoveryLateAllowDenial, runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

type PolicyOwner = typeof assortment | typeof marketCatalog;

interface DiscoveryScopeInput {
  readonly compositionRevision: string;
  readonly legalEntityId: string;
  readonly ownerBaseUrl: (appId: PolicyOwner) => string | URL;
  readonly signBuyer: (audience: PolicyOwner, legalEntity: boolean) => Effect.Effect<Redacted.Redacted, unknown>;
  readonly storefrontAppId: string;
  readonly storefrontRegistrationId: string;
  readonly tenantId: string;
}

interface LinkPolicyInput extends DiscoveryScopeInput {
  readonly deniedProductId: string;
  readonly hiddenProductId: string;
  readonly permittedProductId: string;
}

interface DiscoveryPolicyInput extends LinkPolicyInput {
  readonly limitProductIds: readonly string[];
  readonly maximumProductIds: readonly string[];
  readonly rankingProductIds: readonly string[];
  readonly retailProfileId: string;
}

interface DiscoverySecondPolicyInput extends DiscoveryScopeInput {
  readonly probe?: string;
  readonly productIds: readonly [string, string];
}

const reason = 'D24 Guest Czech Mug discovery';
const { languageTag } = discoveryExpectedFacts['guest-czech-mug'][1].intent;

const ChannelSchema = Schema.Literals(['B2C', 'B2B']);
type Channel = typeof ChannelSchema.Type;
const preparePolicy = Effect.fnUntraced(function* preparePolicy(
  input: DiscoveryScopeInput,
  productIds: readonly string[],
  channels: readonly [Channel, ...Channel[]] = ['B2C'],
) {
  const { storefrontRegistrationId, tenantId } = input;
  // Each Action consumes a new assertion. Only Rule and Revision creation runs without a selected Legal Entity.
  const invocation = Effect.fnUntraced(function* authorize(owner: PolicyOwner, legalEntity: boolean) {
    const authorization = yield* input
      .signBuyer(owner, legalEntity)
      .pipe(Effect.mapError(() => new Error(`Discovery fixture ${owner}: buyer authorization unavailable`)));
    const options = {
      baseUrl: input.ownerBaseUrl(owner),
      compositionRevision: input.compositionRevision,
      idempotencyKey: randomUUID(),
    };
    return [Redacted.value(authorization), randomUUID(), options] as const;
  });

  const sellingLegalEntityRef = {
    moduleId: 'core.identity',
    resourceId: input.legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  } as const;
  const startsAt = yield* DateTime.now;
  const marketId = randomUUID();
  const market = yield* runDiscoveryOwnerAction(
    'create-market',
    CreateMarketResultSchema,
    executeCreateMarketWithAuthorization(
      {
        channels,
        effectivePeriod: { startsAt },
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        lifecycle: 'ACTIVE',
        marketCode: `D24-CZ-${createHash('sha256').update(input.storefrontAppId).digest('hex').slice(0, 32).toUpperCase()}`,
        marketId,
        purpose: reason,
        reason,
        sellingLegalEntityRef,
        supportedLocales: [languageTag, discoveryEnglish.languageTag],
      },
      ...(yield* invocation(marketCatalog, true)),
    ),
  );
  if (!market.created || market.marketRef.tenantId !== tenantId || market.marketRef.resourceId !== marketId) {
    return yield* Effect.fail(new Error('Discovery fixture create-market: unexpected Market receipt'));
  }

  const provenanceRef = `fixture:guest-czech-mug:1:${market.marketRef.resourceId}`;
  const associate = Effect.fnUntraced(function* associate(channel: Channel) {
    const associationId = randomUUID();
    const association = yield* runDiscoveryOwnerAction(
      'associate-storefront',
      AssociateStorefrontResultSchema,
      executeAssociateStorefrontWithAuthorization(
        {
          associationId,
          channel,
          effectivePeriod: { startsAt },
          expectedMarketDefinitionRevisionRef: market.definitionRevisionRef,
          marketRef: market.marketRef,
          provenance: { kind: 'CONFIGURATION_ACTION', reference: provenanceRef },
          reason,
          sellingLegalEntityRef,
          storefrontRef: { appId: input.storefrontAppId, tenantId },
        },
        ...(yield* invocation(marketCatalog, true)),
      ),
    );
    if (
      !association.changed ||
      association.revision !== 1 ||
      association.associationRef.resourceId !== associationId ||
      association.marketRef.tenantId !== tenantId ||
      association.marketRef.resourceId !== marketId
    ) {
      return yield* Effect.fail(new Error('Discovery fixture associate-storefront: unexpected association receipt'));
    }
    return { association, associationId };
  });
  const [firstChannel, ...otherChannels] = channels;
  const { association, associationId } = yield* associate(firstChannel);
  const otherAssociations: string[] = [];
  for (const channel of otherChannels) {
    otherAssociations.push((yield* associate(channel)).associationId);
  }

  // Market associates the app slug; Assortment verifies the Registry UUID behind that slug.
  const scopeOf = (channel: Channel) => ({
    channelRef: { ...ASSORTMENT_CANONICAL_REFERENCES.channel, resourceId: channel, tenantId },
    commerceMarketRef: association.marketRef,
    sellingLegalEntityRef,
    storefrontRef: { ...ASSORTMENT_CANONICAL_REFERENCES.storefront, resourceId: storefrontRegistrationId, tenantId },
  });
  const commercialScope = {
    channelRef: { ...ASSORTMENT_CANONICAL_REFERENCES.channel, resourceId: firstChannel, tenantId },
    commerceMarketRef: association.marketRef,
    sellingLegalEntityRef,
    storefrontRef: { ...ASSORTMENT_CANONICAL_REFERENCES.storefront, resourceId: storefrontRegistrationId, tenantId },
  };
  const productSelector = (productId: string) =>
    ({
      kind: 'PRODUCT',
      productRef: { ...ASSORTMENT_CANONICAL_REFERENCES.product, resourceId: productId, tenantId },
    }) as const;
  const identities = new Set<string>([
    ...productIds,
    storefrontRegistrationId,
    tenantId,
    input.legalEntityId,
    marketId,
    associationId,
    ...otherAssociations,
    market.definitionRevisionRef.resourceId,
  ]);
  const claimIdentity = (id: string) => {
    if (identities.has(id)) {
      return false;
    }
    identities.add(id);
    return true;
  };
  const bindVisibility = Effect.fnUntraced(function* bindVisibility(
    productId: string,
    effect: 'ALLOW' | 'DENY',
    stableCode?: string,
    retailProfileId?: string,
    company?: { readonly channel: Channel; readonly counterpartyId?: string },
  ) {
    const rulePayload = yield* Schema.decodeEffect(CreateRulePayloadSchema)({
      effect,
      provenanceRef,
      purpose: 'VISIBILITY',
      reason,
      selector: productSelector(productId),
      stableCode: stableCode ?? `d24-${marketId}-${productId}`,
    });
    const rule = yield* runDiscoveryOwnerAction(
      'create-rule',
      CreateRuleResultSchema,
      executeCreateRuleWithAuthorization(rulePayload, ...(yield* invocation(assortment, false))),
    );
    if (
      !rule.created ||
      rule.stableRuleRef.tenantId !== tenantId ||
      rule.initialRuleRevisionRef.revision !== '1' ||
      rule.initialRuleRevisionRef.sourceRef.tenantId !== tenantId
    ) {
      return yield* Effect.fail(new Error(`Discovery fixture create-rule: missing committed ${effect} Rule receipt`));
    }
    if (
      !claimIdentity(rule.stableRuleRef.resourceId) ||
      !claimIdentity(rule.initialRuleRevisionRef.sourceRef.resourceId)
    ) {
      return yield* Effect.fail(new Error('Discovery fixture Assortment returned duplicate policy receipts'));
    }
    const counterpartyAudience =
      company?.counterpartyId === undefined
        ? undefined
        : ({
            kind: 'SUBJECT',
            subject: {
              counterpartyRef: {
                moduleId: 'party.registry',
                resourceId: company.counterpartyId,
                resourceType: 'party.registry.counterparty',
                tenantId,
              },
              kind: 'COUNTERPARTY',
            },
          } as const);
    const bindingPayload = yield* Schema.decodeEffect(CreateApplicabilityBindingPayloadSchema)({
      audience:
        counterpartyAudience ??
        (retailProfileId === undefined
          ? { kind: 'SHARED' }
          : {
              kind: 'SUBJECT',
              subject: {
                kind: 'RETAIL_CUSTOMER_PROFILE',
                profileRef: {
                  moduleId: 'commerce.customer-context',
                  resourceId: retailProfileId,
                  resourceType: 'commerce.customer-context.retail-customer-profile',
                  tenantId,
                },
              },
            }),
      commercialScope: company === undefined ? commercialScope : scopeOf(company.channel),
      effectiveFrom: DateTime.formatIso(startsAt),
      provenanceRef,
      reason,
      ruleRevisionRef: rule.initialRuleRevisionRef,
    });
    const binding = yield* runDiscoveryOwnerAction(
      'create-applicability-binding',
      CreateApplicabilityBindingResultSchema,
      executeCreateApplicabilityBindingWithAuthorization(bindingPayload, ...(yield* invocation(assortment, true))),
    );
    if (!binding.created || binding.applicabilityBindingRef.tenantId !== tenantId) {
      return yield* Effect.fail(
        new Error(`Discovery fixture create-applicability-binding: missing committed ${effect} Binding receipt`),
      );
    }
    if (!claimIdentity(binding.applicabilityBindingRef.resourceId)) {
      return yield* Effect.fail(new Error('Discovery fixture Assortment returned duplicate policy receipts'));
    }
    return { binding, rule, scope: bindingPayload.commercialScope };
  });

  const revocation = (permittedProductId: string, permitted: Effect.Success<ReturnType<typeof bindVisibility>>) =>
    Effect.cached(
      Effect.gen(function* revokeVisibility() {
        const revisionPayload = yield* Schema.decodeEffect(CreateRuleRevisionPayloadSchema)({
          effect: 'DENY',
          expectedLatestRevision: 1,
          provenanceRef,
          purpose: 'VISIBILITY',
          reason,
          selector: productSelector(permittedProductId),
          stableRuleRef: permitted.rule.stableRuleRef,
        });
        const revision = yield* runDiscoveryOwnerAction(
          'create-rule-revision',
          CreateRuleRevisionResultSchema,
          executeCreateRuleRevisionWithAuthorization(revisionPayload, ...(yield* invocation(assortment, false))),
        );
        const { ruleRevisionRef } = revision;
        if (
          !revision.created ||
          revision.revisionNumber !== 2 ||
          ruleRevisionRef.revision !== '2' ||
          ruleRevisionRef.sourceRef.tenantId !== tenantId ||
          !claimIdentity(ruleRevisionRef.sourceRef.resourceId)
        ) {
          return yield* Effect.fail(
            new Error('Discovery fixture create-rule-revision: unexpected DENY Revision receipt'),
          );
        }
        const effectiveAt = DateTime.formatIso(yield* DateTime.now);
        const existingBindingRef = permitted.binding.applicabilityBindingRef;
        const replacementPayload = yield* Schema.decodeEffect(ReplaceApplicabilityBindingPayloadSchema)({
          effectiveAt,
          existingBindingRef,
          expectedExistingBasisFingerprint: assortmentMeaningFingerprint({
            bindingKind: 'SHARED',
            channelResourceId: permitted.scope.channelRef.resourceId,
            customerGroupResourceId: null,
            effectiveFrom: DateTime.formatIso(startsAt),
            marketResourceId: commercialScope.commerceMarketRef.resourceId,
            ruleRevisionId: permitted.rule.initialRuleRevisionRef.sourceRef.resourceId,
            storefrontResourceId: storefrontRegistrationId,
            subjectKind: null,
            subjectResourceId: null,
          }),
          proposedAudience: { kind: 'SHARED' },
          proposedCommercialScope: permitted.scope,
          proposedEffectiveFrom: effectiveAt,
          proposedRuleRevisionRef: ruleRevisionRef,
          provenanceRef,
          reason,
        });
        const lateAllowPayload = {
          ...replacementPayload,
          proposedRuleRevisionRef: permitted.rule.initialRuleRevisionRef,
        };
        const replacement = yield* runDiscoveryOwnerAction(
          'replace-applicability-binding',
          ReplaceApplicabilityBindingResultSchema,
          executeReplaceApplicabilityBindingWithAuthorization(
            replacementPayload,
            ...(yield* invocation(assortment, true)),
          ),
        );
        const { createdBindingRef, endedBindingRef } = replacement;
        if (
          !replacement.replaced ||
          endedBindingRef.tenantId !== tenantId ||
          endedBindingRef.resourceId !== existingBindingRef.resourceId ||
          createdBindingRef.tenantId !== tenantId ||
          !claimIdentity(createdBindingRef.resourceId)
        ) {
          return yield* Effect.fail(
            new Error('Discovery fixture replace-applicability-binding: unexpected replacement receipt'),
          );
        }
        const rejectLateAllow = yield* Effect.cached(
          Effect.gen(function* rejectLateAllow() {
            yield* expectDiscoveryLateAllowDenial(
              executeReplaceApplicabilityBindingWithAuthorization(
                lateAllowPayload,
                ...(yield* invocation(assortment, true)),
              ),
            );
          }),
        );
        return { rejectLateAllow, replacement, revision };
      }),
    );
  return {
    association,
    bindVisibility,
    claimIdentity,
    commercialScope,
    invocation,
    market,
    marketId,
    productSelector,
    provenanceRef,
    revocation,
    startsAt,
  };
});

/**
 * One Market selling on B2C and B2B for the storefront, both Channels associated. The returned `allow` writes one
 * visibility Rule and its Binding: SHARED on a Channel, or for exactly one company (a Counterparty SUBJECT) on B2B.
 */
export const seedDiscoveryCompanyPolicy = Effect.fn('Discovery.seedCompanyPolicy')(function* seedCompanyPolicy(
  input: DiscoveryScopeInput,
) {
  const { bindVisibility, marketId, revocation } = yield* preparePolicy(input, [], ['B2C', 'B2B']);
  const allow = (productId: string, channel: Channel, counterpartyId?: string) =>
    bindVisibility(
      productId,
      'ALLOW',
      `d26-b2b-${randomUUID()}`,
      undefined,
      counterpartyId === undefined ? { channel } : { channel, counterpartyId },
    ).pipe(Effect.asVoid);
  const shareUntilDenied = Effect.fnUntraced(function* shareUntilDenied(productId: string) {
    const shared = yield* bindVisibility(productId, 'ALLOW', `d26-b2b-${randomUUID()}`, undefined, { channel: 'B2B' });
    return Effect.asVoid(yield* revocation(productId, shared));
  });
  return { allow, marketId, shareUntilDenied };
});

export const seedDiscoverySecondPolicy = Effect.fn('Discovery.seedSecondPolicy')(function* seedSecondPolicy(
  input: DiscoverySecondPolicyInput,
) {
  const { probe, storefrontRegistrationId } = input;
  const productIds = probe === undefined ? input.productIds : [...input.productIds, probe];
  if (
    input.productIds.length !== 2 ||
    new Set(productIds).size !== productIds.length ||
    ![...productIds, storefrontRegistrationId].every(isCanonicalAssortmentOwnerId)
  ) {
    return yield* Effect.fail(
      new Error(
        'Discovery fixture needs 2 distinct Products, an optional distinct probe and a Storefront registration',
      ),
    );
  }
  const { bindVisibility, commercialScope, invocation, market, marketId, revocation } = yield* preparePolicy(
    input,
    productIds,
  );
  const [first, second] = input.productIds;
  yield* bindVisibility(first, 'ALLOW');
  yield* bindVisibility(second, 'ALLOW');
  const withdraw =
    probe === undefined ? undefined : Effect.asVoid(yield* revocation(probe, yield* bindVisibility(probe, 'ALLOW')));
  const suspendMarket: Effect.Effect<void, Error> = yield* Effect.cached(
    Effect.gen(function* suspendSecondMarket() {
      const receipt = yield* runDiscoveryOwnerAction(
        'suspend-market',
        SuspendMarketResultSchema,
        executeSuspendMarketWithAuthorization(
          {
            effectiveAt: yield* DateTime.now,
            expectedCurrentDefinitionRevisionRef: market.definitionRevisionRef,
            expectedRevision: market.revision,
            marketRef: market.marketRef,
            reason,
          },
          ...(yield* invocation(marketCatalog, true)),
        ),
      );
      if (
        !receipt.changed ||
        receipt.lifecycle !== 'SUSPENDED' ||
        receipt.revision !== market.revision + 1 ||
        receipt.marketRef.tenantId !== input.tenantId ||
        receipt.marketRef.resourceId !== marketId ||
        receipt.definitionRevisionRef.tenantId !== input.tenantId ||
        receipt.definitionRevisionRef.resourceId !== market.definitionRevisionRef.resourceId
      ) {
        yield* Effect.fail(new Error('Discovery fixture suspend-market: unexpected suspension receipt'));
      }
    }),
  );
  return { commercialScope, marketId, suspendMarket, withdraw };
});

export const seedDiscoveryLinkPolicy = Effect.fn('Discovery.seedLinkPolicy')(function* seedLinkPolicy(
  input: LinkPolicyInput,
) {
  const { deniedProductId, hiddenProductId, permittedProductId, storefrontRegistrationId } = input;
  const products = [hiddenProductId, permittedProductId, deniedProductId];
  if (new Set(products).size !== 3 || ![...products, storefrontRegistrationId].every(isCanonicalAssortmentOwnerId)) {
    return yield* Effect.fail(new Error('Discovery links need three distinct Products and a Storefront registration'));
  }
  const { bindVisibility, marketId } = yield* preparePolicy(input, products);
  yield* bindVisibility(hiddenProductId, 'DENY');
  yield* bindVisibility(permittedProductId, 'ALLOW');
  yield* bindVisibility(deniedProductId, 'DENY');
  return { marketId };
});

const seedRetailPolicy = Effect.fn('Discovery.seedPolicy')(function* seedPolicy(
  input: DiscoveryPolicyInput,
  journey: 'discovery' | 'metrics',
) {
  const maximumCount = journey === 'discovery' ? discoveryMaximumCorpus.products.length : 0;
  const rankingCount = journey === 'discovery' ? discoveryRankingCorpus.products.length : 0;
  const { deniedProductId, hiddenProductId, permittedProductId, storefrontRegistrationId, tenantId } = input;
  const productIds = [
    hiddenProductId,
    permittedProductId,
    deniedProductId,
    ...input.limitProductIds,
    ...input.rankingProductIds,
    ...input.maximumProductIds,
  ];
  if (
    input.limitProductIds.length !== discoveryLimitCorpus.products.length ||
    input.maximumProductIds.length !== maximumCount ||
    input.rankingProductIds.length !== rankingCount ||
    new Set(productIds).size !== productIds.length ||
    ![...productIds, storefrontRegistrationId].every(isCanonicalAssortmentOwnerId)
  ) {
    return yield* Effect.fail(
      new Error(
        `Discovery fixture needs ${discoveryLimitCorpus.products.length + rankingCount + maximumCount + 3} distinct Products and a Storefront registration`,
      ),
    );
  }

  const [, retailProductId] = input.limitProductIds;
  if (
    retailProductId === undefined ||
    !isCanonicalAssortmentOwnerId(input.retailProfileId) ||
    [...productIds, storefrontRegistrationId, tenantId, input.legalEntityId].includes(input.retailProfileId)
  ) {
    return yield* Effect.fail(new Error('Discovery fixture needs a distinct retail Profile'));
  }
  const { association, bindVisibility, claimIdentity, commercialScope, market, marketId, revocation } =
    yield* preparePolicy(input, [...productIds, input.retailProfileId]);
  // An unconfigured Product is UNESTABLISHED, not a proven negative control.
  const hidden = yield* bindVisibility(hiddenProductId, 'DENY');
  const permitted = yield* bindVisibility(permittedProductId, 'ALLOW');
  const probeIndex = 5;
  const probe = input.limitProductIds[probeIndex];
  if (probe === undefined) {
    return yield* Effect.fail(new Error('Missing race probe'));
  }
  for (const productId of input.limitProductIds.slice(0, probeIndex)) {
    yield* bindVisibility(productId, 'ALLOW');
  }
  const withdrawProbe = Effect.asVoid(yield* revocation(probe, yield* bindVisibility(probe, 'ALLOW')));
  for (const productId of [
    ...input.limitProductIds.slice(probeIndex + 1),
    ...input.rankingProductIds,
    ...input.maximumProductIds,
  ]) {
    yield* bindVisibility(productId, 'ALLOW');
  }
  yield* bindVisibility(deniedProductId, 'DENY');
  yield* bindVisibility(retailProductId, 'DENY', `d26-retail-${marketId}-${retailProductId}`, input.retailProfileId);
  const revokeVisibility = yield* revocation(permittedProductId, permitted);
  // Keep the original ALLOW active: a second stable rule at equal specificity conflicts with it.
  const conflict = (productId: string): Effect.Effect<void, Error> =>
    Effect.asVoid(bindVisibility(productId, 'DENY', `d26-conflict-${marketId}-${productId}`));
  const [first, , second, , gtin] = input.limitProductIds;
  if (first === undefined || second === undefined || gtin === undefined) {
    return yield* Effect.fail(new Error('Discovery fixture missing conflict or stock Products'));
  }
  const conflictFirst = yield* Effect.cached(conflict(first));
  const conflictSecond = yield* Effect.cached(conflict(second));
  let inventoryClaimed = false;
  const allowInventoryProduct = (productId: string): Effect.Effect<void, Error> =>
    Effect.suspend(() => {
      if (inventoryClaimed || !isCanonicalAssortmentOwnerId(productId) || !claimIdentity(productId)) {
        return Effect.fail(new Error('Discovery fixture needs one distinct inventory Product'));
      }
      inventoryClaimed = true;
      return Effect.asVoid(bindVisibility(productId, 'ALLOW'));
    });
  return {
    allowInventoryProduct,
    association,
    commercialScope,
    conflictFirst,
    conflictSecond,
    hidden,
    market,
    marketId: market.marketRef.resourceId,
    // U, Q and both Variants of P are the only stocked Products in the Retail journey.
    metricPurchases: [first, gtin, probe].map((productId) => ({
      channel: 'B2C',
      effect: 'ALLOW' as const,
      market: marketId,
      purpose: 'PURCHASE' as const,
      selector: { productId },
      storefront: storefrontRegistrationId,
    })),
    permitted,
    probe,
    revokeVisibility,
    withdrawProbe,
  };
});

// Only the ranking and maximum-page controls are exclusive to the recovery host.
export const seedDiscoveryPolicy = (input: DiscoveryPolicyInput) => seedRetailPolicy(input, 'discovery');
export const seedDiscoveryMetricPolicy = (
  input: Omit<DiscoveryPolicyInput, 'maximumProductIds' | 'rankingProductIds'>,
) => seedRetailPolicy({ ...input, maximumProductIds: [], rankingProductIds: [] }, 'metrics');
