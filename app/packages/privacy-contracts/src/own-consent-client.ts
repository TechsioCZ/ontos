/**
 * One owner attempt per call with its own customer credential; nothing is cached or retried here. The withdrawal
 * carries the caller's idempotency key unchanged.
 */
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import type { Redacted } from 'effect';

import { OwnChangeCommitViewApi, OwnConsentWithdrawViewApi, OwnConsentsViewApi } from './own-consent.ts';

export interface OwnConsentClientRequest {
  readonly baseUrl: URL;
  readonly compositionRevision: string;
  readonly credential: Redacted.Redacted;
  readonly requestCorrelation: string;
}

const clientConfiguration = ({ credential, requestCorrelation }: OwnConsentClientRequest) => ({
  credential,
  defaultApiPrefix: '/privacy-api',
  requestCorrelation,
});

const transport = ({ baseUrl, compositionRevision }: OwnConsentClientRequest) => ({ baseUrl, compositionRevision });

export const ownConsentsClient = (request: OwnConsentClientRequest) =>
  makeGovernedEffectBffClient({ api: OwnConsentsViewApi, ...clientConfiguration(request) }, transport(request));

export const ownConsentWithdrawClient = (request: OwnConsentClientRequest, idempotencyKey: string) =>
  makeGovernedEffectBffClient(
    { api: OwnConsentWithdrawViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );

/** The state of one withdrawal already sent, asked for under the same idempotency key. */
export const ownChangeCommitClient = (request: OwnConsentClientRequest, idempotencyKey: string) =>
  makeGovernedEffectBffClient(
    { api: OwnChangeCommitViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );
