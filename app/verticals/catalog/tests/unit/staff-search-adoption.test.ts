import { ProductDetailRequestSchema } from '@app/catalog-selection-contracts/product-detail';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { BrandHistoryRequestSchema } from '../../shared/apis/brand-history.ts';
import { ProductCategoryHistoryRequestSchema } from '../../shared/apis/product-category-history.ts';
import { brandHistoryRead } from '../../src/api/brand-history.read.ts';
import { productCategoryHistoryRead } from '../../src/api/product-category-history.read.ts';
import { listProductCategoriesRead } from '../../src/api/list-product-categories.read.ts';
import { listProductsRead } from '../../src/api/list-products.read.ts';
import { productDetailRead } from '../../src/api/product-detail.read.ts';
import {
  packageDefinitionStaffIndexEntry,
  variantStaffIndexEntry,
} from '../../src/services/catalog-sellable-staff-index.service.ts';
import { productStaffIndexEntry } from '../../src/services/catalog-staff-index.service.ts';
import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogRuntimeDeclaration } from '../../vertical.runtime-declaration.ts';

/*
 * OntOS Search adoption of the Catalog (F-3, F-4, F-8), from the registrations exactly as the
 * deployment contract publishes them. Catalog records belong to their Tenant and no legal entity. The
 * Product and the Product Category are indexed under their staff LIST reads (list-products,
 * list-product-categories), the Brand under its current-state read and every other tenant record (Product Unit,
 * Attribute Definition, Controlled Attribute Value, Product Type, Variant, Package Definition) under its own detail read.
 */

const moduleId = catalogManifest.module.id;
const byText = (left: string, right: string): number => left.localeCompare(right);
const registrations = projectOntosStaffSearchRegistrations(catalogManifest) ?? [];
const registrationOf = (resourceType: string) => registrations.find(({ unit }) => unit.resourceType === resourceType);
const adoptionOf = (resourceType: string) => {
  const registration = registrationOf(resourceType);
  return registration === undefined ? undefined : admitCoreSearchStaffRegistration(registration);
};

const indexedTypes = [
  { listRead: listProductsRead, resourceType: 'commerce.catalog.product' },
  { listRead: listProductCategoriesRead, resourceType: 'commerce.catalog.product-category' },
];
const detailReadTypes = [
  {
    readKey: 'commerce.catalog.api.attribute-definition-detail',
    resourceType: 'commerce.catalog.attribute-definition',
  },
  {
    readKey: 'commerce.catalog.api.controlled-attribute-value-detail',
    resourceType: 'commerce.catalog.controlled-attribute-value',
  },
  { readKey: 'commerce.catalog.api.product-type-detail', resourceType: 'commerce.catalog.product-type' },
  { readKey: 'commerce.catalog.api.product-unit-detail', resourceType: 'commerce.catalog.product-unit' },
  { readKey: 'commerce.catalog.api.variant-detail', resourceType: 'commerce.catalog.variant' },
  {
    readKey: 'commerce.catalog.api.package-definition-detail',
    resourceType: 'commerce.catalog.package-definition',
  },
];
const brandType = 'commerce.catalog.brand';
const unregisteredTypes = ['commerce.catalog.catalog-root', 'commerce.catalog.unit'];

