import { describe, expect, it } from 'effect-rstest';

import { INVITATION_EVIDENCE, invitationRouteOf } from '../../api/auth/gateway-invitation-route-scope.ts';
import type { InvitationRouteCall } from '../../api/auth/gateway-invitation-route-scope.ts';

/**
 * #1405 INV-COM-12 (HR-12): the reviewed invitation route of the owner's outcome observer. It may name the invitation's
 * company only for the Communications outcome feed Read, and only as itself; every other worker, declaration or receiver
 * is no route.
 */

const outcomeFeedCall: InvitationRouteCall = {
  audience: 'communications',
  declarationKey: 'communications.core.communication-outcome-feed.read',
  entrypointKey: 'communications.core.api.communication-outcome-feed',
  originalActionKey: INVITATION_EVIDENCE.relayAction,
  schemaVersion: '1',
  sourceAppId: 'commerce-customer-context',
  workerKey: INVITATION_EVIDENCE.outcomeWorker,
  workloadKey: 'communications.core.request-source',
};

const submitCall: InvitationRouteCall = {
  ...outcomeFeedCall,
  declarationKey: 'communications.core.communication-request.submit',
  entrypointKey: INVITATION_EVIDENCE.submitAction,
  workerKey: INVITATION_EVIDENCE.sourceWorker,
};

describe('the invitation outcome observer route', () => {
  it('admits the outcome feed Read of the outcome observer as a source hop of the relayed reference', () => {
    expect(invitationRouteOf(outcomeFeedCall)).toMatchObject({
      hop: 'SOURCE',
      workerKey: INVITATION_EVIDENCE.outcomeWorker,
    });
    expect(invitationRouteOf(submitCall)).toMatchObject({ hop: 'SOURCE', workerKey: INVITATION_EVIDENCE.sourceWorker });
  });

  it('gives the outcome observer no other call, and no other worker its call', () => {
    const refused: readonly Partial<InvitationRouteCall>[] = [
      // the observer never submits a request
      { declarationKey: submitCall.declarationKey, entrypointKey: submitCall.entrypointKey },
      // the source worker and the Portal Auth worker do not read the feed through the invitation route
      { workerKey: INVITATION_EVIDENCE.sourceWorker },
      { workerKey: 'commerce.customer-context.submit-portal-auth-communication-request' },
      // another workload, receiver, origin, source deployment or contract version is no route
      { workloadKey: 'commerce.customer-context.communications-invitation-release' },
      { audience: 'privacy' },
      { originalActionKey: INVITATION_EVIDENCE.submitAction },
      { sourceAppId: 'communications' },
      { schemaVersion: '2' },
    ];
    for (const change of refused) {
      expect(invitationRouteOf({ ...outcomeFeedCall, ...change })).toBeUndefined();
    }
  });
});
