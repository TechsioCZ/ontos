import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  RetailAddressBookChannelApi,
  StorefrontRetailAddressBookAddRequestSchema,
  StorefrontRetailAddressBookSetDefaultRequestSchema,
  StorefrontRetailAddressBookUpdateRequestSchema,
} from '@app/commerce-storefront-api-contracts/retail-address-book';
import { Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { HttpApiSchema } from 'effect/http-api';

import { answerRemoved } from '../../api/ingress/change-semantics.ts';
import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import {
  addRetailAddress,
  clearRetailBillingDefault,
  clearRetailDeliveryDefault,
  removeRetailAddress,
  setRetailBillingDefault,
  setRetailDeliveryDefault,
  updateRetailAddress,
} from '../../api/ingress/retail-address-book-changes.ts';

/*
 * One saved address change of the signed-in customer (#1423): asked about first, then forwarded once, as the customer,
 * with the storefront's own idempotency key and the If-Match revision, and answered with exactly what the owner proved
 * happened.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const addressId = '44444444-4444-4444-8444-444444444444';
const invocationId = '55555555-5555-4555-8555-555555555555';
const ownerBase = 'https://owner.example.test/commerce-customer-context-api';
const idempotencyKey = 'storefront intent #1 / é~';

const profile = {
  kind: 'RETAIL',
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
};
const savedAddressRef = {
  moduleId: 'commerce.customer-context',
  resourceId: addressId,
  resourceType: 'commerce.customer-context.saved-address',
  tenantId,
};
const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };
const reason = 'storefront-customer-request';

const ownerAddress = {
  label: 'Doma',
  lifecycle: 'ACTIVE',
  origin: { kind: 'COMMERCE_ONLY', partyRef: 'party-secret', postalAddress },
  profile,
  purposes: ['DELIVERY'],
  revision: 2,
  savedAddressRef,
};
const publicAddress = {
  addressId,
  label: 'Doma',
  postalAddress,
  purposes: ['DELIVERY'],
  revision: 2,
  source: 'COMMERCE',
};
const ownerDefaults = { billing: savedAddressRef, revision: 3 };
const publicDefaults = { billingAddressId: addressId, revision: 3 };

const decodeSentBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface OwnerCall {
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string | null>>;
  readonly method: string;
  readonly url: string;
}

const forwardedHeaders = ['authorization', 'idempotency-key', 'x-correlation-id', 'x-ontos-composition-revision'];

const channelOf = (marks: string[], expectedRevision?: number): StorefrontChangeChannelContext => {
  const delegate = () =>
    Effect.sync(() => {
      marks.push('delegated');
      return {
        apiBaseUrl: new URL(ownerBase),
        authorization: Redacted.make('Bearer customer-assertion'),
        compositionRevision: 'revision-1',
      };
    });
  return {
    change: {
      ...(expectedRevision !== undefined && { expectedRevision }),
      forwarding: Effect.sync(() => marks.push('forwarding')),
      idempotencyKey,
    },
    channel: 'B2C',
    correlationId: 'support-42',
    customer: { delegate },
    delegate: () => Effect.die('A customer change never uses the workload credential'),
    refuse: (cause) =>
      makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
    sellingLegalEntityId: company,
    startedAtMillis: 0,
    storefrontAppId: 'shop-cz',
    tenantId,
  };
};

const lookupUrl = `${ownerBase}/reads/customer-change-commit`;
/** Customer Context holds no record of the change under the key, so it is sent. */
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

/** Runs one change against a scripted owner and records everything that reached its Action, and its lookup. */
const run = <Answer, Failure, Requirements>(
  change: (channel: StorefrontChangeChannelContext) => Effect.Effect<Answer, Failure, Requirements>,
  owner: () => Response,
  expectedRevision?: number,
) =>
  Effect.gen(function* runChange() {
    const calls: OwnerCall[] = [];
    const lookups: unknown[] = [];
    const marks: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url === lookupUrl) {
        marks.push('asked');
        lookups.push(decodeSentBody(await request.text()));
        return unrecorded();
      }
      marks.push('sent');
      calls.push({
        body: decodeSentBody(await request.text()),
        headers: Object.fromEntries(forwardedHeaders.map((name) => [name, request.headers.get(name)])),
        method: request.method,
        url: request.url,
      });
      return owner();
    };
    const result = yield* change(channelOf(marks, expectedRevision)).pipe(
      Effect.match({ onFailure: (problem) => ({ problem }), onSuccess: (answer) => ({ answer }) }),
      Effect.provideContext(channelOutboundTransport),
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return { calls, lookups, marks, result };
  });

const committed = (body: Schema.JsonObject) => () => Response.json(body);

interface RefusalFacts {
  readonly code?: string;
  readonly invocationId?: string;
  readonly retryable?: true;
}

