import { Clock, Duration, Effect, Option } from 'effect';
import type { ProjectionStatus } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import type { ConfigurationOwner } from './configuration.mts';
import { inScope, knownRuns, servesAgain } from './projection.mts';
import type { ProjectionOperator, ProjectionTuple } from './projection.mts';
import { check, record } from './report.mts';
import { refusalFields } from './seed.mts';

const phase = 'storefront';
const interval = Duration.seconds(2);

const hasServingLane = (slice: ProjectionStatus['slices'][number]) =>
  slice.lanes.some((lane) => lane.laneId === slice.servingLaneId && lane.state === 'SERVING');

interface BusinessProjection {
  readonly operator: ProjectionOperator;
  readonly owner: Pick<ConfigurationOwner, 'current' | 'save' | 'validate' | 'activate'>;
  readonly tenantId: string;
  readonly timeout: Duration.Duration;
  readonly tuple: ProjectionTuple;
}
const ensureConfiguration = (input: BusinessProjection) =>
  Effect.gen(function* configure() {
    const { owner, tuple } = input;
    const scoped = (scope: { languageTag: string; storefrontAppId: string; tenantId: string }) =>
      scope.tenantId === input.tenantId &&
      scope.storefrontAppId === tuple.storefrontAppId &&
      scope.languageTag === tuple.languageTag;
    const blocked = (expected: string) =>
      record(check(phase, 'business: active search configuration', 'BLOCKED', { expected, fields: { ...tuple } })).pipe(
        Effect.as(0),
      );
    const view = yield* owner.current;
    if (!scoped(view.scope)) {
      return yield* blocked('configuration for this tenant, storefront and language');
    }
    if (!('activationId' in view)) {
      if (view.draftVersion !== 0) {
        return yield* blocked('an active configuration or an untouched tenant draft head');
      }
      // Only explicit business provisioning reaches here. Pin the initial defaults without overriding any option.
      const target = { kind: 'STOREFRONT', storefrontAppId: tuple.storefrontAppId } as const;
      const saved = yield* owner.save({ expectedDraftVersion: 0, options: [], target }, 'business initial defaults');
      if (saved.draftVersion !== 1) {
        return yield* blocked('the first draft revision');
      }
      const { revisionId } = saved;
      const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(input.timeout);
      for (;;) {
        const validation = yield* owner.validate(
          { expectedGeneration: 0, revisionId, target },
          'business validate initial defaults',
        );
        if (validation.revisionId !== revisionId || validation.observedGeneration !== 0) {
          return yield* blocked('validation of the saved initial revision at generation zero');
        }
        const retryable =
          validation.problems.length > 0 &&
          validation.problems.every((problem) => problem === 'GROUP_GENERATION_REQUIRED');
        if (validation.outcome === 'READY') {
          const head = yield* owner.current;
          if (!scoped(head.scope) || head.generation !== 0 || head.draftVersion !== saved.draftVersion) {
            return yield* blocked('unchanged initial draft and generation');
          }
          const activated = yield* owner.activate(
            {
              expectedGeneration: 0,
              operation: { kind: 'ACTIVATE', revisionId, validationId: validation.validationId },
              storefrontAppId: tuple.storefrontAppId,
            },
            'business activate initial defaults',
          );
          const after = yield* owner.current;
          const confirmed = () =>
            scoped(after.scope) &&
            'activationId' in after &&
            after.activationId === activated.activationId &&
            after.generation === 1 &&
            activated.generation === 1 &&
            after.revisionId === revisionId &&
            activated.revisionId === revisionId;
          if (!confirmed()) {
            return yield* blocked('confirmed activation of the saved initial revision');
          }
          return after.generation;
        }
        if (!retryable || (yield* Clock.currentTimeMillis) + Duration.toMillis(interval) >= deadline) {
          return yield* blocked(`initial defaults ready: ${validation.problems.join(',')}`);
        }
        yield* Effect.sleep(interval);
      }
    }
    return view.generation;
  });

// Status exposes neither request ids nor buyer identities. Observe the tuple's serving transition;
// only the signed-in buyer probes can establish which companies actually see the published offers.
export const prepareBusinessProjection = (input: BusinessProjection) =>
  Effect.gen(function* prepare() {
    const { operator, tuple } = input;
    const matches = inScope({ kind: 'tuple', tuple });
    const live = (status: ProjectionStatus) =>
      status.slices.filter((slice) => matches(slice) && slice.state !== 'RETIRED');
    const observe = (ready: (status: ProjectionStatus) => boolean) =>
      Effect.gen(function* poll() {
        const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(input.timeout);
        for (;;) {
          const status = yield* operator.status;
          if (ready(status)) {
            return Option.some(status);
          }
          if ((yield* Clock.currentTimeMillis) + Duration.toMillis(interval) >= deadline) {
            return Option.none();
          }
          yield* Effect.sleep(interval);
        }
      });
    const enrollId = yield* operator.request('ENROLL', 'business enroll');
    // First activation itself requires an ACTIVE slice. Do not require a configuration before enrollment.
    const initial = yield* observe((status) => live(status).some((slice) => slice.state === 'ACTIVE'));
    yield* record(
      check(phase, 'business: ACTIVE tuple after ENROLL', Option.isSome(initial) ? 'PASS' : 'FAIL', {
        fields: { requestId: enrollId, ...tuple },
      }),
    );
    if (Option.isNone(initial)) {
      return false;
    }
    const generation = yield* ensureConfiguration(input);
    if (!generation) {
      return false;
    }
    const baseline = yield* operator.status;
    const original = live(baseline);
    if (!original.some((slice) => slice.state === 'ACTIVE')) {
      yield* record(check(phase, 'business: pre-rebuild ACTIVE tuple', 'FAIL', { fields: { ...tuple } }));
      return false;
    }
    const before = new Set([...knownRuns(initial.value), ...knownRuns(baseline)]);
    const requestId = yield* operator.request('REBUILD', 'business rebuild');
    const rebuilt = yield* observe((status) => {
      const slices = live(status);
      const ids = new Set(slices.map((slice) => slice.sliceId));
      return (
        original.every((slice) => ids.has(slice.sliceId)) &&
        slices.every((slice) => servesAgain(slice, before) && hasServingLane(slice))
      );
    });
    yield* record(
      check(phase, 'business: fresh serving runs after REBUILD', Option.isSome(rebuilt) ? 'PASS' : 'FAIL', {
        fields: { ...tuple, generation, requestId },
      }),
    );
    return Option.isSome(rebuilt);
  }).pipe(
    Effect.matchEffect({
      onFailure: (error) =>
        record(
          check(phase, 'business: projection authority and status', 'FAIL', {
            fields: { ...refusalFields(error), step: error.outcome.step },
          }),
        ).pipe(Effect.as(false)),
      onSuccess: Effect.succeed,
    }),
  );
