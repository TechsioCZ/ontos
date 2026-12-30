import {
  AssortmentProductCurrentApi,
  AssortmentProductCurrentRequestSchema,
  assortmentProductCurrentOperation,
} from '@app/catalog-selection-contracts/assortment-product-current';
import {
  AssortmentRetailProfileCurrentApi,
  AssortmentRetailProfileCurrentRequestSchema,
  assortmentRetailProfileCurrentOperation,
} from '@app/commerce-customer-context-contracts/assortment-retail-profile-current';
import {
  CurrentMarketCatalogApi,
  currentMarketCatalogOperation,
} from '@app/commerce-market-catalog/api/current-market-catalog';
import type { OperationalScope } from '@app/core-runtime';
import {
  CounterpartyCurrentApi,
  CounterpartyCurrentRequestSchema,
  counterpartyCurrentOperation,
} from '@app/party-registry-currentness-contracts/counterparty-current';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import {
  CurrentStorefrontApplicationApi,
  CurrentStorefrontApplicationRequestSchema,
  currentStorefrontApplicationOperation,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import type { HttpApi, HttpApiGroup } from 'effect/http-api';

import type { CreateApplicabilityBindingPayload } from '../../shared/actions/policy-administration.ts';
import { canonicalRetailBindingProfileId, provableBindingChannel } from '../../shared/domain/canonical-references.ts';
import type { AssortmentPurchasingSubject, CatalogProductRef } from '../../shared/domain/decision-contracts.ts';
import { assortmentEvidenceCall } from '../declared-evidence-calls.ts';
import type { ProposedCounterpartyCurrentness } from '../services/assortment-proposed-owner-currentness.ts';

const productOwner = {
  capability: 'commerce.catalog.assortment-product-current.read',
  provider: assortmentProductCurrentOperation.provider,
  scope: 'tenant',
} as const;
const bindingRequirements = <Action extends string>(action: Action, prefix: string) =>
  [
    { action, ...productOwner, name: `${prefix}-product` },
    {
      action,
      capability: 'commerce.market-catalog.market-catalog.read',
      name: `${prefix}-market`,
      provider: currentMarketCatalogOperation.provider,
      scope: 'subject',
    },
    {
      action,
      capability: 'commerce.storefront-registry.storefront-application.read-current',
      name: `${prefix}-storefront`,
      provider: currentStorefrontApplicationOperation.provider,
      scope: 'subject',
    },
  ] as const;
const boundaryAction = 'commerce.assortment.create-closed-assortment-boundary';
const bindingAction = 'commerce.assortment.create-applicability-binding';
const replacementAction = 'commerce.assortment.replace-applicability-binding';
/** Party Registry proves the company a Binding or Boundary names is a Current Counterparty of the selected seller. */
const counterpartyOwner = (action: string, name: string) =>
  ({
    action,
    capability: 'party.registry.counterparty-current.read',
    name,
    provider: counterpartyCurrentOperation.provider,
    scope: 'subject',
  }) as const;
const ownerRequirements = [
  { action: 'commerce.assortment.create-rule', ...productOwner, name: 'rule-product' },
  { action: 'commerce.assortment.create-rule-revision', ...productOwner, name: 'rule-revision-product' },
  ...bindingRequirements(bindingAction, 'binding'),
  {
    action: bindingAction,
    capability: 'commerce.customer-context.assortment-retail-profile-current.read',
    name: 'binding-retail-profile',
    provider: assortmentRetailProfileCurrentOperation.provider,
    scope: 'subject',
  },
  counterpartyOwner(bindingAction, 'binding-counterparty'),
  ...bindingRequirements(replacementAction, 'binding-replacement'),
  counterpartyOwner(replacementAction, 'binding-replacement-counterparty'),
  counterpartyOwner(boundaryAction, 'boundary-counterparty'),
  { action: boundaryAction, ...productOwner, name: 'boundary-product' },
] as const;
export const assortmentProposedOwnerRequirements = ownerRequirements.map(
  ({ action, capability, name, provider, scope }) => ({
    callers: [{ kind: 'person' as const, legalEntityScope: scope }],
    condition: `commerce.assortment.condition.${name}-current`,
    entrypointKey: action,
    evidence: [capability],
    key: `commerce.assortment.requirement.${name}-current`,
    provider,
  }),
);

const ownerClient = <ApiId extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  input: { readonly appId: string; readonly legalEntityScope: 'tenant' | 'subject'; readonly scope: OperationalScope },
  crypto: SecureRandom.SecureRandom['Service'],
) =>
  acquireDelegatedGatewayContext(
    {
      audience: input.appId,
      callingAppId: 'assortment',
      legalEntityScope: input.legalEntityScope,
      repeatableRead: true,
      requestCorrelation: input.scope.correlationId,
      subject: { _tag: 'Assertion', scope: input.scope },
    },
    crypto,
  ).pipe(
    Effect.flatMap((issued) =>
      makeGovernedEffectBffClient(
        {
          api,
          credential: Redacted.make(issued.authorization),
          defaultApiPrefix: `/${input.appId}-api`,
          requestCorrelation: input.scope.correlationId,
        },
        { baseUrl: new URL(issued.apiBaseUrl), compositionRevision: issued.compositionRevision },
      ),
    ),
  );

