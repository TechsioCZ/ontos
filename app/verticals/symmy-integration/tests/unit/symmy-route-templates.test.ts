import { Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SYMMY_BULK_IMPORT_ROUTE_KEYS, SymmyRouteSettingsSchema } from '../../shared/actions/manage-symmy-routes.ts';
import type { SymmyManagedRouteKey } from '../../shared/actions/manage-symmy-routes.ts';
import {
  symmyFamilyRefusals,
  symmyPlannedRouteRow,
  symmyRetentionRefusals,
  symmyRouteInventoryOf,
  symmyRouteRequestRefusals,
} from '../../src/ops/symmy-route-enrollment.ts';
import type { SymmyRouteEnrollmentRequest } from '../../src/ops/symmy-route-enrollment.ts';
import {
  symmyManagedRetentionPolicy,
  symmyManagedRouteId,
  symmyManagedRouteRequest,
} from '../../src/ops/symmy-route-templates.ts';

const scope = {
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const source = { issuerId: 'symmy-akros', sourceNamespace: 'akros-erp' };
const reads: ReadonlySet<SymmyManagedRouteKey> = new Set<SymmyManagedRouteKey>([
  'adminCustomerExport',
  'adminCustomers',
  'adminProducts',
  'adminRegions',
  'priceLists',
]);

const requestOf = (routeKey: SymmyManagedRouteKey): SymmyRouteEnrollmentRequest => {
  const decoded = symmyManagedRouteRequest({
    routeKey,
    scope,
    settings: Schema.decodeUnknownSync(SymmyRouteSettingsSchema)(
      reads.has(routeKey) ? { source } : { retentionDays: 30, source },
    ),
  });
  if (Result.isFailure(decoded)) {
    throw new Error(decoded.failure.message);
  }
  return decoded.success;
};
const enrolled = (request: SymmyRouteEnrollmentRequest) => ({
  ...request,
  legalEntityId: request.legalEntityId ?? null,
});

const priceSettings = (mappingContractVersion: string) =>
  Schema.decodeUnknownResult(SymmyRouteSettingsSchema)({
    priceSource: {
      mapping: { mappingContractRef: 'partner-prices', mappingContractVersion },
      sourceAuthority: { sourceAuthorityRef: 'partner', sourceAuthorityVersion: '1' },
    },
    pricingSourceSystem: { ownerModuleId: 'external.symmy', sourceSystemRef: source.issuerId },
    retentionDays: 30,
    source,
  });

describe('Symmy routes a tenant administrator enables', () => {
  it('enrolls every bulk-import and read family as a route the enrollment accepts', () => {
    for (const routeKey of [...SYMMY_BULK_IMPORT_ROUTE_KEYS, 'adminRegions', 'adminCustomerExport'] as const) {
      const request = requestOf(routeKey);
      const inventory = Option.getOrThrow(symmyRouteInventoryOf(routeKey));
      expect([routeKey, symmyRouteRequestRefusals(request, inventory)]).toEqual([routeKey, []]);
      expect(request.legalEntityId).toBe(scope.legalEntityId);
      expect(request.routeId).toBe(symmyManagedRouteId(scope, routeKey));
    }
  });

  it('rejects a managed price mapping the job worker would refuse before dispatch', () => {
    expect(Result.isFailure(priceSettings('1'))).toBe(true);
    const routeKey = 'priceListPricesBatch';
    const request = Result.getOrThrow(
      symmyManagedRouteRequest({ routeKey, scope, settings: Result.getOrThrow(priceSettings('v1')) }),
    );
    expect(symmyRouteRequestRefusals(request, Option.getOrThrow(symmyRouteInventoryOf(routeKey)))).toEqual([]);
  });

  it('keeps the company customer export separate from the source-inspection route and job lifecycle', () => {
    const exportRoute = requestOf('adminCustomerExport');
    const inventory = Option.getOrThrow(symmyRouteInventoryOf('adminCustomerExport'));
    expect(inventory.admission).toBe('read');
    expect(inventory.companyRequired).toBe(true);
    expect(inventory.operations.map(({ entrypointKey }) => entrypointKey)).toEqual([
      'commerce.customer-context.api.customer-profile-export-page',
    ]);
    expect(exportRoute.configuration.sourceRouteId).not.toBe(requestOf('adminCustomers').configuration.sourceRouteId);
    expect(exportRoute.lifecyclePolicy).toBeUndefined();
    const { legalEntityId: _company, ...companyless } = exportRoute;
    expect(symmyRouteRequestRefusals(companyless, inventory).map(({ code }) => code)).toContain(
      'company_scope_required',
    );
    expect(SYMMY_BULK_IMPORT_ROUTE_KEYS).not.toContain('adminCustomerExport');
  });

  it('gives the routes of one source one logical source, so their readers and writers agree', () => {
    for (const [reader, writer] of [
      ['adminProducts', 'productsBatch'],
      ['adminCustomers', 'customersBatch'],
      ['priceLists', 'priceListsBatchUpsert'],
    ] as const) {
      expect(symmyFamilyRefusals(enrolled(requestOf(writer)), [enrolled(requestOf(reader))])).toEqual([]);
    }
  });

  it('identifies the ERP membership record separately from the group it selects', () => {
    const routeKey = 'customerGroupCustomersBatch';
    const group = requestOf('customerGroupsBatch');
    const membership = (sourceNamespace: string) =>
      Result.getOrThrow(
        symmyManagedRouteRequest({
          routeCode: 'VIP',
          routeKey,
          scope,
          settings: Schema.decodeUnknownSync(SymmyRouteSettingsSchema)({
            retentionDays: 30,
            selector: {
              kind: 'CUSTOMER_GROUP',
              source: {
                ...source,
                entityKind: 'CUSTOMER_GROUP',
                route: { integrationRouteId: group.configuration.sourceRouteId, tenantId: scope.tenantId },
                sourceRecordId: 'VIP',
              },
              target: {
                moduleId: 'commerce.customer-context',
                resourceId: '33333333-3333-4333-8333-333333333333',
                resourceType: 'commerce.customer-context.customer-group',
                tenantId: scope.tenantId,
              },
            },
            source: { ...source, sourceNamespace },
          }),
        }),
      );
    const erp = membership('erp-membership-v1:akros');
    expect(symmyRouteRequestRefusals(erp, Option.getOrThrow(symmyRouteInventoryOf(routeKey)))).toEqual([]);
    expect(symmyFamilyRefusals(enrolled(erp), [enrolled(group)])).toEqual([]);
    expect(symmyPlannedRouteRow(erp).fixtureIds).toEqual(['ERP_MEMBERSHIP_V1']);
    expect(erp.configuration.selector?.source.entityKind).toBe('CUSTOMER_GROUP');
    expect(erp.configuration.items.map((item) => item.source.entityKind)).toEqual(['CUSTOMER_GROUP_MEMBERSHIP']);
    const internal = membership(source.sourceNamespace);
    expect(symmyPlannedRouteRow(internal).fixtureIds).toEqual(['INTERNAL_C14']);
    expect(internal.configuration.items.map((item) => item.source.entityKind)).toEqual(['CUSTOMER_GROUP']);
  });

  it('pins a retention policy row that exactly one admission match finds, and none on a read', () => {
    const products = requestOf('productsBatch');
    const policy = Result.getOrThrow(symmyManagedRetentionPolicy(products, scope, 30));
    expect(symmyRetentionRefusals(products, [policy])).toEqual([]);
    expect(symmyRetentionRefusals(products, [])).toHaveLength(1);
    expect(requestOf('adminProducts').lifecyclePolicy).toBeUndefined();
  });

  it('derives the same route on every enable, and another for another company or principal', () => {
    expect(requestOf('customersBatch').routeId).toBe(requestOf('customersBatch').routeId);
    expect(symmyManagedRouteId({ ...scope, legalEntityId: scope.tenantId }, 'customersBatch')).not.toBe(
      requestOf('customersBatch').routeId,
    );
    expect(symmyManagedRouteId({ ...scope, principalId: scope.tenantId }, 'customersBatch')).not.toBe(
      requestOf('customersBatch').routeId,
    );
  });
});
