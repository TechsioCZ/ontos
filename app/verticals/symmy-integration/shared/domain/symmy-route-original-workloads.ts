import { SYMMY_FIXTURE_ROUTES, SYMMY_ROUTES } from '@app/shared-contracts/symmy';

export const symmyCustomerExportOriginalWorkload = 'integration.symmy-customer-export';
const partyRegistryModule = 'party.registry';
const partyRegistryApp = 'party-registry';
const partyExportWorkload = 'party.registry.customer-export';
const partyExportOperation = 'party.registry.api.customer-profile-export';
/** The private Read graph of this route. Detail and Privacy are terminal for this exact purpose. */
export const symmyCustomerExportHops = [
  {
    actor: 'commerce-customer-context',
    audience: partyRegistryApp,
    consumer: 'commerce.customer-context',
    declaration: 'party.registry.customer-profile-export.read',
    destination: partyRegistryModule,
    operation: partyExportOperation,
    requirement: 'commerce.customer-context.requirement.customer-profile-export-party',
    sourceOperation: 'commerce.customer-context.api.customer-profile-export-page',
    sourceWorkload: 'commerce.customer-context.customer-export',
    workload: partyExportWorkload,
  },
  {
    actor: partyRegistryApp,
    audience: 'commerce-customer-context',
    consumer: partyRegistryModule,
    declaration: 'commerce.customer-context.customer-profile.read',
    destination: 'commerce.customer-context',
    operation: 'commerce.customer-context.api.customer-profile-read',
    requirement: 'party.registry.requirement.customer-profile-export-profile',
    sourceOperation: partyExportOperation,
    sourceWorkload: partyExportWorkload,
    workload: 'commerce.customer-context.customer-export',
  },
  {
    actor: partyRegistryApp,
    audience: 'privacy',
    consumer: partyRegistryModule,
    declaration: 'privacy.core.source-processing-eligibility.read',
    destination: 'privacy.core',
    operation: 'privacy.core.api.source-processing-eligibility',
    requirement: 'party.registry.requirement.customer-profile-export-privacy',
    sourceOperation: partyExportOperation,
    sourceWorkload: partyExportWorkload,
    workload: 'privacy.core.source-processing-check',
  },
] as const;
const admit = 'integration.symmy-admit';
const poll = 'integration.symmy-poll';
type Workloads = readonly [string, ...string[]];
interface RouteWorkloads {
  readonly context?: Workloads;
  readonly source: Workloads;
}

/** One finite policy for public admission, current route-context proof and its enrollment prerequisites. */
const routeWorkloads = new Map<string, RouteWorkloads>(
  Object.entries({ ...SYMMY_ROUTES, ...SYMMY_FIXTURE_ROUTES }).map(
    ([routeKey, route]): readonly [string, RouteWorkloads] => {
      if (routeKey === 'adminCustomerExport') {
        return [
          routeKey,
          { context: [symmyCustomerExportOriginalWorkload], source: [symmyCustomerExportOriginalWorkload] },
        ];
      }
      if (route.mode === 'job_read') {
        return [routeKey, { source: [poll] }];
      }
      return [
        routeKey,
        {
          source: route.mode === 'business_read' ? [admit, poll] : [admit],
          // Preserve the existing owner's context carrier for old routes; public writes still require admit.
          context: [admit, poll],
        },
      ];
    },
  ),
);

/** Unknown endpoints carry no original authority. */
export const symmyRouteOriginalWorkloads = (routeKey: string): Workloads | undefined =>
  routeWorkloads.get(routeKey)?.source;
/** Job status is not a route-context operation; every known enrolled route has its exact context carrier. */
export const symmyRouteContextWorkloads = (routeKey: string): Workloads | undefined =>
  routeWorkloads.get(routeKey)?.context;
