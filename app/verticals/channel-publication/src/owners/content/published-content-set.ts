import type {
  PublishedContentSetEntry,
  PublishedContentSetRequest,
  PublishedContentSetResponse,
} from '@app/content-contracts/published-content-set';
import { DateTime, Match, Option, Result, Schema } from 'effect';
import type { Effect } from 'effect';

import type { ApplicationRef } from '../../domain/context.ts';
import { LanguageTagSchema } from '../../domain/identifiers.ts';
import type { Channel } from '../../domain/identifiers.ts';
import { RouteTargetSchema } from '../../domain/items.ts';
import type { ContentSelectionPort } from '../../ports/content-selection.ts';
import type { OwnerEvidence } from '../../ports/outcomes.ts';
import { encodeSetCursor } from './cursor.ts';
import type { ScopeProof, SetCursorState } from './cursor.ts';
import { failureEvidence, stopRuleOf, unverifiableOf } from './failures.ts';
import type { ContentFailure } from './failures.ts';
import { CONTENT_READ_SCOPES, readTargetOf, routeScopeOf } from './scope.ts';
import type { ContentReadScope, ContentRouteScope } from './scope.ts';

/*
 * `published-content-set` as the content-selection port (#1722). Content states a set per exact target, so one port
 * traversal reads the Tenant, the Channel and the Storefront scope of an application one after the other, and every item
 * is labelled with the scope it was read for. The port's completeness is the owner's own statement and nothing more: it is
 * `SetComplete` only when the last page of every scope stated completeness for an unchanged traversal. A scope that did
 * not, an entry in conflict or a traversal that ended early leaves it unestablished or stops it. Reaching the last page
 * is never completeness.
 *
 * What is a page of the application: a use without a Product subject that Content determines to show a published
 * revision now. A text bound to a Product, Variant or Category is that thing's text, not a page. A use that is selected
 * but unpublished, withdrawn or not selected shows nothing: that is the owner's own statement and gives no route. An entry
 * in `CONFIGURATION_CONFLICT` is not a statement about a page at all, so it makes the set unestablished.
 */

type ContentSetOutcome = Effect.Success<ReturnType<(typeof ContentSelectionPort.Service)['publishedContent']>>;
type PageItem = Extract<ContentSetOutcome, { readonly _tag: 'FinalPage' }>['items'][number];

const OPERATION = 'commerce.content.api.published-content-set';

const decodeRoute = Schema.decodeUnknownResult(RouteTargetSchema);
const decodeLanguage = Schema.decodeUnknownResult(LanguageTagSchema);

/** The request for the scope and cursor a traversal stands at: the one `published-content-set` call to make next. */
export const publishedContentSetRequestOf = (
  state: SetCursorState,
  application: ApplicationRef,
  channel: Channel,
): Result.Result<PublishedContentSetRequest, 'CONTEXT_REFUSED'> =>
  Result.map(readTargetOf(state.scope, application, channel), (target) =>
    state.inner === undefined ? target : { ...target, cursor: state.inner },
  );

/** Why an entry of the set is not a page of the application. */
const NotAPageSchema = Schema.Literals(['CONFLICT', 'NOT_A_PAGE', 'SHOWS_NOTHING']);

const readEntry = (
  entry: PublishedContentSetEntry,
  scope: ContentRouteScope,
): Result.Result<PageItem, typeof NotAPageSchema.Type> => {
  if (entry.outcome === 'CONFIGURATION_CONFLICT') {
    return Result.fail('CONFLICT');
  }
  if (entry.outcome !== 'PUBLISHED') {
    return Result.fail('SHOWS_NOTHING');
  }
  if (entry.use.subject !== undefined) {
    return Result.fail('NOT_A_PAGE');
  }
  const language = decodeLanguage(entry.language);
  const route = decodeRoute({
    _tag: 'ContentRoute',
    contentId: entry.contentId,
    pageUse: entry.use.useKey,
    scope,
  });
  return Result.isSuccess(language) && Result.isSuccess(route)
    ? Result.succeed({ language: language.success, route: route.success })
    : Result.fail('CONFLICT');
};

const evidenceAt = (scope: ContentReadScope, position: number, now: DateTime.Utc): OwnerEvidence => ({
  contractVersion: '1',
  observedAt: now,
  owner: 'CONTENT',
  reference: `${OPERATION}:${scope}@${String(position)}`,
});

const earliest = (instants: readonly DateTime.Utc[]): DateTime.Utc | undefined =>
  instants.toSorted((left, right) => DateTime.toEpochMillis(left) - DateTime.toEpochMillis(right))[0];

/** What the finished scopes jointly state: the earliest observation, and a bound where any scope's confirmation has one. */
const completenessEvidence = (proven: readonly ScopeProof[], now: DateTime.Utc): OwnerEvidence => {
  const bound = earliest(proven.flatMap((proof) => (proof.boundary === undefined ? [] : [proof.boundary])));
  const evidence: OwnerEvidence = {
    contractVersion: '1',
    observedAt: earliest(proven.map((proof) => proof.observedAt)) ?? now,
    owner: 'CONTENT',
    reference: [OPERATION, proven.map(({ position, scope }) => [scope, String(position)].join('@')).join(',')].join(
      ':',
    ),
  };
  return bound === undefined ? evidence : { ...evidence, validUntil: bound };
};

