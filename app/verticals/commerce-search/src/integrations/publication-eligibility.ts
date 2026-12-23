import { StaffMarketEligibilityRequestSchema } from '@app/commerce-market-catalog-contracts/staff-market-eligibility';
import { executeStaffMarketEligibilityWithAuthorization } from '@app/commerce-market-catalog-contracts/staff-market-eligibility/client';
import { requireModuleOperation } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { PublishStorefrontSearchPayload } from '../../shared/actions/publish-storefront-search.ts';

export const publicationRequirement = 'commerce.search.requirement.publish-storefront-search-market-eligibility';
const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

/** Market checks Registry currentness and the exact seller association as this staff requester. */
export const publicationEligible = Effect.fn('CommerceSearch.publicationEligible')(function* eligible(
  tuple: PublishStorefrontSearchPayload,
  scope: OperationalScope,
  compositionRevision: string,
) {
  const { correlationId, legalEntityId, tenantId } = scope;
  if (legalEntityId === undefined) {
    return false;
  }
  const question = yield* Schema.decodeUnknownEffect(StaffMarketEligibilityRequestSchema)({
    languageTag: tuple.languageTag,
    marketRef: {
      moduleId: 'commerce.market-catalog',
      resourceId: tuple.marketId,
      resourceType: 'commerce.market-catalog.market',
      tenantId,
    },
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    storefrontRef: { appId: tuple.storefrontAppId, tenantId },
  });
  yield* requireModuleOperation(publicationRequirement);
  const issued = yield* acquireDelegatedGatewayContext(
    {
      audience: 'commerce-market-catalog',
      callingAppId: 'commerce-search',
      legalEntityScope: 'subject',
      requestCorrelation: correlationId,
      subject: { _tag: 'Assertion', scope },
    },
    crypto,
  );
  if (issued.compositionRevision !== compositionRevision) {
    return false;
  }
  const answer = yield* executeStaffMarketEligibilityWithAuthorization(question, issued.authorization, correlationId, {
    baseUrl: issued.apiBaseUrl,
    compositionRevision,
  });
  return answer.eligible;
});
