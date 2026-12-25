import { Effect, Schema } from 'effect';
import { MethodSchema } from '../../shared/domain/applicability.ts';
import { TariffSchema } from '../../shared/domain/charge.ts';
import { DeliveryConfigurationRejected, MethodConfigurationSchema } from '../../shared/domain/configuration.ts';
import type { Configuration, MethodConfiguration, ProviderConfiguration } from '../../shared/domain/configuration.ts';
import type { ProviderRoute, ProviderHealthObservation } from '../../shared/domain/provider.ts';
import { safeOrigin, validProviderRoutes, sameProviderRoute, currentProviderRoute } from './provider.ts';

export interface ConfigurationScope {
  readonly legalEntityId: string;
  readonly tenantId: string;
}
export interface Change {
  readonly configuration: MethodConfiguration | ProviderConfiguration;
  readonly expectedRevision: number;
  readonly legalEntityId: string;
}
export const invalidConfiguration = (cause?: unknown) =>
  Object.defineProperty(
    new DeliveryConfigurationRejected({
      code: 'delivery_configuration_invalid',
      reason: 'The delivery configuration does not match the selected scope or service.',
    }),
    'cause',
    { value: cause },
  );
const conflict = () =>
  new DeliveryConfigurationRejected({
    code: 'delivery_revision_conflict',
    reason: 'Refresh the delivery configuration before saving.',
  });
const sameScope = (scope: ConfigurationScope, candidate: ConfigurationScope) =>
  scope.tenantId === candidate.tenantId && scope.legalEntityId === candidate.legalEntityId;
const sameMethod = Schema.toEquivalence(MethodSchema);
const sameTariff = Schema.toEquivalence(TariffSchema);
const sameTariffs = Schema.toEquivalence(Schema.Array(TariffSchema));

const validTariffs = (next: MethodConfiguration, prior: MethodConfiguration | undefined, scope: ConfigurationScope) => {
  const { method, tariffs } = next;
  const countries = new Set(method.countries);
  return tariffs.every((t, i) => {
    const previous = prior?.tariffs.find((p) => p.tariffId === t.tariffId);
    return (
      sameScope(scope, t) &&
      t.methodRef === method.methodRef &&
      countries.has(t.country) &&
      method.scopes.some((s) => s.marketId === t.marketId && (t.audience === 'COMMON' || s.channel === 'B2B')) &&
      (previous === undefined || sameTariff(previous, t) || previous.revision < t.revision) &&
      !tariffs
        .slice(0, i)
        .some(
          (p) =>
            p.tariffId === t.tariffId ||
            (p.marketId === t.marketId &&
              p.country === t.country &&
              p.audience === t.audience &&
              p.bandRef === t.bandRef &&
              p.validUntil > t.validFrom &&
              t.validUntil > p.validFrom),
        )
    );
  });
};

const sameIdentity = (a: MethodConfiguration, b: MethodConfiguration) =>
  a.method.kind === 'MERCHANT'
    ? b.method.kind === 'MERCHANT' && a.method.locationRef === b.method.locationRef
    : a.method.providerRef === b.method.providerRef && a.method.serviceRef === b.method.serviceRef;
const sameBinding = (a: ProviderRoute, b: ProviderRoute) =>
  a.methodRef === b.methodRef &&
  a.marketId === b.marketId &&
  a.storefrontId === b.storefrontId &&
  a.channel === b.channel &&
  a.country === b.country &&
  a.family === b.family;
const encodeKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const matchesMethod = (r: ProviderRoute, { method: m }: MethodConfiguration) =>
  m.methodRef === r.methodRef &&
  m.kind === r.kind &&
  m.providerRef === r.sourceRef &&
  m.serviceRef === r.serviceRef &&
  m.countries.includes(r.country) &&
  m.scopes.some((s) => s.channel === r.channel && s.marketId === r.marketId && s.storefrontId === r.storefrontId);
const revisionMatches = (previous: number | undefined, next: number, expected: number) =>
  (previous ?? 0) === expected && next === expected + 1;

