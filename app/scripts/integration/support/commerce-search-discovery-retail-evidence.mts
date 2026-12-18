import { DateTime, Effect, Option, Schema } from 'effect';
import type { Statement } from 'effect/sql';

import {
  SignedInStorefrontDiscoveryContextSchema,
  signedInDiscoveryEvidenceType,
} from '../../../packages/commerce-customer-context-contracts/src/apis/signed-in-storefront-discovery-context.ts';
import {
  hasCanonicalAssortmentScopeReferences,
  hasCanonicalAssortmentSelectorReference,
} from '../../../verticals/assortment/shared/domain/canonical-references.ts';
import {
  AssortmentCommercialScopeSchema,
  AssortmentDecisionSubjectSchema,
  AssortmentGovernedDecisionSchema,
  AssortmentTrustedCommerceContextSchema,
  AssortmentVisibilityRequestSchema,
  CatalogProductRefSchema,
} from '../../../verticals/assortment/shared/domain/decision-contracts.ts';
import {
  discoveryLimitCorpus,
  discoveryMaximumCorpus,
  discoveryRankingCorpus,
} from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

interface RetailDisclosureInput {
  readonly admin: Statement.Constructor;
  readonly authBindingId: string;
  readonly bindingId: string;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly deniedProductId: string;
  readonly inventoryProductId: string;
  readonly legalEntityId: string;
  readonly limitProductIds: readonly string[];
  readonly marketId: string;
  readonly maximumProductIds: readonly string[];
  readonly partyId: string;
  readonly principalId: string;
  readonly profileId: string;
  readonly rankingProductIds: readonly string[];
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

const uuid = Schema.String.check(Schema.isUUID());
const Disclosure = Schema.Struct({
  decision: AssortmentGovernedDecisionSchema,
  issuance: uuid,
  observation: Schema.String,
  outcome: Schema.Literals(['ELIGIBLE', 'INELIGIBLE']),
  registration: uuid,
  request: AssortmentVisibilityRequestSchema,
});
const productCount =
  discoveryLimitCorpus.products.length +
  discoveryRankingCorpus.products.length +
  discoveryMaximumCorpus.products.length +
  4;
/**
 * The shopper's signed reads before this check, in order: the title and exact-SKU listings, the subject listing, Full
 * Search and suggestions. Each answers Products, so each discloses the whole lane at matching and again at release.
 */
const signedReadCount = 5;
const rowCount = signedReadCount * 2 * productCount;
const decode = Schema.decodeUnknownOption(Schema.Array(Disclosure).check(Schema.isBetweenLength(rowCount, rowCount)), {
  onExcessProperty: 'error',
});
const sameProduct = Schema.toEquivalence(CatalogProductRefSchema);
const sameSubject = Schema.toEquivalence(AssortmentDecisionSubjectSchema);
const sameContext = Schema.toEquivalence(AssortmentTrustedCommerceContextSchema);
const isAdmission = Schema.is(SignedInStorefrontDiscoveryContextSchema.fields.evidenceRef);
const customerContext = 'commerce.customer-context';

// The signed requests are sequential in this disposable host. CCC commits its proof issuance before each Search.
// Use database times on both sides: each Assortment transaction records its entire roster at one instant.
const disclosures = (input: RetailDisclosureInput) => input.admin<typeof Disclosure.Encoded>`
  with requests as (
    select e.data_access_event_id, e.tenant_id, e.legal_entity_id, e.occurred_at,
      lead(e.occurred_at) over (order by e.occurred_at) as next_request,
      s.storefront_application_id
    from core.data_access_events e
    join commerce_customer_context.retail_portal_profile_bindings b
      on b.tenant_id = e.tenant_id and b.legal_entity_id = e.legal_entity_id
      and b.principal_id = e.principal_id and b.auth_binding_id = e.auth_binding_id
    join commerce_customer_context.retail_customer_profiles p
      on p.tenant_id = b.tenant_id and p.legal_entity_id = b.legal_entity_id
      and p.retail_customer_profile_id = b.retail_customer_profile_id
    join storefront_registry.storefront_applications s on s.tenant_id = e.tenant_id
    where e.tenant_id = ${input.tenantId} and e.legal_entity_id = ${input.legalEntityId}
      and e.principal_id = ${input.principalId} and e.auth_binding_id = ${input.authBindingId}
      and e.auth_method = 'session' and e.impersonated_by_principal_id is null
      and e.evidence_policy_key = 'commerce.customer-context.api.issue-storefront-discovery-proof.evidence.v1'
      and e.outcome_code = 'read_allowed' and e.result_count = 1
      and b.retail_portal_profile_binding_id = ${input.bindingId} and b.lifecycle = 'ACTIVE' and b.authorization_state = 'ACTIVE'
      and p.retail_customer_profile_id = ${input.profileId} and p.party_resource_id = ${input.partyId}
      and s.storefront_app_id = ${input.storefrontAppId}
  )
  select r.data_access_event_id as issuance, r.storefront_application_id as registration,
    d.recorded_at::text as observation, d.outcome, d.request_json as request, d.decision_json as decision
  from requests r
  left join assortment.assortment_decision_evidence d
    on d.tenant_id = r.tenant_id and d.legal_entity_id = r.legal_entity_id
    and d.recorded_at >= r.occurred_at and (r.next_request is null or d.recorded_at < r.next_request)
`;

type Fixture = Omit<RetailDisclosureInput, 'admin'>;
const wrongRequest = (input: Fixture, { registration, request }: typeof Disclosure.Type) => {
  const { principalRef, subject, trustedContext } = request;
  const { sellingLegalEntityRef, tenantId } = trustedContext;
  return (
    tenantId !== input.tenantId ||
    principalRef?.principalId !== input.principalId ||
    subject.kind !== 'IDENTIFIED' ||
    subject.subject.kind !== 'RETAIL_CUSTOMER_PROFILE' ||
    subject.subject.profileRef.resourceId !== input.profileId ||
    !hasCanonicalAssortmentScopeReferences(trustedContext) ||
    trustedContext.channelRef.resourceId !== 'B2C' ||
    trustedContext.commerceMarketRef?.resourceId !== input.marketId ||
    trustedContext.storefrontRef?.resourceId !== registration ||
    sellingLegalEntityRef.moduleId !== 'core.identity' ||
    sellingLegalEntityRef.resourceType !== 'core.identity.legal-entity' ||
    sellingLegalEntityRef.resourceId !== input.legalEntityId
  );
};

const bindingAdmission = (
  { bindingId, tenantId }: Fixture,
  facts: NonNullable<typeof Disclosure.Type.decision.evidence>['factCurrentness'],
) => {
  const [binding, duplicate] = facts.filter(({ factRef }) => factRef.moduleId === customerContext);
  const admission = binding?.proof.evidenceRef;
  return binding?.state === 'CURRENT' &&
    duplicate === undefined &&
    binding.factRef.tenantId === tenantId &&
    binding.factRef.resourceType === 'commerce.customer-context.retail-portal-profile-binding' &&
    binding.factRef.resourceId === bindingId &&
    binding.proof.ownerModuleId === customerContext &&
    admission?.tenantId === tenantId &&
    admission.resourceType === signedInDiscoveryEvidenceType &&
    isAdmission(admission.resourceId)
    ? admission.resourceId
    : null;
};

const sameScope = Schema.toEquivalence(AssortmentCommercialScopeSchema);
const hasRetailOverride = ({ decision, request }: typeof Disclosure.Type) => {
  const candidates = decision.evidence?.candidates;
  const { channelRef, commerceMarketRef, sellingLegalEntityRef, storefrontRef } = request.trustedContext;
  if (commerceMarketRef === undefined || storefrontRef === undefined || candidates?.length !== 2) {
    return false;
  }
  const scope = { channelRef, commerceMarketRef, sellingLegalEntityRef, storefrontRef };
  return (
    candidates.every(
      ({ commercialScope, decisionPurpose, selector }) =>
        decisionPurpose === 'VISIBILITY' &&
        sameScope(commercialScope, scope) &&
        selector.kind === 'PRODUCT' &&
        sameProduct(selector.productRef, request.productRef),
    ) &&
    candidates.some(({ audience, effect }) => audience.kind === 'SHARED' && effect === 'ALLOW') &&
    candidates.some(
      ({ audience, effect }) =>
        audience.kind === 'SUBJECT' &&
        effect === 'DENY' &&
        sameSubject(request.subject, { kind: 'IDENTIFIED', subject: audience.subject }),
    )
  );
};

const admissionOf = (input: Fixture, row: typeof Disclosure.Type) => {
  const { decision, outcome, request } = row;
  if (wrongRequest(input, row) || decision.outcome !== outcome) {
    return null;
  }
  const { productRef, subject, trustedContext } = request;
  const { evidence } = decision;
  const { target } = evidence;
  if (
    (productRef.resourceId === input.limitProductIds[1] && !hasRetailOverride(row)) ||
    target.kind !== 'PRODUCT' ||
    !hasCanonicalAssortmentSelectorReference(target) ||
    !sameProduct(productRef, target.productRef) ||
    !sameSubject(subject, evidence.subject) ||
    !sameContext(trustedContext, evidence.trustedContext) ||
    DateTime.Order(trustedContext.operationTime, evidence.operationTime) !== 0
  ) {
    return null;
  }
  return bindingAdmission(input, evidence.factCurrentness);
};

export const hasDiscoveryRetailDisclosure = (input: Fixture, rows: readonly object[]): boolean => {
  const decisions = Option.getOrUndefined(decode(rows));
  const expected = new Map([
    [input.catalog.permitted, 'ELIGIBLE'],
    [input.inventoryProductId, 'ELIGIBLE'],
    ...input.limitProductIds.map((id, index) => [id, index === 1 ? 'INELIGIBLE' : 'ELIGIBLE'] as const),
    ...input.rankingProductIds.map((id) => [id, 'ELIGIBLE'] as const),
    ...input.maximumProductIds.map((id) => [id, 'ELIGIBLE'] as const),
    [input.catalog.hidden, 'INELIGIBLE'],
    [input.deniedProductId, 'INELIGIBLE'],
  ]);
  if (
    decisions === undefined ||
    input.limitProductIds.length !== discoveryLimitCorpus.products.length ||
    input.rankingProductIds.length !== discoveryRankingCorpus.products.length ||
    input.maximumProductIds.length !== discoveryMaximumCorpus.products.length ||
    expected.size !== productCount
  ) {
    return false;
  }
  const requests = Map.groupBy(decisions, (row) => row.issuance);
  const admissions = new Set(decisions.map((row) => admissionOf(input, row)));
  if (requests.size !== signedReadCount || admissions.size !== 1 || admissions.has(null)) {
    return false;
  }
  for (const request of requests.values()) {
    // Search asks once before matching and once before release. Each must decide every Product independently.
    const observations = Map.groupBy(request, (row) => row.observation);
    if (observations.size !== 2) {
      return false;
    }
    for (const roster of observations.values()) {
      const remaining = new Map(expected);
      for (const {
        outcome,
        request: { productRef },
      } of roster) {
        if (remaining.get(productRef.resourceId) !== outcome) {
          return false;
        }
        remaining.delete(productRef.resourceId);
      }
      if (remaining.size !== 0) {
        return false;
      }
    }
  }
  return true;
};

export const verifyDiscoveryRetailDisclosure = Effect.fn('Discovery.verifyRetailDisclosure')(function* verify(
  input: RetailDisclosureInput,
): Effect.fn.Return<void, Error> {
  const rows = yield* disclosures(input).pipe(
    Effect.withTracerEnabled(false),
    Effect.mapError(() => new Error('D24 Retail: disclosure evidence unavailable')),
  );
  if (!hasDiscoveryRetailDisclosure(input, rows)) {
    yield* Effect.fail(
      new Error('D24 Retail: expected identified Product decisions and release rechecks for all five signed reads'),
    );
  }
});
