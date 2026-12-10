import { describe, expect, it } from 'effect-rstest';

import { rankPublishedPages } from '../../src/api/published-content-search.read.ts';

const tenantId = 'a1111111-0000-4000-8000-000000000001';
const id = (suffix: number) => `c2222222-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const page = (suffix: number, title: string | null, useKey: string) => ({
  contentId: id(suffix),
  revisionId: id(suffix + 100),
  title,
  useKey,
  variantId: id(suffix + 200),
});

describe('published Content search', () => {
  it('answers the published pages whose title answers the query, best first and within the limit', () => {
    const pages = [
      page(1, 'Obchodní podmínky', 'terms'),
      page(2, 'Doprava a platba', 'shipping'),
      page(3, 'Podmínky reklamace', 'complaints'),
      page(4, 'Podmínky', 'terms-short'),
      page(5, null, 'untitled'),
    ];
    const { hits } = rankPublishedPages(
      pages,
      { language: 'cs', limit: 2, query: 'podminky', wordPrefix: true },
      tenantId,
    );
    expect(hits).toEqual([
      {
        contentRef: {
          moduleId: 'commerce.content',
          resourceId: id(4),
          resourceType: 'commerce.content.content',
          tenantId,
        },
        language: 'cs',
        revisionId: id(104),
        title: 'Podmínky',
        useKey: 'terms-short',
        variantId: id(204),
      },
      expect.objectContaining({ title: 'Podmínky reklamace', useKey: 'complaints' }),
    ]);
    expect(
      rankPublishedPages(pages, { language: 'cs', limit: 24, query: 'kontakt', wordPrefix: true }, tenantId).hits,
    ).toEqual([]);
  });
});
