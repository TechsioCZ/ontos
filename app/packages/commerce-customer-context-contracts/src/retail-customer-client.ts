/**
 * One owner attempt per call with its own customer credential; nothing is cached or retried here. An Action carries
 * the caller's idempotency key unchanged.
 */
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import type { Redacted } from 'effect';

import { PortalAccessSubjectsReadApi } from './portal-access-subjects.ts';
import { SavedAddressActionViewApi } from './retail-address-changes.ts';
import { SavedAddressReadApi } from './retail-address-book.ts';
import { RetailProfileReadApi } from './retail-profile.ts';

export interface RetailCustomerClientRequest {
  readonly baseUrl: URL;
  readonly compositionRevision: string;
  readonly credential: Redacted.Redacted;
  readonly requestCorrelation: string;
}

const clientConfiguration = ({ credential, requestCorrelation }: RetailCustomerClientRequest) => ({
  credential,
  defaultApiPrefix: '/commerce-customer-context-api',
  requestCorrelation,
});

const transport = ({ baseUrl, compositionRevision }: RetailCustomerClientRequest) => ({ baseUrl, compositionRevision });

export const portalAccessSubjectsClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient(
    { api: PortalAccessSubjectsReadApi, ...clientConfiguration(request) },
    transport(request),
  );

export const retailProfileClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient({ api: RetailProfileReadApi, ...clientConfiguration(request) }, transport(request));

export const savedAddressReadClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient({ api: SavedAddressReadApi, ...clientConfiguration(request) }, transport(request));

export const savedAddressActionClient = (request: RetailCustomerClientRequest, idempotencyKey: string) =>
  makeGovernedEffectBffClient(
    { api: SavedAddressActionViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );
