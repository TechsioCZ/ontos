import type { ConfigureMethodPayload } from '../../shared/actions/configure-method.ts';
import type { ConfigureProviderPayload } from '../../shared/actions/configure-provider.ts';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, desc, eq } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { ConfigurationSchema } from '../../shared/domain/configuration.ts';
import { ProviderHealthObservationSchema } from '../../shared/domain/provider.ts';
import type { ProviderHealthObservation } from '../../shared/domain/provider.ts';
import { configurationAudit, configurations, observations, serviceDecisions } from '../db/schema.ts';
import { configureDelivery, invalidConfiguration, safeObservation } from '../domain/configuration.ts';
import type { Change, ConfigurationScope } from '../domain/configuration.ts';
import { ProviderEvidenceSchema, providerHealthResult } from '../domain/provider-mapping.ts';
import type { ProviderCheck } from '../domain/provider-mapping.ts';
import { sameProviderRoute, reduceProviderAlerts } from '../domain/provider.ts';

import { DeliveryConfigurationUnavailable } from '../../shared/domain/configuration-unavailable.ts';

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new DeliveryConfigurationUnavailable({
      code: 'delivery_configuration_unavailable',
      reason: 'Delivery configuration is unavailable.',
    }),
    'cause',
    { value: cause },
  );
const empty = { methods: [], providers: [] };
const predicate = (scope: ConfigurationScope) =>
  and(eq(configurations.tenantId, scope.tenantId), eq(configurations.legalEntityId, scope.legalEntityId));
