import { readdirSync } from 'node:fs';

import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { admitCoreSearchStaffUnit } from '../../packages/core-runtime/src/search/foundation/contracts.ts';
import type { CoreSearchStaffAdoption } from '../../packages/core-runtime/src/search/foundation/contracts.ts';
import {
  OntosStaffSearchRegistrationSchema,
  projectOntosStaffSearchRegistrations,
} from '../../packages/core-runtime/src/modules/manifest.ts';
import { assortmentManifest } from '../../verticals/assortment/vertical.manifest.ts';
import { availabilityManifest } from '../../verticals/availability/vertical.manifest.ts';
import { catalogManifest } from '../../verticals/catalog/vertical.manifest.ts';
import { channelPublicationManifest } from '../../verticals/channel-publication/vertical.manifest.ts';
import { commerceCartManifest } from '../../verticals/commerce-cart/vertical.manifest.ts';
import { commerceCustomerContextManifest } from '../../verticals/commerce-customer-context/vertical.manifest.ts';
import { commerceMarketCatalogManifest } from '../../verticals/commerce-market-catalog/vertical.manifest.ts';
import { commerceOrderManifest } from '../../verticals/commerce-order/vertical.manifest.ts';
import { commerceSearchManifest } from '../../verticals/commerce-search/vertical.manifest.ts';
import { commerceStorefrontApiManifest } from '../../verticals/commerce-storefront-api/vertical.manifest.ts';
import { communicationsManifest } from '../../verticals/communications/vertical.manifest.ts';
import { contentManifest } from '../../verticals/content/vertical.manifest.ts';
import { deliveryManifest } from '../../verticals/delivery/vertical.manifest.ts';
import { inventoryManifest } from '../../verticals/inventory/vertical.manifest.ts';
import { partyRegistryManifest } from '../../verticals/party-registry/vertical.manifest.ts';
import { paymentManifest } from '../../verticals/payment/vertical.manifest.ts';
import { paymentTermCatalogManifest } from '../../verticals/payment-term-catalog/vertical.manifest.ts';
import { priceGroupCatalogManifest } from '../../verticals/price-group-catalog/vertical.manifest.ts';
import { pricingManifest } from '../../verticals/pricing/vertical.manifest.ts';
import { privacyManifest } from '../../verticals/privacy/vertical.manifest.ts';
import { projectsManifest } from '../../verticals/projects/vertical.manifest.ts';
import { promotionManifest } from '../../verticals/promotion/vertical.manifest.ts';
import { storefrontRegistryManifest } from '../../verticals/storefront-registry/vertical.manifest.ts';
import { symmyIntegrationManifest } from '../../verticals/symmy-integration/vertical.manifest.ts';
import { taxManifest } from '../../verticals/tax/vertical.manifest.ts';
// The demo's own MicroVerticals declare their staff search like every other.
import { crmActivitiesManifest } from '../../verticals/crm-activities/vertical.manifest.ts';
import { crmManifest } from '../../verticals/crm/vertical.manifest.ts';
import { facilityOperationsManifest } from '../../verticals/facility-operations/vertical.manifest.ts';
import { financeBillingManifest } from '../../verticals/finance-billing/vertical.manifest.ts';
import { legalAgreementsManifest } from '../../verticals/legal-agreements/vertical.manifest.ts';
import { merchandiseManifest } from '../../verticals/merchandise/vertical.manifest.ts';
import { propertyLeasingManifest } from '../../verticals/property-leasing/vertical.manifest.ts';
import { propertyPortfolioManifest } from '../../verticals/property-portfolio/vertical.manifest.ts';
import { salesInsightsManifest } from '../../verticals/sales-insights/vertical.manifest.ts';
import { salesPipelineManifest } from '../../verticals/sales-pipeline/vertical.manifest.ts';
import { taggingManifest } from '../../verticals/tagging/vertical.manifest.ts';
import { workTasksManifest } from '../../verticals/work-tasks/vertical.manifest.ts';
import { workforceManifest } from '../../verticals/workforce/vertical.manifest.ts';

