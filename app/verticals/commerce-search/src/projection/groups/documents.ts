import type { PublicCategoryDocumentRow } from '@app/catalog-selection-contracts/public-category-documents';
import { PublishedSearchScopeSchema } from '@app/content-contracts/published-search-documents';
import type {
  PublishedSearchScope,
  PublishedStorefrontDocumentRow,
} from '@app/content-contracts/published-search-documents';
import { UseKeySchema } from '@app/content-contracts/use';
import { CoreSearchProjectionDocumentSchema, validateCoreSearchStructuredDocument } from '@app/core-runtime';
import type { CoreSearchProjectionDocument, CoreSearchStructuredBinding } from '@app/core-runtime';
import { coreSearchDisplayTitle, coreSearchFieldTexts } from '@app/core-runtime/search/structured/contracts';
import { Option, Result, Schema } from 'effect';

import { discoveryFieldRole } from '../../configuration/policy/profile.ts';

/*
 * The owner-sourced documents of the Category and Content groups (D26): one Core structured document per public
 * Category or published page use the owner returned, in the group unit's exact language. Search computes no rule of
 * its own here: what the owner read returned is public, and only the fields the group profile declares are indexed.
 *
 * The reader decodes each owner row on its own; a row that does not decode, or a document Core's validation refuses,
 * is skipped with a reason and never stops the unit: one page can no longer take down a group or a language.
 */

export const CATEGORY_GROUP_MODULE = 'commerce.catalog';
export const CATEGORY_GROUP_RESOURCE_TYPE = 'commerce.catalog.product-category';
export const CONTENT_GROUP_MODULE = 'commerce.content';
export const CONTENT_GROUP_RESOURCE_TYPE = 'commerce.content.page-use';
/** The Content hit metadata naming the Products its page's title unit names. */
export const CONTENT_NAMED_PRODUCTS = 'named-products';

/**
 * The document key of one page a storefront shows: its target and its use. A use determined at two of the storefront's
 * targets is two pages, each with its own key.
 */
export const contentDocumentKey = (publicationScope: PublishedSearchScope, useKey: string) =>
  `${publicationScope}:${useKey}`;

const decodeContentKey = Schema.decodeUnknownOption(
  Schema.Struct({ publicationScope: PublishedSearchScopeSchema, useKey: UseKeySchema }),
);

/** The target and use a Content document key names; none for a key no page has. */
export const contentDocumentOf = (key: string) => {
  const [publicationScope, useKey, ...rest] = key.split(':');
  return rest.length === 0 ? decodeContentKey({ publicationScope, useKey }) : Option.none();
};

const CATEGORY_ROLE = discoveryFieldRole({ kind: 'CATEGORY_TITLE' });
const CONTENT_TITLE_ROLE = discoveryFieldRole({ kind: 'CONTENT_TITLE' });
const CONTENT_TEXT_ROLE = discoveryFieldRole({ kind: 'CONTENT_TEXT' });

/**
 * Why an owner row has no document in the unit: the row does not decode (the reader skips it), the page has no title,
 * its title unit names a Variant (the storefront's page read refuses every such page), or Core's validation refuses
 * the document. Never owner text.
 */
export const GroupDocumentSkipReasonSchema = Schema.Literals([
  'CORE_REFUSED',
  'MISSING_TITLE',
  'NAMES_VARIANT',
  'UNDECODABLE_ROW',
]);
export type GroupDocumentSkipReason = typeof GroupDocumentSkipReasonSchema.Type;

export type GroupDocumentOutcome =
  | { readonly document: CoreSearchProjectionDocument; readonly kind: 'document' }
  | { readonly kind: 'skipped'; readonly reason: GroupDocumentSkipReason; readonly resourceId: string };

interface GroupDocumentContext {
  /** The binding of the group unit: its profile decides which fields are indexed and Core validates against it. */
  readonly binding: CoreSearchStructuredBinding;
  /**
   * The unit's Core projection version the documents are written at, positive decimal text: the rebuild version of
   * a new generation, or the version of one covered change. It belongs to the unit's own version line, never to an
   * owner position, so an effective edge or a change right after a rebuild still writes above everything Core holds.
   */
  readonly projectionVersion: string;
}

export const skippedGroupDocument = (resourceId: string, reason: GroupDocumentSkipReason): GroupDocumentOutcome => ({
  kind: 'skipped',
  reason,
  resourceId,
});

const declaredRoles = (binding: CoreSearchStructuredBinding): ReadonlySet<string> =>
  new Set(binding.profile.roles.map(({ key }) => key));