const refusal =
  (tag: string, status: number, facts: RefusalFacts = {}) =>
  () =>
    Response.json(
      { _tag: tag, detail: 'refused', status, title: 'refused', type: 'https://ontos.dev/problems/owner', ...facts },
      { headers: { 'content-type': 'application/problem+json' }, status },
    );

const acceptsAddRequest = (input: Schema.Json) =>
  Effect.exit(
    Schema.decodeUnknownEffect(StorefrontRetailAddressBookAddRequestSchema)(input, { onExcessProperty: 'error' }),
  ).pipe(Effect.map(Exit.isSuccess));

const params = { profileId };
const addressParams = { addressId, profileId };

interface ChangeCase {
  readonly answered: unknown;
  readonly change: (channel: StorefrontChangeChannelContext) => Effect.Effect<unknown, StorefrontProblem>;
  readonly name: string;
  readonly owner: Schema.JsonObject;
  readonly path: string;
  /** The revision named in `If-Match`; an addition names none. */
  readonly revision?: number;
  readonly sent: Schema.JsonObject;
}

/** A `204` removal answers what every removal answers: no body, and no header but a replay mark. */
const removed = 'removed';
const location = `/commerce-storefront-api-api/storefront/v1/retail-profiles/${profileId}/addresses/${addressId}`;

const addOne = (channel: StorefrontChangeChannelContext) =>
  addRetailAddress({ params, payload: { label: 'Doma', postalAddress, purposes: ['DELIVERY'] } }, channel);

const changes: readonly ChangeCase[] = [
  {
    answered: HttpApiSchema.withHeaders({
      body: { address: publicAddress, outcome: 'ADDED' },
      headers: { etag: 2, location },
    }),
    change: addOne,
    name: 'add',
    owner: { address: ownerAddress, outcome: 'ADDED' },
    path: 'add-saved-address',
    sent: {
      label: 'Doma',
      origin: { kind: 'COMMERCE_ONLY', postalAddress },
      profile,
      purposes: ['DELIVERY'],
      reason,
    },
  },
  {
    answered: HttpApiSchema.withHeaders({
      body: { address: publicAddress, clearedDefaults: ['BILLING'], outcome: 'UPDATED' },
      headers: { etag: 2 },
    }),
    change: (channel) => updateRetailAddress({ params: addressParams, payload: { postalAddress } }, channel),
    name: 'update',
    owner: { address: ownerAddress, clearedDefaults: ['BILLING'], outcome: 'UPDATED' },
    path: 'update-saved-address',
    revision: 1,
    sent: {
      expectedRevision: 1,
      origin: { kind: 'COMMERCE_ONLY', postalAddress },
      profile,
      reason,
      savedAddressRef,
    },
  },
  {
    answered: removed,
    change: (channel) => removeRetailAddress({ params: addressParams }, channel),
    name: 'remove',
    owner: { address: ownerAddress, clearedDefaults: [], outcome: 'REMOVED' },
    path: 'remove-saved-address',
    revision: 1,
    sent: { expectedRevision: 1, profile, reason, savedAddressRef },
  },
  {
    answered: HttpApiSchema.withHeaders({ body: { defaults: publicDefaults, outcome: 'SET' }, headers: { etag: 3 } }),
    change: (channel) => setRetailBillingDefault({ params, payload: { addressId } }, channel),
    name: 'set default billing',
    owner: { defaults: ownerDefaults, outcome: 'SET' },
    path: 'set-default-billing-address',
    revision: 2,
    sent: { expectedDefaultsRevision: 2, profile, reason, savedAddressRef },
  },
  {
    answered: HttpApiSchema.withHeaders({
      body: { defaults: publicDefaults, outcome: 'UNCHANGED' },
      headers: { etag: 3 },
    }),
    change: (channel) => setRetailDeliveryDefault({ params, payload: { addressId } }, channel),
    name: 'set default delivery',
    owner: { defaults: ownerDefaults, outcome: 'UNCHANGED' },
    path: 'set-default-delivery-destination',
    revision: 0,
    sent: { expectedDefaultsRevision: 0, profile, reason, savedAddressRef },
  },
  {
    answered: removed,
    change: (channel) => clearRetailBillingDefault({ params }, channel),
    name: 'clear default billing',
    owner: { defaults: ownerDefaults, outcome: 'CLEARED' },
    path: 'clear-default-billing-address',
    revision: 2,
    sent: { expectedDefaultsRevision: 2, profile, reason },
  },
  {
    answered: removed,
    change: (channel) => clearRetailDeliveryDefault({ params }, channel),
    name: 'clear default delivery',
    owner: { defaults: ownerDefaults, outcome: 'ALREADY_CLEAR' },
    path: 'clear-default-delivery-destination',
    revision: 2,
    sent: { expectedDefaultsRevision: 2, profile, reason },
  },
];