/*
 * The OntOS Search adoption registry over the real module manifests (F-4): every MicroVertical
 * declares how it takes part in staff search in its own manifest (`publicSurface.staffSearch`), so
 * no vertical is adopted, or left out, by omission. A declaration names only the module's own
 * resource types, written by the module itself, each once; Core admits every unit from its
 * declaration. A module that declares no resource type declares an empty registration: nothing a
 * staff hit could name. The verticals Core does not index declare every resource type they own.
 */

/** What the deployment projection of staff search registrations reads of a manifest. */
type ManifestUnderTest = Parameters<typeof projectOntosStaffSearchRegistrations>[0];

/** Every MicroVertical under `app/verticals`, keyed by its directory. */
const manifests = {
  assortment: assortmentManifest,
  availability: availabilityManifest,
  catalog: catalogManifest,
  'channel-publication': channelPublicationManifest,
  'commerce-cart': commerceCartManifest,
  'commerce-customer-context': commerceCustomerContextManifest,
  'commerce-market-catalog': commerceMarketCatalogManifest,
  'commerce-order': commerceOrderManifest,
  'commerce-search': commerceSearchManifest,
  'commerce-storefront-api': commerceStorefrontApiManifest,
  communications: communicationsManifest,
  content: contentManifest,
  crm: crmManifest,
  'crm-activities': crmActivitiesManifest,
  delivery: deliveryManifest,
  'facility-operations': facilityOperationsManifest,
  'finance-billing': financeBillingManifest,
  inventory: inventoryManifest,
  'legal-agreements': legalAgreementsManifest,
  merchandise: merchandiseManifest,
  'party-registry': partyRegistryManifest,
  payment: paymentManifest,
  'payment-term-catalog': paymentTermCatalogManifest,
  'price-group-catalog': priceGroupCatalogManifest,
  pricing: pricingManifest,
  privacy: privacyManifest,
  projects: projectsManifest,
  promotion: promotionManifest,
  'property-leasing': propertyLeasingManifest,
  'property-portfolio': propertyPortfolioManifest,
  'sales-insights': salesInsightsManifest,
  'sales-pipeline': salesPipelineManifest,
  'storefront-registry': storefrontRegistryManifest,
  'symmy-integration': symmyIntegrationManifest,
  tagging: taggingManifest,
  tax: taxManifest,
  'work-tasks': workTasksManifest,
  workforce: workforceManifest,
} satisfies Readonly<Record<string, ManifestUnderTest>>;
const manifestByVertical: ReadonlyMap<string, ManifestUnderTest> = new Map(Object.entries(manifests));

/** The registration itself is read exactly as OntOS Search reads it: an unknown key is unreadable. */
const decodeRegistrations = Schema.decodeUnknownResult(Schema.Array(OntosStaffSearchRegistrationSchema), {
  onExcessProperty: 'error',
});

type Registration = typeof OntosStaffSearchRegistrationSchema.Type;

type Declaration =
  | {
      readonly kind: 'declared';
      readonly registrations: readonly Registration[];
      readonly resourceTypes: readonly string[];
    }
  | { readonly kind: 'undeclared'; readonly problem: string };

/**
 * The declaration of one vertical, or why it has none: its registrations as the deployment contract
 * publishes them (each list read resolved against its registered descriptor), read as OntOS Search reads them.
 */
const declarationOf = (manifest: ManifestUnderTest): Declaration => {
  const projected = Result.try({
    catch: () => 'the staff search declaration is not readable',
    try: () => projectOntosStaffSearchRegistrations(manifest),
  });
  if (Result.isFailure(projected)) {
    return { kind: 'undeclared', problem: projected.failure };
  }
  if (projected.success === undefined) {
    return { kind: 'undeclared', problem: 'no staff search declaration' };
  }
  const registrations = decodeRegistrations(projected.success);
  return Result.isFailure(registrations)
    ? { kind: 'undeclared', problem: 'the staff search declaration is not readable' }
    : {
        kind: 'declared',
        registrations: registrations.success,
        resourceTypes: manifest.publicSurface.resourceTypes.map(({ key }) => key),
      };
};

