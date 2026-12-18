import { ContentLanguageSchema } from '@app/content-contracts/language';
import { StorefrontChannelSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Schema } from 'effect';

import {
  AddressChangeLogPositionSchema,
  AddressChangePositionSchema,
  AddressRetirementSchema,
  AddressRevisionSchema,
} from '../assignment.ts';
import { StorefrontMarketChoicesSchema } from '../context.ts';
import { NormalizedHostSchema } from '../host.ts';
import { StorefrontApplicationIdentitySchema } from '../identity.ts';
import { CanonicalPublicUrlSchema, NormalizedPathSchema, PublicUrlSchema } from '../path.ts';
import { DeepLinkSelectionSchema, NavigationHintResultSchema } from '../selection.ts';
import { isTargetOf, StorefrontRouteTargetSchema } from '../target.ts';
import { ConsumerPurposeSchema } from './purpose.ts';

/**
 * What a result is for: the application and Channel it answers in, and the one language. They are the verified ones the
 * request was checked against; a value the request merely stated is not repeated here.
 */
const answeredFor = {
  application: StorefrontApplicationIdentitySchema,
  channel: StorefrontChannelSchema,
  language: ContentLanguageSchema,
  purpose: ConsumerPurposeSchema,
} as const;

/**
 * One language of the same target that is published and disclosed now. The URL is the alternate's own canonical; it
 * carries the revision of its own read, because each language is a read of its own head.
 */
export const ConsumerAlternateSchema = Schema.Struct({
  language: ContentLanguageSchema,
  revision: AddressRevisionSchema,
  url: CanonicalPublicUrlSchema,
});
export type ConsumerAlternate = typeof ConsumerAlternateSchema.Type;

const sameLanguages = (languages: readonly string[]): boolean => new Set(languages).size === languages.length;

/**
 * What was asked for with `alternates=true`, and only then. A language that is absent, unpublished or hidden is simply
 * not listed, because the owners do not tell those apart for a public reader. A language whose owner could not be asked
 * is listed as `unverified` and is never an alternate, so a consumer knows the list may be missing it.
 */
export const ConsumerAlternatesSchema = Schema.Struct({
  alternates: Schema.Array(ConsumerAlternateSchema),
  complete: Schema.Boolean,
  unverified: Schema.Array(ContentLanguageSchema),
}).check(
  Schema.makeFilter(({ alternates, complete, unverified }) => {
    if (!sameLanguages([...alternates.map(({ language }) => language), ...unverified])) {
      return 'A language is listed once, as an alternate or as unverified';
    }
    return complete === (unverified.length === 0)
      ? undefined
      : 'The list is complete exactly when no language is unverified';
  }),
);
export type ConsumerAlternates = typeof ConsumerAlternatesSchema.Type;

/**
 * One link a consumer may publish for the request it made. `CANONICAL` is the page's one canonical; `DEEP_LINK` is that
 * canonical with one exact Variant, which is a navigation inside the Product page and never a page of its own. The
 * result says nothing is granted: it is not a purchase, a price, a Market or a customer's right, and it carries no
 * validity beyond this answer, so a consumer reads again when its own purpose needs a current one.
 */
export const ResolvedConsumerLookupSchema = Schema.Struct({
  ...answeredFor,
  alternates: Schema.optionalKey(ConsumerAlternatesSchema),
  canonical: CanonicalPublicUrlSchema,
  kind: Schema.Literals(['CANONICAL', 'DEEP_LINK']),
  /** Present only when the request carried a hint: whether the application preselected it. It never changes the URL's target. */
  navigationHint: Schema.optionalKey(NavigationHintResultSchema),
  outcome: Schema.Literal('RESOLVED'),
  /** The one head revision of the target in this language that the canonical and the URL were read from. */
  revision: AddressRevisionSchema,
  selection: Schema.optionalKey(DeepLinkSelectionSchema),
  target: StorefrontRouteTargetSchema,
  url: PublicUrlSchema,
}).check(
  Schema.makeFilter(({ application, canonical, kind, navigationHint, selection, target, url }) => {
    if (
      !isTargetOf(application, target) ||
      (selection !== undefined && selection.variantRef.tenantId !== application.tenantId)
    ) {
      return 'The target or selection does not belong to the application';
    }
    if (kind === 'CANONICAL') {
      return selection === undefined && url === canonical
        ? undefined
        : 'A canonical link is the canonical URL and selects nothing';
    }
    if (target.kind !== 'PRODUCT' || selection === undefined || !url.startsWith(`${canonical}?`)) {
      return 'A deep link is the canonical of a Product with the one Variant it names';
    }
    return navigationHint === undefined ? undefined : 'An exact deep link is not a hint';
  }),
  Schema.makeFilter(({ navigationHint, target }) =>
    navigationHint === undefined || target.kind === 'PRODUCT' ? undefined : 'Only a Product takes a hint',
  ),
);
export type ResolvedConsumerLookup = typeof ResolvedConsumerLookupSchema.Type;

