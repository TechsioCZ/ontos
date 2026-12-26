import { ContentChangesResponseSchema } from '@app/content-contracts/content-changes';
import type { ContentChangeEntrySchema, ContentChangesResponse } from '@app/content-contracts/content-changes';
import { PublishedContentResponseSchema } from '@app/content-contracts/published-content';
import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import { PublishedContentSetResponseSchema } from '@app/content-contracts/published-content-set';
import type {
  PublishedContentSetEntrySchema,
  PublishedContentSetResponse,
} from '@app/content-contracts/published-content-set';
import type { ContentUseSchema } from '@app/content-contracts/use';
import { Predicate, Result, Schema } from 'effect';

import { decodeSetCursor } from '../../src/owners/content/cursor.ts';
import type { SetCursorState } from '../../src/owners/content/cursor.ts';
import { translateSetPage } from '../../src/owners/content/published-content-set.ts';
import { now } from '../unit/domain/fixtures.ts';
import type { ApplicationRef } from '../../src/domain/context.ts';
import type { Channel } from '../../src/domain/identifiers.ts';

/*
 * Typed answers of Content, as its own published schemas decode them. A fixture that does not decode against
 * `content-contracts` fails here, so a test cannot hold an answer Content would never give. Every value is a test value:
 * none comes from a real Content, and a translation that passes against them is a Channel Publication proof only.
 */

export const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const tenantId = id(900);

const CONTENT_MODULE = 'commerce.content';

const refs = (n: number) => ({
  contentRef: { moduleId: CONTENT_MODULE, resourceId: id(n), resourceType: 'commerce.content.content', tenantId },
  revisionRef: {
    moduleId: CONTENT_MODULE,
    resourceId: id(n + 1000),
    resourceType: 'commerce.content.content-revision',
    tenantId,
  },
  variantRef: {
    moduleId: CONTENT_MODULE,
    resourceId: id(n + 2000),
    resourceType: 'commerce.content.content-variant',
    tenantId,
  },
});

const noDependencies = { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] };

/** An entry as it travels; the decode below is what proves it is one Content would send. */
export type EncodedEntry = typeof PublishedContentSetEntrySchema.Encoded;
type EncodedUse = typeof ContentUseSchema.Encoded;
type EncodedResponse = typeof PublishedContentSetResponseSchema.Encoded;
type EncodedCompleteness = Required<EncodedResponse>['completeness'];

/** One change as it travels, and the one kind a test usually shapes. */
export type EncodedChange = typeof ContentChangeEntrySchema.Encoded;
type EncodedSelectionChange = Extract<EncodedChange, { readonly kind: 'SELECTION_CHANGED' }>;

export const publishedEntry = (
  n: number,
  useKey: string,
  language = 'cs',
  subject?: EncodedUse['subject'],
): EncodedEntry => ({
  contentId: id(n),
  dependencies: noDependencies,
  language,
  outcome: 'PUBLISHED',
  revisionId: id(n + 1000),
  use: subject === undefined ? { useKey } : { subject, useKey },
  variantId: id(n + 2000),
});

export const shownNothing = (
  outcome: 'CONFIGURATION_CONFLICT' | 'NO_SELECTION' | 'SELECTED_NOT_PUBLISHED' | 'SELECTED_WITHDRAWN',
  useKey: string,
  n = 50,
): EncodedEntry =>
  outcome === 'NO_SELECTION' || outcome === 'CONFIGURATION_CONFLICT'
    ? { language: 'cs', outcome, use: { useKey } }
    : { contentId: id(n), language: 'cs', outcome, use: { useKey }, variantId: id(n + 2000) };

export const proof = (
  patch: {
    readonly boundary?: EncodedCompleteness['nextApplicabilityBoundary'];
    readonly observedAt?: EncodedCompleteness['observedAt'];
  } = {},
): EncodedCompleteness => {
  const evidence: EncodedCompleteness = {
    observedAt: patch.observedAt ?? '2026-12-11T10:00:00Z',
    ownerRevision: 'content-revision-1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'published-content-set-v1' },
  };
  return patch.boundary === undefined ? evidence : { ...evidence, nextApplicabilityBoundary: patch.boundary };
};

const decodeSet = Schema.decodeUnknownSync(PublishedContentSetResponseSchema);

/** A last page of a scope. */
export const lastPage = (
  entries: readonly EncodedEntry[],
  position: number,
  completeness: EncodedCompleteness | 'none' = proof(),
): PublishedContentSetResponse => {
  const page: EncodedResponse = { changePosition: position, entries, traversalFinished: true };
  return decodeSet(completeness === 'none' ? page : { ...page, completeness });
};

