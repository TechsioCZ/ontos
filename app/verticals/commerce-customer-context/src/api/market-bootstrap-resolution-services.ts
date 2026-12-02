import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect } from 'effect';
import { MarketBootstrapDependencyUnavailable } from '../../shared/domain/market-bootstrap-dependency.ts';
import type { MarketBootstrapPolicyBatchCurrentResponse } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { customerCommercePolicyRepositoryForScope } from '../persistence/customer-commerce-policy-persistence.ts';

/** Owner services over the scoped transaction only: the Current bootstrap policy candidates. */
export interface MarketBootstrapResolutionServices {
  readonly loadPolicyCandidates: (
    eligibleSellingLegalEntityIds: readonly string[],
    at: string,
  ) => Effect.Effect<MarketBootstrapPolicyBatchCurrentResponse, MarketBootstrapDependencyUnavailable>;
}

export const marketBootstrapResolutionServicesForTransaction = Effect.fn(
  'MarketBootstrapResolutionRead.serviceFactory',
)(function* marketBootstrapResolutionServiceFactory(transaction: ScopedTransactionExecutor, scope: OperationalScope) {
  const repository = yield* customerCommercePolicyRepositoryForScope(transaction, scope);
  return {
    loadPolicyCandidates: (sellerIds, at) =>
      repository.loadCurrentMarketBootstrapPolicyCandidates(sellerIds, at).pipe(
        Effect.mapError((cause) => {
          const failure = new MarketBootstrapDependencyUnavailable({
            dependency: 'POLICY',
            reason: 'The Current Market bootstrap policy owner is unavailable',
            retryable: true,
          });
          return Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
        }),
      ),
  } satisfies MarketBootstrapResolutionServices;
});