describe('Catalog OntOS Search adoption', () => {
  it('registers every Catalog record unit with its company scope, and indexes the listed ones', () => {
    const declared = catalogManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(byText);
    const registered = registrations.map(({ unit }) => unit.resourceType).toSorted(byText);
    expect([...registered, ...unregisteredTypes].toSorted(byText)).toEqual(declared);
    for (const { unit } of registrations) {
      expect(unit).toEqual({ moduleId, resourceType: unit.resourceType, writerModuleKey: moduleId });
    }
    for (const { listRead, resourceType } of indexedTypes) {
      expect(registrationOf(resourceType)?.declaration).toMatchObject({
        dimensions: ['record-key'],
        exactLookup: true,
        legalEntityScope: 'forbidden',
        searchable: true,
      });
      expect(listRead.descriptor.accessKind).toBe('list');
      expect(registrationOf(resourceType)?.listRead?.readKey).toBe(listRead.descriptor.readKey);
      expect(adoptionOf(resourceType)).toEqual({ kind: 'indexed' });
    }
    // A Brand is decided by the Brand read in the selected company although a Brand names none.
    expect(registrationOf(brandType)?.declaration).toMatchObject({
      dimensions: ['record-key', 'unrecorded-legal-entity'],
      legalEntityScope: 'forbidden',
    });
    expect(registrationOf(brandType)?.listRead?.readKey).toBe('commerce.catalog.api.brand-current');
    expect(adoptionOf(brandType)).toEqual({ kind: 'indexed' });
    // The tenant records Catalog lists nowhere are decided under their own detail reads.
    for (const { readKey, resourceType } of detailReadTypes) {
      expect(registrationOf(resourceType)?.declaration).toMatchObject({
        dimensions: ['record-key'],
        legalEntityScope: 'forbidden',
      });
      expect(registrationOf(resourceType)?.listRead?.readKey).toBe(readKey);
      expect(adoptionOf(resourceType)).toEqual({ kind: 'indexed' });
    }
  });

  it('finds a Variant by its localized names and codes, titled by its Czech name, and a Package by its codes', () => {
    const shown = { display: true, match: true };
    const variant = {
      id: '6f9619ff-8b86-4011-b42d-00c04fc964f1',
      record: {
        gtins: ['8594001234567'],
        lifecycleState: 'ACTIVE',
        names: [
          { locale: 'cs', name: 'Šroubovák modrý' },
          { locale: 'en', name: 'Blue screwdriver' },
        ],
        productId: '6f9619ff-8b86-4011-b42d-00c04fc964ff',
        revision: '4',
        skus: ['KVX-2025-001'],
        variantId: '6f9619ff-8b86-4011-b42d-00c04fc964f1',
      },
    };
    expect(variantStaffIndexEntry(variant)).toStrictEqual(
      Option.some({
        fields: {
          code: [
            { grants: shown, locus: 'sku', value: 'KVX-2025-001' },
            { grants: shown, locus: 'gtin', value: '8594001234567' },
          ],
          gtin: [{ grants: shown, value: '8594001234567' }],
          name: [
            { grants: shown, locus: 'cs', value: 'Šroubovák modrý' },
            { grants: shown, locus: 'en', value: 'Blue screwdriver' },
          ],
          sku: [{ grants: shown, value: 'KVX-2025-001' }],
        },
        listAccess: { recordKey: variant.id },
        resourceId: variant.id,
        title: 'Šroubovák modrý',
        version: '4',
      }),
    );
    // Without a name the Variant is titled by its SKU; without a name or a code, and once retired, it is not found.
    expect(
      Option.getOrThrow(variantStaffIndexEntry({ ...variant, record: { ...variant.record, names: [] } })).title,
    ).toBe('KVX-2025-001');
    const unnamed = { ...variant.record, gtins: [], names: [], skus: [] };
    expect(variantStaffIndexEntry({ ...variant, record: unnamed })).toStrictEqual(Option.none());
    expect(
      variantStaffIndexEntry({ ...variant, record: { ...variant.record, lifecycleState: 'RETIRED' } }),
    ).toStrictEqual(Option.none());
    const pack = {
      id: '6f9619ff-8b86-4011-b42d-00c04fc964f2',
      record: {
        content: { amount: '48', unitId: '6f9619ff-8b86-4011-b42d-00c04fc964f3' },
        gtins: [],
        lifecycleState: 'ACTIVE',
        names: [],
        productId: variant.record.productId,
        revision: '2',
        skus: ['PAL-48-MODRA'],
        variantId: variant.id,
      },
    };
    expect(Option.getOrThrow(packageDefinitionStaffIndexEntry(pack))).toMatchObject({
      fields: { content: { grants: shown, value: '48' }, sku: [{ grants: shown, value: 'PAL-48-MODRA' }] },
      title: 'PAL-48-MODRA',
      version: '2',
    });
    expect(packageDefinitionStaffIndexEntry({ ...pack, record: { ...pack.record, skus: [] } })).toStrictEqual(
      Option.none(),
    );
  });

  it('indexes every own and localized Product name, titled by its own name', () => {
    const shown = { display: true, match: true };
    const product = {
      description: null,
      lifecycleState: 'ACTIVE',
      localized: [{ description: 'Křížový', locale: 'cs', name: 'Šroubovák PH2' }],
      localizedRevision: 2,
      name: 'Screwdriver PH2',
      productId: '6f9619ff-8b86-4011-b42d-00c04fc964ff',
      revision: 3,
    };
    expect(productStaffIndexEntry(product)).toStrictEqual(
      Option.some({
        fields: {
          description: [{ grants: shown, locus: 'cs', value: 'Křížový' }],
          name: [
            { grants: shown, locus: 'product', value: 'Screwdriver PH2' },
            { grants: shown, locus: 'cs', value: 'Šroubovák PH2' },
          ],
        },
        listAccess: { recordKey: product.productId },
        resourceId: product.productId,
        title: 'Screwdriver PH2',
        // The Product's own revision and its localized revisions together.
        version: '5',
      }),
    );
    expect(
      Option.getOrThrow(productStaffIndexEntry({ ...product, localized: [], localizedRevision: 3 })),
    ).toMatchObject({
      fields: { description: [], name: [{ grants: shown, locus: 'product', value: product.name }] },
      version: '6',
    });
    expect(productStaffIndexEntry({ ...product, localized: [], name: null })).toStrictEqual(Option.none());
  });

  it('opens each searchable unit through a governed detail Catalog read of one record', () => {
    const api = Object.keys(catalogRuntimeDeclaration.manifest.publicSurface.api);
    const carriers = [
      { apiKey: 'product-detail', read: productDetailRead.descriptor, request: ProductDetailRequestSchema },
      {
        apiKey: 'product-category-history',
        read: productCategoryHistoryRead.descriptor,
        request: ProductCategoryHistoryRequestSchema,
      },
      { apiKey: 'brand-history', read: brandHistoryRead.descriptor, request: BrandHistoryRequestSchema },
    ];
    for (const { apiKey, read, request } of carriers) {
      expect(api).toContain(apiKey);
      expect(read.owningModuleKey).toBe(moduleId);
      expect(read.accessKind).toBe('detail');
      expect(read.accessDeclaration?.selectors).toEqual([]);
      expect(read.inputSchema).toBe(request);
    }
  });
});
