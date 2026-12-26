import type { PublishedContentRequest, PublishedContentResponse } from '@app/content-contracts/published-content';
import { targetOfContext } from '@app/content-contracts/scope';
import { Equal, Match, Result, Schema } from 'effect';
import type { DateTime } from 'effect';

import type { ApplicationRef } from '../../domain/context.ts';
import { LanguageTagSchema } from '../../domain/identifiers.ts';
import type { Channel } from '../../domain/identifiers.ts';
import { ownerOutcome } from '../../ports/outcomes.ts';
import type { OwnerEvidence } from '../../ports/outcomes.ts';
import { failureEvidence, stopRuleOf, unverifiableOf } from './failures.ts';
import type { ContentFailure } from './failures.ts';
import { readTargetOf } from './scope.ts';
import type { ContentReadScope } from './scope.ts';

/*
 * `published-content` for one use in one language (#1722, D23). Channel Publication needs to know that a use shows a
 * published revision now, and which one, to re-read after a change signal. It never carries the text: the answer is
 * identifiers only, so no Content text reaches an artifact through this translation (the one text a feed takes is read in
 * `offer-text.ts`). The other answers are the
 * owner's own statements and no reason is a fallback: another variant, language, target or revision never stands in.
 */

const contentIdentifier = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const ContentIdSchema = contentIdentifier.pipe(Schema.brand('PublicationContentId'));
const ContentRevisionIdSchema = contentIdentifier.pipe(Schema.brand('PublicationContentRevisionId'));
const ContentVariantIdSchema = contentIdentifier.pipe(Schema.brand('PublicationContentVariantId'));

/** What a published use is, as references only. No block, title, link or address of the Content is part of it. */
const PublishedUseSchema = Schema.Struct({
  changePosition: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  contentId: ContentIdSchema,
  language: LanguageTagSchema,
  revisionId: ContentRevisionIdSchema,
  scope: Schema.Literals(['TENANT', 'CHANNEL', 'STOREFRONT']),
  variantId: ContentVariantIdSchema,
});
const PublishedUseOutcomeSchema = ownerOutcome(PublishedUseSchema);
export type PublishedUseOutcome = typeof PublishedUseOutcomeSchema.Type;

const OPERATION = 'commerce.content.api.published-content';

const evidenceAt = (position: number, now: DateTime.Utc): OwnerEvidence => ({
  contractVersion: '1',
  observedAt: now,
  owner: 'CONTENT',
  reference: `${OPERATION}@${String(position)}`,
});

/** The request that asks Content for one use of the scope, in the actual language and optionally narrowed to a Content. */
export const publishedContentRequestOf = (
  scope: ContentReadScope,
  application: ApplicationRef,
  channel: Channel,
  ask: Pick<PublishedContentRequest, 'expectedContentRef' | 'language' | 'use'>,
): Result.Result<PublishedContentRequest, 'CONTEXT_REFUSED'> =>
  Result.map(readTargetOf(scope, application, channel), (target) => ({ ...ask, ...target }));

export interface PublishedContentRead {
  readonly now: DateTime.Utc;
  readonly request: PublishedContentRequest;
  readonly response: PublishedContentResponse;
}

/** The delivery supplies the Tenant in the sitemap pin or the feed subject. Even a withdrawal carries references. */
const matchesRequest = (
  { context, expectedContentRef, language, use }: PublishedContentRequest,
  response: PublishedContentResponse,
) => {
  if (!('contentRef' in response)) {
    return true;
  }
  const tenantId = expectedContentRef?.tenantId ?? use.subject?.tenantId;
  if (
    response.contentRef.tenantId !== tenantId ||
    response.variantRef.tenantId !== tenantId ||
    (expectedContentRef !== undefined && !Equal.equals(response.contentRef, expectedContentRef))
  ) {
    return false;
  }
  if (response.outcome !== 'PUBLISHED') {
    return true;
  }
  // The selection must match exactly. Its author may have written the text for a wider scope.
  const { matchedTarget, scope } = response;
  return (
    Equal.equals(matchedTarget, targetOfContext(context)) &&
    (scope.kind === 'TENANT' || scope.channel === context.channel) &&
    (scope.kind !== 'STOREFRONT' || scope.storefrontAppId === context.storefrontAppId) &&
    response.language === language &&
    Equal.equals(response.use, use) &&
    Equal.equals(response.subject, use.subject) &&
    response.revisionRef.tenantId === tenantId
  );
};