const provenScope = (
  scope: ContentReadScope,
  position: number,
  completeness: NonNullable<PublishedContentSetResponse['completeness']>,
): ScopeProof => {
  const proof: ScopeProof = { observedAt: completeness.observedAt, position, scope };
  return completeness.nextApplicabilityBoundary === undefined
    ? proof
    : { ...proof, boundary: completeness.nextApplicabilityBoundary };
};

const conflict = (detail: string): ContentSetOutcome => ({ _tag: 'Unverifiable', detail, reason: 'OWNER_CONFLICT' });

const morePages = (next: SetCursorState, evidence: OwnerEvidence, items: readonly PageItem[]): ContentSetOutcome =>
  Option.match(encodeSetCursor(next), {
    onNone: () => conflict('the traversal state does not fit the bound of a port cursor'),
    onSome: (cursor) => ({ _tag: 'MorePages', evidence, items, next: cursor }),
  });

export interface SetPageRead {
  readonly application: ApplicationRef;
  readonly channel: Channel;
  readonly now: DateTime.Utc;
  readonly response: PublishedContentSetResponse;
  readonly state: SetCursorState;
}

/**
 * One answered page. The cursor state it came from says which scope it is and what the finished scopes proved. A page
 * that contradicts the contract (a cursor on the last page, completeness before the end, no cursor before it) is the
 * owner contradicting itself and stops the traversal.
 */
export const translateSetPage = ({ application, channel, now, response, state }: SetPageRead): ContentSetOutcome => {
  const routeScope = routeScopeOf(state.scope, application, channel);
  const readings = response.entries.map((entry) => readEntry(entry, routeScope));
  const items = readings.flatMap((reading) => (Result.isSuccess(reading) ? [reading.success] : []));
  const conflicted = readings.some((reading) => Result.isFailure(reading) && reading.failure === 'CONFLICT');
  const evidence = evidenceAt(state.scope, response.changePosition, now);
  const unsettled = state.unsettled || conflicted;
  const contradicts = response.traversalFinished
    ? response.nextCursor !== undefined
    : response.nextCursor === undefined || response.completeness !== undefined;
  if (contradicts) {
    return conflict('Content states a page that contradicts its own traversal rules');
  }
  const moreInScope = response.nextCursor;
  if (!response.traversalFinished && moreInScope !== undefined) {
    return morePages({ ...state, inner: moreInScope, unsettled }, evidence, items);
  }
  const { completeness } = response;
  const proven =
    completeness === undefined || unsettled
      ? state.proven
      : [...state.proven, provenScope(state.scope, response.changePosition, completeness)];
  const finishedScope: SetCursorState = {
    application: state.application,
    channel: state.channel,
    kind: 'set',
    proven,
    scope: state.scope,
    unsettled: unsettled || completeness === undefined,
    v: 1,
  };
  const nextScope = CONTENT_READ_SCOPES[CONTENT_READ_SCOPES.indexOf(state.scope) + 1];
  if (nextScope !== undefined) {
    return morePages({ ...finishedScope, scope: nextScope }, evidence, items);
  }
  return {
    _tag: 'FinalPage',
    completeness: finishedScope.unsettled
      ? { _tag: 'SetNotEstablished' }
      : { _tag: 'SetComplete', evidence: completenessEvidence(finishedScope.proven, now) },
    evidence,
    items,
  };
};

export interface SetFailureRead {
  readonly now: DateTime.Utc;
  readonly state: SetCursorState;
  /** The status Content answered, or none when it did not answer. */
  readonly status: number | undefined;
}

/** A failed read of the set: a refusal that stops the context, a traversal to restart, or nothing learned. */
export const translateSetFailure = ({ now, state, status }: SetFailureRead): ContentSetOutcome => {
  const failure: ContentFailure = {
    continued: state.inner !== undefined,
    operation: 'published-content-set',
    status,
  };
  const rule = stopRuleOf(failure);
  return Match.value(rule).pipe(
    Match.withReturnType<ContentSetOutcome>(),
    Match.tag('StopWholeContext', ({ because }) => ({
      _tag: 'OwnerRefused',
      evidence: failureEvidence(failure, now),
      reason: because === 'CALLER_REFUSED' ? 'NOT_PERMITTED' : 'SCOPE_MISMATCH',
    })),
    Match.tag('RestartTraversal', () => ({
      _tag: 'IncompleteTraversal',
      evidence: failureEvidence(failure, now),
      reason: 'CURSOR_FOREIGN',
    })),
    Match.orElse(() => unverifiableOf(rule)),
  );
};

/** A cursor that is not this application's and Channel's is refused before Content is asked anything. */
export const foreignSetCursor = (now: DateTime.Utc): ContentSetOutcome => ({
  _tag: 'IncompleteTraversal',
  evidence: {
    contractVersion: '1',
    observedAt: now,
    owner: 'CONTENT',
    reference: `${OPERATION}:cursor-not-for-this-application-and-channel`,
  },
  reason: 'CURSOR_FOREIGN',
});
