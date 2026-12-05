import type { AnyOutboxWorkerRegistration } from '@app/core-runtime';

// <generated-outbox-worker-imports>
import { executePrivacyMeasureWorker } from './execute-privacy-measure.worker.ts';
import { observeCounterpartyInvitationCommunicationOutcomeWorker } from './observe-counterparty-invitation-communication-outcome.worker.ts';
import { reconcilePartyMergeWorker } from './reconcile-party-merge.worker.ts';
import { requestCounterpartyInvitationCommunicationWorker } from './request-counterparty-invitation-communication.worker.ts';
import { submitCounterpartyInvitationCommunicationRequestWorker } from './submit-counterparty-invitation-communication-request.worker.ts';
import { submitPortalAuthCommunicationRequestWorker } from './submit-portal-auth-communication-request.worker.ts';
// </generated-outbox-worker-imports>

export const outboxWorkers = Object.freeze([
  // <generated-outbox-worker-registrations>
  executePrivacyMeasureWorker,
  observeCounterpartyInvitationCommunicationOutcomeWorker,
  reconcilePartyMergeWorker,
  requestCounterpartyInvitationCommunicationWorker,
  submitCounterpartyInvitationCommunicationRequestWorker,
  submitPortalAuthCommunicationRequestWorker,
  // </generated-outbox-worker-registrations>
]) satisfies readonly AnyOutboxWorkerRegistration[];
