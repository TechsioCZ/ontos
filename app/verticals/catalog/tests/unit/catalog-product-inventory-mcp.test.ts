import { CatalogProductInventoryApi } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { OntosMcpToolCatalogJsonSchema } from '@app/core-runtime';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { deriveOntosMcpContribution } from '../../../../scripts/ontos-mcp-contribution.mts';
import { catalogMcpContribution } from '../../shared/mcp/contribution.ts';

it('derives the real inventory API without publishing it as an agent tool', () => {
  const derived = deriveOntosMcpContribution({
    actions: [],
    api: { CatalogProductInventoryApi },
    appId: 'catalog',
    authored: {
      approvals: catalogMcpContribution.approvals,
      description: catalogMcpContribution.description,
      keywords: catalogMcpContribution.keywords,
      label: catalogMcpContribution.label,
      reads: Object.fromEntries(
        Object.entries(catalogMcpContribution.reads).filter(([slug]) => slug === 'catalog-product-inventory'),
      ),
    },
    moduleId: 'commerce.catalog',
  });
  if (derived === undefined) {
    expect.unreachable('Expected the authored Catalog contribution');
  }
  expect(Schema.decodeSync(OntosMcpToolCatalogJsonSchema)(derived.toolCatalog).tools).toEqual([]);
});