describe('Commerce Storefront saved address changes', () => {
  it.effect('forwards each change once as the customer with the unchanged key and answers allowlisted fields', () =>
    Effect.gen(function* forwardsOnce() {
      for (const { answered, change, name, owner, path, revision, sent } of changes) {
        const { calls, lookups, marks, result } = yield* run(change, committed(owner), revision);
        expect(result, name).toStrictEqual({ answer: answered === removed ? yield* answerRemoved : answered });
        expect(calls, name).toStrictEqual([
          {
            body: sent,
            headers: {
              authorization: 'Bearer customer-assertion',
              'idempotency-key': idempotencyKey,
              'x-correlation-id': 'support-42',
              'x-ontos-composition-revision': 'revision-1',
            },
            method: 'POST',
            url: `${ownerBase}/commerce-customer-context/actions/${path}`,
          },
        ]);
        // The owner is asked about exactly the change it is then sent.
        expect(lookups, name).toStrictEqual([{ change: { action: path, payload: sent }, idempotencyKey }]);
        // The deadline only stops proving "not committed" once the credential exists and the change leaves.
        expect(marks, name).toStrictEqual(['delegated', 'asked', 'delegated', 'forwarding', 'sent']);
        expect(JSON.stringify(result), name).not.toContain('party-secret');
      }
    }),
  );

  it.effect('keeps committed-before, indeterminate and every proven refusal distinct, without a second attempt', () =>
    Effect.gen(function* distinctOutcomes() {
      const prefix = 'AddSavedAddressAction';
      const cases = [
        [
          refusal(`${prefix}AlreadyCommittedProblem`, 409, { code: 'action_already_committed', invocationId }),
          { code: 'ACTION_ALREADY_COMMITTED', invocationId, status: 409 },
        ],
        [
          refusal(`${prefix}CommitIndeterminateProblem`, 503, { invocationId }),
          { code: 'ACTION_COMMIT_UNCONFIRMED', invocationId, status: 503 },
        ],
        [
          refusal(`${prefix}ConflictProblem`, 409, { code: 'action_request_hash_conflict' }),
          { code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 422 },
        ],
        [
          refusal(`${prefix}ConflictProblem`, 409, { code: 'saved_address_conflict' }),
          { code: 'ACTION_REVISION_CONFLICT', status: 409 },
        ],
        [
          refusal(`${prefix}ForbiddenProblem`, 403, { code: 'action_permission_denied' }),
          { code: 'ACTION_PERMISSION_DENIED', status: 403 },
        ],
        [
          refusal(`${prefix}IneligibleProblem`, 422, { code: 'saved_address_reconciliation_required' }),
          { code: 'SAVED_ADDRESS_RECONCILIATION_REQUIRED', status: 422 },
        ],
        [
          refusal(`${prefix}NotFoundProblem`, 404, { code: 'saved_address_not_found' }),
          { code: 'CUSTOMER_DATA_NOT_FOUND', status: 404 },
        ],
        [
          refusal(`${prefix}UnavailableProblem`, 503, { code: 'address_book_unavailable', retryable: true }),
          { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 },
        ],
        // Only the owner's own typed answer proves what happened.
        [() => new Response('gateway error', { status: 502 }), { code: 'ACTION_COMMIT_UNCONFIRMED', status: 503 }],
        [committed({ outcome: 'GUESSED' }), { code: 'ACTION_COMMIT_UNCONFIRMED', status: 503 }],
        [
          () => {
            throw new TypeError('connection reset');
          },
          { code: 'ACTION_COMMIT_UNCONFIRMED', status: 503 },
        ],
      ] as const;
      for (const [owner, expected] of cases) {
        const { calls, result } = yield* run(addOne, owner);
        expect(result).toMatchObject({ problem: { ...expected, correlationId: 'support-42' } });
        expect(calls).toHaveLength(1);
      }
    }),
  );

  it.effect('accepts no owner reference, source, reason or Party from the client', () =>
    Effect.gen(function* publicRequestsOnly() {
      const add = { postalAddress, purposes: ['DELIVERY'] };
      expect(yield* acceptsAddRequest(add)).toBe(true);
      for (const extra of ['profile', 'partyRef', 'origin', 'reason', 'source', 'tenantId']) {
        expect(yield* acceptsAddRequest({ ...add, [extra]: 'x' }), extra).toBe(false);
      }
      // The revision travels in If-Match, never in the body.
      const revisionInBody = yield* Effect.exit(
        Schema.decodeUnknownEffect(StorefrontRetailAddressBookUpdateRequestSchema)(
          { expectedRevision: 1 },
          { onExcessProperty: 'error' },
        ),
      );
      const notAnIdentifier = yield* Effect.exit(
        Schema.decodeUnknownEffect(StorefrontRetailAddressBookSetDefaultRequestSchema)({
          addressId: 'not-an-identifier',
        }),
      );
      expect([Exit.isFailure(revisionInBody), Exit.isFailure(notAnIdentifier)]).toStrictEqual([true, true]);
      expect(Object.keys(RetailAddressBookChannelApi.groups['retail-address-book'].endpoints)).toHaveLength(7);
    }),
  );
});
