import type {
  ContentChangeEntry,
  ContentChangesRequest,
  ContentChangesResponse,
} from '@app/content-contracts/content-changes';
import { Match, Option, Result, Schema } from 'effect';
import type { DateTime, Effect } from 'effect';

import type { ApplicationRef } from '../../domain/context.ts';
import { LanguageTagSchema } from '../../domain/identifiers.ts';
import type { Channel } from '../../domain/identifiers.ts';
import { RouteTargetSchema, itemIdentityKey } from '../../domain/items.ts';
import { ItemKeySchema } from '../../ports/change-signals.ts';
import type { ChangeSignalsPort } from '../../ports/change-signals.ts';
import type { OpaqueCursor, OwnerEvidence } from '../../ports/outcomes.ts';
import { encodeChangesPosition } from './cursor.ts';
import { failureEvidence, stopRuleOf, unverifiableOf } from './failures.ts';
import type { ContentFailure } from './failures.ts';
import { readTargetOf, routeScopeOf } from './scope.ts';
import type { ContentReadScope, ContentRouteScope } from './scope.ts';

/*
 * `content-changes` as change signals (#1722, D23). A signal is a reason to read the owner again; it grants nothing, is
 * never a new Price, Revision or disclosure, and is at-least-once, unordered and without backfill, so a late signal can
 * never restore withdrawn content: what is re-read is the owner's present answer. A selection change that names the exact
 * route and did not replace an earlier Variant narrows the work to that item; every other kind (publication, reference
 * binding, host decision) and every switch from one Variant to another can touch any page of the application, because the
 * Content the use left is not named, and revalidate all of it. A position Content no longer reaches (409) is a lost signal.
 */

type ChangeSignalsOutcome = Effect.Success<ReturnType<(typeof ChangeSignalsPort.Service)['changesSince']>>;
type Signal = Extract<ChangeSignalsOutcome, { readonly _tag: 'Usable' }>['value']['signals'][number];

const OPERATION = 'commerce.content.api.content-changes';

/** A key outside the port's bound cannot be named, so it is judged. */
const decodeItemKey = Schema.decodeUnknownResult(ItemKeySchema);
const decodeLanguage = Schema.decodeUnknownResult(LanguageTagSchema);
const decodeRoute = Schema.decodeUnknownResult(RouteTargetSchema);

/** The request after a kept position. A caller without a position starts from `0`, which asks for the whole history. */
export const contentChangesRequestOf = (
  scope: ContentReadScope,
  application: ApplicationRef,
  channel: Channel,
  after: number,
): Result.Result<ContentChangesRequest, 'CONTEXT_REFUSED'> =>
  Result.map(readTargetOf(scope, application, channel), (target) => ({ after, ...target }));

const evidenceAt = (position: number, now: DateTime.Utc): OwnerEvidence => ({
  contractVersion: '1',
  observedAt: now,
  owner: 'CONTENT',
  reference: `${OPERATION}@${String(position)}`,
});

export interface ChangesRead {
  readonly application: ApplicationRef;
  readonly channel: Channel;
  readonly now: DateTime.Utc;
  readonly response: ContentChangesResponse;
  /** The scope the changes were asked for. */
  readonly scope: ContentReadScope;
}

const wholeApplication = (application: ApplicationRef, position: OpaqueCursor, now: DateTime.Utc): Signal => ({
  observedAt: now,
  owner: 'CONTENT',
  position,
  scope: { _tag: 'ChangedApplication', application },
});

type ChangeTarget = Extract<ContentChangeEntry, { readonly kind: 'SELECTION_CHANGED' }>['target'];

/** Whether the target a change names is the scope this read is for; a change of another scope is not this read's. */
const isSameTarget = (expected: ContentRouteScope, target: ChangeTarget): boolean =>
  Match.value(expected).pipe(
    Match.tagsExhaustive({
      ChannelContentScope: ({ channel }) => target.kind === 'CHANNEL' && target.channel === channel,
      StorefrontContentScope: ({ channel, storefrontAppId }) =>
        target.kind === 'STOREFRONT' &&
        target.channel === channel &&
        String(target.storefrontAppId) === String(storefrontAppId),
      TenantContentScope: () => target.kind === 'TENANT',
    }),
  );

