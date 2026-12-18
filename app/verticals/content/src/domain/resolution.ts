import type { PublicationState } from '@app/content-contracts/content';
import type { UnresolvedReason } from '@app/content-contracts/resolution';
import type { ContentScope } from '@app/content-contracts/scope';
import { Option, Schema } from 'effect';

import { isSameScope } from './scope-rules.ts';

/** What Storefront's owner says about a storefront context now. */
export const StorefrontVerificationSchema = Schema.Literals(['ELIGIBLE', 'NOT_ELIGIBLE', 'OWNER_UNAVAILABLE']);
export type StorefrontVerification = typeof StorefrontVerificationSchema.Type;

/** Where a variant's publication stands. Only a published one has a Current revision. */
export type VariantPublication =
  | { readonly state: Exclude<PublicationState, 'PUBLISHED'> }
  | { readonly revisionId: string; readonly state: 'PUBLISHED' };

export interface SelectedVariant {
  readonly contentId: string;
  readonly variantId: string;
}

/** A stored selection row of one `(use, language)`. `UNSET` records a removed determination, so it is none. */
export type Determination =
  | {
      readonly choice: 'VARIANT';
      readonly target: ContentScope;
      readonly variant: SelectedVariant & { readonly publication: VariantPublication };
    }
  | { readonly choice: 'NONE' | 'UNSET'; readonly target: ContentScope };

export interface ResolutionInput {
  readonly determinations: readonly Determination[];
  /**
   * The Content the caller expects to read, with its variants whose scope fits the context; no `content` when the Tenant
   * holds no such Content.
   */
  readonly expected?: {
    readonly content:
      | {
          readonly variants: readonly {
            readonly language: string;
            readonly publicationState: PublicationState;
          }[];
        }
      | undefined;
    readonly contentId: string;
  };
  readonly language: string;
  /** The owner's answer where it was asked. Without one a storefront context is unverified. */
  readonly storefront?: StorefrontVerification | undefined;
  /** The context's exact target. No other target answers it. */
  readonly target: ContentScope;
}

/**
 * The Content a caller or a link expects, from one row per language and publication state of its variants that fit the
 * context. A Content without such a variant has one row without a variant; one the Tenant does not hold has none.
 */
export const expectedContent = (
  contentId: string,
  rows: readonly {
    readonly contentId: string;
    readonly variant: Option.Option<{ readonly language: string; readonly publicationState: PublicationState }>;
  }[],
): NonNullable<ResolutionInput['expected']> => {
  const held = rows.filter((row) => row.contentId === contentId);
  const variants = held.flatMap(({ variant }) => Option.toArray(variant));
  return { content: held.length === 0 ? undefined : { variants }, contentId };
};

export type Resolution =
  | (SelectedVariant & { readonly outcome: 'PUBLISHED'; readonly revisionId: string })
  | (SelectedVariant & { readonly outcome: 'SELECTED_NOT_PUBLISHED' | 'SELECTED_WITHDRAWN' })
  | { readonly outcome: Exclude<UnresolvedReason, 'SELECTED_NOT_PUBLISHED' | 'SELECTED_WITHDRAWN'> };

type Standing = Exclude<Determination, { readonly choice: 'UNSET' }>;

const answerOf = (determination: Determination): string =>
  determination.choice === 'VARIANT' ? determination.variant.variantId : '';

/** A stated verdict binds whatever target it was asked for; a storefront target without one is unverified. */
const storefrontRefusal = ({ storefront, target }: ResolutionInput): Resolution | undefined => {
  const verdict = storefront ?? (target.kind === 'STOREFRONT' ? 'OWNER_UNAVAILABLE' : 'ELIGIBLE');
  if (verdict === 'ELIGIBLE') {
    return undefined;
  }
  return { outcome: verdict === 'OWNER_UNAVAILABLE' ? 'OWNER_UNAVAILABLE' : 'NOT_FOUND' };
};

/**
 * Why nothing was determined. Only publications that happened, of variants whose scope fits the context, count towards
 * a missing language, so neither a draft nor another context's publication is revealed.
 */
const undetermined = ({ expected, language }: ResolutionInput): Resolution => {
  const publishedLanguages = (expected?.content?.variants ?? []).flatMap((variant) =>
    variant.publicationState === 'NEVER_PUBLISHED' ? [] : [variant.language],
  );
  return {
    outcome:
      publishedLanguages.length > 0 && !publishedLanguages.includes(language) ? 'LANGUAGE_MISSING' : 'NO_SELECTION',
  };
};

const determined = (determination: Standing, expectedContentId: string | undefined): Resolution => {
  if (determination.choice !== 'VARIANT') {
    return { outcome: 'NO_SELECTION' };
  }
  const { contentId, publication, variantId } = determination.variant;
  if (expectedContentId !== undefined && expectedContentId !== contentId) {
    return { outcome: 'NO_SELECTION' };
  }
  if (publication.state === 'PUBLISHED') {
    return { contentId, outcome: 'PUBLISHED', revisionId: publication.revisionId, variantId };
  }
  return {
    contentId,
    outcome: publication.state === 'WITHDRAWN' ? 'SELECTED_WITHDRAWN' : 'SELECTED_NOT_PUBLISHED',
    variantId,
  };
};

/**
 * The only decision of what a use shows. It has no precedence, specificity, recency or language fallback: an unusable
 * selected variant yields its reason and nothing else. Authorization is decided before anything reaches it, and the
 * caller passes the rows of one `(use, language)`.
 */
export const resolveUse = (input: ResolutionInput): Resolution => {
  const refusal = storefrontRefusal(input);
  if (refusal !== undefined) {
    return refusal;
  }
  if (input.expected !== undefined && input.expected.content === undefined) {
    return { outcome: 'NOT_FOUND' };
  }
  const standing = input.determinations.filter(
    (determination): determination is Standing =>
      determination.choice !== 'UNSET' && isSameScope(determination.target, input.target),
  );
  const [first] = standing;
  if (first === undefined) {
    return undetermined(input);
  }
  // Storage allows one determination per exact target; disagreeing ones are never ranked.
  if (standing.some((determination) => answerOf(determination) !== answerOf(first))) {
    return { outcome: 'CONFIGURATION_CONFLICT' };
  }
  return determined(first, input.expected?.contentId);
};
