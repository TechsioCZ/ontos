import { StorefrontContentSubjectSchema } from '@app/commerce-storefront-api-contracts/product-content';
import type { StorefrontContentChange } from '@app/commerce-storefront-api-contracts/product-content';
import { routeTargetEquivalence } from '@app/storefront-url-contracts';
import type { ConsumerChangeNotice } from '@app/storefront-url-contracts/consumer';
import { Schema } from 'effect';

import type { StorefrontContentScope } from '@app/commerce-storefront-api-contracts/contents';

import type { HeldAlternate, HeldContent, HeldIndex, HeldRepresentation, Invalidation } from './held-representation.ts';

type SelectionChange = Extract<StorefrontContentChange, { kind: 'SELECTION_CHANGED' }>;
type PublicationChange = Extract<
  StorefrontContentChange,
  { kind: 'PUBLICATION_CHANGED' | 'REFERENCE_BINDING_CHANGED' }
>;
type AddressNotice = Extract<ConsumerChangeNotice, { kind: 'ADDRESS_CHANGED' }>;
type Subject = typeof StorefrontContentSubjectSchema.Type;

const sameSubjectValue = Schema.toEquivalence(StorefrontContentSubjectSchema);
const sameSubject = (one: Subject | undefined, other: Subject | undefined): boolean =>
  one === undefined || other === undefined ? one === other : sameSubjectValue(one, other);

/** Whether a held use is the one a selection change names: the same use key, language and subject (none is a subject). */
const sameUse = (held: HeldRepresentation, change: SelectionChange) =>
  held.content !== undefined &&
  held.content.useKey === change.useKey &&
  held.language === change.language &&
  sameSubject(held.content.subject, change.subject);

/** The stored key of a subject as a link states it: `resourceType|resourceId`, empty for no subject. */
const subjectKeyOf = (subject: Subject | undefined): string => {
  if (subject === undefined) {
    return '';
  }
  if ('productId' in subject) {
    return `commerce.catalog.product|${subject.productId}`;
  }
  return 'variantId' in subject
    ? `commerce.catalog.variant|${subject.variantId}`
    : `commerce.catalog.product-category|${subject.productCategoryId}`;
};

/** Whether a text links to what a change names: the use a selection changed for, or the Content whose publication changed. */
const linksTo = (content: HeldContent, change: SelectionChange | PublicationChange): boolean =>
  (content.linkedTargets ?? []).some((link) =>
    change.kind === 'SELECTION_CHANGED'
      ? link.useKey === change.useKey && link.subjectKey === subjectKeyOf(change.subject)
      : link.contentId === change.contentId,
  );

const namesContent = (content: HeldContent, change: PublicationChange): boolean =>
  content.variantId === change.variantId ||
  content.contentId === change.contentId ||
  content.dependsOn.some((id) => id === change.contentId || id === change.variantId) ||
  linksTo(content, change);

/** The ids a selection change names: the Variant it selected, the one it replaced and the Content it was for. */
const selectionIds = (change: SelectionChange): readonly string[] =>
  [change.variantId, change.previousVariantId, change.contentId].filter((id) => id !== undefined);

const concernsContent = (held: HeldRepresentation, change: StorefrontContentChange): boolean => {
  const { content } = held;
  if (content === undefined) {
    return false;
  }
  if (change.kind === 'EXTERNAL_DOMAIN_CHANGED') {
    return content.hostKeys.includes(change.hostKey);
  }
  if (change.kind === 'SELECTION_CHANGED') {
    return (
      sameUse(held, change) ||
      linksTo(content, change) ||
      selectionIds(change).some((id) => id === content.variantId || content.dependsOn.some((on) => on === id))
    );
  }
  return namesContent(content, change);
};

/**
 * Whether a Content change concerns an alternate a head offers, held or not: the alternate was published as one Content
 * Variant of one Content, so a publication or binding change naming either, or a selection change in the alternate's
 * language for the use the page is about, makes the offer suspect.
 */
const namesAlternate = (
  held: HeldRepresentation,
  alternate: HeldAlternate,
  change: StorefrontContentChange,
): boolean => {
  if (change.kind === 'EXTERNAL_DOMAIN_CHANGED') {
    return false;
  }
  if (change.kind === 'SELECTION_CHANGED') {
    const { content } = held;
    return (
      (content !== undefined &&
        alternate.language === change.language &&
        content.useKey === change.useKey &&
        sameSubject(content.subject, change.subject)) ||
      selectionIds(change).some((id) => id === alternate.variantId || id === alternate.contentId)
    );
  }
  return (
    (alternate.variantId !== undefined && alternate.variantId === change.variantId) ||
    (alternate.contentId !== undefined && alternate.contentId === change.contentId)
  );
};

const keysOf = (representations: readonly HeldRepresentation[]) => new Set(representations.map(({ key }) => key));

const isPublication = ({ kind }: StorefrontContentChange): boolean =>
  kind === 'PUBLICATION_CHANGED' || kind === 'REFERENCE_BINDING_CHANGED';

/**
 * The offers no publication can be matched against: an alternate of a Content page that is neither held nor stated to be
 * of a Content. It may be any Content's, so any publication makes its head suspect.
 */
