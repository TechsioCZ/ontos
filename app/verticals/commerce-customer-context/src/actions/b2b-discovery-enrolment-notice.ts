import type { OutboxMessage } from '@app/core-runtime';
import {
  outboxProducerModuleKey,
  outboxTopic,
} from '@app/commerce-customer-context-contracts/outbox/commerce-customer-context-b2b-discovery-enrolment-changed';
import type { OutboxPayload } from '@app/commerce-customer-context-contracts/outbox/commerce-customer-context-b2b-discovery-enrolment-changed';

const payload: OutboxPayload = { changed: true };
/** The keyless notice that the Counterparties enrolled for B2B discovery may have changed in this commit. */
export const b2bDiscoveryEnrolmentChangedMessage: OutboxMessage = {
  payloadJson: payload,
  producerModuleKey: outboxProducerModuleKey,
  topic: outboxTopic,
};
