import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { CustomerChangeLookup } from '@app/commerce-customer-context-contracts/customer-change-commits';
import { customerChangeCommitClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { RetailCustomerClientRequest } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontRevision } from '@app/commerce-storefront-api-contracts/request-headers';
import { Effect, Option, Predicate, Record } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

import { commerceStorefrontApiApiContract } from '../../shared/api.ts';
import { callStorefrontOwner, forwardCustomerChange, markIdempotentReplay } from './channel-gateway.ts';
import { channelRoutePath } from './channel-routes.ts';
import type { ChannelRouteKey } from './channel-routes.ts';
import { mapChangeRecordFailure, mapOwnerChangeFailure, restChangeCause } from './owner-outcome-mapping.ts';
import type { ChangeRecord } from './owner-outcome-mapping.ts';
import { retailOwnerRequest } from './retail-owner.ts';

/*
 * The REST change semantics of the edge (ADR-0037 decisions 2 and 4), in one place for every change route.
 *
 * A storefront that got no answer repeats the same request with the same Idempotency-Key. The edge stores nothing: it
 * decides per request from what the owner answers.
 * - A change the owner never recorded is forwarded, once.
 * - A recorded change (committed or refused) is answered as the first send was, with `Idempotent-Replayed: true`. The
 *   owner answers it: Core binds the repeat to the recorded invocation by key and content and answers its saved reply
 *   or recorded refusal without running the Action again; a reply older than Core keeps answers
 *   ACTION_ALREADY_COMMITTED.
 * - A change the owner holds open (no commit recorded yet) is forwarded again under the same key, as Core allows: a
 *   first send still running holds the owner's invocation lock, so the repeat waits for it and answers its saved reply.
 * - The same key with another body is `422` ACTION_IDEMPOTENCY_CONFLICT: the lookup finds nothing for that content and
 *   the owner Action refuses the key's other content without running it.
 * - A record the owner could not answer is refused; the change is never forwarded on an unknown record (ACT-05).
 *
 * Which mechanism answers a repeated change:
 * - The nine saved address and Counterparty access Actions: Customer Context's `customer-change-commit` Read, asked
 *   before the Action (`repeatOrForwardChange`).
 * - Counterparty invitations (create, revoke, resend, claim) and the Retail payment-term preference (Customer Context)
 *   and consent self-service (Privacy): no lookup covers them, so the owner Action's own idempotency answers the
 *   repeat (`forwardOwnerIdempotentChange`).
 */

/** The owner's not-found: nothing is recorded for this key and content, so the change may be sent. */
const isUnrecorded = <Failure>(failure: Failure) => Predicate.isTagged(failure, 'CustomerChangeCommitNotFoundProblem');

/**
 * What Customer Context recorded for this change under the storefront's key, asked as the customer before the change
 * is sent. The lookup states the change exactly as it is sent, so the owner compares the content it recorded. One read,
 * no Action, no retry; a record the owner could not answer is refused, never taken for an unrecorded change.
 */
const customerChangeRecord = Effect.fn('ChangeSemantics.record')(function* recordOfCustomerChange(
  channel: StorefrontChangeChannelContext,
  lookup: CustomerChangeLookup,
) {
  const owner = yield* retailOwnerRequest(channel);
  const payload = { change: lookup, idempotencyKey: channel.change.idempotencyKey };
  return yield* callStorefrontOwner(
    channel,
    customerChangeCommitClient(owner).pipe(
      Effect.flatMap((client) => client.customerChangeCommit.execute({ payload })),
      Effect.map(({ state }): ChangeRecord => state),
      Effect.catchIf(isUnrecorded, () => Effect.succeed<ChangeRecord>('UNRECORDED')),
    ),
    mapChangeRecordFailure,
  );
});

/** The owner's answer to a change, and whether it answers an earlier send of it. */
export interface ChangeAnswer<Value> {
  readonly replayed: boolean;
  readonly value: Value;
}

/** A versioned change sent with `If-Match` answers a stale revision as `412`. */
const restCauseOf =
  (
    channel: Pick<StorefrontChangeChannelContext, 'change'>,
    record: ChangeRecord,
    operation: 'invitation' | 'invitation-acceptance' | 'other',
  ) =>
  <Failure>(failure: Failure) =>
    restChangeCause(mapOwnerChangeFailure(failure, operation), {
      record,
      versioned: channel.change.expectedRevision !== undefined,
    });

/**
 * One change whose owner Action Customer Context's `customer-change-commit` covers (the saved address and Counterparty
 * access Actions). `lookup` states the change exactly as `send` sends it, built by the same pure payload function, so
 * the owner compares the content it recorded. `send` gets a fresh customer credential taken before the change counts as
 * sent. The route declares the lookup and the Action as its owner calls.
 */
