import { ProductDetailRequestSchema } from '@app/catalog-selection-contracts/product-detail';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { describe, expect, it } from 'effect-rstest';

import { BrandHistoryRequestSchema } from '../../shared/apis/brand-history.ts';
import { ProductCategoryHistoryRequestSchema } from '../../shared/apis/product-category-history.ts';
import { brandHistoryRead } from '../../src/api/brand-history.read.ts';
import { productCategoryHistoryRead } from '../../src/api/product-category-history.read.ts';
import { productDetailRead } from '../../src/api/product-detail.read.ts';
import { catalogManifest } from '../../vertical.manifest.ts';
import { catalogRuntimeDeclaration } from '../../vertical.runtime-declaration.ts';

/*
 * OntOS Search adoption of the Catalog (F-3, F-4, F-8), from the registrations exactly as the
 * deployment contract publishes them. Catalog records belong to their Tenant and no legal entity. The
 * Product and the Product Category are read by governed detail reads of one record (product-detail,
 * product-category-history); no governed LIST read enumerates them, so neither binds a LIST read and
 * both are exact lookup only (decision 2). Brand, the blocked units and the exact-read-only units keep
 * their own reasons.
 */

const moduleId = catalogManifest.module.id;
const NOT_EVALUATED = 'Core Access does not evaluate the visibility dimension';
const byText = (left: string, right: string): number => left.localeCompare(right);
const registrations = projectOntosStaffSearchRegistrations(catalogManifest) ?? [];
const registrationOf = (resourceType: string) => registrations.find(({ unit }) => unit.resourceType === resourceType);
const adoptionOf = (resourceType: string) => {
  const registration = registrationOf(resourceType);
  return registration === undefined ? undefined : admitCoreSearchStaffRegistration(registration);
};

const listlessTypes = ['commerce.catalog.product', 'commerce.catalog.product-category'];
const blockedTypes = [
  'commerce.catalog.attribute-definition',
  'commerce.catalog.controlled-attribute-value',
  'commerce.catalog.product-type',
  'commerce.catalog.product-unit',
];
const exactReadOnlyTypes = ['commerce.catalog.package-definition', 'commerce.catalog.variant'];
const brandType = 'commerce.catalog.brand';
const unregisteredTypes = ['commerce.catalog.catalog-root', 'commerce.catalog.unit'];

describe('Catalog OntOS Search adoption', () => {
  it('registers every Catalog record unit with its company scope, and indexes none without a LIST read', () => {
    const declared = catalogManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(byText);
    const registered = registrations.map(({ unit }) => unit.resourceType).toSorted(byText);
    expect([...registered, ...unregisteredTypes].toSorted(byText)).toEqual(declared);
    for (const { unit } of registrations) {
      expect(unit).toEqual({ moduleId, resourceType: unit.resourceType, writerModuleKey: moduleId });
    }
    for (const resourceType of listlessTypes) {
      expect(registrationOf(resourceType)?.declaration).toMatchObject({
        dimensions: ['record-key'],
        exactLookup: true,
        legalEntityScope: 'forbidden',
        searchable: true,
      });
      expect(registrationOf(resourceType)?.listRead).toBeUndefined();
      expect(adoptionOf(resourceType)).toEqual({
        kind: 'exact-lookup-only',
        reason: 'the unit binds no governed list read',
      });
    }
    expect(registrationOf(brandType)?.declaration.legalEntityScope).toBe('required');
    expect(adoptionOf(brandType)).toEqual({ kind: 'exact-lookup-only', reason: `${NOT_EVALUATED} every-legal-entity` });
    for (const resourceType of blockedTypes) {
      expect(adoptionOf(resourceType)).toEqual({ kind: 'blocked', reason: `${NOT_EVALUATED} no-governed-staff-read` });
    }
    for (const resourceType of exactReadOnlyTypes) {
      expect(registrationOf(resourceType)?.declaration).toMatchObject({ exactLookup: true, searchable: false });
      expect(adoptionOf(resourceType)?.kind).not.toBe('indexed');
    }
  });

  it('opens each searchable unit through a governed detail Catalog read of one record, never a LIST read', () => {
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
