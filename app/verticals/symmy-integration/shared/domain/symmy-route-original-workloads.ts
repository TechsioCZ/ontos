import { symmyRouteWorkloadPolicy } from './symmy-route-workload-policy.ts';

type Workloads = readonly [string, ...string[]];
interface RouteWorkloads {
  readonly context?: Workloads;
  readonly source: Workloads;
}

const routeWorkloads: ReadonlyMap<string, RouteWorkloads> = new Map(Object.entries(symmyRouteWorkloadPolicy));

/** Unknown endpoints carry no original authority. */
export const symmyRouteOriginalWorkloads = (routeKey: string): Workloads | undefined =>
  routeWorkloads.get(routeKey)?.source;
/** Job status is not a route-context operation; known enrolled routes retain their exact context carrier. */
export const symmyRouteContextWorkloads = (routeKey: string): Workloads | undefined =>
  routeWorkloads.get(routeKey)?.context;
