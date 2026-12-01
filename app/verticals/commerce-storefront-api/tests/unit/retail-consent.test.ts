import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import { listRetailConsents, withdrawRetailConsent } from '../../api/ingress/retail-consent-owner.ts';

/*
 * The signed-in customer's own Consent (#332, #1422 RD-06, #1423): Privacy decides as the customer, the edge states
 * only what the storefront sent and publishes only named members, and one withdrawal is forwarded once.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const profileId = '33333333-3333-4333-8333-333333333333';
const ownerBase = 'https://privacy.example.test/privacy-api';
const idempotencyKey = 'storefront consent intent #1';
const scopeRef = 'scope:newsletter';
const decisionId = 'decision:granted';

const consent = {
  decisionId,
  effectiveAt: '2026-01-01T00:00:00.000Z',
  materialDimensions: [{ kind: 'CHANNEL', value: 'EMAIL' }],
  purposeMeaning: 'Newsletter',
  scopeRef,
  state: 'GRANTED',
};

const decodeSentBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface OwnerCall {
  readonly authorization: string | null;
  readonly body: unknown;
  readonly idempotencyKey: string | null;
  readonly url: string;
}

const channelOf = (marks: string[]): StorefrontChangeChannelContext => {
  const delegation = (kind: string) => (audience: string) =>
    Effect.sync(() => {
      marks.push(`${kind}:${audience}`);
      return {
        apiBaseUrl: new URL(ownerBase),
        authorization: Redacted.make(`Bearer ${kind}-assertion`),
        compositionRevision: 'revision-1',
      };
    });
  return {
    change: { forwarding: Effect.sync(() => marks.push('forwarding')), idempotencyKey },
    channel: 'B2C',
    correlationId: 'support-42',
    customer: { delegate: delegation('customer') },
    delegate: delegation('workload'),
    refuse: (cause) =>
      makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
    sellingLegalEntityId: '22222222-2222-4222-8222-222222222222',
    startedAtMillis: 0,
    storefrontAppId: 'shop-cz',
    tenantId,
  };
};

/** Runs one request against a scripted owner and records everything that reached it. */
const run = <Answer, Failure, Requirements>(
  request: (channel: StorefrontChangeChannelContext) => Effect.Effect<Answer, Failure, Requirements>,
  owner: () => Response,
) =>
  Effect.gen(function* runRequest() {
    const calls: OwnerCall[] = [];
    const marks: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const outbound = new Request(input, init);
      calls.push({
        authorization: outbound.headers.get('authorization'),
        body: decodeSentBody(await outbound.text()),
        idempotencyKey: outbound.headers.get('idempotency-key'),
        url: outbound.url,
      });
      return owner();
    };
    const result = yield* request(channelOf(marks)).pipe(
      Effect.match({ onFailure: (problem) => ({ problem }), onSuccess: (answer) => ({ answer }) }),
      Effect.provideContext(channelOutboundTransport),
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return { calls, marks, result };
  });

