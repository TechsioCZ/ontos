import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type { ContentKind } from '@app/content-contracts/content';
import type { ContentUse } from '@app/content-contracts/use';
import { Effect, Match } from 'effect';

import { ContentFacts } from '../resolution/content-facts.ts';
import { DisclosureGate } from '../resolution/disclosure-gate.ts';
import type { OwnerReadRequest } from '../resolution/owner-read-request.ts';
import { capabilityBlocked, disclosedAnswer, disclosure, masked, mismatch, misconfigured } from './owner-outcomes.ts';
import { sameIdentity } from './same-identity.ts';
import { servesScope } from './serves-scope.ts';
import { missingSubjectRead } from './supported-content-subjects.ts';
import { scopeKey } from './target-key.ts';
import type { ContentTarget } from './target-resolution.ts';

/** The kinds of Content that are a page; a block, a banner, a collection or marketing copy is placed, never routed. */
const pageKinds: ReadonlySet<ContentKind> = new Set(['PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE']);

/** The subject the owner's answer states for a use: what a Product, a Variant or a Category use is about, or nothing. */
const subjectOf = (subject: ContentUse['subject']): StorefrontContent['subject'] => {
  if (subject === undefined) {
    return undefined;
  }
  return Match.value(subject).pipe(
    Match.discriminatorsExhaustive('resourceType')({
      'commerce.catalog.product': ({ resourceId }) => ({ productId: resourceId }),
      'commerce.catalog.product-category': ({ resourceId }) => ({ productCategoryId: resourceId }),
      'commerce.catalog.variant': ({ resourceId }) => ({ variantId: resourceId }),
    }),
  );
};

const sameSubject = (stated: StorefrontContent['subject'], asked: StorefrontContent['subject']): boolean => {
  if (stated === undefined || asked === undefined) {
    return stated === asked;
  }
  const [[statedKey, statedId] = ['', '']] = Object.entries(stated);
  const [[askedKey, askedId] = ['', '']] = Object.entries(asked);
  return statedKey === askedKey && sameIdentity(statedId, askedId);
};

/**
 * The Content page of one target: its Content, its one page use and its exact scope, in the language of the request.
 * The gate answers first, and only then is a scope that is not this request's answered as a hidden target is, so no
 * route tells itself from a path bound to nothing. The scope reaches the owner as the target states it, and the owner
 * names the scope it served, which has to be that one. When no owner can answer for it the resolution is blocked: a
 * Tenant text, another scope, another use, another language or an older revision never answers instead, and no second
 * ask is made. What the owner answers has to be the Content, use, language and subject asked for, and the subject has
 * to be one D24 reads.
 */
export const resolveContent = Effect.fn('StorefrontRouting.resolveContent')(function* resolveContentPage(
  request: OwnerReadRequest,
  target: ContentTarget,
) {
  const { language } = request.context;
  const gate = yield* DisclosureGate;
  const contents = yield* ContentFacts;
  yield* disclosure('CONTENT', gate.check({ ...request, target }));
  if (!servesScope(target.scope, request.context)) {
    return yield* Effect.fail(masked);
  }
  const missingRead = missingSubjectRead(target.pageUse.subject);
  if (missingRead !== undefined) {
    return yield* Effect.fail(capabilityBlocked(missingRead));
  }
  const { facts: content, servedScope } = yield* disclosedAnswer(
    'CONTENT',
    contents.read({ ...request, contentRef: target.contentRef, pageUse: target.pageUse, scope: target.scope }),
  );
  if (
    scopeKey(servedScope) !== scopeKey(target.scope) ||
    !sameIdentity(content.contentId, target.contentRef.resourceId) ||
    content.useKey !== target.pageUse.useKey ||
    content.language !== language ||
    !sameSubject(content.subject, subjectOf(target.pageUse.subject))
  ) {
    return yield* Effect.fail(mismatch());
  }
  if (!pageKinds.has(content.kind)) {
    return yield* Effect.fail(misconfigured);
  }
  return { content, family: 'CONTENT', outcome: 'SAFE', target } as const;
});
