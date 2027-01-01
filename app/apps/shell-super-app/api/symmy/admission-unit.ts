import type {
  SymmyRouteContextRequestSchema,
  SymmyRouteContextResponseSchema,
} from '@app/symmy-integration/api/symmy-route-context';
import { Clock, Context, Duration, Effect, Option, Ref, Semaphore } from 'effect';

import type { SymmyRouteScopeProof } from '../auth/gateway-symmy-route-scope.ts';

type RouteRequest = typeof SymmyRouteContextRequestSchema.Encoded;

/** A route the owner resolved for this caller, and when. Its proof mints assertions; it is never one itself. */
interface ProvenRoute {
  readonly proof: SymmyRouteScopeProof;
  readonly provedAt: number;
  readonly route: typeof SymmyRouteContextResponseSchema.Type;
}
interface SelectedRoute {
  readonly proven: ProvenRoute;
  readonly request: RouteRequest;
}

/**
 * The route one admission unit selected last, which its owner reads are proved with. The units of one request run
 * at once under one admission, so each has its own: a unit never reads under the route, or the replay key, another
 * unit selected. None outside a unit.
 */
interface AdmissionUnit {
  /** A proof may serve further calls. False proves the route with its owner for every call. */
  readonly reusesProofs: boolean;
  readonly selected: Ref.Ref<Option.Option<SelectedRoute>>;
}
const SymmyAdmissionUnit = Context.Reference<Option.Option<AdmissionUnit>>(
  '@app/shell-super-app/api/symmy/admission-unit/SymmyAdmissionUnit',
  { defaultValue: () => Option.none() },
);
const asUnit =
  (reusesProofs: boolean) =>
  <A, E, R>(run: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Ref.make(Option.none<SelectedRoute>()).pipe(
      Effect.flatMap((selected) =>
        run.pipe(Effect.updateService(SymmyAdmissionUnit, () => Option.some({ reusesProofs, selected }))),
      ),
    );

/** Runs `admit` as one admission unit: the routes it selects are its own. */
export const asSymmyAdmissionUnit = asUnit(true);

/**
 * Runs work that goes on beside or after its request, such as a storefront copy: the routes it selects are its own,
 * and every call proves its route with the owner. Its writes end in an owner that knows nothing of the route, so no
 * locked route check follows them: a proof of an earlier call would keep them going after the route was retired.
 */
export const asSymmyBackgroundRun = asUnit(false);

/** Whether this runs in such a background run. */
export const inSymmyBackgroundRun = SymmyAdmissionUnit.pipe(
  Effect.map((unit) => Option.isSome(unit) && !unit.value.reusesProofs),
);

/**
 * How long a proven route may mint further assertions of the request it was proved for: the HTTP budget of that
 * request. It is far below the 300 s an assertion minted right after the proof lives.
 */
const PROVEN_ROUTE_LIFETIME = Duration.seconds(30);

/**
 * The routes a products, customers, price or price list job is admitted under. While such a route is enrolled its
 * owner answers the same context for every idempotency key; only a retired one answers a key's saved job, and then
 * names that key's digest. A stock, group or membership route answers a saved key first, so its context is per key.
 * Only these are shared between units, because the admission each unit ends in checks their revision again. A read
 * route a unit borrows (the price lists of a price unit) is not checked there, so every unit proves it itself.
 */
const keyIndependentRoutes: ReadonlySet<RouteRequest['routeKey']> = new Set([
  'customersBatch',
  'priceListPricesBatch',
  'priceListsBatchUpsert',
  'productsBatch',
]);
const sharesContext = ({ code, routeKey }: RouteRequest): boolean =>
  code === undefined && keyIndependentRoutes.has(routeKey);

/** What the units of one request know of a route: nothing yet, its enrollment, or that each key has its own answer. */
type SharedRoute =
  | { readonly kind: 'enrolled'; readonly proven: ProvenRoute }
  | { readonly kind: 'per_key' }
  | { readonly kind: 'unknown' };
interface SharedRouteSlot {
  readonly gate: Semaphore.Semaphore;
  readonly known: Ref.Ref<SharedRoute>;
}

const isCurrent = (proven: ProvenRoute) =>
  Clock.currentTimeMillis.pipe(Effect.map((now) => now - proven.provedAt < Duration.toMillis(PROVEN_ROUTE_LIFETIME)));

/**
 * The proven routes of one admitted caller, kept for the units of its request only. `prove` resolves a route with
 * the owner under the credential of the call that needs it. What a unit reuses is the proof, never an assertion:
 * every assertion is still minted by the issuer, which checks the caller, its workload, the company and the release
 * again, and the owner admission checks the route revision under its lock. Outside a unit, and in a background run,
 * nothing is reused.
 */
export const symmyProvenRoutes = () => {
  const sharedSelection = Ref.makeUnsafe(Option.none<SelectedRoute>());
  const slots = new Map<RouteRequest['routeKey'], SharedRouteSlot>();
  const slotOf = (routeKey: RouteRequest['routeKey']): SharedRouteSlot => {
    const held = slots.get(routeKey);
    if (held !== undefined) {
      return held;
    }
    const slot = { gate: Semaphore.makeUnsafe(1), known: Ref.makeUnsafe<SharedRoute>({ kind: 'unknown' }) };
    slots.set(routeKey, slot);
    return slot;
  };
  const reusesProofs = SymmyAdmissionUnit.pipe(Effect.map((unit) => Option.isSome(unit) && unit.value.reusesProofs));
  type Prove<E, R> = Effect.Effect<Omit<ProvenRoute, 'provedAt'>, E, R>;
  /** Dated before the owner is asked, so the proof is never taken for younger than it is. */
  const proveNow = <E, R>(prove: Prove<E, R>) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((provedAt) => prove.pipe(Effect.map((proven): ProvenRoute => ({ ...proven, provedAt })))),
    );
  /** The enrollment another unit proved, or none when this unit must ask for its own key. */
  const enrolled = Effect.fn('SymmyProvenRoutes.enrolled')(function* enrolled({ known }: SharedRouteSlot) {
    const shared = yield* Ref.get(known);
    return shared.kind === 'enrolled' && (yield* isCurrent(shared.proven)) ? Option.some(shared.proven) : Option.none();
  });
  const provenFor = Effect.fn('SymmyProvenRoutes.provenFor')(function* provenFor<E, R>(
    request: RouteRequest,
    prove: Prove<E, R>,
  ) {
    if (!(yield* reusesProofs) || !sharesContext(request)) {
      return yield* proveNow(prove);
    }
    const slot = slotOf(request.routeKey);
    const known = yield* enrolled(slot);
    if (Option.isSome(known)) {
      return known.value;
    }
    // The first unit asks and the others wait for what it learns. An answer naming a saved key is that unit's own.
    const led = yield* Semaphore.withPermits(
      slot.gate,
      1,
    )(
      Effect.gen(function* leadUnits() {
        if ((yield* Ref.get(slot.known)).kind === 'per_key') {
          return Option.none<ProvenRoute>();
        }
        const waited = yield* enrolled(slot);
        if (Option.isSome(waited)) {
          return waited;
        }
        const proven = yield* proveNow(prove);
        const learned: SharedRoute =
          proven.route.replayIdempotencyDigest === undefined ? { kind: 'enrolled', proven } : { kind: 'per_key' };
        yield* Ref.set(slot.known, learned);
        return Option.some(proven);
      }),
    );
    return Option.isSome(led) ? led.value : yield* proveNow(prove);
  });
  /** The selection of the running unit, or the one every other caller of this admission shares. */
  const selection = SymmyAdmissionUnit.pipe(
    Effect.map((unit) => (Option.isSome(unit) ? unit.value.selected : sharedSelection)),
  );
  return {
    /** Whether the caller runs in a background run, which verifies the key and proves its route for every call. */
    inBackgroundRun: inSymmyBackgroundRun,
    provenFor,
    select: (request: RouteRequest, proven: ProvenRoute) =>
      selection.pipe(Effect.flatMap((selected) => Ref.set(selected, Option.some({ proven, request: { ...request } })))),
    /** The route selected last, and its proof while the running unit may still use that. */
    selected: Effect.fn('SymmyProvenRoutes.selected')(function* selected() {
      const route = yield* Ref.get(yield* selection);
      const reusable = Option.isSome(route) && (yield* reusesProofs) && (yield* isCurrent(route.value.proven));
      return {
        proof: reusable ? Option.some(route.value.proven.proof) : Option.none<SymmyRouteScopeProof>(),
        request: Option.isSome(route) ? route.value.request : undefined,
      };
    }),
  };
};