const problem = (tag: string, status: number, facts: Readonly<Record<string, boolean | string>> = {}) =>
  Response.json(
    { _tag: tag, detail: 'refused', status, title: 'refused', type: 'https://ontos.dev/problems/owner', ...facts },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

const list = (scopeRefs?: readonly [string, ...string[]]) => (channel: StorefrontChangeChannelContext) =>
  listRetailConsents({ params: { profileId }, query: scopeRefs === undefined ? {} : { scopeRef: scopeRefs } }, channel);

const withdraw = (channel: StorefrontChangeChannelContext) =>
  withdrawRetailConsent({ params: { profileId }, payload: { expectedDecisionId: decisionId, scopeRef } }, channel);

describe('own Consent', () => {
  it.effect('asks Privacy as the customer and publishes only the named members', () =>
    Effect.gen(function* lists() {
      const owned = () =>
        Response.json({
          consents: [
            { ...consent, subjectRef: 'subject-secret' },
            { scopeRef: 'scope:profiling', state: 'UNRESOLVED' },
          ],
          partyRef: 'party-secret',
        });
      const { calls, marks, result } = yield* run(list(), owned);
      expect(marks).toStrictEqual(['customer:privacy']);
      expect(calls).toStrictEqual([
        {
          authorization: 'Bearer customer-assertion',
          body: { retailProfileId: profileId },
          idempotencyKey: null,
          url: `${ownerBase}/reads/own-consents`,
        },
      ]);
      expect(result).toStrictEqual({
        answer: { consents: [consent, { scopeRef: 'scope:profiling', state: 'UNRESOLVED' }] },
      });

      const narrowed = yield* run(list([scopeRef, 'scope:of-someone-else']), owned);
      expect(narrowed.calls[0]?.body).toStrictEqual({
        retailProfileId: profileId,
        scopeRefs: [scopeRef, 'scope:of-someone-else'],
      });
    }),
  );

  it.effect('keeps a refused read apart from an unreadable one and never answers an empty list for either', () =>
    Effect.gen(function* refusedReads() {
      const refused = yield* run(list(), () => problem('OwnConsentsForbiddenProblem', 403));
      expect(refused.result).toMatchObject({ problem: { code: 'PROFILE_ACCESS_DENIED' } });
      const unreadable = yield* run(list(), () => problem('OwnConsentsUnavailableProblem', 503, { retryable: true }));
      expect(unreadable.result).toMatchObject({ problem: { code: 'CUSTOMER_DATA_UNAVAILABLE' } });
      expect(unreadable.calls).toHaveLength(1);
    }),
  );

  it.effect('forwards one withdrawal with the storefront key and the same owner payload every time', () =>
    Effect.gen(function* forwards() {
      const withdrawn = () =>
        Response.json({
          consent: { ...consent, decisionId: 'decision:withdrawn', state: 'WITHDRAWN' },
          outcome: 'WITHDRAWN',
        });
      const first = yield* run(withdraw, withdrawn);
      expect(first.marks).toStrictEqual(['customer:privacy', 'forwarding']);
      expect(first.calls).toStrictEqual([
        {
          authorization: 'Bearer customer-assertion',
          body: { expectedDecisionId: decisionId, retailProfileId: profileId, scopeRef },
          idempotencyKey,
          url: `${ownerBase}/privacy/actions/own-consent-withdraw`,
        },
      ]);
      expect(first.result).toStrictEqual({
        answer: { consent: { ...consent, decisionId: 'decision:withdrawn', state: 'WITHDRAWN' }, outcome: 'WITHDRAWN' },
      });
      const repeated = yield* run(withdraw, withdrawn);
      expect(repeated.calls[0]?.body).toStrictEqual(first.calls[0]?.body);
    }),
  );

  it.effect('keeps each owner refusal and claims a rollback only where Privacy proves one', () =>
    Effect.gen(function* refusals() {
      const cases = [
        ['ForbiddenProblem', 403, 'privacy_own_consent_denied', 'ACTION_PERMISSION_DENIED'],
        ['ForbiddenProblem', 403, 'action_permission_denied', 'ACTION_PERMISSION_DENIED'],
        ['IneligibleProblem', 422, 'privacy_action_rejected', 'CONSENT_UPDATE_REJECTED'],
        ['ConflictProblem', 409, 'action_request_hash_conflict', 'ACTION_IDEMPOTENCY_CONFLICT'],
        ['UnavailableProblem', 503, 'privacy_own_consent_unavailable', 'ACTION_SERVICE_UNAVAILABLE'],
      ] as const;
      for (const [suffix, status, code, expected] of cases) {
        const facts = status === 503 ? { code, retryable: true } : { code };
        const { calls, result } = yield* run(withdraw, () =>
          problem(`OwnConsentWithdrawAction${suffix}`, status, facts),
        );
        expect(result, code).toMatchObject({ problem: { code: expected } });
        expect(calls, code).toHaveLength(1);
      }
      const indeterminate = yield* run(withdraw, () =>
        problem('OwnConsentWithdrawActionCommitIndeterminateProblem', 503, {
          invocationId: 'invocation-1',
          resolution: 'RESOLVE_COMMIT',
          retryCommand: false,
        }),
      );
      expect(indeterminate.result).toMatchObject({
        problem: { code: 'ACTION_COMMIT_UNCONFIRMED', invocationId: 'invocation-1' },
      });
      const parked = yield* run(withdraw, () =>
        Response.json(
          { _tag: 'ActionProposalAccepted', expiresAt: '2026-01-02T00:00:00.000Z', proposalId: tenantId },
          { status: 202 },
        ),
      );
      expect(parked.result).toMatchObject({ problem: { code: 'ACTION_APPROVAL_REQUIRED' } });
    }),
  );
});
