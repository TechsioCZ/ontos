import { Array as EffectArray, Order } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  communicationsHandoffRelayDecisions,
  invitationRelayDecisions,
  portalAuthRelayDecisions,
} from '../../packages/core-runtime/src/access/workloads/storefront-client-enrollment.ts';
import { catalogDocumentDisclosureRead } from '../../verticals/catalog/src/api/catalog-document-disclosure.read.ts';
import { commerceCustomerContextManifest } from '../../verticals/commerce-customer-context/vertical.manifest.ts';
import { relayPortalAuthCommunicationRequestAction } from '../../verticals/commerce-customer-context/src/actions/relay-portal-auth-communication-request.action.ts';
import { relayCounterpartyInvitationCommunicationAction } from '../../verticals/commerce-customer-context/src/actions/relay-counterparty-invitation-communication.action.ts';
import { communicationsManifest } from '../../verticals/communications/vertical.manifest.ts';
import { relayMessageHandoffAction } from '../../verticals/communications/src/actions/relay-message-handoff.action.ts';
import { commerceCustomerContextRegisteredWorkloadCalls } from '../../verticals/commerce-customer-context/src/registered-workload-calls.ts';
import { communicationsRegisteredWorkloadCalls } from '../../verticals/communications/src/registered-workload-calls.ts';

/*
 * What a Communications relay holds, derived from what is called on the strength of it (#2379). The Shell delegates a
 * call only while the integration Principal behind the claimed delivery holds the call's own workload, so a relay needs
 * the workload of every call its deliveries lead to: those of the workers that take its messages, those the receiver
 * asks on behalf of such a call, and so on. This checks the listed workers, handoff job and source selectors.
 */

const calls: readonly {
  readonly jobKey: string;
  readonly sourceWorkloadKey?: string;
  readonly workerKey?: string;
  readonly workloadKey: string;
}[] = [...communicationsRegisteredWorkloadCalls, ...commerceCustomerContextRegisteredWorkloadCalls];

const DOCUMENT_DISCLOSURE = 'commerce.catalog.communications-document-disclosure';
const INVITATION_ASSESSMENT = 'commerce.customer-context.communications-invitation-assessment';
const AUTH_ASSESSMENT = 'commerce.customer-context.communications-source-assessment';

/**
 * Every workload reached from the calls of the given workers. `foreignSource` is the assessment of the other message
 * source: Communications asks each source only about its own messages, and the declarations do not say which is whose.
 */
const reachedFrom = (workers: readonly string[], foreignSource?: string): readonly string[] => {
  const reached = new Set(
    calls.flatMap(({ workerKey, workloadKey }) =>
      workerKey !== undefined && workers.includes(workerKey) ? [workloadKey] : [],
    ),
  );
  // Catalog binds document disclosure to this worker at the receiver, outside the sender's call list.
  if (workers.includes('communications.core.prepare-message-handoff')) {
    reached.add(DOCUMENT_DISCLOSURE);
  }
  // A Set is walked in insertion order, so a workload added on the way is walked too.
  for (const source of reached) {
    for (const { jobKey, sourceWorkloadKey, workloadKey } of calls) {
      if (
        sourceWorkloadKey === source &&
        jobKey === 'communications.core.message-handoff' &&
        workloadKey !== foreignSource
      ) {
        reached.add(workloadKey);
      }
    }
  }
  return [...reached];
};
const sorted = (keys: readonly string[]) => EffectArray.sort(keys, Order.String);

it('binds the handoff disclosure workload to the Catalog read', () => {
  expect(catalogDocumentDisclosureRead.descriptor.accessWorkload?.workloads).toEqual([DOCUMENT_DISCLOSURE]);
});

it.each([
  {
    decisions: communicationsHandoffRelayDecisions,
    descriptor: relayMessageHandoffAction.descriptor,
    manifest: communicationsManifest,
    relay: 'communications.core.handoff-relay',
    workers: ['communications.core.prepare-message-handoff'],
  },
  {
    decisions: portalAuthRelayDecisions,
    descriptor: relayPortalAuthCommunicationRequestAction.descriptor,
    foreignSource: INVITATION_ASSESSMENT,
    manifest: commerceCustomerContextManifest,
    relay: 'commerce.customer-context.portal-auth-communication-relay',
    workers: ['commerce.customer-context.submit-portal-auth-communication-request'],
  },
  {
    decisions: invitationRelayDecisions,
    descriptor: relayCounterpartyInvitationCommunicationAction.descriptor,
    foreignSource: AUTH_ASSESSMENT,
    manifest: commerceCustomerContextManifest,
    relay: 'commerce.customer-context.counterparty-invitation-communication-relay',
    workers: [
      'commerce.customer-context.submit-counterparty-invitation-communication-request',
      'commerce.customer-context.observe-counterparty-invitation-communication-outcome',
    ],
  },
])('$relay holds its own key and the workload of every call its deliveries lead to', (profile) => {
  const reached = reachedFrom(profile.workers, profile.foreignSource);

  expect(profile.manifest.originatorActions).toContain(profile.descriptor.actionKey);
  expect(profile.descriptor.accessWorkload?.workloads).toEqual([profile.relay]);
  expect(reached.length).toBeGreaterThan(0);
  expect(sorted(profile.decisions.workloadKeys)).toEqual(sorted([profile.relay, ...reached]));
});

it('never gives a relay the key the provider receipt runs under', () => {
  for (const { workloadKeys } of [
    communicationsHandoffRelayDecisions,
    portalAuthRelayDecisions,
    invitationRelayDecisions,
  ]) {
    expect(workloadKeys).not.toContain('communications.core.messaging-adapter');
  }
});
