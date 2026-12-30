/**
 * The Market owner's answer for a purchase-purpose context, asked through a delegated gateway credential from inside
 * the after-commit step of the Quantity and Currency Reads. The Reads that run on the Core SDK ask
 * through their declared call instead (`purchase-purpose-market.ts`); both put the same question and read the same
 * answer, and neither ever turns an owner that cannot answer into an eligible Market.
 */
import type { OperationalScope, ReadOwnerTransaction } from '@app/core-runtime';
import { requireModuleOperation } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { executeResolveCommerceMarketWithAuthorization } from '@app/commerce-market-catalog-contracts/resolve-commerce-market/client';
import type {
  ResolveCommerceMarketRequest,
  ResolveCommerceMarketResponse,
} from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { Effect, Redacted, Result } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { PurchasePurposeMarketEligibility } from '../services/purchase-purpose-context.service.ts';
import { counterpartyPurchasingProfileLookupForTransaction } from '../persistence/counterparty-subject-persistence.ts';
import { purchasePurposeSubjectRestrictionsForTransaction } from '../persistence/purchase-purpose-subject-restrictions.ts';
import { purchaseResolutionAuthorities } from '../services/purchase-purpose-context-production.ts';
import {
  counterpartyProfileInTransaction,
  subjectRestrictionsInTransaction,
  purchasePurposeMarketEligibility,
} from '../services/purchase-purpose-market.ts';
import type {
  CounterpartyPurchasingProfileLookup,
  PurchasePurposeMarketTrust,
  PurchasePurposeSubjectRestrictionsLookup,
} from '../services/purchase-purpose-market.ts';

type MarketExecutor = (
  payload: ResolveCommerceMarketRequest,
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: { readonly baseUrl: URL; readonly compositionRevision: string },
) => ReturnType<typeof executeResolveCommerceMarketWithAuthorization>;
type DelegatedGatewayAcquisition = typeof acquireDelegatedGatewayContext;

const executeAuthorizedResolveCommerceMarket: MarketExecutor = (payload, credential, requestCorrelation, options) =>
  executeResolveCommerceMarketWithAuthorization(payload, Redacted.value(credential), requestCorrelation, options);

const unavailableAnswer: CallOutcome<ResolveCommerceMarketResponse> = {
  _tag: 'Unavailable',
  reason: 'The Market owner could not be asked',
  retryable: true,
};

/**
 * The port of a Read that asks the Market owner as the requester it serves. `requirementKey` is the Read's own declared
 * requirement: without its active lease nothing is asked and the Market stays unverifiable.
 */
export const purchasePurposeMarketPortFromEnvironment = Effect.fn('PurchasePurposeMarketGateway.port')(
  function* purchasePurposeMarketPortFromEnvironment(
    requestContext: {
      readonly requestCorrelation: string;
      readonly requirementKey: string;
      readonly subject: GatewayDelegationSubject;
    },
    trusted: PurchasePurposeMarketTrust,
    execute: MarketExecutor = executeAuthorizedResolveCommerceMarket,
    acquire: DelegatedGatewayAcquisition = acquireDelegatedGatewayContext,
    counterpartyProfile?: CounterpartyPurchasingProfileLookup,
    subjectRestrictions?: PurchasePurposeSubjectRestrictionsLookup,
  ) {
    const crypto = yield* SecureRandom.SecureRandom;
    const ask = (request: ResolveCommerceMarketRequest) =>
      requireModuleOperation(requestContext.requirementKey).pipe(
        Effect.flatMap(() =>
          acquire(
            {
              audience: 'commerce-market-catalog',
              callingAppId: 'commerce-customer-context',
              legalEntityScope: 'subject',
              repeatableRead: true,
              requestCorrelation: requestContext.requestCorrelation,
              subject: requestContext.subject,
            },
            crypto,
          ),
        ),
        Effect.flatMap((issued) =>
          execute(request, Redacted.make(issued.authorization), requestContext.requestCorrelation, {
            baseUrl: new URL(issued.apiBaseUrl),
            compositionRevision: issued.compositionRevision,
          }),
        ),
        Effect.result,
        Effect.map((outcome): CallOutcome<ResolveCommerceMarketResponse> =>
          Result.isSuccess(outcome) ? { _tag: 'Ok', value: outcome.success } : unavailableAnswer,
        ),
      );
    const port: PurchasePurposeMarketEligibility = {
      verify: (claim) =>
        claim.channelId !== 'B2C' && claim.channelId !== 'B2B'
          ? Effect.succeed('NOT_ELIGIBLE')
          : purchasePurposeMarketEligibility(
              ask,
              trusted,
              { ...claim, channelId: claim.channelId },
              counterpartyProfile,
              subjectRestrictions,
            ).pipe(Effect.flatMap((answered) => answered.verify(claim))),
    };
    return port;
  },
);

/** The two gateway-backed resolutions ask Market after commit, using scoped reads for local facts only. */
export const purchaseResolutionPorts = Effect.fn('PurchasePurposeMarketGateway.resolutionPorts')(
  function* resolutionPorts(
    context: { readonly scope: OperationalScope; readonly transaction: ReadOwnerTransaction },
    trusted: { readonly legalEntityId: string; readonly storefrontId: string },
    requirementKey: string,
  ) {
    const { scope, transaction } = context;
    const counterpartyProfile = counterpartyProfileInTransaction((lookup) =>
      transaction((tx) => counterpartyPurchasingProfileLookupForTransaction(tx, scope)(lookup)),
    );
    const restrictions = subjectRestrictionsInTransaction((subject) =>
      transaction((tx) => purchasePurposeSubjectRestrictionsForTransaction(tx, scope)(subject)),
    );
    const market = yield* purchasePurposeMarketPortFromEnvironment(
      { requestCorrelation: scope.correlationId, requirementKey, subject: { _tag: 'Assertion', scope } },
      { ...trusted, tenantId: scope.tenantId },
      undefined,
      undefined,
      counterpartyProfile,
      restrictions,
    );
    return { ...purchaseResolutionAuthorities(transaction, scope, trusted, market), counterpartyProfile };
  },
);