const unmatchableOffers = (index: HeldIndex) => {
  const heldKeys = keysOf(index.representations);
  return (held: HeldRepresentation, alternate: HeldAlternate): boolean =>
    held.content !== undefined && alternate.contentId === undefined && !heldKeys.has(alternate.key);
};

/**
 * The representations that only offer a stale page as an alternate: their head is checked again, their own content is not.
 * A head is named when an alternate it offers is itself stale, or when `offersChanged` says a change concerns the alternate
 * it offers, which holds for an alternate the holder does not hold as much as for one it does.
 */
const dependentsOf = (
  index: HeldIndex,
  stale: ReadonlySet<string>,
  offersChanged: (held: HeldRepresentation, alternate: HeldAlternate) => boolean,
) =>
  new Set(
    index.representations.flatMap((held) =>
      !stale.has(held.key) &&
      held.alternates.some((alternate) => stale.has(alternate.key) || offersChanged(held, alternate))
        ? [held.key]
        : [],
    ),
  );

/** The scopes whose own change feed a holder reads when it says nothing else: the Tenant's, which has no name here. */
const TENANT_FEED_ONLY: ReadonlySet<StorefrontContentScope> = new Set();

/** The named representations, or every one when nothing proves the index holds all it should; none without a change. */
const staleOf = (index: HeldIndex, changes: number, named: readonly HeldRepresentation[]): ReadonlySet<string> => {
  if (changes === 0) {
    return new Set();
  }
  return keysOf(index.complete ? named : index.representations);
};

/**
 * What the changes of the Tenant's Content feed make suspect. A change is a name of what to read again and never a
 * publication: nothing here says a text is current, so a late publish after a withdrawal revives nothing and the answer of
 * the concrete read decides (`settleContent`).
 *
 * The Tenant feed gives a held text selected in a Channel or Storefront scope no completeness. Such a text is never left out
 * because no change named it unless the holder also reads that scope's own feed (`contentScope`, #2231, `feeds`): until
 * then it is listed as `unverifiableScope` and every change invalidates it. A holder that cannot prove its index complete
 * gets every representation back, because a change then may concern any of them.
 */
export const invalidateForContentChanges = (
  index: HeldIndex,
  changes: readonly StorefrontContentChange[],
  feeds: ReadonlySet<StorefrontContentScope> = TENANT_FEED_ONLY,
): Invalidation => {
  const withContent = index.representations.filter(({ content }) => content !== undefined);
  const unverified = withContent.filter(
    ({ content }) => content !== undefined && content.scope.kind !== 'TENANT' && !feeds.has(content.scope.kind),
  );
  const unverifiableScope = keysOf(unverified);
  const unmatchable = unmatchableOffers(index);
  const published = changes.some(isPublication);
  const guessed =
    published &&
    index.representations.some((held) => held.alternates.some((alternate) => unmatchable(held, alternate)));
  const widened = unverified.length > 0 || guessed || (changes.length > 0 && !index.complete);
  const named = staleOf(
    index,
    changes.length,
    withContent.filter(
      (held) => unverifiableScope.has(held.key) || changes.some((change) => concernsContent(held, change)),
    ),
  );
  // what the Tenant feed cannot vouch for is read again whether or not it returned a change: no change is no proof here
  const stale = new Set([...named, ...unverifiableScope]);
  return {
    headStale: dependentsOf(
      index,
      stale,
      (held, alternate) =>
        (published && unmatchable(held, alternate)) ||
        changes.some((change) => namesAlternate(held, alternate, change)),
    ),
    stale,
    unverifiableScope,
    widened,
  };
};

const isNamed = (held: HeldRepresentation, notice: AddressNotice) =>
  held.language === notice.language && routeTargetEquivalence(held.target, notice.target);

/** Whether the head offers the language of the address a notice names, for the target the notice names, held or not. */
const offersNamed = (held: HeldRepresentation, alternate: HeldAlternate, notice: AddressNotice) =>
  alternate.language === notice.language && routeTargetEquivalence(held.target, notice.target);

/**
 * What the notices of the application's address changes make suspect. A moved or retired address names its target and
 * language, so that language's representation of the target is read again and the heads that offer it as an alternate are
 * checked again, whether or not the holder holds that alternate itself; the other languages of the target keep their own
 * content. A change of a host, a language or the profile concerns every address of the language of the scope: every
 * representation of it, and every head that offers one.
 */
export const invalidateForAddressNotices = (
  index: HeldIndex,
  notices: readonly ConsumerChangeNotice[],
  scope: { readonly language: string },
): Invalidation => {
  const named = notices.filter((notice): notice is AddressNotice => notice.kind === 'ADDRESS_CHANGED');
  const scopeChanged = notices.some(({ kind }) => kind === 'SCOPE_CHANGED');
  const unprovable = notices.length > 0 && !index.complete;
  const stale = unprovable
    ? keysOf(index.representations)
    : keysOf(
        index.representations.filter(
          (held) => (scopeChanged && held.language === scope.language) || named.some((notice) => isNamed(held, notice)),
        ),
      );
  return {
    headStale: dependentsOf(
      index,
      stale,
      (held, alternate) =>
        (scopeChanged && alternate.language === scope.language) ||
        named.some((notice) => offersNamed(held, alternate, notice)),
    ),
    stale,
    unverifiableScope: new Set(),
    widened: unprovable || scopeChanged,
  };
};