const validService = (m: MethodConfiguration['method']) => {
  if (m.kind === 'MERCHANT') {
    return m.locationRef !== undefined && m.providerRef === undefined;
  }
  const carrier = m.providerRef?.toUpperCase();
  return (
    m.locationRef === undefined &&
    (carrier === 'PPL' || carrier === 'DPD' || (carrier === 'TOPTRANS' && m.kind === 'HOME'))
  );
};
const validMethod = (
  state: Configuration,
  scope: ConfigurationScope,
  next: MethodConfiguration,
  previous: MethodConfiguration | undefined,
) => {
  const { method: m } = next;
  return !(
    !Schema.is(MethodConfigurationSchema)(next) ||
    (next.merchantVariants !== undefined &&
      (m.kind !== 'MERCHANT' || (m.prepaymentOnly && next.merchantVariants.length > 0))) ||
    !validService(m) ||
    m.geography.serviceRef !== m.serviceRef ||
    m.scopes.length === 0 ||
    m.countries.length === 0 ||
    !m.scopes.every((s) => sameScope(scope, s)) ||
    (previous !== undefined &&
      (!sameIdentity(previous, next) ||
        previous.method.kind !== m.kind ||
        previous.method.serviceRef !== m.serviceRef)) ||
    state.methods.some((p) => p !== previous && sameIdentity(p, next)) ||
    !validTariffs(next, previous, scope) ||
    state.retiredTariffs?.some(
      (old) =>
        old.methodRef === m.methodRef &&
        next.tariffs.some((t) => t.tariffId === old.tariffId && t.revision <= old.revision),
    ) === true ||
    state.providers.some((p) => p.route.enabled && p.route.methodRef === m.methodRef && !matchesMethod(p.route, next))
  );
};
const sameMerchantVariants = (before: MethodConfiguration, after: MethodConfiguration) => {
  const variants = new Set(after.merchantVariants);
  const previous = before.merchantVariants ?? [];
  return variants.size === previous.length && previous.every((variant) => variants.has(variant));
};
const methodChanges = (previous: MethodConfiguration | undefined, next: MethodConfiguration) => {
  const { method: m } = next;
  const changes: string[] = [];
  if (previous === undefined || previous.method.enabled !== m.enabled) {
    changes.push(m.enabled ? 'ENABLED' : 'DISABLED');
  }
  if (previous === undefined || !sameTariffs(previous.tariffs, next.tariffs)) {
    changes.push('TARIFFS');
    const before = previous?.tariffs.filter((t) => t.audience === 'B2B') ?? [];
    const after = next.tariffs.filter((t) => t.audience === 'B2B');
    if (!sameTariffs(before, after)) {
      changes.push(after.length === 0 ? 'B2B_REMOVED' : 'B2B_CHANGED');
    }
  }
  if (
    previous === undefined ||
    !sameMethod({ ...previous.method, revision: m.revision }, m) ||
    !sameMerchantVariants(previous, next) ||
    previous.requiresPhone !== next.requiresPhone
  ) {
    changes.push('CONDITIONS');
  }
  if (previous?.shortName !== next.shortName || previous.language !== next.language) {
    changes.push('PRESENTATION');
  }
  return changes;
};
const providerChanges = (previous: ProviderConfiguration | undefined, route: ProviderRoute) => {
  const changes: string[] = [];
  if (previous?.route.enabled !== route.enabled) {
    changes.push(route.enabled ? 'ROUTE_ENABLED' : 'ROUTE_DISABLED');
  }
  if (previous !== undefined) {
    for (const [field, category] of [
      ['environment', 'ENVIRONMENT'],
      ['path', 'PATH'],
      ['routeRef', 'ROUTE_REFERENCE'],
      ['validUntil', 'VALIDITY'],
      ['symmyAvailable', 'SYMMY_AVAILABILITY'],
    ] as const) {
      if (previous.route[field] !== route[field]) {
        changes.push(category);
      }
    }
  }
  if (previous?.route.accountRef !== route.accountRef) {
    changes.push('ACCOUNT');
  }
  if (previous?.route.credentialRef !== route.credentialRef) {
    changes.push('CREDENTIAL_REFERENCE');
  }
  return changes;
};
const retainRevisions = (
  state: Configuration,
  previous: MethodConfiguration | undefined,
  next: MethodConfiguration,
) => {
  // Keep the last issued revision for removed tariffs outside the writable method payload.
  const retiredTariffs = (state.retiredTariffs ?? []).filter(
    (t) => t.methodRef !== next.method.methodRef || !next.tariffs.some((p) => p.tariffId === t.tariffId),
  );
  for (const t of previous?.tariffs ?? []) {
    if (!next.tariffs.some((p) => p.tariffId === t.tariffId)) {
      retiredTariffs.push({ methodRef: next.method.methodRef, revision: t.revision, tariffId: t.tariffId });
    }
  }
  return retiredTariffs;
};
export const configureDelivery = Effect.fn('Delivery.configure')(function* configureDelivery(
  state: Configuration,
  scope: ConfigurationScope,
  change: Change,
) {
  const { configuration: next, expectedRevision } = change;
  if (change.legalEntityId !== scope.legalEntityId) {
    return yield* invalidConfiguration();
  }
  if ('route' in next) {
    const { route } = next;
    const target = yield* encodeKey([
      route.methodRef,
      route.marketId,
      route.storefrontId,
      route.channel,
      route.country,
      route.family,
    ]).pipe(Effect.mapError(invalidConfiguration));
    const previous = state.providers.find((p) => sameBinding(p.route, route));
    if (!revisionMatches(previous?.revision, next.revision, expectedRevision)) {
      return yield* conflict();
    }
    const providers = [
      ...state.providers.filter((p) => p !== previous),
      { ...next, route: { ...route, revision: String(next.revision) } },
    ];
    if (
      !sameScope(scope, route) ||
      !state.methods.some((m) => matchesMethod(route, m)) ||
      !validProviderRoutes(providers.map((p) => p.route))
    ) {
      return yield* invalidConfiguration();
    }
    const changes = providerChanges(previous, route);
    return { changes, state: { ...state, providers }, target };
  }
  const { method: m } = next;
  const previous = state.methods.find((p) => p.method.methodRef === m.methodRef);
  if (!revisionMatches(previous?.revision, next.revision, expectedRevision)) {
    return yield* conflict();
  }
  if (!validMethod(state, scope, next, previous)) {
    return yield* invalidConfiguration();
  }
  const changes = methodChanges(previous, next);
  // The chosen tariff is independently revisioned in the offer, including its audience.
  const termsChanged = changes.some((c) => c === 'ENABLED' || c === 'DISABLED' || c === 'CONDITIONS');
  // The owner supplies a monotonic proof revision even when a client replays old terms.
  const revision = termsChanged || previous === undefined ? String(next.revision) : previous.method.revision;
  const saved = { ...next, method: { ...m, revision } };
  const methods =
    previous === undefined
      ? [...state.methods, saved]
      : state.methods.map((item) => (item === previous ? saved : item));
  const retiredTariffs = retainRevisions(state, previous, next);
  return {
    changes,
    state: { ...state, methods, retiredTariffs },
    target: m.methodRef,
  };
});

export const safeObservation = Effect.fn('Delivery.safeObservation')(function* safeObservation(
  state: Configuration,
  observation: ProviderHealthObservation,
) {
  const { correlationRef, observedAt, operation, route } = observation;
  const configured = state.providers.find((p) => sameProviderRoute(p.route, route));
  if (
    configured === undefined ||
    !currentProviderRoute(configured.route, operation, observedAt) ||
    !state.methods.some(
      (m) =>
        m.method.enabled &&
        m.method.state === 'CURRENT' &&
        m.method.validUntil > observedAt &&
        matchesMethod(configured.route, m),
    ) ||
    observation.validUntil <= observedAt ||
    correlationRef === route.credentialRef
  ) {
    return yield* invalidConfiguration();
  }
  return {
    ...observation,
    origin: safeOrigin(route, observation.origin),
    route: { ...configured.route, credentialRef: 'withheld' },
    validUntil: Math.min(configured.route.validUntil, observation.validUntil),
  };
});
