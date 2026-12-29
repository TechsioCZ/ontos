import {
  ActionPermissionDenied,
  ActionRuntime,
  ModuleStateDeniedError,
  OperationContextDenied,
  SystemPrincipalContextDeniedError,
  SystemPrincipalContextResolver,
} from '@app/core-runtime';
import { Context, Duration, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { SweepInactiveCartsResultSchema } from '../../shared/actions/sweep-inactive-carts.ts';
import { CartDatabase, legalEntitiesWithOpenCarts } from '../database/client.ts';
import { sweepInactiveCartsAction } from '../actions/sweep-inactive-carts.action.ts';
import { CartSweepUnavailable } from './cart-sweep-unavailable.ts';
import { inactivitySweepWorkload } from './system-workloads.ts';

/** How long one run of the sweep Action may take before it counts as unanswered; a repeat carries the same key. */
const ACTION_TIMEOUT = Duration.seconds(60);

const isRefusal = Schema.is(
  Schema.Union([
    ActionPermissionDenied,
    ModuleStateDeniedError,
    OperationContextDenied,
    SystemPrincipalContextDeniedError,
  ]),
);

export interface CartSweepRun {
  /** The name of the occasion, the same for every repeat of it. */
  readonly idempotencyKey: string;
  readonly legalEntityId: string;
  readonly tenantId: string;
}

export type CartSweepResult = typeof SweepInactiveCartsResultSchema.Type;

/** The one way the Cart's worker process runs the sweep: through the registered Action, never the service. */
export class CartSweepActions extends Context.Service<
  CartSweepActions,
  {
    /** Whether the Tenant's enrolled system Principal of the sweep workload stands now. */
    readonly enrolled: (tenantId: string) => Effect.Effect<void, CartSweepUnavailable>;
    /** The Legal Entities of the Tenant that hold an OPEN Cart, read under the Tenant alone. */
    readonly legalEntitiesWithOpenCarts: (tenantId: string) => Effect.Effect<readonly string[], CartSweepUnavailable>;
    /** The Action's lifecycle service draws its invocation ids from `SecureRandom`, which the worker host provides. */
    readonly sweep: (
      run: CartSweepRun,
    ) => Effect.Effect<CartSweepResult, CartSweepUnavailable, SecureRandom.SecureRandom>;
  }
>()('@app/commerce-cart/sweep/sweep-actions/CartSweepActions') {}

const unavailable = (failure: { readonly _tag: string }) =>
  new CartSweepUnavailable({ failure: failure._tag, refused: isRefusal(failure) });

export const CartSweepActionsLive = Layer.effect(
  CartSweepActions,
  Effect.gen(function* makeCartSweepActions() {
    const actions = yield* ActionRuntime;
    const principals = yield* SystemPrincipalContextResolver;
    const crypto = yield* SecureRandom.SecureRandom;
    const database = yield* CartDatabase;

    /** The Tenant's enrolled sweep Principal, bound to the one Legal Entity the run is for when it names one. */
    const principalOf = Effect.fn('CartSweepActions.principal')(function* principalOf(
      tenantId: string,
      legalEntityId?: string,
    ) {
      const runReference = yield* crypto.uuidV4().pipe(Effect.orDie);
      const enrolled = { registration: inactivitySweepWorkload, runReference, tenantId };
      return yield* principals
        .resolveEnrolled(legalEntityId === undefined ? enrolled : { ...enrolled, legalEntityId })
        .pipe(Effect.mapError(unavailable));
    });

    return {
      enrolled: (tenantId) => principalOf(tenantId).pipe(Effect.asVoid),
      legalEntitiesWithOpenCarts: (tenantId) =>
        legalEntitiesWithOpenCarts(database, tenantId).pipe(
          Effect.mapError((failure) => new CartSweepUnavailable({ failure: failure._tag, refused: false })),
        ),
      sweep: Effect.fn('CartSweepActions.sweep')(function* sweep({ idempotencyKey, legalEntityId, tenantId }) {
        const { correlationId, principal } = yield* Effect.all(
          { correlationId: crypto.uuidV4().pipe(Effect.orDie), principal: principalOf(tenantId, legalEntityId) },
          { concurrency: 2 },
        );
        const result = yield* actions
          .runAction({
            payload: {},
            principal,
            registration: sweepInactiveCartsAction,
            transport: { correlationId, idempotencyKey },
          })
          .pipe(Effect.timeout(ACTION_TIMEOUT), Effect.mapError(unavailable));
        return yield* Schema.decodeUnknownEffect(SweepInactiveCartsResultSchema)(result).pipe(Effect.orDie);
      }),
    };
  }),
);
