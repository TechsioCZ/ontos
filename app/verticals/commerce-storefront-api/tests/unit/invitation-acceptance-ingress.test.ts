import { AcceptCounterpartyAccessInvitationViewRequestSchema } from '@app/commerce-customer-context-contracts/counterparty-access-invitation-acceptance';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { INVITATION_ACCEPTANCE_GATEWAY_OPERATION } from '@app/shared-contracts';
import { Effect, Logger, Redacted, Ref, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import { ChannelRequestState } from '../../api/ingress/channel-request-state.ts';
import type { ChannelRequestRecord, OwnerTrail } from '../../api/ingress/channel-telemetry.ts';
import { acceptInvitationPayload, answerAccept } from '../../api/ingress/invitation-acceptance-ingress.ts';

/*
 * The acceptance route forwards what the claim link carried to Customer Context under the customer's own assertion,
 * and answers only the Counterparty and the public Permissions. The secret reaches the owner request body and nothing
 * else: not the answer, not a problem, not a log line.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = '22222222-2222-4222-8222-222222222222';
const counterpartyId = '77777777-7777-4777-8777-777777777777';
const invitationId = '88888888-8888-4888-8888-888888888888';
const claimProof = 'secret-claim-proof-0123456789';
const proofReference = 'proof-reference-1';
const acceptanceAction = '/commerce-customer-context/counterparty-access-invitation-acceptance';

const decodeSentBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const delegation = (audience: string) => ({
  apiBaseUrl: new URL(`https://owner.example.test/${audience}-api`),
  authorization: Redacted.make('Bearer assertion'),
  compositionRevision: 'revision-1',
});

/** The customer credentials asked for, by audience and the operation they are restricted to. */
const customerDelegations: (readonly [string, string | undefined])[] = [];

const channel: StorefrontChangeChannelContext = {
  change: { forwarding: Effect.void, idempotencyKey: 'storefront intent #1' },
  channel: 'B2B',
  correlationId: 'support-42',
  customer: {
    delegate: (audience, operation) =>
      Effect.sync(() => {
        customerDelegations.push([audience, operation]);
        return delegation(audience);
      }),
  },
  delegate: (audience) => Effect.succeed(delegation(audience)),
  refuse: (cause) => makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
  sellingLegalEntityId: company,
  startedAtMillis: 0,
  storefrontAppId: 'shop-cz',
  tenantId,
};

interface OwnerCall {
  readonly body: unknown;
  readonly headers: Headers;
  readonly url: string;
}

/** Accepts once against a scripted owner, recording what reached it, what was answered and every log line. */
const accept = (owner: () => Response) =>
  Effect.gen(function* acceptOnce() {
    const calls: OwnerCall[] = [];
    const logs: unknown[] = [];
    const replayed = yield* Ref.make(false);
    const state = {
      answered: yield* Ref.make<Pick<ChannelRequestRecord, 'invocationId' | 'noticeCodes' | 'outcomeCode' | 'status'>>({
        outcomeCode: 'SUCCESS',
        status: 200,
      }),
      owners: yield* Ref.make<OwnerTrail>({ called: [] }),
      replayed,
    };
    customerDelegations.length = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const outbound = new Request(input, init);
      const text = await outbound.text();
      calls.push({
        body: text === '' ? undefined : decodeSentBody(text),
        headers: outbound.headers,
        url: outbound.url,
      });
      return outbound.url.endsWith(acceptanceAction) ? owner() : new Response(null, { status: 599 });
    };
    const result = yield* answerAccept(
      { params: { invitationId }, payload: { claimProof, proofReference } },
      channel,
    ).pipe(
      Effect.match({ onFailure: (problem) => ({ problem }), onSuccess: (answer) => ({ answer }) }),
      Effect.provideContext(channelOutboundTransport),
      Effect.provideService(ChannelRequestState, state),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(
        Logger.CurrentLoggers,
        new Set([
          Logger.make((options) => {
            logs.push(Logger.formatStructured.log(options));
          }),
        ]),
      ),
    );
    return { calls, delegations: [...customerDelegations], logs, replayed: yield* Ref.get(replayed), result };
  });

