import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect } from 'effect';
import type { Redacted } from 'effect';

import { AssortmentSetCompositionViewApi } from '../apis/assortment-set-composition-view.ts';
import type { AssortmentSetCompositionViewRequest } from '../apis/assortment-set-composition-view.ts';

export interface AssortmentSetCompositionViewClientOptions {
  readonly baseUrl: string | URL;
  readonly compositionRevision: string;
}

/** One owner attempt with its own credential; the caller never reuses a delegated assertion. */
export const executeAssortmentSetCompositionViewWithAuthorization = (
  payload: AssortmentSetCompositionViewRequest,
  ...[credential, requestCorrelation, options]: readonly [
    credential: Redacted.Redacted,
    requestCorrelation: string,
    options: AssortmentSetCompositionViewClientOptions,
  ]
) =>
  makeGovernedEffectBffClient(
    { api: AssortmentSetCompositionViewApi, credential, defaultApiPrefix: '/catalog-api', requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.assortmentSetComposition.execute({ payload })));