interface Ref {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}
const sameRef = (left: Ref, right: Ref): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceType === right.resourceType &&
  left.resourceId === right.resourceId &&
  left.tenantId === right.tenantId;

export const proveProposedProductCurrent = Effect.fn('Assortment.proveProposedProductCurrent')(
  function* proveProduct(input: {
    readonly at: DateTime.Utc;
    readonly crypto: SecureRandom.SecureRandom['Service'];
    readonly product: CatalogProductRef;
    readonly scope: OperationalScope;
  }) {
    const { at, crypto, product, scope } = input;
    if (product.tenantId !== scope.tenantId) {
      return 'unavailable' as const;
    }
    const observe = yield* Schema.decodeUnknownEffect(Schema.toType(AssortmentProductCurrentRequestSchema))({
      effectiveAt: at,
      operation: 'OBSERVE',
      productRef: product,
    });
    const catalog = { appId: 'catalog', legalEntityScope: 'tenant', scope } as const;
    const first = yield* ownerClient(AssortmentProductCurrentApi, catalog, crypto);
    const observed = yield* first.assortmentProductCurrent.execute({ payload: observe });
    if (observed.status === 'NOT_ACTIVE') {
      return 'not_active' as const;
    }
    if (
      observed.operation !== 'OBSERVE' ||
      observed.status !== 'CURRENT' ||
      !sameRef(observed.observation.productRef, product) ||
      DateTime.Order(observed.observation.effectiveAt, at) !== 0
    ) {
      return 'unavailable' as const;
    }
    const second = yield* ownerClient(AssortmentProductCurrentApi, catalog, crypto);
    const verified = yield* second.assortmentProductCurrent.execute({
      payload: { effectiveAt: at, observation: observed.observation, operation: 'VERIFY_CURRENT' },
    });
    return verified.operation === 'VERIFY_CURRENT' &&
      verified.status === 'CURRENT' &&
      sameRef(verified.observation.productRef, product) &&
      verified.observation.productRevision === observed.observation.productRevision &&
      DateTime.Order(verified.observation.effectiveAt, at) === 0
      ? ('current' as const)
      : ('unavailable' as const);
  },
  assortmentEvidenceCall.proposedProductCurrentness,
  Effect.orElseSucceed(() => 'unavailable' as const),
);

type CounterpartyRef = Extract<AssortmentPurchasingSubject, { readonly kind: 'COUNTERPARTY' }>['counterpartyRef'];
const counterpartyUnavailable: ProposedCounterpartyCurrentness = { status: 'unavailable' };

