import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect, Redacted } from 'effect';
import { SymmyVariantSalesTermsApi } from '../../shared/apis/symmy-variant-sales-terms.ts';
import type { SymmyVariantSalesTermsRequest } from '../../shared/apis/symmy-variant-sales-terms.ts';
import { operationGateway } from './action-gateway.ts';

export interface SymmyVariantSalesTermsClientOptions {
  readonly baseUrl?: string | URL;
  readonly compositionRevision?: string;
}

type SymmyVariantSalesTermsAuthorizedInvocation = readonly [
  credential: string,
  requestCorrelation: string,
  options?: SymmyVariantSalesTermsClientOptions,
];

type SymmyVariantSalesTermsOperationInvocation = readonly [
  requestCorrelation: string,
  options?: SymmyVariantSalesTermsClientOptions,
];

const symmyVariantSalesTermsClient = (
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: SymmyVariantSalesTermsClientOptions,
) =>
  makeGovernedEffectBffClient(
    {
      api: SymmyVariantSalesTermsApi,
      credential,
      defaultApiPrefix: '/symmy-integration-api',
      requestCorrelation,
    },
    options,
  );

export const executeSymmyVariantSalesTermsWithAuthorization = (
  payload: SymmyVariantSalesTermsRequest,
  ...[credential, requestCorrelation, options = {}]: SymmyVariantSalesTermsAuthorizedInvocation
) =>
  symmyVariantSalesTermsClient(Redacted.make(credential), requestCorrelation, options).pipe(
    Effect.flatMap((client) => client.symmyVariantSalesTerms.execute({ payload })),
  );

export const executeSymmyVariantSalesTerms = (
  payload: SymmyVariantSalesTermsRequest,
  ...[requestCorrelation, options = {}]: SymmyVariantSalesTermsOperationInvocation
) =>
  operationGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
    executeSymmyVariantSalesTermsWithAuthorization(payload, credential, requestCorrelation, {
      ...options,
      baseUrl: apiBaseUrl,
      compositionRevision,
    }),
  );
