import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect } from 'effect';
import type { Redacted } from 'effect';

import { QuantityPreparationViewApi } from './quantity-preparation.ts';
import type { QuantityPreparationViewRequest } from './quantity-preparation.ts';

export interface QuantityPreparationViewClientOptions {
  readonly baseUrl: string | URL;
  readonly compositionRevision: string;
}

type QuantityPreparationViewInvocation = readonly [
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: QuantityPreparationViewClientOptions,
];

/** One owner attempt with its own credential; the caller never reuses a delegated assertion. */
export const executeQuantityPreparationViewWithAuthorization = (
  payload: QuantityPreparationViewRequest,
  ...[credential, requestCorrelation, options]: QuantityPreparationViewInvocation
) =>
  makeGovernedEffectBffClient(
    { api: QuantityPreparationViewApi, credential, defaultApiPrefix: '/catalog-api', requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.quantityPreparation.execute({ payload })));
