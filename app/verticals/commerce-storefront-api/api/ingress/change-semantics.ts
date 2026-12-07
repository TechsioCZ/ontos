import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { CustomerChangeLookup } from '@app/commerce-customer-context-contracts/customer-change-commits';
import type { RetailCustomerClientRequest } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontRevision } from '@app/commerce-storefront-api-contracts/request-headers';
import { Effect } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

import { customerChangeRecord } from './change-resolution-owner.ts';
import { forwardCustomerChange, markIdempotentReplay, refuseAfterDelay } from './channel-gateway.ts';
import { mapOwnerChangeFailure, restChangeCause } from './owner-outcome-mapping.ts';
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
 * - A change still running answers `409` ACTION_CHANGE_IN_PROGRESS with `Retry-After`.
 * - The same key with another body is `422` ACTION_IDEMPOTENCY_CONFLICT: the lookup finds nothing for that content and
 *   the owner Action refuses the key's other content without running it.
 * - A record the owner could not answer is refused; the change is never forwarded on an unknown record (ACT-05).
 */

/** How long a storefront waits before it repeats a change still running at its owner. */
export const CHANGE_IN_PROGRESS_RETRY_AFTER_SECONDS = 1;

/** The owner's answer to a change, and whether it answers an earlier send of it. */
export interface ChangeAnswer<Value> {
  readonly replayed: boolean;
  readonly value: Value;
}

/** A versioned change sent with `If-Match` answers a stale revision as `412`. */
const restCauseOf =
  (channel: Pick<StorefrontChangeChannelContext, 'change'>, record: ChangeRecord, operation: 'invitation' | 'other') =>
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
  if (record === 'OPEN') {
    return yield* refuseAfterDelay(
      channel,
      { code: 'ACTION_CHANGE_IN_PROGRESS' },
      CHANGE_IN_PROGRESS_RETRY_AFTER_SECONDS,
    );
  }
  const replayed = record !== 'UNRECORDED';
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
 * other content `422`, and a commit it cannot settle ACTION_COMMIT_UNCONFIRMED. Nothing tells the edge that an answer
 * is a repeat, so it never carries `Idempotent-Replayed`; a repeat while the first send still runs waits on the owner's
 * invocation lock instead of answering `409`.
 */
export const forwardOwnerIdempotentChange = <Value, Failure, Requirements>(
  channel: StorefrontChangeChannelContext,
  send: Effect.Effect<Value, Failure, Requirements>,
  operation: 'invitation' | 'other' = 'other',
) => forwardCustomerChange(channel, send, restCauseOf(channel, 'UNRECORDED', operation));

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

/** A `201` create: `Location` of the created resource and, where the owner answered one, its first revision. */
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