/** The owner reads a request needs that no owner offers yet; the target is blocked on them, and nothing stands in. */
export const ConsumerCapabilitySchema = Schema.Literals([
  'CONTENT_CATEGORY_SUBJECT_READ',
  'CONTENT_VARIANT_SUBJECT_READ',
  'IDENTIFIED_BROWSE',
  'PRODUCT_CATEGORY_PUBLIC_READ',
  'SCOPED_CONTENT',
  'VARIANT_LISTING_LIMIT',
]);
export type ConsumerCapability = typeof ConsumerCapabilitySchema.Type;

const retryAfterSeconds = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)));

/**
 * Every way a lookup is not a link, each kept as what it is. `NOT_FOUND` is an unknown target, a target with no address
 * and a hidden one alike: a public reader is not told which, and neither is a consumer acting for one. The Content
 * reasons are answered only after the owner disclosed the target. None says the target will never exist, and none
 * stands in for another: an unreachable owner is `OWNER_UNAVAILABLE`, an owner that could not decide is `INDETERMINATE`,
 * and neither is ever `NOT_FOUND`.
 */
export const UnresolvedConsumerLookupSchema = Schema.Union([
  Schema.Struct({
    ...answeredFor,
    outcome: Schema.Literal('NOT_RESOLVED'),
    reason: Schema.Literals([
      'CONFLICT',
      'INDETERMINATE',
      'INVALID_EXACT_TARGET',
      'LANGUAGE_MISSING',
      'NOT_FOUND',
      'NOT_PUBLISHED',
      'NO_SELECTION',
      'OWNER_UNAVAILABLE',
      'RETIRED',
      'SELECTED_NOT_PUBLISHED',
      'SELECTED_WITHDRAWN',
    ]),
  }),
  Schema.Struct({
    ...answeredFor,
    /** `BLOCKED_UPSTREAM`: an owner read does not exist yet, so the target cannot be told apart from one that is not there. */
    capability: ConsumerCapabilitySchema,
    outcome: Schema.Literal('NOT_RESOLVED'),
    reason: Schema.Literal('UNSUPPORTED_TARGET'),
  }),
  Schema.Struct({
    ...answeredFor,
    choices: StorefrontMarketChoicesSchema,
    outcome: Schema.Literal('NOT_RESOLVED'),
    reason: Schema.Literal('SELECTION_REQUIRED'),
  }),
  Schema.Struct({
    ...answeredFor,
    outcome: Schema.Literal('NOT_RESOLVED'),
    reason: Schema.Literal('RATE_LIMITED'),
    retryAfterSeconds,
  }),
]);
export type UnresolvedConsumerLookup = typeof UnresolvedConsumerLookupSchema.Type;

export const ConsumerLookupResultSchema = Schema.Union([ResolvedConsumerLookupSchema, UnresolvedConsumerLookupSchema]);
export type ConsumerLookupResult = typeof ConsumerLookupResultSchema.Type;

/** One reference of a batch with its own result: one failing reference never fails another. */
const ConsumerBatchItemSchema = Schema.Struct({
  reference: Schema.String.check(Schema.isMaxLength(400)),
  result: ConsumerLookupResultSchema,
});
export const ConsumerBatchResultSchema = Schema.Struct({
  items: Schema.NonEmptyArray(ConsumerBatchItemSchema),
});
export type ConsumerBatchResult = typeof ConsumerBatchResultSchema.Type;

const retirementFact = Schema.Struct({
  disclosureSafeAttestation: AddressRetirementSchema.fields.disclosureSafeAttestation,
  noReplacementAttestation: AddressRetirementSchema.fields.noReplacementAttestation,
  retiredAt: AddressRetirementSchema.fields.retiredAt,
});

const factFields = {
  createdRevision: AddressRevisionSchema,
  host: NormalizedHostSchema,
  language: ContentLanguageSchema,
  path: NormalizedPathSchema,
  target: StorefrontRouteTargetSchema,
} as const;

/**
 * One stored address of the application as a fact, never as a link: it has no URL, no disclosure check and no purpose
 * behind it. A reader that wants a link asks the lookup, which checks the target's owners for its purpose first.
 */
export const AddressFactSchema = Schema.Union([
  Schema.Struct({ ...factFields, state: Schema.Literal('CANONICAL') }),
  Schema.Struct({ ...factFields, state: Schema.Literal('ALIAS'), supersededRevision: AddressRevisionSchema }),
  Schema.Struct({ ...factFields, retirement: retirementFact, state: Schema.Literal('RETIRED') }),
]);
export type AddressFact = typeof AddressFactSchema.Type;

