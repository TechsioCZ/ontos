import { Config, Context, Effect, Layer, Option, Schema } from 'effect';

import { withSafeCause } from '../../../api/portal-auth/provider/safe-failure.ts';

import { CommercePortalAuthCommunicationStore } from './communication-store.ts';
import { PortalAuthEmailRouteUndetermined } from './email-route-undetermined.ts';
import { namedRelayCredential } from './relay-configuration.ts';
import { CommercePortalAuthTrustedScope } from './trusted-scope.ts';

/**
 * WHERE the three Portal Auth e-mails go (#1406 D.1, R-D13, #1681). There are exactly two routes and the deployment DECLARES
 * which one it is on (`COMMERCE_PORTAL_AUTH_EMAIL_ROUTE`); the route is never derived from a credential:
 * - `DIRECT`: the English direct sender over `EmailDeliveryService`. Nothing is committed to the Auth-local outbox;
 * - `COMMUNICATIONS`: an issuance commits with its Communication Request into the Auth-local outbox, the relay of the worker
 *   host hands it on and Communications decides it. A missing or broken credential, key or peer leaves that work pending or
 *   stopped; it is never sent directly instead.
 *
 * The API composition (`api/index.ts`) and the worker host (`worker-host/entry.ts`) read this one declaration. A deployment
 * that declares none is on `DIRECT` only while nothing says it ever used Communications: it names no relay credential and
 * Auth's outbox holds no request of the realm's Tenant. Otherwise, and for a value that names no route, e-mail is blocked.
 *
 * An enrollment operation stays on the route it started on: it is pinned on the account when the realm creates it, and a
 * replay under another route sends nothing (`verification-replay.ts`).
 */
export const PORTAL_AUTH_EMAIL_ROUTE_VARIABLE = 'COMMERCE_PORTAL_AUTH_EMAIL_ROUTE';

export const PortalAuthEmailRouteSchema = Schema.Literals(['COMMUNICATIONS', 'DIRECT']);
export type PortalAuthEmailRoute = typeof PortalAuthEmailRouteSchema.Type;

/** What the deployment's configuration alone says. `DIRECT_UNLESS_REQUESTED` still depends on Auth's own outbox. */
export type PortalAuthEmailRouteDeclaration =
  | PortalAuthEmailRoute
  | 'DIRECT_UNLESS_REQUESTED'
  | 'ROUTE_INVALID'
  | 'ROUTE_NOT_DECLARED';

const decodeRoute = Schema.decodeUnknownOption(PortalAuthEmailRouteSchema);

const undeclared: Effect.Effect<PortalAuthEmailRouteDeclaration> = namedRelayCredential.pipe(
  Effect.map((credential) => (Option.isSome(credential) ? 'ROUTE_NOT_DECLARED' : 'DIRECT_UNLESS_REQUESTED')),
);

/** Read once, when a composition is built. A blank value declares nothing. */
export const portalAuthEmailRouteDeclaration: Effect.Effect<PortalAuthEmailRouteDeclaration> = Config.String(
  PORTAL_AUTH_EMAIL_ROUTE_VARIABLE,
).pipe(
  Config.option,
  Effect.map(Option.map((value) => value.trim())),
  Effect.map(Option.filter((value) => value.length > 0)),
  Effect.flatMap(
    Option.match({
      onNone: () => undeclared,
      onSome: (value) =>
        decodeRoute(value).pipe(
          Option.getOrElse(() => 'ROUTE_INVALID' as const),
          Effect.succeed<PortalAuthEmailRouteDeclaration>,
        ),
    }),
  ),
  Effect.orElseSucceed((): PortalAuthEmailRouteDeclaration => 'ROUTE_INVALID'),
);

/** The route this process is on Now, or why it is on none. Asked before each send, replay and enrollment account. */
export interface PortalAuthEmailRouteService {
  readonly current: Effect.Effect<PortalAuthEmailRoute, PortalAuthEmailRouteUndetermined>;
}

export class CommercePortalAuthEmailRoute extends Context.Service<
  CommercePortalAuthEmailRoute,
  PortalAuthEmailRouteService
>()('@app/commerce-customer-context/portal-auth/communications/email-route/CommercePortalAuthEmailRoute') {}

export const declaredEmailRouteLayer = (route: PortalAuthEmailRoute) =>
  Layer.succeed(CommercePortalAuthEmailRoute, { current: Effect.succeed(route) });

export const undeterminedEmailRouteLayer = (reason: PortalAuthEmailRouteUndetermined['reason']) =>
  Layer.succeed(CommercePortalAuthEmailRoute, {
    current: Effect.fail(new PortalAuthEmailRouteUndetermined({ reason })),
  });

/**
 * The route of a deployment that declares none and names no relay credential: `DIRECT` while Auth's outbox holds no request
 * of the realm's Tenant (of any Tenant while the realm names none). It is read at every question, so a request another
 * process commits blocks this one too, and an unreadable outbox sends nothing.
 */
export const directUnlessRequestedEmailRouteLayer = Layer.effect(
  CommercePortalAuthEmailRoute,
  Effect.gen(function* makeUndeclaredEmailRoute() {
    const store = yield* CommercePortalAuthCommunicationStore;
    const trustedScope = yield* CommercePortalAuthTrustedScope;
    const current = trustedScope.current.pipe(
      Effect.map(({ tenantId }) => Option.some(tenantId)),
      Effect.orElseSucceed(Option.none<string>),
      Effect.flatMap(store.holdsRequest),
      Effect.mapError((cause) =>
        withSafeCause(new PortalAuthEmailRouteUndetermined({ reason: 'OUTBOX_UNREADABLE' }), cause),
      ),
      Effect.flatMap((requested) =>
        requested
          ? Effect.fail(new PortalAuthEmailRouteUndetermined({ reason: 'ROUTE_NOT_DECLARED' }))
          : Effect.succeed('DIRECT' as const),
      ),
    );
    return { current };
  }),
);
