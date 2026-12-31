import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import { randomUUID } from 'node:crypto';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { withTrustedClock } from '@app/core-runtime';
import {
  assignStorefrontPriceGroup,
  storefrontAssignmentContract,
} from '@app/commerce-customer-context/testing/storefront-price-assignment';
import { seedStorefrontPriceGroup } from '@app/price-group-catalog/testing/storefront-price-group';
import { seedStorefrontPrice } from '@app/pricing/testing/storefront-price';
import { DateTime, Effect } from 'effect';
import type { PricedVariant, seedDisplayPrices } from './commerce-storefront-price.ts';

type Database = Pick<Extract<Parameters<typeof seedDisplayPrices>[0], { readonly runtime: unknown }>, 'runtime'>;
const reason = 'Discovery Retail private price';

/** A new tenant catalog, then a seller assignment and its exact B2C price. No copied compatibility evidence. */
export const assignDiscoveryPrivatePrice = Effect.fn(function* assignDiscoveryPrivatePrice(
  { runtime }: Database,
  input: {
    readonly currencyCode: string;
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly principalId: string;
    readonly profileId: string;
    readonly tenantId: string;
    readonly variant: PricedVariant;
  },
) {
  const { currencyCode, legalEntityId, marketId, principalId, profileId, tenantId, variant } = input;
  const scope = {
    authContextRef: `job:private-price:${randomUUID()}`,
    authMethod: 'system',
    correlationId: randomUUID(),
    principalId,
    tenantId,
  } satisfies OperationalScope;
  const at = DateTime.toDateUtc(yield* DateTime.now);
  const decision = yield* runtime.transaction((transaction) =>
    Effect.gen(function* createGroup() {
      const scoped = yield* installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT);
      return yield* seedStorefrontPriceGroup(scoped, scope, storefrontAssignmentContract, at, reason);
    }).pipe(withTrustedClock(transaction)),
  );
  if (decision.kind !== 'USABLE') {
    return yield* Effect.fail(new Error('Private group is not compatible'));
  }
  const compatibility = decision.evidence;
  const { priceGroupRef, trustedOperationAt: effectiveFrom } = compatibility;
  const company = { ...scope, legalEntityId };
  return yield* runtime.transaction((transaction) =>
    Effect.gen(function* assignAndPrice() {
      const scoped = yield* installOperationalScope(transaction, company, SHELL_DATABASE_IDENTITY_ENROLLMENT);
      const assignmentId = yield* assignStorefrontPriceGroup(scoped, company, profileId, compatibility, reason);
      const { priceId } = yield* seedStorefrontPrice(scoped, company, {
        ...variant,
        currencyCode,
        effectiveFrom,
        marketId,
        priceGroupId: priceGroupRef.resourceId,
      });
      return [priceId, priceGroupRef.resourceId, assignmentId];
    }).pipe(withTrustedClock(transaction)),
  );
});
