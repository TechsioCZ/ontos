import { loadActiveApplicationComposition } from '@app/core-runtime';
import { ActiveApplicationCompositionService } from '@app/core-runtime/outbox/worker';
import { CartTenantIdSchema } from '@app/commerce-cart-contracts/resources/cart';
import { Config, DateTime, Duration, Effect, Exit, Fiber, Layer, Option, Schedule, Schema } from 'effect';

import { CartSweepActions } from './sweep-actions.ts';
import { inSweepLogContext } from './request-identity-seam.ts';

/*
 * The inactivity sweep's loop (#1978): the module's own loop in its worker process, on the precedent of the Channel
 * Publication refresh scheduler; the platform has no scheduler. For every Tenant the deployment enrolls it lists the Legal
 * Entities that hold an OPEN Cart and runs the registered `commerce.cart.sweep-inactive-carts` Action for each under the
 * Tenant's enrolled sweep workload, bound to that Legal Entity by Core. The deployment names Tenants only; the enrollment
 * is Tenant-wide, and a Tenant that is not enrolled is refused by Core. It decides nothing itself: the Action closes the
 * Carts that reached their boundary and Privacy decides what becomes of their content. It is off unless the deployment
 * turns it on, and runs only for the approved release of this build. Every reason for doing nothing is logged, because
 * `/ready` does not cover a maintenance loop.
 */

const MODULE_ID = 'commerce.cart';
/** One slot is one tick: two replicas in one slot state one key, so the Action's own record makes it once. */
export const SWEEP_TICK_MS = Duration.toMillis(Duration.minutes(15));
/** The most runs of the Action for one Legal Entity in one tick; a deeper backlog continues in the next tick. */
export const SWEEP_MAX_ROUNDS = 5;
/** `true` turns the sweep on; anything else, or no value, leaves it off. */
export const ENABLED_VARIABLE = 'ONTOS_COMMERCE_CART_SWEEP_ENABLED';
/** The Tenants the deployment enrolls for the sweep, as a JSON array of Tenant ids. It names no secret. */
export const TENANTS_VARIABLE = 'ONTOS_COMMERCE_CART_SWEEP_TENANTS';

const TenantsSchema = Schema.Array(CartTenantIdSchema).pipe(Schema.fromJsonString);

interface Deployment {
  readonly appId: string;
  readonly buildMarker: string;
}

/** A variable as the deployment states it: absent, empty or a `${...}` reference the platform left counts as unset. */
const statedConfig = (variable: string) =>
  Config.option(Config.String(variable)).pipe(
    Config.map(Option.filter((value) => value !== '' && !value.startsWith('${'))),
  );

/** Runs the effect in a child fiber and logs how it ended, a defect included, so it ends neither the loop nor a Tenant. */
const contained = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
  message: string,
) =>
  effect.pipe(
    Effect.forkChild,
    Effect.flatMap(Fiber.await),
    Effect.flatMap(
      Exit.match({
        onFailure: (cause) => Effect.logWarning(message, cause),
        onSuccess: () => Effect.void,
      }),
    ),
  );

/**
 * The idempotency key of one Tenant, Legal Entity and time slot. A repeat inside the slot (the batch was full) is another
 * run of the Action and states its own round, so that the Action's record of the first run is not replayed for it.
 */
export const sweepKeyOf = (tenantId: string, legalEntityId: string, slot: number, round = 0) =>
  ['commerce.cart.sweep', tenantId, legalEntityId, String(slot), ...(round === 0 ? [] : [String(round)])].join(':');

/** One run of the Action per round: a full batch (`more`) is run again under the next round's own key, up to the bound. */
const sweepRounds = (
  actions: typeof CartSweepActions.Service,
  run: { readonly legalEntityId: string; readonly slot: number; readonly tenantId: string },
  round: number,
): ReturnType<typeof actions.sweep> =>
  actions
    .sweep({
      idempotencyKey: sweepKeyOf(run.tenantId, run.legalEntityId, run.slot, round),
      legalEntityId: run.legalEntityId,
      tenantId: run.tenantId,
    })
    .pipe(
      Effect.tap((result) => Effect.logInfo('commerce.cart.sweep.legal-entity', { ...result, round })),
      // `more` means the batch was full; the next tick continues where the bounded rounds stop.
      Effect.flatMap((result) =>
        result.more && round + 1 < SWEEP_MAX_ROUNDS ? sweepRounds(actions, run, round + 1) : Effect.succeed(result),
      ),
    );