/** A page that is not the last of its scope. */
export const midPage = (
  entries: readonly EncodedEntry[],
  position: number,
  after = 'cursor-1',
): PublishedContentSetResponse =>
  decodeSet({
    changePosition: position,
    entries,
    nextCursor: {
      changePosition: position,
      language: 'cs',
      predicateRef: after,
      subjectKey: '',
      useKey: 'about-us',
    },
    traversalFinished: false,
  });

export const malformedSetPage = (patch: Partial<EncodedResponse>): PublishedContentSetResponse =>
  decodeSet({ changePosition: 1, entries: [], traversalFinished: true, ...patch });

const decodePublished = Schema.decodeUnknownSync(PublishedContentResponseSchema);

export const publishedUse = (n: number, language = 'cs', position = 7) => {
  const response = decodePublished({
    blocks: [],
    catalogVerification: 'NOT_VERIFIED_BY_CONTENT',
    changePosition: position,
    ...refs(n),
    dependencies: noDependencies,
    kind: 'PAGE',
    language,
    matchedTarget: { kind: 'TENANT' },
    outcome: 'PUBLISHED',
    scope: { kind: 'TENANT' },
    title: 'About us',
    titleSubjects: [],
    use: { useKey: 'about-us' },
  });
  if (response.outcome !== 'PUBLISHED') {
    throw new Error('Expected a published page');
  }
  return response;
};

/** A published feed description of one Variant, written for the Storefront of an application. */
export const publishedFeedText = (
  variantId: string,
  blocks: readonly unknown[],
  storefront: { readonly channel: string; readonly storefrontAppId: string },
  language = 'cs',
  position = 7,
) => {
  const subject = {
    moduleId: 'commerce.catalog',
    resourceId: variantId,
    resourceType: 'commerce.catalog.variant',
    tenantId,
  };
  const scope = { ...storefront, kind: 'STOREFRONT' };
  const response = decodePublished({
    blocks,
    catalogVerification: 'NOT_VERIFIED_BY_CONTENT',
    changePosition: position,
    ...refs(position),
    dependencies: noDependencies,
    kind: 'MARKETING_COPY',
    language,
    matchedTarget: scope,
    outcome: 'PUBLISHED',
    scope,
    subject,
    title: 'Feed text',
    titleSubjects: [],
    use: { subject, useKey: 'product-feed-description' },
  });
  if (response.outcome !== 'PUBLISHED') {
    throw new Error('Expected published feed text');
  }
  return response;
};

export const unpublishedUse = (
  outcome:
    | 'NOT_FOUND'
    | 'NO_SELECTION'
    | 'LANGUAGE_MISSING'
    | 'CONFIGURATION_CONFLICT'
    | 'SELECTED_NOT_PUBLISHED'
    | 'SELECTED_WITHDRAWN',
  position = 7,
  content = 60,
): PublishedContentResponse =>
  outcome === 'SELECTED_NOT_PUBLISHED' || outcome === 'SELECTED_WITHDRAWN'
    ? decodePublished({
        changePosition: position,
        contentRef: refs(content).contentRef,
        outcome,
        variantRef: refs(content).variantRef,
      })
    : decodePublished({ changePosition: position, outcome });

const decodeChanges = Schema.decodeUnknownSync(ContentChangesResponseSchema);

export const changes = (
  list: readonly EncodedChange[],
  nextPosition: number,
  complete = true,
): ContentChangesResponse => decodeChanges({ changes: list, complete, nextPosition });

export const selectionChange = (patch: Partial<EncodedSelectionChange> = {}): EncodedSelectionChange => ({
  changePosition: 11,
  contentId: id(70),
  kind: 'SELECTION_CHANGED',
  language: 'cs',
  target: { kind: 'TENANT' },
  use: { useKey: 'about-us' },
  variantId: id(2070),
  ...patch,
});

type SetOutcome = ReturnType<typeof translateSetPage>;

/** The state a traversal continues from after `outcome`: only a page that is not the last has one. */
const continuationOf = (
  outcome: SetOutcome,
  application: ApplicationRef,
  channel: Channel,
): SetCursorState | undefined => {
  if (!Predicate.isTagged(outcome, 'MorePages')) {
    return undefined;
  }
  const next = decodeSetCursor(outcome.next, application, channel);
  return Result.isSuccess(next) ? next.success : undefined;
};

/** Walks a whole traversal against scripted answers and collects what the port would see. */
export const traverse = (
  pages: readonly PublishedContentSetResponse[],
  application: ApplicationRef,
  channel: Channel,
) => {
  const seen: SetOutcome[] = [];
  const start = decodeSetCursor(undefined, application, channel);
  let state = Result.isSuccess(start) ? start.success : undefined;
  for (const response of pages) {
    if (state === undefined) {
      break;
    }
    const outcome = translateSetPage({ application, channel, now, response, state });
    seen.push(outcome);
    state = continuationOf(outcome, application, channel);
  }
  return seen;
};