export const InventoryScopeSchema = Schema.Struct({
  host: NormalizedHostSchema,
  language: ContentLanguageSchema,
  pathPrefix: NormalizedPathSchema,
});
export type InventoryScope = typeof InventoryScopeSchema.Type;

/** The most facts one inventory page holds, and how many it holds when no `limit` is stated. */
export const INVENTORY_PAGE_MAXIMUM = 200;
export const INVENTORY_PAGE_DEFAULT = 100;

/**
 * Whether the pages read so far are the whole scope. `COMPLETE` is the owner's own statement on the last page, made after
 * it proved its stored history is the confirmed one; the evidence names the exact scope and the position of the change
 * log the pass started at, so a reader that reads the changes after that position holds a set that cannot have lost
 * one. Reaching the end of the cursors, counting rows or comparing the reader's clock is none of that.
 */
const InventoryCompletenessSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal('INCOMPLETE') }),
  Schema.Struct({ evidence: OwnerVerifiableSetCompletenessEvidenceSchema, status: Schema.Literal('COMPLETE') }),
]);

/**
 * One page of the addresses of one exact scope. `use` is `ADDRESS_FACTS` on every page: nothing here is a Storefront URL
 * Resolution, an entry grants nothing, and a scope with no facts is `COMPLETE` and empty on its first page, which is
 * not the same as a page that is not the end.
 */
export const ConsumerInventoryPageSchema = Schema.Struct({
  application: StorefrontApplicationIdentitySchema,
  completeness: InventoryCompletenessSchema,
  /** Present exactly when there is a next page. Opaque, and good only for the query that was issued it. */
  cursor: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000))),
  entries: Schema.Array(AddressFactSchema),
  firstPage: Schema.Boolean,
  /** The position of the application's change log when the first page was read; the changes after it are the pass's own. */
  firstChangePosition: AddressChangeLogPositionSchema,
  purpose: ConsumerPurposeSchema,
  scope: InventoryScopeSchema,
  use: Schema.Literal('ADDRESS_FACTS'),
}).check(
  Schema.makeFilter(({ completeness, cursor }) => {
    const hasCursor = cursor !== undefined;
    return hasCursor === (completeness.status === 'INCOMPLETE')
      ? undefined
      : 'A page has a cursor exactly when it is not the end, and only the end is complete';
  }),
  Schema.makeFilter(({ application, entries }) =>
    entries.every(({ target }) => isTargetOf(application, target)) ? undefined : 'A fact of another application',
  ),
);
export type ConsumerInventoryPage = typeof ConsumerInventoryPageSchema.Type;

/**
 * One change of the application's addresses that concerns the exact scope asked for, as a notice and never as a result:
 * it says what to read again and never what the read will answer, so it carries no location, URL, actor or reason. A
 * moved address is named by its target and language only, because the place it moved from or to may be outside the scope.
 */
export const ConsumerChangeNoticeSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('ADDRESS_CHANGED'),
    language: ContentLanguageSchema,
    position: AddressChangePositionSchema,
    revision: AddressRevisionSchema,
    target: StorefrontRouteTargetSchema,
  }),
  /** A change of a host, a served language or the profile: every address of the scope is to be read again. */
  Schema.Struct({ kind: Schema.Literal('SCOPE_CHANGED'), position: AddressChangePositionSchema }),
]);
export type ConsumerChangeNotice = typeof ConsumerChangeNoticeSchema.Type;

/**
 * The changes after one position of the change log, for the exact scope of the inventory that named the position. A
 * page may hold no notice and still not be the end, because the changes the log passed over belonged to other scopes:
 * continue from `nextPosition` until `upToDate`. A reader that holds the inventory pass's `firstChangePosition` and has
 * read the changes up to `upToDate` holds a set that cannot have lost a change; it is a statement as of this page, not a promise.
 */
export const ConsumerChangesPageSchema = Schema.Struct({
  application: StorefrontApplicationIdentitySchema,
  changes: Schema.Array(ConsumerChangeNoticeSchema),
  /** The position to continue from, or to start the next reading from once `upToDate`. */
  nextPosition: AddressChangeLogPositionSchema,
  purpose: ConsumerPurposeSchema,
  scope: InventoryScopeSchema,
  upToDate: Schema.Boolean,
  use: Schema.Literal('ADDRESS_CHANGE_NOTICES'),
}).check(
  Schema.makeFilter(({ application, changes }) =>
    changes.every((change) => change.kind === 'SCOPE_CHANGED' || isTargetOf(application, change.target))
      ? undefined
      : 'A notice of another application',
  ),
  Schema.makeFilter(({ changes, nextPosition }) =>
    changes.every((change) => change.position <= nextPosition) ? undefined : 'A notice is past the next position',
  ),
);
export type ConsumerChangesPage = typeof ConsumerChangesPageSchema.Type;