const ownerProblem = (tag: string, status: number, code: string) => () =>
  Response.json(
    { _tag: tag, code, detail: 'refused', status, title: 'refused', type: 'https://ontos.dev/problems/owner' },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

const accepted = (outcome: 'ACCEPTED' | 'ALREADY_ACCEPTED' | 'REPLAYED') => () =>
  Response.json({
    counterpartyId,
    invitationId,
    outcome,
    permissions: ['counterparty.profile.read', 'internal.permission.unknown'],
    scope: { kind: 'counterparty' },
  });

describe('Counterparty invitation acceptance', () => {
  it('states what the claim link carried, which the owner view accepts', () => {
    const payload = acceptInvitationPayload({ invitationId }, { claimProof, proofReference });
    expect(Schema.is(AcceptCounterpartyAccessInvitationViewRequestSchema)(payload)).toBe(true);
    expect(payload).toMatchObject({ claimProofReference: proofReference, invitationId });
    expect(Redacted.value(payload.invitationSecret)).toBe(claimProof);
    expect(JSON.stringify(payload)).not.toContain(claimProof);
  });

  it.effect('forwards one acceptance with the idempotency key and answers the public Permissions only', () =>
    Effect.gen(function* acceptedOnce() {
      for (const outcome of ['ACCEPTED', 'ALREADY_ACCEPTED', 'REPLAYED'] as const) {
        const { calls, delegations, logs, replayed, result } = yield* accept(accepted(outcome));
        expect(calls).toHaveLength(1);
        // the one owner call goes with a credential restricted to the acceptance
        expect(delegations).toStrictEqual([['commerce-customer-context', INVITATION_ACCEPTANCE_GATEWAY_OPERATION]]);
        // only the same request again under its key is marked; an acceptance repeated under a new key is not
        expect(replayed).toBe(outcome === 'REPLAYED');
        expect(calls[0]?.body).toStrictEqual({
          claimProofReference: proofReference,
          invitationId,
          invitationSecret: claimProof,
        });
        expect(calls[0]?.headers.get('idempotency-key')).toBe('storefront intent #1');
        expect(result).toMatchObject({
          answer: {
            body: { counterpartyId, invitationId, permissions: ['counterparty.profile.read'], scope: 'COUNTERPARTY' },
          },
        });
        expect(JSON.stringify(result)).not.toContain(claimProof);
        expect(JSON.stringify(logs)).not.toContain(claimProof);
      }
    }),
  );

  it.effect('answers each owner refusal as its public problem and never names the secret', () =>
    Effect.gen(function* refusals() {
      const cases = [
        [
          ownerProblem('AcceptCounterpartyAccessInvitationActionNotFoundProblem', 404, 'invitation_not_found'),
          { code: 'INVITATION_NOT_FOUND', status: 404 },
        ],
        [
          ownerProblem(
            'AcceptCounterpartyAccessInvitationActionForbiddenProblem',
            403,
            'invitation_recipient_mismatch',
          ),
          { code: 'INVITATION_RECIPIENT_MISMATCH', status: 403 },
        ],
        [
          ownerProblem('AcceptCounterpartyAccessInvitationActionForbiddenProblem', 403, 'invitation_email_unverified'),
          { code: 'INVITATION_EMAIL_UNVERIFIED', status: 403 },
        ],
        [
          ownerProblem('AcceptCounterpartyAccessInvitationActionIneligibleProblem', 422, 'invitation_expired'),
          { code: 'INVITATION_EXPIRED' },
        ],
        [
          ownerProblem('AcceptCounterpartyAccessInvitationActionRateLimitedProblem', 429, 'invitation_rate_limited'),
          { code: 'ACTION_RATE_LIMITED', status: 429 },
        ],
      ] as const;
      for (const [owner, expected] of cases) {
        const { logs, result } = yield* accept(owner);
        expect(result).toMatchObject({ problem: expected });
        expect(JSON.stringify(result)).not.toContain(claimProof);
        expect(JSON.stringify(logs)).not.toContain(claimProof);
      }
    }),
  );
});
