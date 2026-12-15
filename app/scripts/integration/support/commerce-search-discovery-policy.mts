import { randomUUID } from 'node:crypto';

import {
  executeCreateApplicabilityBindingWithAuthorization,
  executeCreateRuleWithAuthorization,
} from '@app/assortment/api/client';
import {
  executeAssociateStorefrontWithAuthorization,
  executeCreateMarketWithAuthorization,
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
  ASSORTMENT_CANONICAL_REFERENCES,
  isCanonicalAssortmentOwnerId,
} from '../../../verticals/assortment/shared/domain/canonical-references.ts';
import { ACTION_GATEWAY_AUDIENCE as assortment } from '../../../verticals/assortment/src/api/action-gateway.ts';
import { AssociateStorefrontResultSchema } from '../../../verticals/commerce-market-catalog/shared/actions/associate-storefront.ts';
import { CreateMarketResultSchema } from '../../../verticals/commerce-market-catalog/shared/actions/create-market.ts';
import { ACTION_GATEWAY_AUDIENCE as marketCatalog } from '../../../verticals/commerce-market-catalog/src/api/action-gateway.ts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

type PolicyOwner = typeof assortment | typeof marketCatalog;

interface DiscoveryPolicyInput {
  readonly compositionRevision: string;
  readonly hiddenProductId: string;
  readonly legalEntityId: string;
  readonly ownerBaseUrl: (appId: PolicyOwner) => string | URL;
  readonly permittedProductId: string;
  readonly signBuyer: (audience: PolicyOwner, legalEntity: boolean) => Effect.Effect<Redacted.Redacted, unknown>;
  readonly storefrontAppId: string;
  readonly storefrontRegistrationId: string;
  readonly tenantId: string;
}

const reason = 'D24 Guest Czech Mug discovery';
const { languageTag } = discoveryExpectedFacts['guest-czech-mug'][1].intent;

export const seedDiscoveryPolicy = Effect.fn('Discovery.seedPolicy')(function* seedPolicy(input: DiscoveryPolicyInput) {
  const { hiddenProductId, permittedProductId, storefrontRegistrationId, tenantId } = input;
  if (
    hiddenProductId === permittedProductId ||
    ![hiddenProductId, permittedProductId, storefrontRegistrationId].every(isCanonicalAssortmentOwnerId)
  ) {
    return yield* Effect.fail(new Error('Discovery fixture needs two distinct Products and a Storefront registration'));
  }

  // Each Action consumes a new assertion. Only Rule creation runs without a selected Legal Entity.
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
        channels: ['B2C'],
        effectivePeriod: { startsAt },
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        lifecycle: 'ACTIVE',
        marketCode: `D24-CZ-${marketId.toUpperCase()}`,
        marketId,
        purpose: reason,
        reason,
        sellingLegalEntityRef,
        supportedLocales: [languageTag],
      },
      ...(yield* invocation(marketCatalog, true)),
    ),
  );
  if (!market.created || market.marketRef.tenantId !== tenantId || market.marketRef.resourceId !== marketId) {
    return yield* Effect.fail(new Error('Discovery fixture create-market: unexpected Market receipt'));
  }

  const associationId = randomUUID();
  const provenanceRef = `fixture:guest-czech-mug:1:${market.marketRef.resourceId}`;
  const association = yield* runDiscoveryOwnerAction(
    'associate-storefront',
    AssociateStorefrontResultSchema,
    executeAssociateStorefrontWithAuthorization(
      {
        associationId,
        channel: 'B2C',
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

  // Market associates the app slug; Assortment verifies the Registry UUID behind that slug.
  const commercialScope = {
    channelRef: { ...ASSORTMENT_CANONICAL_REFERENCES.channel, resourceId: 'B2C', tenantId },
    commerceMarketRef: association.marketRef,
    sellingLegalEntityRef,
    storefrontRef: { ...ASSORTMENT_CANONICAL_REFERENCES.storefront, resourceId: storefrontRegistrationId, tenantId },
  };
  const bindVisibility = Effect.fnUntraced(function* bindVisibility(productId: string, effect: 'ALLOW' | 'DENY') {
    const rulePayload = yield* Schema.decodeEffect(CreateRulePayloadSchema)({
      effect,
      provenanceRef,
      purpose: 'VISIBILITY',
      reason,
      selector: {
        kind: 'PRODUCT',
        productRef: { ...ASSORTMENT_CANONICAL_REFERENCES.product, resourceId: productId, tenantId },
      },
      stableCode: `d24-${marketId}-${productId}`,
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
    const bindingPayload = yield* Schema.decodeEffect(CreateApplicabilityBindingPayloadSchema)({
      audience: { kind: 'SHARED' },
      commercialScope,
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
    return { binding, rule };
  });

  // An unconfigured Product is UNESTABLISHED, not a proven negative control.
  const hidden = yield* bindVisibility(hiddenProductId, 'DENY');
  const permitted = yield* bindVisibility(permittedProductId, 'ALLOW');
  if (
    hidden.rule.stableRuleRef.resourceId === permitted.rule.stableRuleRef.resourceId ||
    hidden.rule.initialRuleRevisionRef.sourceRef.resourceId ===
      permitted.rule.initialRuleRevisionRef.sourceRef.resourceId ||
    hidden.binding.applicabilityBindingRef.resourceId === permitted.binding.applicabilityBindingRef.resourceId
  ) {
    return yield* Effect.fail(new Error('Discovery fixture Assortment returned duplicate policy receipts'));
  }
  return { association, hidden, market, marketId: market.marketRef.resourceId, permitted };
});