const signalOf = (change: ContentChangeEntry, read: ChangesRead, position: OpaqueCursor): Signal => {
  const whole = wholeApplication(read.application, position, read.now);
  if (change.kind !== 'SELECTION_CHANGED' || change.contentId === undefined || change.variantId === undefined) {
    return whole;
  }
  // The feed names the Variant the use left but never the Content it had, so the item that lost the use cannot be named:
  // re-reading only the new one would leave the old route listed until the next full revalidation.
  if (change.previousVariantId !== undefined) {
    return whole;
  }
  const expected = routeScopeOf(read.scope, read.application, read.channel);
  const sameTarget = isSameTarget(expected, change.target);
  const language = decodeLanguage(change.language);
  const route = decodeRoute({
    _tag: 'ContentRoute',
    contentId: change.contentId,
    pageUse: change.use.useKey,
    scope: expected,
  });
  // A use bound to a Product is not a page, a target of another scope is not this read's, and anything that does not
  // decode cannot be named: all revalidate the application, which is never less than what changed.
  if (!sameTarget || change.use.subject !== undefined || !Result.isSuccess(language) || !Result.isSuccess(route)) {
    return whole;
  }
  const itemKey = decodeItemKey(
    itemIdentityKey({ _tag: 'RouteItem', language: language.success, route: route.success }),
  );
  return Result.isFailure(itemKey)
    ? whole
    : { observedAt: read.now, owner: 'CONTENT', position, scope: { _tag: 'ChangedItem', itemKey: itemKey.success } };
};

/**
 * One page of the change feed. `next` continues only while Content says more remain (`complete` is false); the last page
 * carries `resume`, the position of `nextPosition` to ask from next time.
 */
export const translateContentChanges = (read: ChangesRead): ChangeSignalsOutcome => {
  const { application, channel, now, response } = read;
  const evidence = evidenceAt(response.nextPosition, now);
  const signals: Signal[] = [];
  for (const change of response.changes) {
    const position = encodeChangesPosition(application, channel, change.changePosition);
    if (Option.isNone(position)) {
      return {
        _tag: 'Unverifiable',
        detail: 'a change position does not fit the bound of a port cursor',
        reason: 'OWNER_CONFLICT',
      };
    }
    signals.push(signalOf(change, read, position.value));
  }
  return Option.match(encodeChangesPosition(application, channel, response.nextPosition, read.scope), {
    onNone: (): ChangeSignalsOutcome => ({
      _tag: 'Unverifiable',
      detail: 'the next change position does not fit the bound of a port cursor',
      reason: 'OWNER_CONFLICT',
    }),
    onSome: (cursor): ChangeSignalsOutcome => ({
      _tag: 'Usable',
      evidence,
      value: response.complete ? { resume: cursor, signals } : { next: cursor, signals },
    }),
  });
};

export interface ChangesFailureRead {
  readonly now: DateTime.Utc;
  readonly status: number | undefined;
}

/** A failed read of the change feed. While it does not answer, what changed is unknown, withdrawals included. */
export const translateChangesFailure = ({ now, status }: ChangesFailureRead): ChangeSignalsOutcome => {
  const failure: ContentFailure = {
    continued: true,
    operation: 'content-changes',
    status,
  };
  const rule = stopRuleOf(failure);
  return Match.value(rule).pipe(
    Match.withReturnType<ChangeSignalsOutcome>(),
    Match.tag('StopWholeContext', ({ because }) => ({
      _tag: 'OwnerRefused',
      evidence: failureEvidence(failure, now),
      reason: because === 'CALLER_REFUSED' ? 'NOT_PERMITTED' : 'SCOPE_MISMATCH',
    })),
    Match.tag('DropAndBootstrap', () => ({ _tag: 'SignalPositionLost', evidence: failureEvidence(failure, now) })),
    Match.orElse(() => unverifiableOf(rule)),
  );
};
