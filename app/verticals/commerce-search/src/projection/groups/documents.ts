import type { PublicCategoryDocumentRow } from '@app/catalog-selection-contracts/public-category-documents';
import type { PublishedSearchDocumentRow } from '@app/content-contracts/published-search-documents';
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

const CATEGORY_ROLE = discoveryFieldRole({ kind: 'CATEGORY_TITLE' });
const CONTENT_TITLE_ROLE = discoveryFieldRole({ kind: 'CONTENT_TITLE' });
const CONTENT_TEXT_ROLE = discoveryFieldRole({ kind: 'CONTENT_TEXT' });

/**
 * Why an owner row has no document in the unit: the row does not decode (the reader skips it), the page has no title,
 * or Core's validation refuses the document. Never owner text.
 */
export const GroupDocumentSkipReasonSchema = Schema.Literals(['CORE_REFUSED', 'MISSING_TITLE', 'UNDECODABLE_ROW']);
export type GroupDocumentSkipReason = typeof GroupDocumentSkipReasonSchema.Type;

export type GroupDocumentOutcome =
  | { readonly document: CoreSearchProjectionDocument; readonly kind: 'document' }
  | { readonly kind: 'skipped'; readonly reason: GroupDocumentSkipReason; readonly resourceId: string };

interface GroupDocumentContext {
  /** The binding of the group unit: its profile decides which fields are indexed and Core validates against it. */
  readonly binding: CoreSearchStructuredBinding;
  /**
   * The owner position the rows were read at (Catalog source epoch, Content change position), decimal text. The
   * projection version is one above it, so it is positive and a later read always carries a higher version.
   */
  readonly ownerPosition: string;
}

export const skippedGroupDocument = (resourceId: string, reason: GroupDocumentSkipReason): GroupDocumentOutcome => ({
  kind: 'skipped',
  reason,
  resourceId,
});

const projectionVersionOf = (ownerPosition: string): string => (BigInt(ownerPosition) + 1n).toString();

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
  { binding, ownerPosition }: GroupDocumentContext,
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
      projectionVersion: projectionVersionOf(ownerPosition),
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
 * A published page use's document, keyed by the use: the published title in role `t` and the seo summary and
 * description in role `d`, each only while its field is on. The Content, variant and revision ids are the hit identity
 * the fence check presents back to Content; the revision is also the source revision.
 */
export const contentGroupDocument = (
  { contentId, revisionId, texts, title, useKey, variantId }: PublishedSearchDocumentRow,
  { binding, ownerPosition }: GroupDocumentContext,
): GroupDocumentOutcome => {
  if (Option.isNone(title) || title.value.trim().length === 0) {
    return skippedGroupDocument(useKey, 'MISSING_TITLE');
  }
  const roles = declaredRoles(binding);
  return validated(
    useKey,
    {
      archived: false,
      facets: [],
      metadata: [
        metadataId('content-id', contentId),
        metadataId('variant-id', variantId),
        metadataId('revision-id', revisionId),
      ],
      projectionVersion: projectionVersionOf(ownerPosition),
      ref: {
        moduleId: CONTENT_GROUP_MODULE,
        resourceId: useKey,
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
      },
      title: title.value,
    },
    binding,
  );
};