export const deliveryConfigurationForTransaction = (transaction: ScopedTransactionExecutor) => {
  const trusted = Effect.suspend(() => {
    const { legalEntityId, tenantId } = transaction.scope;
    return legalEntityId === undefined ? Effect.fail(unavailable()) : Effect.succeed({ legalEntityId, tenantId });
  });
  const load = Effect.fn('Delivery.load')(function* load(scope: ConfigurationScope, lock: boolean) {
    const query = transaction.select().from(configurations).where(predicate(scope));
    const [row] = yield* (lock ? query.for('update') : query).pipe(Effect.mapError(unavailable));
    return row === undefined
      ? empty
      : yield* Schema.decodeUnknownEffect(ConfigurationSchema)(row.state).pipe(Effect.mapError(unavailable));
  });
  const current = Effect.fn('Delivery.current')(function* current(requested?: ConfigurationScope) {
    const scope = yield* trusted;
    if (
      requested !== undefined &&
      (requested.tenantId !== scope.tenantId || requested.legalEntityId !== scope.legalEntityId)
    ) {
      return yield* invalidConfiguration();
    }
    return yield* load(scope, false);
  });
  const configure = Effect.fn('Delivery.save')(function* configure(change: Change, actor: string, invocation: string) {
    const scope = yield* trusted;
    // The scope row also serializes first inserts and cross-method route uniqueness checks.
    yield* transaction
      .insert(configurations)
      .values({ ...scope, state: empty })
      .onConflictDoNothing()
      .pipe(Effect.mapError(unavailable));
    const state = yield* load(scope, true);
    const update = yield* configureDelivery(state, scope, change);
    yield* transaction
      .update(configurations)
      .set({ state: update.state })
      .where(predicate(scope))
      .pipe(Effect.mapError(unavailable));
    const { revision } = change.configuration;
    yield* transaction
      .insert(configurationAudit)
      .values({
        ...scope,
        actor,
        changes: update.changes,
        invocation,
        previous: change.expectedRevision,
        revision,
        target: update.target,
      })
      .pipe(Effect.mapError(unavailable));
    return { revision };
  });
  const observe = Effect.fn('Delivery.observe')(function* observe(input: ProviderHealthObservation) {
    const scope = yield* trusted;
    const observation = yield* Schema.decodeUnknownEffect(ProviderHealthObservationSchema)(input).pipe(
      Effect.mapError(invalidConfiguration),
    );
    if (observation.route.tenantId !== scope.tenantId || observation.route.legalEntityId !== scope.legalEntityId) {
      return yield* invalidConfiguration();
    }
    const state = yield* load(scope, true);
    const safe = yield* safeObservation(state, observation);
    return yield* transaction
      .insert(observations)
      .values({ ...scope, observation: safe })
      .pipe(Effect.mapError(unavailable), Effect.asVoid);
  });
  // A scoped adapter records the normalized result after transport, outside customer Read transactions.
  const recordProviderResult = Effect.fn('Delivery.recordProviderResult')(function* recordProviderResult(
    check: ProviderCheck,
    evidence: typeof ProviderEvidenceSchema.Type,
    correlationRef: string,
    origin: ProviderHealthObservation['origin'] = 'UNKNOWN',
  ) {
    const { observation, result } = providerHealthResult(check, evidence, correlationRef, origin);
    if (observation !== undefined) {
      yield* observe(observation);
    }
    if (
      check.operation === 'SERVICE' &&
      Schema.is(ProviderEvidenceSchema)(evidence) &&
      /^offer:[a-f0-9]{64}$/u.test(check.targetRef) &&
      result.status !== 'UNVERIFIED' &&
      result.status !== 'STALE' &&
      result.status !== 'CONFIGURATION' &&
      sameProviderRoute(check.route, evidence.route) &&
      evidence.operation === check.operation &&
      evidence.targetRef === check.targetRef
    ) {
      const scope = yield* trusted;
      const state = yield* load(scope, true);
      const configured = state.providers.find((p) => sameProviderRoute(p.route, check.route));
      if (configured === undefined || !configured.route.enabled) {
        return yield* invalidConfiguration();
      }
      yield* transaction
        .insert(serviceDecisions)
        .values({
          ...scope,
          observedAt: DateTime.toDateUtc(DateTime.makeUnsafe(evidence.observedAt)),
          revision: evidence.revision,
          routeRef: check.route.routeRef,
          routeRevision: check.route.revision,
          status: result.status,
          targetRef: check.targetRef,
          validUntil: DateTime.toDateUtc(
            DateTime.makeUnsafe(
              Math.min(configured.route.validUntil, 'validUntil' in result ? result.validUntil : evidence.validUntil),
            ),
          ),
        })
        .pipe(Effect.mapError(unavailable));
    }
    return result;
  });
  const serviceDecision = Effect.fn('Delivery.serviceDecision')(function* serviceDecision(
    targetRef: string,
    routeRef: string,
    routeRevision: string,
  ) {
    const scope = yield* trusted;
    const rows = yield* transaction
      .select()
      .from(serviceDecisions)
      .where(
        and(
          eq(serviceDecisions.tenantId, scope.tenantId),
          eq(serviceDecisions.legalEntityId, scope.legalEntityId),
          eq(serviceDecisions.targetRef, targetRef),
          eq(serviceDecisions.routeRef, routeRef),
          eq(serviceDecisions.routeRevision, routeRevision),
        ),
      )
      .orderBy(desc(serviceDecisions.observedAt))
      .limit(2)
      .pipe(Effect.mapError(unavailable));
    const [latest, prior] = rows;
    return latest === undefined || latest.observedAt.getTime() === prior?.observedAt.getTime() ? undefined : latest;
  });
  const health = Effect.fn('Delivery.health')(function* health() {
    const scope = yield* trusted;
    const rows = yield* transaction
      .select()
      .from(observations)
      .where(and(eq(observations.tenantId, scope.tenantId), eq(observations.legalEntityId, scope.legalEntityId)))
      .pipe(Effect.mapError(unavailable));
    return {
      alerts: reduceProviderAlerts(
        rows.map((r) => r.observation),
        scope,
      ),
    };
  });
  const configureMethod = (change: ConfigureMethodPayload, actor: string, invocation: string) =>
    'route' in change.configuration ? Effect.fail(invalidConfiguration()) : configure(change, actor, invocation);
  const configureProvider = (change: ConfigureProviderPayload, actor: string, invocation: string) =>
    'method' in change.configuration ? Effect.fail(invalidConfiguration()) : configure(change, actor, invocation);
  return { configureMethod, configureProvider, current, health, recordProviderResult, serviceDecision };
};
