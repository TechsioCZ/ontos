/**
 * Every tenant module's Outbox worker with its delivery contract (payload schema fingerprint and attempt budget),
 * read from the owners' own worker registries (`verticals/<owner>/src/workers/index.ts`).
 */
import type { AnyOutboxWorkerRegistration } from '../../../packages/core-runtime/src/outbox/definition.ts';
import { outboxDeliveryContractOf } from '../../../packages/core-runtime/src/outbox/delivery-contract.ts';
import { outboxWorkers as channelPublicationWorkers } from '../../../verticals/channel-publication/src/workers/index.ts';
import { outboxWorkers as commerceCartWorkers } from '../../../verticals/commerce-cart/src/workers/index.ts';
import { outboxWorkers as commerceCustomerContextWorkers } from '../../../verticals/commerce-customer-context/src/workers/index.ts';
import { outboxWorkers as commerceOrderWorkers } from '../../../verticals/commerce-order/src/workers/index.ts';
import { outboxWorkers as commerceSearchWorkers } from '../../../verticals/commerce-search/src/workers/index.ts';
import { outboxWorkers as communicationsWorkers } from '../../../verticals/communications/src/workers/index.ts';
import { outboxWorkers as financeBillingWorkers } from '../../../verticals/finance-billing/src/workers/index.ts';
import { outboxWorkers as inventoryWorkers } from '../../../verticals/inventory/src/workers/index.ts';
import { outboxWorkers as partyRegistryWorkers } from '../../../verticals/party-registry/src/workers/index.ts';
import { outboxWorkers as paymentWorkers } from '../../../verticals/payment/src/workers/index.ts';
import { outboxWorkers as privacyWorkers } from '../../../verticals/privacy/src/workers/index.ts';
import { outboxWorkers as projectsWorkers } from '../../../verticals/projects/src/workers/index.ts';
import { outboxWorkers as symmyIntegrationWorkers } from '../../../verticals/symmy-integration/src/workers/index.ts';

/** Every owner worker registry; the pin test checks this lists each owner that has `src/workers/index.ts`. */
export const TENANT_WORKER_REGISTRIES = {
  'channel-publication': channelPublicationWorkers,
  'commerce-cart': commerceCartWorkers,
  'commerce-customer-context': commerceCustomerContextWorkers,
  'commerce-order': commerceOrderWorkers,
  'commerce-search': commerceSearchWorkers,
  communications: communicationsWorkers,
  'finance-billing': financeBillingWorkers,
  inventory: inventoryWorkers,
  'party-registry': partyRegistryWorkers,
  payment: paymentWorkers,
  privacy: privacyWorkers,
  projects: projectsWorkers,
  'symmy-integration': symmyIntegrationWorkers,
} as const satisfies Readonly<Record<string, readonly AnyOutboxWorkerRegistration[]>>;

export interface PinnedWorkerDeliveryContract {
  readonly maxAttempts: number;
  readonly payloadSchemaSha256: string;
  readonly topic: string;
  readonly workerKey: string;
}

export const tenantWorkerDeliveryContracts = (): readonly PinnedWorkerDeliveryContract[] =>
  Object.values(TENANT_WORKER_REGISTRIES)
    .flat()
    .map(({ descriptor }) => ({ ...outboxDeliveryContractOf(descriptor), topic: descriptor.topic }))
    .toSorted((left, right) => left.workerKey.localeCompare(right.workerKey));