export const repeatOrForwardChange = Effect.fnUntraced(function* repeatOrForward<Value, Failure, Requirements>(
  channel: StorefrontChangeChannelContext,
  change: {
    readonly lookup: CustomerChangeLookup;
    readonly send: (owner: RetailCustomerClientRequest) => Effect.Effect<Value, Failure, Requirements>;
  },
) {
  const record = yield* customerChangeRecord(channel, change.lookup);
  const replayed = record === 'COMMITTED' || record === 'REJECTED';
  if (replayed) {
    yield* markIdempotentReplay;
  }
  const owner = yield* retailOwnerRequest(channel);
  const value = yield* forwardCustomerChange(channel, change.send(owner), restCauseOf(channel, record, 'other'));
  return { replayed, value } satisfies ChangeAnswer<Value>;
});

/**
 * One change whose owner Action no lookup covers: Counterparty invitations and the Retail payment-term preference at
 * Customer Context, consent self-service at Privacy. Every one of them requires an Idempotency-Key, so the owner Action
 * answers a repeat itself: the same key and content is its saved reply (or ACTION_ALREADY_COMMITTED once that is gone),
 * other content `422`, and a commit it cannot settle ACTION_COMMIT_UNCONFIRMED. Core does not tell the edge that an
 * answer is a repeat, so it carries `Idempotent-Replayed` only where the owner's answer shows it (the payment term
 * preference set: a change committed at a revision the edge's own read already held); a repeat while the first send
 * still runs waits on the owner's invocation lock. The request must state the same content on every repeat, so it
 * carries nothing the edge chooses per send, such as its own clock.
 */
export const forwardOwnerIdempotentChange = <Value, Failure, Requirements>(
  channel: Pick<StorefrontChangeChannelContext, 'change' | 'refuse'>,
  send: Effect.Effect<Value, Failure, Requirements>,
  operation: 'invitation' | 'invitation-acceptance' | 'other' = 'other',
  record: ChangeRecord = 'UNRECORDED',
) => forwardCustomerChange(channel, send, restCauseOf(channel, record, operation));

/**
 * The revision a PATCH, PUT or DELETE of a versioned resource changes, from `If-Match`. Without one the change is
 * refused as `428` before any owner is asked: it would otherwise apply to a state the storefront never read.
 */
export const requireExpectedRevision = (
  channel: Pick<StorefrontChangeChannelContext, 'change' | 'refuse'>,
): Effect.Effect<StorefrontRevision, StorefrontProblem> =>
  channel.change.expectedRevision === undefined
    ? channel.refuse({ code: 'ACTION_REVISION_REQUIRED' })
    : Effect.succeed(channel.change.expectedRevision);

/** A read of a versioned resource, with the owner's revision as `ETag`. */
export const answerVersionedRead = <Body>(body: Body, revision: StorefrontRevision) =>
  HttpApiSchema.withHeaders({ body, headers: { etag: revision } });

const revisionHeader = (revision: StorefrontRevision | undefined) => (revision === undefined ? {} : { etag: revision });

/**
 * Where the storefront addresses a created resource: the path of the route the definition names, with its path selectors
 * filled, under the mount prefix it calls the API at. No path is written out here, so a route cannot move without its
 * `Location`.
 */
export const storefrontLocation = (routeKey: ChannelRouteKey, selectors: Readonly<Record<string, string>>) =>
  `${commerceStorefrontApiApiContract.apiPrefix}${channelRoutePath(routeKey).replaceAll(
    /:(?<name>\w+)/gu,
    (_selector, name: string) => Option.getOrThrow(Record.get(selectors, name)),
  )}`;

/**
 * A create: `Location` of the resource and, where the owner answered one, its revision. The definition decides the
 * status by the body: `201` for a created resource, `200` where it declares an answer for one that already existed.
 */
export const answerCreated = <Body>(
  body: Body,
  { location, revision }: { readonly location: string; readonly revision?: StorefrontRevision },
) => HttpApiSchema.withHeaders({ body, headers: { ...revisionHeader(revision), location } });

/** A `200` PATCH or PUT: the changed resource and, where the owner answered one, its new revision. */
export const answerChanged = <Body>(body: Body, revision?: StorefrontRevision) =>
  HttpApiSchema.withHeaders({ body, headers: revisionHeader(revision) });

/**
 * A `204` DELETE, with no body. The route answers it for an item the owner reports already removed as well, so a
 * repeat of a removal never reads as a failure.
 */
export const answerRemoved = Effect.void.pipe(Effect.map((body) => HttpApiSchema.withHeaders({ body, headers: {} })));
