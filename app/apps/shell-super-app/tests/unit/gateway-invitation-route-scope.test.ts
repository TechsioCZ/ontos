import { ConfigProvider, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  INVITATION_EVIDENCE,
  INVITATION_HANDOFF_SIGNED_VARIABLE,
  invitationHandoffSigned,
  invitationRouteOf,
} from '../../api/auth/gateway-invitation-route-scope.ts';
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

describe('the traced handoff of the invitation release (#2380)', () => {
  it('is for the release Read alone', () => {
    const handoff: InvitationRouteCall = {
      audience: 'commerce-customer-context',
      declarationKey: 'commerce.customer-context.counterparty-invitation-release.read',
      entrypointKey: 'commerce.customer-context.api.counterparty-invitation-release',
      originalActionKey: INVITATION_EVIDENCE.handoffRelayAction,
      schemaVersion: '1',
      sourceAppId: 'communications',
      workerKey: INVITATION_EVIDENCE.handoffWorker,
      workloadKey: 'commerce.customer-context.communications-invitation-release',
    };
    const assessment: InvitationRouteCall = {
      ...handoff,
      declarationKey: 'commerce.customer-context.counterparty-invitation-assessment.read',
      entrypointKey: 'commerce.customer-context.api.counterparty-invitation-assessment',
      workloadKey: 'commerce.customer-context.communications-invitation-assessment',
    };
    expect(
      [handoff, assessment, submitCall, outcomeFeedCall].map((call) => {
        const route = invitationRouteOf(call);
        return [route?.hop, route?.signsHandoff];
      }),
    ).toEqual([
      ['HANDOFF', true],
      ['HANDOFF', undefined],
      ['SOURCE', undefined],
      ['SOURCE', undefined],
    ]);
  });

  it.effect.each([
    ['true', true],
    ['false', false],
    ['1', false],
    ['', false],
    [undefined, false],
  ] as const)('the deployment flag %s signs it: %s', ([flag, signed]) =>
    Effect.gen(function* deployed() {
      expect(yield* invitationHandoffSigned).toBe(signed);
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(flag === undefined ? {} : { [INVITATION_HANDOFF_SIGNED_VARIABLE]: flag }),
      ),
    ),
  );
});
