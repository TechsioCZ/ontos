import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { OntosShellContributionsSchema, shellRecordPageIssue, shellRecordPageLocation } from '@app/core-runtime';
import {
  OntosStaffSearchRegistrationSchema,
  projectOntosStaffSearchRegistrations,
} from '@app/core-runtime/modules/manifest';

import { merchandiseManifest } from '../../vertical.manifest.ts';

const moduleId = 'demo.merchandise';
const shell = merchandiseManifest.publicSurface.shellContributions;
const registrations = projectOntosStaffSearchRegistrations(merchandiseManifest) ?? [];
const components = new Set(
  Object.keys(merchandiseManifest.publicSurface.components).map((key) => `${moduleId}.${key}`),
);

const registrationOf = (resourceType: string) => {
  const registration = registrations.find(({ unit }) => unit.resourceType === resourceType);
  if (registration === undefined) {
    throw new Error(`Missing staff search registration ${resourceType}`);
  }
  return registration;
};

const resourceOf = (resourceType: string) => {
  const resource = merchandiseManifest.publicSurface.resourceTypes.find(({ key }) => key === resourceType);
  if (resource === undefined) {
    throw new Error(`Missing resource ${resourceType}`);
  }
  return resource;
};

it('round-trips the exact owner Shell and staff search wire shapes', () => {
  expect(shell.search).toEqual([]);
  expect(registrations).toHaveLength(2);
  expect(
    Schema.decodeUnknownSync(OntosShellContributionsSchema, { onExcessProperty: 'error' })(structuredClone(shell)),
  ).toEqual(shell);
  expect(
    Schema.decodeUnknownSync(Schema.Array(OntosStaffSearchRegistrationSchema), { onExcessProperty: 'error' })(
      structuredClone(registrations),
    ),
  ).toEqual(registrations);
});

it.each([
  {
    accessKey: 'demo.merchandise.product.read',
    component: 'demo.merchandise.page-product-detail',
    destination: { path: '/provoz/produkty/produkt.6692%2F%3F%23%C4%9B' },
    expose: './PageProductDetail',
    pageKey: 'demo.merchandise.page.product-detail',
    parameter: { in: 'path', name: 'id' },
    readKey: 'demo.merchandise.api.product-detail',
    resourceId: 'produkt.6692/?#ě',
    resourceType: 'demo.merchandise.product',
    route: '/provoz/produkty/:id',
  },
  {
    accessKey: 'demo.merchandise.order.read',
    component: 'demo.merchandise.page-orders',
    destination: { path: '/prodej/objednavky', search: { orderId: 'objednavka.6692/?#ě' } },
    expose: './PageOrders',
    pageKey: 'demo.merchandise.page.orders',
    parameter: { in: 'query', name: 'orderId' },
    readKey: 'demo.merchandise.api.order-detail',
    resourceId: 'objednavka.6692/?#ě',
    resourceType: 'demo.merchandise.order',
    route: '/prodej/objednavky',
  },
] as const)('binds $resourceType to its governed company read and exact owner record destination', (entry) => {
  const registration = registrationOf(entry.resourceType);
  expect(registration.unit).toEqual({ moduleId, resourceType: entry.resourceType, writerModuleKey: moduleId });
  expect(registration.declaration).toEqual({
    dimensions: ['legal-entity', 'record-key'],
    exactLookup: true,
    fieldGrantsInexpressible: false,
    legalEntityScope: 'required',
    searchable: true,
  });
  expect(registration.listRead?.readKey).toBe(entry.readKey);
  expect(registration.listRead?.accessDeclaration.key).toBe(entry.accessKey);
  const resource = resourceOf(entry.resourceType);
  expect(resource.owningModuleId).toBe(moduleId);
  expect(resource.capabilities).toEqual({
    graphVisible: false,
    linkable: false,
    mediaAttachable: false,
    searchable: true,
    timelineVisible: false,
  });
  expect(resource.recordPage).toEqual({ page: entry.pageKey, parameter: entry.parameter });
  const { recordPage } = resource;
  if (recordPage === undefined || 'none' in recordPage) {
    throw new Error('Missing record page');
  }
  expect(shellRecordPageIssue(recordPage, shell.pages)).toBeUndefined();
  const page = shell.pages.find(({ contributionKey }) => contributionKey === entry.pageKey);
  if (page === undefined) {
    throw new Error('Missing page contribution');
  }
  expect(page.routePath).toBe(entry.route);
  expect(page.componentKey).toBe(entry.component);
  expect(page.expose).toBe(entry.expose);
  expect(page.entrypoint.role).toBe('page');
  expect(page.entrypoint.moduleKey).toBe(moduleId);
  expect(page.entrypoint.scope).toBe('tenant');
  expect(page.entrypoint.authorization).toEqual({ kind: 'protected' });
  expect(components.has(page.componentKey)).toBe(true);
  expect(shellRecordPageLocation(recordPage, page.routePath, entry.resourceId)).toEqual(entry.destination);
  expect(shellRecordPageLocation(recordPage, page.routePath, '')).toBeUndefined();
});