const decodeUse = Schema.decodeUnknownResult(PublishedUseSchema);

/**
 * `PUBLISHED` is usable. `SELECTED_NOT_PUBLISHED`, `SELECTED_WITHDRAWN` and `NO_SELECTION` are the owner confirming that
 * nothing is public for the use, and a missing language is not filled in. `CONFIGURATION_CONFLICT` is not a statement
 * about the use. `NOT_FOUND` asked without an expected Content means the publication is no longer confirmed: the whole
 * context stops. Asked with one, the answer does not tell that apart from a missing Content, so it is unverifiable and
 * never a confirmed absence.
 */
export const translatePublishedContent = ({ now, request, response }: PublishedContentRead): PublishedUseOutcome => {
  if (!matchesRequest(request, response)) {
    return {
      _tag: 'Unverifiable',
      detail: 'Content answered for another Tenant, publication, language, use or subject than asked',
      reason: 'OWNER_CONFLICT',
    };
  }
  const evidence = evidenceAt(response.changePosition, now);
  return Match.value(response).pipe(
    Match.withReturnType<PublishedUseOutcome>(),
    Match.when({ outcome: 'PUBLISHED' }, (published) =>
      Result.match(
        decodeUse({
          changePosition: published.changePosition,
          contentId: published.contentRef.resourceId,
          language: published.language,
          revisionId: published.revisionRef.resourceId,
          scope: published.matchedTarget.kind,
          variantId: published.variantRef.resourceId,
        }),
        {
          onFailure: () => ({
            _tag: 'Unverifiable',
            detail: 'Content stated a reference or a language that is not canonical',
            reason: 'OWNER_CONFLICT',
          }),
          onSuccess: (value) => ({ _tag: 'Usable', evidence, value }),
        },
      ),
    ),
    Match.when({ outcome: 'SELECTED_NOT_PUBLISHED' }, () => ({ _tag: 'Absent', evidence, reason: 'NOT_PUBLIC' })),
    Match.when({ outcome: 'SELECTED_WITHDRAWN' }, () => ({ _tag: 'Absent', evidence, reason: 'NOT_PUBLIC' })),
    Match.when({ outcome: 'NO_SELECTION' }, () => ({ _tag: 'Absent', evidence, reason: 'NOT_FOUND' })),
    Match.when({ outcome: 'LANGUAGE_MISSING' }, () => ({ _tag: 'Absent', evidence, reason: 'NOT_FOUND' })),
    Match.when({ outcome: 'NOT_FOUND' }, () =>
      request.expectedContentRef === undefined
        ? { _tag: 'OwnerRefused', evidence, reason: 'SCOPE_MISMATCH' }
        : {
            _tag: 'Unverifiable',
            detail: 'Content did not tell a missing page from a publication it no longer confirms',
            reason: 'INDETERMINATE',
          },
    ),
    Match.when({ outcome: 'CONFIGURATION_CONFLICT' }, () => ({
      _tag: 'Unverifiable',
      detail: 'Content determines more than one selection for the use',
      reason: 'OWNER_CONFLICT',
    })),
    Match.exhaustive,
  );
};

export interface PublishedContentFailureRead {
  readonly now: DateTime.Utc;
  readonly status: number | undefined;
}

/** A failed read states nothing about the use, so it is never usable. */
type PublishedUseFailure = Exclude<PublishedUseOutcome, { readonly _tag: 'Usable' }>;

/** A failed read of one use. After it the use's held copy is not served until a later read confirms it. */
export const translatePublishedContentFailure = ({ now, status }: PublishedContentFailureRead): PublishedUseFailure => {
  const failure: ContentFailure = {
    continued: false,
    operation: 'published-content',
    status,
  };
  const rule = stopRuleOf(failure);
  return Match.value(rule).pipe(
    Match.withReturnType<PublishedUseFailure>(),
    Match.tag('StopWholeContext', ({ because }) => ({
      _tag: 'OwnerRefused',
      evidence: failureEvidence(failure, now),
      reason: because === 'CALLER_REFUSED' ? 'NOT_PERMITTED' : 'SCOPE_MISMATCH',
    })),
    Match.orElse(() => unverifiableOf(rule)),
  );
};
