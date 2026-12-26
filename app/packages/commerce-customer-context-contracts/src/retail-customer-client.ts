/**
 * One owner attempt per call with its own customer credential; nothing is cached or retried here. An Action carries
 * the caller's idempotency key unchanged.
 */
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import type { Redacted } from 'effect';

import { CounterpartyAccessActionViewApi, CounterpartyAccessReadApi } from './counterparty-access.ts';
import { CounterpartyAccessInvitationAcceptanceViewApi } from './counterparty-access-invitation-acceptance.ts';
import {
  CounterpartyAccessInvitationActionViewApi,
  CounterpartyAccessInvitationReadViewApi,
} from './counterparty-access-invitations.ts';
import { CounterpartyProfileReadApi } from './counterparty-profile.ts';
import { CustomerChangeCommitViewApi } from './customer-change-commits.ts';
import { CustomerPaymentTermsReadApi } from './customer-payment-terms.ts';
import { PortalAccessSubjectsReadApi } from './portal-access-subjects.ts';
import { PortalCounterpartySubjectsReadApi } from './portal-counterparty-subjects.ts';
import { SavedAddressActionViewApi } from './retail-address-changes.ts';
import { SavedAddressReadApi } from './retail-address-book.ts';
import { RetailPaymentTermPreferenceActionViewApi } from './retail-payment-term-preference.ts';
import {
  RepeatCounterpartyOrderActionViewApi,
  RepeatOrderPreparationViewApi,
  RepeatRetailOrderActionViewApi,
} from './repeat-order.ts';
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

export const portalCounterpartySubjectsClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient(
    { api: PortalCounterpartySubjectsReadApi, ...clientConfiguration(request) },
    transport(request),
  );

export const counterpartyProfileClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient({ api: CounterpartyProfileReadApi, ...clientConfiguration(request) }, transport(request));

export const counterpartyAccessReadClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient({ api: CounterpartyAccessReadApi, ...clientConfiguration(request) }, transport(request));

export const counterpartyAccessActionClient = (request: RetailCustomerClientRequest, idempotencyKey: string) =>
  makeGovernedEffectBffClient(
    { api: CounterpartyAccessActionViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );

export const counterpartyAccessInvitationActionClient = (
  request: RetailCustomerClientRequest,
  idempotencyKey: string,
) =>
  makeGovernedEffectBffClient(
    { api: CounterpartyAccessInvitationActionViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );

/** One invitation with the delivery the owner recorded, as the signed-in customer who may read the Counterparty's access. */
export const counterpartyAccessInvitationReadClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient(
    { api: CounterpartyAccessInvitationReadViewApi, ...clientConfiguration(request) },
    transport(request),
  );

/** Accepting an invitation as the signed-in customer; the secret travels only in this one request body. */
export const counterpartyAccessInvitationAcceptanceClient = (
  request: RetailCustomerClientRequest,
  idempotencyKey: string,
) =>
  makeGovernedEffectBffClient(
    { api: CounterpartyAccessInvitationAcceptanceViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );

export const retailPaymentTermPreferenceActionClient = (request: RetailCustomerClientRequest, idempotencyKey: string) =>
  makeGovernedEffectBffClient(
    { api: RetailPaymentTermPreferenceActionViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );

export const customerPaymentTermsClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient(
    { api: CustomerPaymentTermsReadApi, ...clientConfiguration(request) },
    transport(request),
  );

/** The state of one change already sent. */
export const customerChangeCommitClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient(
    { api: CustomerChangeCommitViewApi, ...clientConfiguration(request) },
    transport(request),
  );

/** The customer's own Order as a repeat purchase intent, authorized as that customer. */
export const repeatOrderPreparationClient = (request: RetailCustomerClientRequest) =>
  makeGovernedEffectBffClient(
    { api: RepeatOrderPreparationViewApi, ...clientConfiguration(request) },
    transport(request),
  );

/** Recording the Cart's answer for one repeat of a Retail profile's Order, as the signed-in customer. */
export const repeatRetailOrderActionClient = (request: RetailCustomerClientRequest, idempotencyKey: string) =>
  makeGovernedEffectBffClient(
    { api: RepeatRetailOrderActionViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );

/** Recording the Cart's answer for one repeat of a Counterparty's Order, as the signed-in Buyer. */
export const repeatCounterpartyOrderActionClient = (request: RetailCustomerClientRequest, idempotencyKey: string) =>
  makeGovernedEffectBffClient(
    { api: RepeatCounterpartyOrderActionViewApi, ...clientConfiguration(request), idempotencyKey },
    transport(request),
  );
