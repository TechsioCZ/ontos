import type { CatalogSearchMemberRows } from '../../src/persistence/catalog-search-member-facts.ts';
import { allowedValueKeyHash, recordedVariantCombinationKey } from '../../src/persistence/variant-axis-persistence.ts';

const active = 'ACTIVE';
const text = 'TEXT';

interface Population {
  /** The single TEXT axis every member records one distinct value of. */
  readonly attributeDefinitionId: string;
  readonly count: number;
  readonly productId: string;
  readonly tenantId: string;
  /** Lowercase UUID of the member at one index; distinct per index. */
  readonly variantId: (index: number) => string;
}

const padded = (index: number) => index.toString(16).padStart(12, '0');

/**
 * Owner rows of one Product with `count` recorded ACTIVE members, each distinguished by its own value
 * of one TEXT axis, exactly as the member statements of one page answer them.
 */
export const catalogSearchMemberPopulation = ({
  attributeDefinitionId,
  count,
  productId,
  tenantId,
  variantId,
}: Population): CatalogSearchMemberRows => {
  const base = { productId, tenantId };
  const members = Array.from({ length: count }, (_, index) => {
    const value = `varianta ${index}`;
    return {
      attributeValueSetId: `d0000000-0000-4000-8000-${padded(index)}`,
      snapshot: { kind: text, text: value } as const,
      value,
      variantId: variantId(index),
    };
  });
  const item = (attributeValueSetId: string, value: string) => ({
    attributeDefinitionId,
    attributeValueSetId,
    controlledAttributeValueId: null,
    numericValue: null,
    ordinal: 0,
    specialState: null,
    tenantId,
    textValue: value,
    unit: null,
    valueKind: text,
  });
  return {
    allowances: members.map(({ snapshot }) => ({
      ...base,
      allowanceRevision: 3,
      attributeDefinitionId,
      axisRevision: 2,
      definitionRevision: 1,
      valueCount: count,
      valueKey: allowedValueKeyHash(snapshot),
      valueSnapshot: snapshot,
    })),
    axes: [
      {
        ...base,
        attributeDefinitionId,
        axisRevision: 2,
        complete: true,
        currentDefinition: {
          label: 'Varianta',
          levels: ['VARIANT'],
          meaning: 'Rozlišení varianty',
          multiplicity: 'SINGLE',
          ref: {
            moduleId: 'commerce.catalog',
            resourceId: attributeDefinitionId,
            resourceType: 'commerce.catalog.attribute-definition',
            tenantId,
          },
          specialStates: [],
          valueKind: text,
        },
        definitionHeadRevision: 1,
        definitionRevision: 1,
        inheritable: false,
        multiplicity: 'SINGLE',
        ordinal: 0,
        valueKind: text,
      },
    ],
    axisHeads: [{ ...base, axisRevision: 2, definitionIds: [attributeDefinitionId], definitionRevisions: [1] }],
    localized: [],
    packages: [],
    values: members.map(({ attributeValueSetId, snapshot, value, variantId: id }) => ({
      ...base,
      ...item(attributeValueSetId, value),
      complete: true,
      controlledRevision: null,
      revision: 1,
      snapshotElement: snapshot,
      snapshotLength: 1,
      state: 'SET',
      variantId: id,
    })),
    variants: members.map(({ attributeValueSetId, value, variantId: id }) => ({
      ...base,
      axisRevision: 2,
      combinationKey: recordedVariantCombinationKey(
        [
          {
            attributeDefinitionId,
            definitionRevision: 1,
            items: [item(attributeValueSetId, value)],
            source: 'VARIANT',
            sourceRevision: 1,
            sourceValueSetRef: { attributeValueSetId, tenantId },
          },
        ],
        tenantId,
      ),
      complete: true,
      lifecycle: active,
      productLifecycle: active,
      revision: 2,
      variantId: id,
    })),
  };
};
