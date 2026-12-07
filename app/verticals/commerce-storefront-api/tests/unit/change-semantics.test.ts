import { savedAddressActionClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontChangeChannelContext,
  StorefrontCustomerChannelContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import { Context, Effect, Layer, Redacted, Ref, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient, Headers } from 'effect/http';
import { HttpApiSchema } from 'effect/http-api';

import { addressBookPayloads } from '../../api/ingress/address-book-changes.ts';
import {
  CHANGE_IN_PROGRESS_RETRY_AFTER_SECONDS,
  answerChanged,
  answerCreated,
  answerRemoved,
  answerVersionedRead,
  forwardOwnerIdempotentChange,
  repeatOrForwardChange,
  requireExpectedRevision,
} from '../../api/ingress/change-semantics.ts';
import { admitChannelRequestHeaders } from '../../api/ingress/channel-admission.ts';
import { ChannelRequestState, channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import type { ChannelRequestRecord, OwnerTrail } from '../../api/ingress/channel-telemetry.ts';
import { answerAccess, answerProfile } from '../../api/ingress/counterparty-change-resolution-ingress.ts';
import { answerResolve } from '../../api/ingress/retail-change-resolution-ingress.ts';
import { retailOwnerRequest } from '../../api/ingress/retail-owner.ts';
import { retailAddressBookProfile } from '../../api/ingress/retail-projection.ts';
import type { AddressBookScope } from '../../api/ingress/retail-projection.ts';

/*
 * The REST change semantics of ADR-0037: a storefront that got no answer repeats the same request with the same
 * Idempotency-Key, and the edge answers from the owner's own record, never from anything it keeps. A recorded change is
 * answered as the first send was, a running one is 409 with Retry-After, another body under the key is 422, and only a
 * change the owner never recorded is sent, once.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const counterpartyId = '44444444-4444-4444-8444-444444444444';
const grantId = '55555555-5555-4555-8555-555555555555';
const invocationId = '66666666-6666-4666-8666-666666666666';
const principalId = '77777777-7777-4777-8777-777777777777';
const idempotencyKey = 'storefront intent #1';

interface OwnerCall {
  readonly authorization: string | null;
  readonly body: unknown;
  readonly url: string;
}

const channelOf = (audiences: string[]): StorefrontCustomerChannelContext => ({
  channel: 'B2C',
  correlationId: 'support-42',
  customer: {
    delegate: (audience: string) =>
      Effect.sync(() => {
        audiences.push(audience);
        return {
          apiBaseUrl: new URL(`https://owner.example.test/${audience}-api`),
          authorization: Redacted.make('Bearer customer-assertion'),
          compositionRevision: 'revision-1',
        };
      }),
  },
  delegate: () => Effect.die('A change is asked about as the customer, never as the storefront workload'),
  refuse: (cause) => makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
  sellingLegalEntityId: company,
  startedAtMillis: 0,
  storefrontAppId: 'shop-cz',
  tenantId,
});

const decodeSentBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** Runs one question against a scripted owner and records everything that reached it. */
const run = <Answer, Failure, Requirements>(
  question: (channel: StorefrontCustomerChannelContext) => Effect.Effect<Answer, Failure, Requirements>,
  owner: () => Response,
) =>
  Effect.gen(function* runQuestion() {
    const calls: OwnerCall[] = [];
    const audiences: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const outbound = new Request(input, init);
      calls.push({
        authorization: outbound.headers.get('authorization'),
        body: decodeSentBody(await outbound.text()),
        url: outbound.url,
      });
      return owner();
    };
    const result = yield* question(channelOf(audiences)).pipe(
      Effect.match({ onFailure: (problem) => ({ problem }), onSuccess: (answer) => ({ answer }) }),
      Effect.provideContext(channelOutboundTransport),
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return { audiences, calls, result };
  });

const stated = (state: 'COMMITTED' | 'OPEN' | 'REJECTED') => () =>
  Response.json(state === 'REJECTED' ? { state } : { invocationId, state });

const ownerProblem = (tag: string, status: number) => () =>
  Response.json(
    { _tag: tag, detail: 'refused', status, title: 'refused', type: 'https://ontos.dev/problems/owner' },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

const customerContextRead = 'https://owner.example.test/commerce-customer-context-api/reads/customer-change-commit';

const clearDefault = { operation: 'clear-default-billing', request: { expectedDefaultsRevision: 1 } } as const;

const retailAddress = (channel: StorefrontCustomerChannelContext) =>
  answerResolve({ params: { profileId }, payload: { change: clearDefault, idempotencyKey } }, channel);
const counterpartyAddress = (channel: StorefrontCustomerChannelContext) =>
  answerProfile({ params: { counterpartyId, profileId }, payload: { change: clearDefault, idempotencyKey } }, channel);
const counterpartyRevoke = (channel: StorefrontCustomerChannelContext) =>
  answerAccess(
    {
      params: { counterpartyId },
      payload: {
        change: {
          grantId,
          operation: 'revoke',
          request: { permission: 'counterparty.profile.read', principalId, scope: 'COUNTERPARTY' },
        },
        idempotencyKey,
      },
    },
    channel,
  );

/** The one question the owner was asked, with the content it computes the recorded request hash from. */
const sentTo = (url: string, action: string) => [
  expect.objectContaining({
    authorization: 'Bearer customer-assertion',
    body: { change: expect.objectContaining({ action }), idempotencyKey },
    url,
  }),
];

const ownerBase = 'https://owner.example.test/commerce-customer-context-api';
const lookupUrl = `${ownerBase}/reads/customer-change-commit`;
const actionUrl = `${ownerBase}/commerce-customer-context/actions/clear-default-billing-address`;

const changeChannelOf = (marks: string[], expectedRevision?: number): StorefrontChangeChannelContext => {
  const forwarding = Effect.sync(() => marks.push('forwarding'));
  return {
    change:
      expectedRevision === undefined
        ? { forwarding, idempotencyKey }
        : { expectedRevision, forwarding, idempotencyKey },
    channel: 'B2C',
    correlationId: 'support-42',
    customer: {
      delegate: () =>
        Effect.sync(() => {
          marks.push('delegated');
          return {
            apiBaseUrl: new URL(ownerBase),
            authorization: Redacted.make('Bearer customer-assertion'),
            compositionRevision: 'revision-1',
          };
        }),
    },
    delegate: () => Effect.die('A customer change never uses the workload credential'),
    refuse: (cause) =>
      makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
    sellingLegalEntityId: company,
    startedAtMillis: 0,
    storefrontAppId: 'shop-cz',
    tenantId,
  };
};

const profileOf = (scope: AddressBookScope, params: { readonly profileId: string }) =>
  retailAddressBookProfile(scope, params.profileId);

/** Clears the Retail billing default: the payload of the lookup and of the Action come from the same function. */
const clearBillingDefault = (channel: StorefrontChangeChannelContext) => {
  const payload = addressBookPayloads(profileOf).defaultClearance(
    { params: { profileId }, payload: { expectedDefaultsRevision: 1 } },
    channel,
  );
  return repeatOrForwardChange(channel, {
    lookup: { action: 'clear-default-billing-address', payload },
    send: (owner) =>
      savedAddressActionClient(owner, channel.change.idempotencyKey).pipe(
        Effect.flatMap((actions) => actions.clearDefaultBillingAddressAction.execute({ payload })),
      ),
  });
};

/** The same change through the owner Action's own idempotency, with no lookup first. */
const clearBillingDefaultAtOwner = (channel: StorefrontChangeChannelContext) => {
  const payload = addressBookPayloads(profileOf).defaultClearance(
    { params: { profileId }, payload: { expectedDefaultsRevision: 1 } },
    channel,
  );
  return forwardOwnerIdempotentChange(
    channel,
    retailOwnerRequest(channel).pipe(
      Effect.flatMap((owner) => savedAddressActionClient(owner, channel.change.idempotencyKey)),
      Effect.flatMap((actions) => actions.clearDefaultBillingAddressAction.execute({ payload })),
    ),
  );
};

const cleared = { defaults: { revision: 2 }, outcome: 'CLEARED' };

interface ScriptedOwner {
  readonly action?: () => Response;
  readonly lookup?: () => Response;
}

/** Runs one change against a scripted owner; records the calls, the request state the boundary would answer from. */
const repeat = <Answer, Failure>(
  change: (channel: StorefrontChangeChannelContext) => Effect.Effect<Answer, Failure>,
  owner: ScriptedOwner,
  expectedRevision?: number,
) =>
  Effect.gen(function* runRepeat() {
    const calls: string[] = [];
    const marks: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const { url } = new Request(input);
      calls.push(url);
      marks.push(url === lookupUrl ? 'asked' : 'sent');
      const answer = url === lookupUrl ? owner.lookup : owner.action;
      return answer === undefined ? new Response('unexpected', { status: 599 }) : answer();
    };
    const replayed = yield* Ref.make(false);
    const retryAfter = yield* Ref.make<number | null>(null);
    const state = {
      answered: yield* Ref.make<Pick<ChannelRequestRecord, 'outcomeCode' | 'status'>>({
        outcomeCode: 'SUCCESS',
        status: 200,
      }),
      owners: yield* Ref.make<OwnerTrail>({ called: [] }),
      replayed,
      retryAfter,
    };
    const result = yield* change(changeChannelOf(marks, expectedRevision)).pipe(
      Effect.match({ onFailure: (problem) => ({ problem }), onSuccess: (answer) => ({ answer }) }),
      Effect.provideContext(Context.make(ChannelRequestState, state)),
      Effect.provideContext(channelOutboundTransport),
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return {
      calls,
      marks,
      replayed: yield* Ref.get(replayed),
      result,
      retryAfter: yield* Ref.get(retryAfter),
    };
  });

const recorded = (state: 'COMMITTED' | 'OPEN' | 'REJECTED') => () =>
  Response.json(state === 'REJECTED' ? { state } : { invocationId, state });
const unrecorded = () =>
  Response.json(
    {
      _tag: 'CustomerChangeCommitNotFoundProblem',
      detail: 'not found',
      status: 404,
      title: 'not found',
      type: 'https://ontos.dev/problems/owner',
    },
    { headers: { 'content-type': 'application/problem+json' }, status: 404 },
  );

const ownerRefusal =
  (tag: string, status: number, facts: Readonly<Record<string, string | boolean | number>> = {}) =>
  () =>
    Response.json(
      { _tag: tag, detail: 'refused', status, title: 'refused', type: 'https://ontos.dev/problems/owner', ...facts },
      { headers: { 'content-type': 'application/problem+json' }, status },
    );
const actionRefusal = (suffix: string, status: number, facts?: Readonly<Record<string, string | boolean | number>>) =>
  ownerRefusal(`ClearDefaultBillingAddressAction${suffix}`, status, facts);

describe('a repeated change answered from its owner record', () => {
  it.effect('forwards a change the owner never recorded, once, after asking', () =>
    Effect.gen(function* firstSend() {
      const outcome = yield* repeat(clearBillingDefault, { action: () => Response.json(cleared), lookup: unrecorded });
      expect(outcome.result).toStrictEqual({ answer: { replayed: false, value: cleared } });
      expect(outcome.calls).toStrictEqual([lookupUrl, actionUrl]);
      expect(outcome.marks).toStrictEqual(['delegated', 'asked', 'delegated', 'forwarding', 'sent']);
      expect(outcome.replayed).toBe(false);
    }),
  );

  it.effect("answers a committed change with the owner's saved reply, marked as replayed", () =>
    Effect.gen(function* committedRepeat() {
      const outcome = yield* repeat(clearBillingDefault, {
        action: () => Response.json(cleared),
        lookup: recorded('COMMITTED'),
      });
      expect(outcome.result).toStrictEqual({ answer: { replayed: true, value: cleared } });
      expect(outcome.calls).toStrictEqual([lookupUrl, actionUrl]);
      expect(outcome.replayed).toBe(true);
    }),
  );

  it.effect('answers a committed change whose reply the owner no longer keeps as already committed', () =>
    Effect.gen(function* expiredReply() {
      const outcome = yield* repeat(clearBillingDefault, {
        action: actionRefusal('AlreadyCommittedProblem', 409, { code: 'action_already_committed', invocationId }),
        lookup: recorded('COMMITTED'),
      });
      expect(outcome.result).toStrictEqual({
        problem: expect.objectContaining({ code: 'ACTION_ALREADY_COMMITTED', invocationId, status: 409 }),
      });
      expect(outcome.replayed).toBe(true);
    }),
  );

  it.effect('answers a refused change with the refusal its owner restates, marked as replayed', () =>
    Effect.gen(function* rejectedRepeat() {
      const outcome = yield* repeat(clearBillingDefault, {
        action: actionRefusal('ForbiddenProblem', 403, { code: 'action_permission_denied' }),
        lookup: recorded('REJECTED'),
      });
      expect(outcome.result).toStrictEqual({
        problem: expect.objectContaining({ code: 'ACTION_PERMISSION_DENIED', status: 403 }),
      });
      expect(outcome.replayed).toBe(true);
    }),
  );

  it.effect('answers a change still running as 409 with Retry-After and sends nothing', () =>
    Effect.gen(function* stillRunning() {
      const outcome = yield* repeat(clearBillingDefault, { lookup: recorded('OPEN') });
      expect(outcome.result).toStrictEqual({
        problem: expect.objectContaining({ code: 'ACTION_CHANGE_IN_PROGRESS', retryable: true, status: 409 }),
      });
      expect(outcome.calls).toStrictEqual([lookupUrl]);
      expect(outcome.marks).not.toContain('forwarding');
      expect(outcome.retryAfter).toBe(CHANGE_IN_PROGRESS_RETRY_AFTER_SECONDS);
      expect(outcome.replayed).toBe(false);
    }),
  );

  it.effect('answers the same key with another body as 422, which the owner refuses without running it', () =>
    Effect.gen(function* otherBody() {
      const outcome = yield* repeat(clearBillingDefault, {
        action: actionRefusal('ConflictProblem', 409, { code: 'action_request_hash_conflict' }),
        lookup: unrecorded,
      });
      expect(outcome.result).toStrictEqual({
        problem: expect.objectContaining({ code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 422 }),
      });
      expect(outcome.replayed).toBe(false);
    }),
  );

  it.effect('never forwards a change whose record the owner could not answer', () =>
    Effect.gen(function* unknownRecord() {
      for (const [lookup, expected] of [
        [
          ownerRefusal('CustomerChangeCommitUnavailableProblem', 503, { retryable: true }),
          { retryable: true, status: 503 },
        ],
        [() => new Response('gateway', { status: 502 }), { retryable: true, status: 503 }],
        [ownerRefusal('CustomerChangeCommitInternalProblem', 500), { status: 503 }],
      ] as const) {
        const outcome = yield* repeat(clearBillingDefault, { lookup });
        expect(outcome.result).toStrictEqual({
          problem: expect.objectContaining({ code: 'ACTION_SERVICE_UNAVAILABLE', ...expected }),
        });
        expect(outcome.calls).toStrictEqual([lookupUrl]);
        expect(outcome.marks).not.toContain('forwarding');
      }
      const forbidden = yield* repeat(clearBillingDefault, {
        lookup: ownerRefusal('CustomerChangeCommitForbiddenProblem', 403),
      });
      expect(forbidden.result).toStrictEqual({
        problem: expect.objectContaining({ code: 'ACTION_PERMISSION_DENIED' }),
      });
      expect(forbidden.calls).toStrictEqual([lookupUrl]);
    }),
  );

  it.effect('leaves an indeterminate commit unconfirmed after the one send (ACT-05)', () =>
    Effect.gen(function* indeterminate() {
      for (const action of [
        actionRefusal('CommitIndeterminateProblem', 503, { invocationId }),
        () => new Response('gateway', { status: 502 }),
      ]) {
        const outcome = yield* repeat(clearBillingDefault, { action, lookup: unrecorded });
        expect(outcome.result).toStrictEqual({
          problem: expect.objectContaining({ code: 'ACTION_COMMIT_UNCONFIRMED' }),
        });
        expect(outcome.calls).toStrictEqual([lookupUrl, actionUrl]);
      }
    }),
  );

  it.effect('answers a stale If-Match as 412, and a stale revision stated otherwise as 409', () =>
    Effect.gen(function* staleRevision() {
      const stale = {
        action: actionRefusal('ConflictProblem', 409, { code: 'saved_address_conflict' }),
        lookup: unrecorded,
      };
      const withIfMatch = yield* repeat(clearBillingDefault, stale, 1);
      expect(withIfMatch.result).toStrictEqual({
        problem: expect.objectContaining({
          _tag: 'StorefrontPreconditionFailedProblem',
          code: 'ACTION_REVISION_CONFLICT',
          status: 412,
        }),
      });
      const withoutIfMatch = yield* repeat(clearBillingDefault, stale);
      expect(withoutIfMatch.result).toStrictEqual({
        problem: expect.objectContaining({ code: 'ACTION_REVISION_CONFLICT', status: 409 }),
      });
      // A refused change is restated, never compared again: its conflict is not a stale If-Match.
      const refusedRepeat = yield* repeat(
        clearBillingDefault,
        {
          action: actionRefusal('ConflictProblem', 409, { code: 'action_invocation_state_invalid' }),
          lookup: recorded('REJECTED'),
        },
        1,
      );
      expect(refusedRepeat.result).toStrictEqual({
        problem: expect.objectContaining({ code: 'ACTION_REVISION_CONFLICT', status: 409 }),
      });
    }),
  );
});

describe('a repeated change answered by its owner Action alone', () => {
  it.effect('sends the change without a lookup and answers what the owner Action states', () =>
    Effect.gen(function* ownerIdempotency() {
      const first = yield* repeat(clearBillingDefaultAtOwner, { action: () => Response.json(cleared) });
      expect(first.result).toStrictEqual({ answer: cleared });
      expect(first.calls).toStrictEqual([actionUrl]);
      expect(first.replayed).toBe(false);
      for (const [action, expected] of [
        [
          actionRefusal('AlreadyCommittedProblem', 409, { code: 'action_already_committed', invocationId }),
          { code: 'ACTION_ALREADY_COMMITTED', status: 409 },
        ],
        [
          actionRefusal('ConflictProblem', 409, { code: 'action_request_hash_conflict' }),
          { code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 422 },
        ],
        [actionRefusal('CommitIndeterminateProblem', 503), { code: 'ACTION_COMMIT_UNCONFIRMED', status: 503 }],
      ] as const) {
        const outcome = yield* repeat(clearBillingDefaultAtOwner, { action });
        expect(outcome.result).toStrictEqual({ problem: expect.objectContaining(expected) });
        expect(outcome.calls).toStrictEqual([actionUrl]);
      }
    }),
  );
});

describe('If-Match and ETag', () => {
  it.effect('admits one strong revision tag on a change and refuses any other form before an owner is asked', () =>
    Effect.gen(function* ifMatch() {
      const headers = { 'idempotency-key': idempotencyKey, 'ontos-channel': 'B2C' };
      const admit = (extra: Readonly<Record<string, string>>) =>
        admitChannelRequestHeaders('retail-address-book.remove', Headers.fromInput({ ...headers, ...extra })).pipe(
          Effect.match({ onFailure: ({ code }) => ({ code }), onSuccess: (admitted) => admitted }),
        );
      expect(yield* admit({})).toStrictEqual({ channel: 'B2C', idempotencyKey });
      expect(yield* admit({ 'if-match': '"4"' })).toStrictEqual({
        channel: 'B2C',
        expectedRevision: 4,
        idempotencyKey,
      });
      for (const tag of ['W/"4"', '*', '"4", "5"', '4', '"-1"']) {
        expect(yield* admit({ 'if-match': tag })).toStrictEqual({ code: 'REQUEST_INVALID' });
      }
    }),
  );

  it.effect('refuses a versioned change without If-Match as 428 and hands on the stated revision', () =>
    Effect.gen(function* required() {
      const missing = yield* Effect.flip(requireExpectedRevision(changeChannelOf([])));
      expect(missing).toMatchObject({ code: 'ACTION_REVISION_REQUIRED', status: 428 });
      expect(yield* requireExpectedRevision(changeChannelOf([], 7))).toBe(7);
    }),
  );

  it.effect('answers ETag, Location and an empty removal as the declared response headers', () =>
    Effect.gen(function* answers() {
      expect(answerVersionedRead({ id: 'a' }, 3)).toStrictEqual(
        HttpApiSchema.withHeaders({ body: { id: 'a' }, headers: { etag: 3 } }),
      );
      expect(answerCreated({ id: 'a' }, { location: '/storefront/v1/things/a', revision: 1 })).toStrictEqual(
        HttpApiSchema.withHeaders({ body: { id: 'a' }, headers: { etag: 1, location: '/storefront/v1/things/a' } }),
      );
      expect(answerCreated({ id: 'a' }, { location: '/storefront/v1/things/a' }).headers).toStrictEqual({
        location: '/storefront/v1/things/a',
      });
      expect(answerChanged({ id: 'a' }, 2).headers).toStrictEqual({ etag: 2 });
      expect(answerChanged({ id: 'a' }).headers).toStrictEqual({});
      const removed = yield* answerRemoved;
      expect([removed.body, removed.headers]).toStrictEqual([undefined, {}]);
    }),
  );
});

/** The change-resolutions routes stay until srest-03 replaces them with the repeat above. */
describe('uncertain change resolution (change-resolutions routes)', () => {
  for (const { action, audience, name, problemPrefix, question, url } of [
    {
      action: 'clear-default-billing-address',
      audience: 'commerce-customer-context',
      name: 'a Retail address change',
      problemPrefix: 'CustomerChangeCommit',
      question: retailAddress,
      url: customerContextRead,
    },
    {
      action: 'clear-default-billing-address',
      audience: 'commerce-customer-context',
      name: 'a Counterparty address change',
      problemPrefix: 'CustomerChangeCommit',
      question: counterpartyAddress,
      url: customerContextRead,
    },
    {
      action: 'revoke-counterparty-commerce-access',
      audience: 'commerce-customer-context',
      name: 'a Counterparty access change',
      problemPrefix: 'CustomerChangeCommit',
      question: counterpartyRevoke,
      url: customerContextRead,
    },
  ]) {
    it.effect(`asks the owner of ${name} once, as the customer, and allows a repeat only while open`, () =>
      Effect.gen(function* asksTheOwner() {
        for (const state of ['COMMITTED', 'OPEN', 'REJECTED'] as const) {
          const { audiences, calls, result } = yield* run(question, stated(state));

          expect(audiences).toStrictEqual([audience]);
          expect(calls).toStrictEqual(sentTo(url, action));
          expect(result).toStrictEqual({
            answer: {
              ...(state !== 'REJECTED' && { invocationId }),
              retryCommand: state === 'OPEN',
              state,
            },
          });
        }
      }),
    );

    it.effect(`never states ${name} the owner could not answer as open`, () =>
      Effect.gen(function* ownerRefuses() {
        for (const [owner, code] of [
          [ownerProblem(`${problemPrefix}NotFoundProblem`, 404), 'CUSTOMER_DATA_NOT_FOUND'],
          [ownerProblem(`${problemPrefix}ForbiddenProblem`, 403), 'PROFILE_ACCESS_DENIED'],
          [ownerProblem(`${problemPrefix}UnavailableProblem`, 503), 'CUSTOMER_DATA_UNAVAILABLE'],
          [() => new Response('gateway', { status: 502 }), 'CUSTOMER_DATA_UNAVAILABLE'],
        ] as const) {
          const { result } = yield* run(question, owner);

          expect(result).toStrictEqual({ problem: expect.objectContaining({ code }) });
        }
      }),
    );
  }

  it.effect('states a Counterparty access change with the exact Counterparty, recipient and grant', () =>
    Effect.gen(function* statesTheGrant() {
      const { calls } = yield* run(counterpartyRevoke, stated('OPEN'));

      expect(calls[0]?.body).toStrictEqual({
        change: {
          action: 'revoke-counterparty-commerce-access',
          payload: expect.objectContaining({
            counterpartyRef: expect.objectContaining({ resourceId: counterpartyId, tenantId }),
            grantRef: expect.objectContaining({ resourceId: grantId, tenantId }),
            permission: 'counterparty.profile.read',
            recipient: { principalId, tenantId },
          }),
        },
        idempotencyKey,
      });
    }),
  );
});
