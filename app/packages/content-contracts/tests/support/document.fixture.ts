/** Encoded (wire) values only, so a test can mutate any position before decoding. */
export const tenantId = '11111111-1111-4111-8111-111111111111';
export const otherTenantId = '99999999-9999-4999-8999-999999999999';

export const uuid = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

const catalogRef = <Type extends string>(type: Type, index: number) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: uuid(index),
  resourceType: `commerce.catalog.${type}` as const,
  tenantId,
});

export const productRef = (index = 1) => catalogRef('product', index);
export const variantRef = (index = 2) => catalogRef('variant', index);
export const categoryRef = (index = 3) => catalogRef('product-category', index);

export const contentRef = (index = 4) => ({
  moduleId: 'commerce.content' as const,
  resourceId: uuid(index),
  resourceType: 'commerce.content.content' as const,
  tenantId,
});

export const blockVariantRef = (index = 5) => ({
  moduleId: 'commerce.content' as const,
  resourceId: uuid(index),
  resourceType: 'commerce.content.content-variant' as const,
  tenantId,
});

export const assetRef = (index = 6) => ({
  moduleId: 'core.media' as const,
  resourceId: uuid(index),
  resourceType: 'core.media.asset' as const,
  tenantId,
});

export const words = (text: string) => ({ text, type: 'text' as const });

export const linkTo = <Target>(target: Target, text = 'here') => ({
  link: { target, text },
  type: 'link' as const,
});

export const toContent = (index = 4) => ({ contentRef: contentRef(index), type: 'content' as const, useKey: 'terms' });
export const toProduct = (index = 1) => ({ productRef: productRef(index), type: 'product' as const });
export const toVariant = (index = 2) => ({ type: 'variant' as const, variantRef: variantRef(index) });
export const toCategory = (index = 3) => ({
  productCategoryRef: categoryRef(index),
  type: 'productCategory' as const,
});
export const toUrl = (url = 'https://example.org/page') => ({ type: 'external' as const, url });

/** One block of every family and a reference at every position a document can hold one. */
export const fullDocument = () => ({
  attribution: {
    author: 'A. Author',
    authorExperience: 'Ten seasons of testing',
    factualUpdatedOn: '2026-11-01',
    method: 'Hands-on',
    reviewer: 'R. Reviewer',
    sources: [{ link: { target: toProduct(40), text: 'Data sheet' }, text: 'Manufacturer' }],
    subjects: [productRef(41)],
    testedOn: '2026-10-31',
  },
  blocks: [
    { blockId: 'intro', level: 2, text: 'How to choose', type: 'heading' },
    {
      blockId: 'lead',
      claimOrigin: 'Own measurement',
      spans: [
        words('Read '),
        linkTo(toContent(10), 'our terms'),
        words(' before ordering, see '),
        linkTo(toVariant(11)),
      ],
      subjects: [productRef(12), variantRef(13), categoryRef(14)],
      type: 'paragraph',
    },
    { blockId: 'list', items: [[words('One')], [linkTo(toCategory(15))]], type: 'bulletList' },
    {
      blockId: 'steps',
      steps: [{ spans: [words('First'), linkTo(toProduct(36))] }, { spans: [words('Then '), linkTo(toUrl())] }],
      type: 'procedure',
    },
    {
      blockId: 'compare',
      caption: [words('Compared: '), linkTo(toProduct(16))],
      columns: [
        { header: 'Weight', key: 'weight', unit: 'kg' },
        { header: 'Alternative', key: 'alternative', subject: productRef(17) },
      ],
      rows: [
        {
          cells: { alternative: [linkTo(toProduct(18))], weight: [words('1.2')] },
          label: 'Model A',
          rowId: 'model-a',
          subject: variantRef(19),
        },
        { cells: { weight: [words('1.4')] }, label: 'Model B', rowId: 'model-b', unit: 'kg' },
      ],
      type: 'comparisonTable',
    },
    {
      answer: [words('Yes, see '), linkTo(toContent(20))],
      blockId: 'faq',
      otherPhrasings: ['Can I return it?'],
      question: 'May I return the goods?',
      type: 'questionAnswer',
    },
    {
      blockId: 'test',
      conditions: '20 °C',
      findings: [words('It lasted, like '), linkTo(toProduct(37))],
      method: 'Drop test',
      source: { link: { target: toProduct(21), text: 'Report' }, text: 'Our lab' },
      testedOn: '2026-10-01',
      type: 'testResult',
    },
    {
      alt: 'A scale',
      assetRef: assetRef(22),
      blockId: 'photo',
      caption: [linkTo(toProduct(23))],
      dataBlockId: 'compare',
      purpose: 'Illustration',
      summary: [linkTo(toProduct(24))],
      transcript: [linkTo(toProduct(25))],
      type: 'mediaPlacement',
    },
    { blockId: 'shared', blockVariantRef: blockVariantRef(26), type: 'blockReference' },
    {
      blockId: 'copy',
      headline: 'Light',
      sellingArgument: [linkTo(toProduct(27))],
      topicalText: [linkTo(toProduct(28))],
      type: 'marketing',
    },
    {
      blockId: 'banner',
      headline: 'Winter',
      link: { target: toProduct(29), text: 'Shop' },
      text: [linkTo(toProduct(30))],
      type: 'banner',
    },
    {
      blockId: 'item',
      label: 'Pick',
      target: toProduct(31),
      text: [linkTo(toProduct(32))],
      type: 'collectionItem',
    },
  ],
  coverImage: { alt: 'Guide cover', assetRef: assetRef(36) },
  legal: { context: 'Distance selling', purpose: 'Information duty' },
  ogImage: { alt: 'Guide preview', assetRef: assetRef(37) },
  seo: {
    entries: [{ field: 'title', subjects: [productRef(33)], text: 'Choosing well' }],
    publisher: { about: 'A shop', contact: 'help@example.org', name: 'Shop', subjects: [productRef(34)] },
  },
  title: 'Guide',
  titleSubjects: [productRef(35)],
});

export const paragraph = (blockId: string, ...spans: readonly object[]) => ({
  blockId,
  spans: spans.length === 0 ? [words('Text')] : spans,
  type: 'paragraph' as const,
});

export const document = (...blocks: readonly object[]) => ({ blocks, title: 'Title' });
