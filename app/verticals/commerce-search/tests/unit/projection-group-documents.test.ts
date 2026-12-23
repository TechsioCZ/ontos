import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredProfileInput } from '@app/core-runtime/search/structured/contracts';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { categoryGroupDocument, contentGroupDocument } from '../../src/projection/groups/documents.ts';
import type { GroupDocumentOutcome } from '../../src/projection/groups/documents.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const categoryId = '20000000-0000-4000-8000-000000000002';
const contentId = '30000000-0000-4000-8000-000000000003';
const variantId = '30000000-0000-4000-8000-000000000004';
const revisionId = '30000000-0000-4000-8000-000000000005';
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'storefront-a',
  tenantId,
});
const untitled = {
  analyzer: { kind: 'none' },
  exactTitle: false,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
} as const;
const base = { ...untitled, exactTitle: true, leadingTitle: true } as const;
const bindingOf = (input: CoreSearchStructuredProfileInput) => {
  const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)(input);
  return {
    fingerprint: coreSearchStructuredProfileFingerprint(profile),
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
};
const categories = bindingOf({
  ...base,
  roles: [{ connectorWords: true, key: 'c', typo: true, weightClass: 'A' }],
});
const content = bindingOf({
  ...base,
  requiresPageEntries: true,
  roles: [
    { key: 't', typo: true, weightClass: 'A' },
    { key: 'd', typo: false, weightClass: 'D' },
  ],
});
const contentTitleOnly = bindingOf({
  ...base,
  requiresPageEntries: true,
  roles: [{ key: 't', typo: true, weightClass: 'A' }],
});
const contentTextOnly = bindingOf({
  ...untitled,
  requiresPageEntries: true,
  roles: [{ key: 'd', typo: false, weightClass: 'D' }],
});

const page = {
  contentId,
  namedCatalog: { productIds: [contentId], variantIds: [] },
  publicationScope: 'TENANT' as const,
  revisionId,
  texts: ['Popis stránky', 'Shrnutí stránky'],
  title: Option.some('O nás'),
  useKey: 'about-us',
  variantId,
};
const fieldsOf = (outcome: GroupDocumentOutcome) =>
  outcome.kind === 'document' ? outcome.document.structured?.fields : outcome.reason;

describe('group documents', () => {
  it('projects a public Category with its whole label, a bounded title and the label revision', () => {
    const label = `Mikiny/svetry ${'dlouhý popis '.repeat(40)}konec`;
    const outcome = categoryGroupDocument(
      { categoryId, label, labelRevision: 2 },
      { binding: categories, projectionVersion: '42' },
    );
    expect(outcome.kind).toBe('document');
    if (outcome.kind !== 'document') {
      return;
    }
    const { document } = outcome;
    expect(document.ref).toEqual({
      moduleId: 'commerce.catalog',
      resourceId: categoryId,
      resourceType: 'commerce.catalog.product-category',
      tenantId,
    });
    expect(document.projectionVersion).toBe('42');
    expect(document.sourceRevision).toBe('2');
    expect(document.structured?.fields).toEqual([{ role: 'c', text: label }]);
    // The title key and tie order use Core's bounded title; the label is indexed and shown whole.
    expect(document.title.length).toBeLessThanOrEqual(300);
    expect(label.startsWith(document.title.slice(0, -1))).toBe(true);
  });

  it('projects a page use with its title and public text, each only while its field is on', () => {
    const context = (binding: typeof content) => ({ binding, projectionVersion: '1' });
    const outcome = contentGroupDocument(page, context(content));
    expect(fieldsOf(outcome)).toEqual([
      { role: 't', text: 'O nás' },
      { role: 'd', text: 'Popis stránky' },
      { role: 'd', text: 'Shrnutí stránky' },
    ]);
    if (outcome.kind === 'document') {
      // One document per target and use: the Tenant's page and a storefront's own page of a use never share one.
      expect(outcome.document.ref.resourceId).toBe('TENANT:about-us');
      expect(outcome.document.projectionVersion).toBe('1');
      expect(outcome.document.sourceRevision).toBe(revisionId);
      expect(outcome.document.metadata).toEqual([
        { key: 'content-id', kind: 'string', value: contentId },
        { key: 'variant-id', kind: 'string', value: variantId },
        { key: 'revision-id', kind: 'string', value: revisionId },
        { key: 'named-products', kind: 'strings', value: [contentId] },
      ]);
      // Core reads the page for an audience only beside a Product page holding each Product it names.
      expect(outcome.document.structured?.requiredResourceIds).toEqual([contentId]);
    }
    expect(fieldsOf(contentGroupDocument(page, context(contentTitleOnly)))).toEqual([{ role: 't', text: 'O nás' }]);
    expect(fieldsOf(contentGroupDocument(page, context(contentTextOnly)))).toEqual([
      { role: 'd', text: 'Popis stránky' },
      { role: 'd', text: 'Shrnutí stránky' },
    ]);
  });

  it('skips one bad row with a reason and keeps an over-long token', () => {
    const context = { binding: content, projectionVersion: '8' };
    expect(contentGroupDocument({ ...page, title: Option.none() }, context)).toEqual({
      kind: 'skipped',
      reason: 'MISSING_TITLE',
      resourceId: 'TENANT:about-us',
    });
    expect(contentGroupDocument({ ...page, title: Option.some('   ') }, context)).toMatchObject({
      reason: 'MISSING_TITLE',
    });
    // The storefront's page read refuses every page whose title unit names a Variant: Search does not list one.
    expect(
      contentGroupDocument({ ...page, namedCatalog: { productIds: [], variantIds: [variantId] } }, context),
    ).toEqual({ kind: 'skipped', reason: 'NAMES_VARIANT', resourceId: 'TENANT:about-us' });
    // A document requires at most 30 page entries: a page naming more is refused, never indexed with a part of them.
    const naming = (count: number) => {
      const productIds = Array.from(
        { length: count },
        (_, index) => `40000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      );
      return contentGroupDocument({ ...page, namedCatalog: { productIds, variantIds: [] } }, context);
    };
    expect(naming(30).kind).toBe('document');
    expect(naming(31)).toEqual({ kind: 'skipped', reason: 'CORE_REFUSED', resourceId: 'TENANT:about-us' });
    // PostgreSQL cannot store U+0000: Core refuses the document and only this row is skipped.
    expect(
      categoryGroupDocument(
        { categoryId, label: 'Mikiny\u0000svetry', labelRevision: 1 },
        { binding: categories, projectionVersion: '2' },
      ),
    ).toEqual({ kind: 'skipped', reason: 'CORE_REFUSED', resourceId: categoryId });
    const url = `https://example.com/${'a'.repeat(400)}`;
    expect(contentGroupDocument({ ...page, texts: [`Viz ${url}`] }, context).kind).toBe('document');
  });
});
