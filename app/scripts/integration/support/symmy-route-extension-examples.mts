import { SYMMY_DEMO_CUSTOMERS_ROUTE } from '../../demo/symmy-demo-customer-authority.mts';

const effect = (key: string, entrypointKey: string) => ({
  effectKey: key,
  operation: { entrypointKey, moduleId: 'party.registry', schemaVersion: '1' },
});
const [first, second] = [effect('operation-0', 'a'), effect('operation-1', 'b')];
const configuration = (
  effects: readonly ReturnType<typeof effect>[],
  changes: { readonly itemKey?: string; readonly sourceNamespace?: string; readonly sourceRouteRevision?: string } = {},
) => ({
  items: [
    {
      effects,
      itemKey: changes.itemKey ?? 'source-template',
      source: {
        entityKind: 'CUSTOMER',
        issuerId: 'i',
        sourceNamespace: changes.sourceNamespace ?? 'n',
        sourceRecordId: 'ENROLLMENT_TEMPLATE',
      },
    },
  ],
  sourceMappingVersion: 'v1',
  sourceRouteId: SYMMY_DEMO_CUSTOMERS_ROUTE,
  sourceRouteRevision: changes.sourceRouteRevision ?? 'v1',
});
const planned = configuration([first, second]);

/**
 * Stored configurations of the customers route against the planned one. The bootstrap (which route it may bring
 * current) and the database (which change keeps the execution epoch) must answer each alike.
 */
export const symmyRouteExtensionExamples = [
  { extends: true, name: 'an earlier prefix', planned, stored: configuration([first]) },
  { extends: true, name: 'no operation yet', planned, stored: configuration([]) },
  { extends: false, name: 'a reorder', planned, stored: configuration([second, first]) },
  { extends: false, name: 'another key', planned, stored: configuration([effect('operator-0', 'a')]) },
  { extends: false, name: 'another operation', planned, stored: configuration([effect('operation-0', 'c')]) },
  { extends: false, name: 'a removal', planned: configuration([first]), stored: planned },
  { extends: false, name: 'another item', planned, stored: configuration([first], { itemKey: 'operator' }) },
  { extends: false, name: 'another source', planned, stored: configuration([first], { sourceNamespace: 'operator' }) },
  { extends: false, name: 'another revision', planned, stored: configuration([first], { sourceRouteRevision: 'c7' }) },
  {
    extends: false,
    name: 'another item count',
    planned,
    stored: { ...planned, items: [...planned.items, ...planned.items] },
  },
] as const;