const sweepLegalEntity = Effect.fn('CartSweepScheduler.legalEntity')(function* sweepLegalEntity(
  tenantId: string,
  legalEntityId: string,
  slot: number,
) {
  yield* sweepRounds(yield* CartSweepActions, { legalEntityId, slot, tenantId }, 0);
});

const sweepTenant = Effect.fn('CartSweepScheduler.tenant')(function* sweepTenant(tenantId: string, slot: number) {
  const actions = yield* CartSweepActions;
  const enrolled = yield* actions.enrolled(tenantId).pipe(Effect.exit);
  if (Exit.isFailure(enrolled)) {
    yield* Effect.logWarning('commerce.cart.sweep.tenant-not-enrolled');
    return 'TENANT_NOT_ENROLLED' as const;
  }
  const legalEntityIds = yield* actions.legalEntitiesWithOpenCarts(tenantId);
  // Each Legal Entity is its own failure domain: a refusal or an outage for one does not skip the others.
  yield* Effect.forEach(
    legalEntityIds,
    (legalEntityId) =>
      contained(sweepLegalEntity(tenantId, legalEntityId, slot), 'The sweep of a Legal Entity did not complete').pipe(
        inSweepLogContext({ legalEntityId, tenantId }),
      ),
    { concurrency: 1, discard: true },
  );
  return 'SWEPT' as const;
});

/** Says why a tick did nothing, so a deployment that sweeps nothing is never silent. */
const idle = <const Outcome extends string>(outcome: Outcome, message: string) =>
  Effect.logWarning(message).pipe(Effect.as(outcome));

/** One tick. Off, unnamed or not the approved release of this build, it sweeps nothing and says why. */
export const sweepTick = Effect.fn('CartSweepScheduler.tick')(function* sweepTick(deployment: Deployment) {
  const enabled = yield* statedConfig(ENABLED_VARIABLE);
  if (Option.isNone(enabled) || enabled.value !== 'true') {
    return yield* idle('DISABLED', `The inactivity sweep is off: ${ENABLED_VARIABLE} is not true`);
  }
  const named = yield* statedConfig(TENANTS_VARIABLE);
  if (Option.isNone(named)) {
    return yield* idle('NOT_CONFIGURED', `The inactivity sweep is off: ${TENANTS_VARIABLE} names no Tenants`);
  }
  const authority = yield* ActiveApplicationCompositionService;
  const { composition } = yield* loadActiveApplicationComposition(authority);
  const approved = composition.modules.find(({ moduleId }) => moduleId === MODULE_ID);
  if (
    approved === undefined ||
    approved.deployment.appId !== deployment.appId ||
    approved.deployment.buildMarker !== deployment.buildMarker
  ) {
    return yield* idle('RELEASE_NOT_APPROVED', 'The inactivity sweep is held: this build is not the approved release');
  }
  const tenantIds = yield* Schema.decodeEffect(TenantsSchema)(named.value);
  const slot = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / SWEEP_TICK_MS);
  yield* Effect.forEach(
    tenantIds,
    (tenantId) =>
      contained(sweepTenant(tenantId, slot), 'A Tenant could not be swept').pipe(inSweepLogContext({ tenantId })),
    { concurrency: 1, discard: true },
  );
  return 'TICKED' as const;
});

/** The loop: one tick per interval for the lifetime of the worker's scope; a failed tick is logged and repeated. */
export const cartSweepSchedulerLive = (deployment: Deployment) =>
  Layer.effectDiscard(
    contained(sweepTick(deployment), 'An inactivity sweep tick failed').pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(SWEEP_TICK_MS))),
      Effect.delay(Duration.millis(SWEEP_TICK_MS)),
      Effect.forkScoped,
    ),
  );
