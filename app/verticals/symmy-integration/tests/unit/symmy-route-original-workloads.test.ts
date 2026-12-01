import { SYMMY_FIXTURE_ROUTES, SYMMY_ROUTES } from '@app/shared-contracts/symmy';
import { expect, it } from 'effect-rstest';
import {
  symmyCustomerExportOriginalWorkload,
  symmyRouteWorkloadPolicy,
} from '../../shared/domain/symmy-route-workload-policy.ts';
import {
  symmyRouteContextWorkloads,
  symmyRouteOriginalWorkloads,
} from '../../shared/domain/symmy-route-original-workloads.ts';

it('publishes exactly the current owner routes as immutable workload policy data', () => {
  expect(new Set(Object.keys(symmyRouteWorkloadPolicy))).toEqual(
    new Set(Object.keys({ ...SYMMY_ROUTES, ...SYMMY_FIXTURE_ROUTES })),
  );
});

it('admits the export only under its dedicated original workload, without changing any old route carrier', () => {
  expect(symmyRouteOriginalWorkloads('adminCustomerExport')).toEqual([symmyCustomerExportOriginalWorkload]);
  expect(symmyRouteContextWorkloads('adminCustomerExport')).toEqual([symmyCustomerExportOriginalWorkload]);
  for (const [key, route] of Object.entries({ ...SYMMY_ROUTES, ...SYMMY_FIXTURE_ROUTES })) {
    if (key === 'adminCustomerExport') {
      continue;
    }
    let expected = ['integration.symmy-admit'];
    if (route.mode === 'job_read') {
      expected = ['integration.symmy-poll'];
    } else if (route.mode === 'business_read') {
      expected = ['integration.symmy-admit', 'integration.symmy-poll'];
    }
    expect(symmyRouteOriginalWorkloads(key)).toEqual(expected);
    expect(symmyRouteContextWorkloads(key)).toEqual(
      route.mode === 'job_read' ? undefined : ['integration.symmy-admit', 'integration.symmy-poll'],
    );
  }
  for (const key of ['', 'adminCustomerExport.extra', 'customer-profile-export-page', 'unknown']) {
    expect(symmyRouteOriginalWorkloads(key)).toBeUndefined();
    expect(symmyRouteContextWorkloads(key)).toBeUndefined();
  }
});