/** Party Registry's answer whether a proposed Counterparty is a Current Counterparty of the selected company. */
export const proveProposedCounterpartyCurrent = Effect.fn('Assortment.proveProposedCounterpartyCurrent')(
  function* proveCounterparty(input: {
    readonly counterpartyRef: CounterpartyRef;
    readonly crypto: SecureRandom.SecureRandom['Service'];
    readonly scope: OperationalScope;
  }) {
    const { counterpartyRef, crypto, scope } = input;
    if (counterpartyRef.tenantId !== scope.tenantId || scope.legalEntityId === undefined) {
      return counterpartyUnavailable;
    }
    const payload = yield* Schema.decodeUnknownEffect(CounterpartyCurrentRequestSchema)({ counterpartyRef });
    const client = yield* ownerClient(
      CounterpartyCurrentApi,
      { appId: 'party-registry', legalEntityScope: 'subject', scope },
      crypto,
    );
    const answer = yield* client.counterpartyCurrent.execute({ payload });
    if (answer.status === 'NOT_CURRENT') {
      return { reason: answer.reason, status: 'not_current' } satisfies ProposedCounterpartyCurrentness;
    }
    return sameRef(answer.counterpartyRef, counterpartyRef) &&
      answer.legalEntityRef.resourceId === scope.legalEntityId &&
      answer.legalEntityRef.tenantId === scope.tenantId
      ? ({ status: 'current' } satisfies ProposedCounterpartyCurrentness)
      : counterpartyUnavailable;
  },
  assortmentEvidenceCall.proposedCounterpartyCurrentness,
  Effect.orElseSucceed(() => counterpartyUnavailable),
);

interface Period {
  readonly endsAt?: DateTime.Utc | undefined;
  readonly startsAt: DateTime.Utc;
}
const includesAt = (period: Period, at: DateTime.Utc): boolean =>
  DateTime.Order(period.startsAt, at) <= 0 && (period.endsAt === undefined || DateTime.Order(at, period.endsAt) < 0);

/** The Binding names the selected company as seller, on the one Channel its audience can serve, all in this Tenant. */
const matchesSellerScope = (
  binding: CreateApplicabilityBindingPayload,
  scope: OperationalScope,
  channel: 'B2B' | 'B2C',
): boolean => {
  const { channelRef, commerceMarketRef, sellingLegalEntityRef, storefrontRef } = binding.commercialScope;
  return (
    scope.legalEntityId !== undefined &&
    sellingLegalEntityRef.resourceId === scope.legalEntityId &&
    ((sellingLegalEntityRef.moduleId === 'core.identity' &&
      sellingLegalEntityRef.resourceType === 'core.identity.legal-entity') ||
      (sellingLegalEntityRef.moduleId === 'party.registry' &&
        sellingLegalEntityRef.resourceType === 'party.registry.legal-entity')) &&
    channelRef.moduleId === 'commerce.channel' &&
    channelRef.resourceType === 'commerce.channel.channel' &&
    channelRef.resourceId === channel &&
    storefrontRef?.moduleId === 'commerce.storefront-registry' &&
    storefrontRef.resourceType === 'commerce.storefront-registry.storefront-application' &&
    [channelRef, commerceMarketRef, sellingLegalEntityRef, storefrontRef].every(
      (ref) => ref?.tenantId === scope.tenantId,
    )
  );
};

