import { pricingApi } from '@app/pricing/api';
import { issueGatewayContext, makeOperationGateway } from '@app/shared-contracts';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { symmyIntegrationApi } from '@app/symmy-integration/api';
import { Effect, Redacted } from 'effect';
import { HttpApi } from 'effect/http-api';
import { newUuid as uuid } from './browser-crypto.ts';

// These two reads are published in the owners' aggregate APIs, not as standalone package clients.
// Use their declared endpoint groups unchanged, including the exact success and Problem Details schemas.
const scopeApi = HttpApi.make('StaffPriceScopes').add(pricingApi.groups.externalPriceSourceScopes);
const sourceApi = HttpApi.make('StaffStockSources').add(symmyIntegrationApi.groups.symmyCompanyStockSource);
const pricingGateway = makeOperationGateway('pricing');
// A shop operator can read the stock source without access to Integrace. Ask Shell directly; Symmy authorizes the read.
const symmyGateway = makeOperationGateway('symmy-integration', (payload, options) =>
  issueGatewayContext(payload, options),
);

export const priceScopes = uuid.pipe(
  Effect.flatMap((requestCorrelation) =>
    pricingGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
      makeGovernedEffectBffClient(
        { api: scopeApi, credential: Redacted.make(credential), defaultApiPrefix: '/pricing-api', requestCorrelation },
        { baseUrl: apiBaseUrl, compositionRevision },
      ).pipe(Effect.flatMap((client) => client.externalPriceSourceScopes.execute({ payload: {} }))),
    ),
  ),
);
export const stockSources = uuid.pipe(
  Effect.flatMap((requestCorrelation) =>
    symmyGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
      makeGovernedEffectBffClient(
        {
          api: sourceApi,
          credential: Redacted.make(credential),
          defaultApiPrefix: '/symmy-integration-api',
          requestCorrelation,
        },
        { baseUrl: apiBaseUrl, compositionRevision },
      ).pipe(Effect.flatMap((client) => client.symmyCompanyStockSource.execute({ payload: {} }))),
    ),
  ),
);
