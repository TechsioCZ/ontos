import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect } from 'effect';
import type { Redacted } from 'effect';

import { CartQuantityPreparationViewApi } from './catalog-quantity-preparation-view.ts';
import type { CartQuantityPreparationViewRequest } from './catalog-quantity-preparation-view.ts';

export interface CartQuantityPreparationViewClientOptions {
  readonly baseUrl: string | URL;
  readonly compositionRevision: string;
}

/** One owner attempt with its own credential; the caller never reuses a delegated assertion. */
export const executeCartQuantityPreparationViewWithAuthorization = (
  payload: CartQuantityPreparationViewRequest,
  ...[credential, requestCorrelation, options]: readonly [
    credential: Redacted.Redacted,
    requestCorrelation: string,
    options: CartQuantityPreparationViewClientOptions,
  ]
) =>
  makeGovernedEffectBffClient(
    { api: CartQuantityPreparationViewApi, credential, defaultApiPrefix: '/catalog-api', requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.quantityPreparation.execute({ payload })));
