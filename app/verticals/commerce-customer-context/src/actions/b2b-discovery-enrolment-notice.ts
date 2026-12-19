import type { OutboxMessage } from '@app/core-runtime';
import {
  outboxProducerModuleKey,
  outboxTopic,
} from '../../shared/outbox/commerce-customer-context-b2b-discovery-enrolment-changed.ts';
import type { OutboxPayload } from '../../shared/outbox/commerce-customer-context-b2b-discovery-enrolment-changed.ts';

const payload: OutboxPayload = { changed: true };
/** The keyless notice that the Counterparties enrolled for B2B discovery may have changed in this commit. */
export const b2bDiscoveryEnrolmentChangedMessage: OutboxMessage = {
  payloadJson: payload,
  producerModuleKey: outboxProducerModuleKey,
  topic: outboxTopic,
};