export const proveProposedBindingScope = Effect.fn('Assortment.proveProposedBindingScope')(
  function* proveBinding(input: {
    readonly at: DateTime.Utc;
    readonly binding: CreateApplicabilityBindingPayload;
    readonly crypto: SecureRandom.SecureRandom['Service'];
    readonly scope: OperationalScope;
  }) {
    const { at, binding, crypto, scope } = input;
    const { channelRef, commerceMarketRef, sellingLegalEntityRef, storefrontRef } = binding.commercialScope;
    const profileId = canonicalRetailBindingProfileId(binding.audience, scope.tenantId);
    // SHARED on either Channel, a Retail profile on B2C, a company on B2B: the Market must sell on that Channel and
    // associate this storefront on it, and Registry must hold the application Current for it.
    const channel = provableBindingChannel(binding.audience, channelRef.resourceId, scope.tenantId);
    if (
      channel === undefined ||
      commerceMarketRef === undefined ||
      storefrontRef === undefined ||
      scope.legalEntityId === undefined ||
      !matchesSellerScope(binding, scope, channel)
    ) {
      return false;
    }
    const marketClient = yield* ownerClient(
      CurrentMarketCatalogApi,
      { appId: 'commerce-market-catalog', legalEntityScope: 'subject', scope },
      crypto,
    );
    const market = yield* marketClient.currentMarketCatalog.execute({ payload: { at } });
    const { observedAt, scope: completeness } = market.completenessEvidence;
    if (
      completeness.kind !== 'EXACT_PREDICATE' ||
      completeness.predicateRef !==
        `commerce.market-catalog.current:v1:${scope.tenantId}:${scope.legalEntityId}:${DateTime.formatIso(at)}` ||
      DateTime.Order(observedAt, market.observedAt) !== 0 ||
      DateTime.Order(market.observedAt, at) < 0
    ) {
      return false;
    }
    const definitions = market.markets.filter(
      (definition) =>
        sameRef(definition.marketRef, commerceMarketRef) &&
        sameRef(definition.sellingLegalEntityRef, sellingLegalEntityRef) &&
        definition.lifecycle === 'ACTIVE' &&
        definition.channels.includes(channel) &&
        includesAt(definition.effectivePeriod, at),
    );
    const [definition] = definitions;
    if (definitions.length !== 1 || definition === undefined) {
      return false;
    }
    // A Market association names its storefront by the external app id; the Binding names the Registry application.
    // Each candidate app id is resolved by Registry, which must answer the exact application the Binding names.
    const candidates = market.associations.filter(
      (association) =>
        sameRef(association.marketRef, commerceMarketRef) &&
        sameRef(association.marketDefinitionRevisionRef, definition.definitionRevisionRef) &&
        sameRef(association.sellingLegalEntityRef, sellingLegalEntityRef) &&
        association.channel === channel &&
        association.storefrontRef.tenantId === storefrontRef.tenantId &&
        includesAt(association.effectivePeriod, at),
    );
    const proved = yield* Effect.forEach(
      candidates,
      Effect.fnUntraced(function* proveCandidate(association) {
        const registryRequest = yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationRequestSchema)({
          effectiveAt: DateTime.formatIso(at),
          expectedStorefrontApplicationId: storefrontRef.resourceId,
          requestedChannel: channelRef.resourceId,
          storefrontAppId: association.storefrontRef.appId,
          tenantId: storefrontRef.tenantId,
        });
        const registryClient = yield* ownerClient(
          CurrentStorefrontApplicationApi,
          { appId: 'storefront-registry', legalEntityScope: 'subject', scope },
          crypto,
        );
        const storefront = yield* registryClient.currentStorefrontApplication.execute({ payload: registryRequest });
        return (
          storefront.outcome === 'CURRENT' &&
          storefront.storefrontApplicationId === storefrontRef.resourceId &&
          storefront.storefrontAppId === registryRequest.storefrontAppId &&
          storefront.tenantId === storefrontRef.tenantId &&
          storefront.requestedChannel === channelRef.resourceId &&
          storefront.effectiveAt === registryRequest.effectiveAt
        );
      }),
      { concurrency: 1 },
    );
    if (proved.filter(Boolean).length !== 1) {
      return false;
    }
    if (profileId === undefined) {
      return true;
    }
    const payload = yield* Schema.decodeUnknownEffect(AssortmentRetailProfileCurrentRequestSchema)({
      profileId,
      sellingLegalEntityId: scope.legalEntityId,
      tenantId: scope.tenantId,
    });
    const client = yield* ownerClient(
      AssortmentRetailProfileCurrentApi,
      { appId: 'commerce-customer-context', legalEntityScope: 'subject', scope },
      crypto,
    );
    const answer = yield* client.assortmentRetailProfileCurrent.execute({ payload });
    return (
      answer.status === 'CURRENT' &&
      answer.tenantId === payload.tenantId &&
      answer.sellingLegalEntityId === payload.sellingLegalEntityId &&
      answer.profileId === payload.profileId &&
      DateTime.Order(answer.observedAt, at) >= 0
    );
  },
  assortmentEvidenceCall.proposedBindingScopeCurrentness,
  Effect.orElseSucceed(() => false),
);