const fieldsOf = (role: string, values: readonly string[]) =>
  values.flatMap((value) => coreSearchFieldTexts(value).map((text) => ({ role, text })));

const metadataId = (key: string, value: string) => ({ key, kind: 'string' as const, value });

const decodeDocument = Schema.decodeResult(CoreSearchProjectionDocumentSchema, { onExcessProperty: 'error' });

/** The document as Core decodes and validates it for the unit's binding, or the reason it is skipped. */
const validated = (
  resourceId: string,
  input: typeof CoreSearchProjectionDocumentSchema.Encoded,
  binding: CoreSearchStructuredBinding,
): GroupDocumentOutcome => {
  const decoded = decodeDocument(input);
  return Result.isSuccess(decoded) && Result.isSuccess(validateCoreSearchStructuredDocument(decoded.success, binding))
    ? { document: decoded.success, kind: 'document' }
    : skippedGroupDocument(resourceId, 'CORE_REFUSED');
};

/**
 * A public Category's document: the whole current approved label in role `c` (while the Category title field is on),
 * Core's bounded display title for the title key and the tie order, and the label revision as the source revision the
 * fence check presents back to Catalog.
 */
export const categoryGroupDocument = (
  { categoryId, label, labelRevision }: PublicCategoryDocumentRow,
  { binding, projectionVersion }: GroupDocumentContext,
): GroupDocumentOutcome => {
  if (label.trim().length === 0) {
    return skippedGroupDocument(categoryId, 'MISSING_TITLE');
  }
  const roles = declaredRoles(binding);
  return validated(
    categoryId,
    {
      archived: false,
      facets: [],
      metadata: [],
      projectionVersion,
      ref: {
        moduleId: CATEGORY_GROUP_MODULE,
        resourceId: categoryId,
        resourceType: CATEGORY_GROUP_RESOURCE_TYPE,
        tenantId: binding.lexicalScope.tenantId,
      },
      searchableText: [],
      sourceRevision: String(labelRevision),
      structured: {
        codes: [],
        facets: [],
        fields: roles.has(CATEGORY_ROLE) ? fieldsOf(CATEGORY_ROLE, [label]) : [],
        members: [],
        metrics: [],
      },
      title: coreSearchDisplayTitle(label),
    },
    binding,
  );
};

/**
 * A published page's document, keyed by its target and use: the published title in role `t` and the seo summary and
 * description in role `d`, each only while its field is on. The Content, variant and revision ids are the hit identity
 * the fence check presents back to Content; the revision is also the source revision. The Products the title unit
 * names are required entries of the reader's Product page (Core reads the page for an audience only beside a
 * Product generation holding each) and the `named-products` metadata the release check verifies; a page whose title
 * unit names a Variant is no document, because the storefront never shows it.
 */
export const contentGroupDocument = (
  {
    contentId,
    namedCatalog,
    publicationScope,
    revisionId,
    texts,
    title,
    useKey,
    variantId,
  }: PublishedStorefrontDocumentRow,
  { binding, projectionVersion }: GroupDocumentContext,
): GroupDocumentOutcome => {
  const key = contentDocumentKey(publicationScope, useKey);
  if (Option.isNone(title) || title.value.trim().length === 0) {
    return skippedGroupDocument(key, 'MISSING_TITLE');
  }
  if (namedCatalog.variantIds.length > 0) {
    return skippedGroupDocument(key, 'NAMES_VARIANT');
  }
  const roles = declaredRoles(binding);
  return validated(
    key,
    {
      archived: false,
      facets: [],
      metadata: [
        metadataId('content-id', contentId),
        metadataId('variant-id', variantId),
        metadataId('revision-id', revisionId),
        { key: CONTENT_NAMED_PRODUCTS, kind: 'strings', value: namedCatalog.productIds },
      ],
      projectionVersion,
      ref: {
        moduleId: CONTENT_GROUP_MODULE,
        resourceId: key,
        resourceType: CONTENT_GROUP_RESOURCE_TYPE,
        tenantId: binding.lexicalScope.tenantId,
      },
      searchableText: [],
      sourceRevision: revisionId,
      structured: {
        codes: [],
        facets: [],
        fields: [
          ...(roles.has(CONTENT_TITLE_ROLE) ? fieldsOf(CONTENT_TITLE_ROLE, [title.value]) : []),
          ...(roles.has(CONTENT_TEXT_ROLE) ? fieldsOf(CONTENT_TEXT_ROLE, texts) : []),
        ],
        members: [],
        metrics: [],
        requiredResourceIds: namedCatalog.productIds,
      },
      title: title.value,
    },
    binding,
  );
};
