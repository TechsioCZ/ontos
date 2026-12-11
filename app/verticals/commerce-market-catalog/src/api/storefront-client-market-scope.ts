import type { OperationalScope } from '@app/core-runtime';
import { ReadPermissionDenied } from '@app/core-runtime';
import { Effect } from 'effect';
import type { SellingLegalEntityRefSchema, StorefrontRefSchema } from '../../shared/market-contracts.ts';

type SellingLegalEntityRef = typeof SellingLegalEntityRefSchema.Type;

interface StorefrontClientMarketQuestion {
  readonly sellingLegalEntityRestriction?: SellingLegalEntityRef;
  readonly storefrontRef: typeof StorefrontRefSchema.Type;
}

/**
 * The relayed managed storefront client: the only API-key subject these reads admit, through its enrolled
 * `commerce.storefront-client` workload. Staff sessions and module actors keep their wider branches.
 */
export const isStorefrontClientRelay = (scope: OperationalScope): boolean => scope.authMethod === 'api_key';

const denied = (reason: string) => new ReadPermissionDenied({ code: 'read_permission_denied', reason });

const sameSeller = (ref: SellingLegalEntityRef, signed: SellingLegalEntityRef): boolean =>
  ref.tenantId === signed.tenantId && ref.resourceId === signed.resourceId;

/**
 * Narrows a storefront-client question to its signed Tenant, Storefront and seller before any lookup or call. An
 * absent seller restriction means the signed seller only, never every seller of the Storefront; a different
 * restriction or candidate seller is denied. Any other branch is returned unchanged.
 */
export const narrowStorefrontClientQuestion = <Question extends StorefrontClientMarketQuestion>(
  input: Question,
  scope: OperationalScope,
  candidateSellers: readonly (SellingLegalEntityRef | undefined)[],
): Effect.Effect<Question, ReadPermissionDenied> => {
  if (!isStorefrontClientRelay(scope)) {
    return Effect.succeed(input);
  }
  if (
    scope.legalEntityId === undefined ||
    scope.trustedStorefrontId === undefined ||
    input.storefrontRef.appId !== scope.trustedStorefrontId ||
    input.storefrontRef.tenantId !== scope.tenantId
  ) {
    return Effect.fail(denied('A storefront client reads Markets only for its signed Tenant, Storefront and seller'));
  }
  const signed: SellingLegalEntityRef = {
    moduleId: 'core.identity',
    resourceId: scope.legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId: scope.tenantId,
  };
  const restriction = input.sellingLegalEntityRestriction ?? signed;
  if (
    !sameSeller(restriction, signed) ||
    candidateSellers.some((candidate) => candidate !== undefined && !sameSeller(candidate, signed))
  ) {
    return Effect.fail(denied('A storefront client cannot read Markets of another seller'));
  }
  return Effect.succeed({ ...input, sellingLegalEntityRestriction: restriction });
};
