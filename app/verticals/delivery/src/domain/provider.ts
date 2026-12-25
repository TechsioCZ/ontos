import { optionalField } from './delivery-evidence.ts';
import { Equal, Schema } from 'effect';
import { ProviderRouteSchema, ProviderHealthObservationSchema } from '../../shared/domain/provider.ts';
import type { ProviderRoute, ProviderHealthObservation, ProviderAlert } from '../../shared/domain/provider.ts';

const decimal = Schema.String.check(Schema.isMaxLength(1000), Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u));
export const ProviderBoundary = Schema.Union([Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)), decimal]);
export const ProviderWeight = Schema.Union([
  Schema.Finite.check(Schema.isGreaterThan(0)),
  decimal.check(Schema.isPattern(/[1-9]/u)),
]);

export type ProviderOperation = ProviderHealthObservation['operation'];

export const supportsOperation = (route: ProviderRoute, operation: ProviderOperation) => {
  if (route.kind === 'MERCHANT') {
    return false;
  }
  if (operation === 'DIRECTORY' || operation === 'POINT') {
    return route.family === 'DIRECTORY' && route.kind === 'PICKUP';
  }
  return route.family === (operation === 'COLLECTION' ? 'COLLECTION' : 'SERVICE');
};

const encodeKey = (parts: readonly string[]) => parts.map((part) => `${part.length}:${part}`).join('');
const identity = (route: ProviderRoute) => {
  const {
    accountRef,
    channel,
    country,
    environment,
    family,
    kind,
    legalEntityId,
    marketId,
    methodRef,
    path,
    routeRef,
    serviceRef,
    sourceRef,
    storefrontId,
    tenantId,
  } = route;
  return {
    accountRef,
    channel,
    country,
    environment,
    family,
    kind,
    legalEntityId,
    marketId,
    methodRef,
    path,
    routeRef,
    serviceRef,
    sourceRef,
    storefrontId,
    tenantId,
  };
};

export const sameProviderRoute = (a: ProviderRoute, b: ProviderRoute) =>
  Equal.equals(identity(a), identity(b)) && a.revision === b.revision && a.credentialRef === b.credentialRef;

export const validProviderRoutes = (routes: readonly ProviderRoute[]): boolean => {
  const bindings = new Map<string, string>();
  const services = new Set<string>();
  for (const route of routes) {
    if (!Schema.is(ProviderRouteSchema)(route)) {
      return false;
    }
    if (!route.enabled) {
      continue;
    }
    if ((route.path === 'SYMMY') !== route.symmyAvailable || !supportsOperation(route, route.family)) {
      return false;
    }
    const key = encodeKey([route.tenantId, route.legalEntityId, route.sourceRef, route.family]);
    const binding = encodeKey([route.routeRef, route.path, route.accountRef, route.environment, route.credentialRef]);
    if (bindings.has(key) && bindings.get(key) !== binding) {
      return false;
    }
    bindings.set(key, binding);
    const service = encodeKey(Object.values(identity(route)));
    if (services.has(service)) {
      return false;
    }
    services.add(service);
  }
  return true;
};

export const currentProviderRoute = (route: ProviderRoute, operation: ProviderOperation, now: number) =>
  Number.isSafeInteger(now) &&
  now >= 0 &&
  route.enabled &&
  validProviderRoutes([route]) &&
  supportsOperation(route, operation) &&
  now < route.validUntil;

export const safeOrigin = (route: ProviderRoute, origin: ProviderHealthObservation['origin']) =>
  (route.path === 'SYMMY' && origin === 'SOURCE') || (route.path === 'DIRECT' && origin === 'SYMMY')
    ? 'UNKNOWN'
    : origin;

export const reduceProviderAlerts = (
  observations: readonly ProviderHealthObservation[],
  scopeFilter?: Pick<ProviderRoute, 'tenantId' | 'legalEntityId'>,
): readonly ProviderAlert[] => {
  const alerts = new Map<string, ProviderAlert>();
  for (const observation of observations
    .filter(
      (item) =>
        Schema.is(ProviderHealthObservationSchema)(item) &&
        (scopeFilter === undefined ||
          (item.route.tenantId === scopeFilter.tenantId && item.route.legalEntityId === scopeFilter.legalEntityId)),
    )
    .toSorted(
      (a, b) =>
        a.observedAt - b.observedAt ||
        Number(a.outcome === 'RECOVERED') - Number(b.outcome === 'RECOVERED') ||
        a.correlationRef.localeCompare(b.correlationRef),
    )) {
    const { correlationRef, coverage, observedAt, operation, origin, outcome, retryable, route, validUntil } =
      observation;

    const scope = identity(route);
    const key = encodeKey([...Object.values(scope), operation]);
    const previous = alerts.get(key);
    if (
      !currentProviderRoute(route, operation, observedAt) ||
      validUntil <= observedAt ||
      correlationRef === route.credentialRef ||
      (outcome === 'OUTAGE' && coverage !== 'NONE') ||
      (outcome === 'PARTIAL' && coverage !== 'PARTIAL') ||
      outcome === 'DISABLED' ||
      outcome === 'REJECTED' ||
      (outcome === 'RECOVERED' &&
        (previous === undefined ||
          previous.outcome === 'RECOVERED' ||
          coverage !== 'FULL' ||
          observedAt <= previous.observedAt))
    ) {
      continue;
    }
    const action = retryable ? 'RETRY' : 'CHECK_ROUTE';
    alerts.set(key, {
      ...scope,
      correlationRef,
      coverage,
      ...optionalField('directoryReason', observation.directoryReason),
      nextStep: outcome === 'RECOVERED' ? 'NONE' : action,
      observedAt,
      openedAt: previous !== undefined && previous.outcome !== 'RECOVERED' ? previous.openedAt : observedAt,
      operation,
      origin: safeOrigin(route, origin),
      outcome,
      retryable,
      validUntil,
    });
  }
  return [...alerts.values()];
};