/** Every reason a vertical's declaration is not a complete, own declaration; empty when it is. */
const declarationProblems = (manifest: ManifestUnderTest): readonly string[] => {
  const declaration = declarationOf(manifest);
  if (declaration.kind === 'undeclared') {
    return [declaration.problem];
  }
  const moduleId = manifest.module.id;
  const units = declaration.registrations.map(({ unit }) => unit);
  const declared = new Set(declaration.resourceTypes);
  const registered = units.map(({ resourceType }) => resourceType);
  return [
    ...units.flatMap(({ moduleId: owner, resourceType, writerModuleKey }) =>
      owner === moduleId && writerModuleKey === moduleId ? [] : [`${resourceType} is not the module's own unit`],
    ),
    ...registered.flatMap((resourceType) =>
      declared.has(resourceType) ? [] : [`${resourceType} is not a resource type of the module`],
    ),
    ...(new Set(registered).size === registered.length ? [] : ['a unit is registered more than once']),
    ...(declaration.resourceTypes.length === 0 || registered.length > 0
      ? []
      : ['the module declares resource types but registers none of them']),
  ];
};

/** The adoption Core admits for each registered unit of a vertical, by resource type. */
const adoptionOf = (manifest: ManifestUnderTest): Readonly<Record<string, CoreSearchStaffAdoption>> => {
  const declaration = declarationOf(manifest);
  return declaration.kind === 'undeclared'
    ? {}
    : Object.fromEntries(
        declaration.registrations.map(({ declaration: unitDeclaration, unit }) => [
          unit.resourceType,
          admitCoreSearchStaffUnit(unitDeclaration),
        ]),
      );
};

const resourceTypesOf = (manifest: ManifestUnderTest): readonly string[] => {
  const declaration = declarationOf(manifest);
  return declaration.kind === 'undeclared' ? [] : declaration.resourceTypes;
};

const nothingToSearch: CoreSearchStaffAdoption = { kind: 'nothing-to-search' };

/** The verticals Core does not index, with the adoption of every resource type they own. */
const notIndexed = {
  availability: {},
  'channel-publication': {
    'commerce.channel-publication.publication-revision': nothingToSearch,
    'commerce.channel-publication.publication-target': nothingToSearch,
    'commerce.channel-publication.recipient-registration': nothingToSearch,
  },
  'commerce-cart': {
    'commerce.cart.cart': nothingToSearch,
    'commerce.cart.final-cart-candidate': nothingToSearch,
  },
  'commerce-search': {},
  'commerce-storefront-api': {},
  communications: {},
  delivery: {
    'commerce.delivery.delivery-method': nothingToSearch,
    'commerce.delivery.delivery-offer': nothingToSearch,
    'commerce.delivery.pickup-destination': nothingToSearch,
    'commerce.delivery.shipping-charge': nothingToSearch,
  },
  pricing: {
    'commerce.pricing.commercial-fee': nothingToSearch,
    'commerce.pricing.price': nothingToSearch,
  },
} satisfies Readonly<Record<string, Readonly<Record<string, CoreSearchStaffAdoption>>>>;

const manifestOf = (vertical: string): ManifestUnderTest => {
  const manifest = manifestByVertical.get(vertical);
  expect(manifest, `${vertical} is a MicroVertical of the registry`).toBeDefined();
  return manifest ?? { module: { id: vertical }, publicSurface: { resourceTypes: [] } };
};

describe('OntOS Search adoption registry', () => {
  it('lists every MicroVertical under app/verticals', () => {
    const verticals = readdirSync(new URL('../../verticals', import.meta.url), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name)
      .toSorted();
    expect(Object.keys(manifests).toSorted()).toStrictEqual(verticals);
  });

  it('reads an own, complete staff search declaration from every vertical', () => {
    const problems = Object.fromEntries(
      Object.entries(manifests).flatMap(([vertical, manifest]) => {
        const found = declarationProblems(manifest);
        return found.length === 0 ? [] : [[vertical, found]];
      }),
    );
    expect(problems).toStrictEqual({});
  });

  it('declares every resource type of a vertical Core does not index, with its adoption', () => {
    for (const [vertical, expected] of Object.entries(notIndexed)) {
      const manifest = manifestOf(vertical);
      expect(declarationProblems(manifest), vertical).toStrictEqual([]);
      expect(adoptionOf(manifest), vertical).toStrictEqual(expected);
      expect(resourceTypesOf(manifest).toSorted(), vertical).toStrictEqual(Object.keys(expected).toSorted());
    }
  });
});
