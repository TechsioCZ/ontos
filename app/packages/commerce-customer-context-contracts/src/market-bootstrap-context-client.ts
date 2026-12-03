import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect } from 'effect';
import type { Redacted } from 'effect';

import { MarketBootstrapContextApi } from './market-bootstrap-context.ts';
import type { MarketBootstrapContextRequest } from './market-bootstrap-context.ts';

export interface MarketBootstrapContextClientOptions {
  readonly baseUrl: string | URL;
  readonly compositionRevision: string;
}

type MarketBootstrapContextInvocation = readonly [
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: MarketBootstrapContextClientOptions,
];

/** One owner attempt with its own credential; the caller never reuses a delegated assertion. */
export const executeMarketBootstrapContextWithAuthorization = (
  payload: MarketBootstrapContextRequest,
  ...[credential, requestCorrelation, options]: MarketBootstrapContextInvocation
) =>
  makeGovernedEffectBffClient(
    {
      api: MarketBootstrapContextApi,
      credential,
      defaultApiPrefix: '/commerce-customer-context-api',
      requestCorrelation,
    },
    options,
  ).pipe(Effect.flatMap((client) => client.marketBootstrapResolution.execute({ payload })));
