import { GatewayNativeEvidence } from './gateway-native-evidence.ts';
import { decodeSymmySourceSelector } from '@app/symmy-integration/symmy-source-selector';
import { LegalEntityContext } from '@app/core-runtime';

import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import {
  decodeSymmyOwnerRoute,
  encodeSymmyOwnerRoute,
  resolveSymmyOwnerRoute,
  symmyRouteSourceWorkloads,
  symmyRouteWorkloadPurpose,
  validateSymmyRouteRequest,
} from '../symmy/native-evidence-policy.ts';
import type { Route, RouteRequest, SourcePurpose, WorkloadPurpose } from '../symmy/native-evidence-policy.ts';
import { Effect, Option, Predicate, Schema } from 'effect';

import { delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { gatewayIssuerRefusalReason, issueSymmyGatewayContextAssertion } from './gateway-issuer-service.ts';

export interface RouteScopeFacts {
  readonly compositionRevision: string;
  readonly principal: TrustedPrincipalContext;
  readonly routeCode?: string;
  readonly routeJson: string;
  readonly routeKey: RouteRequest['routeKey'];
  readonly sourcePurpose: SourcePurpose;
}

const routeScopeMintKey = Object.freeze({ kind: 'symmy_route_scope' });

/** Only a successful, protected route-context invocation constructs this request-local proof. */
export class SymmyRouteScopeProofValue {
  readonly #facts: Option.Option<RouteScopeFacts>;
  constructor(key: typeof routeScopeMintKey, facts: RouteScopeFacts) {
    this.#facts = key === routeScopeMintKey ? Option.some(facts) : Option.none();
    Object.freeze(this);
  }
  static read(proof: SymmyRouteScopeProofValue): Option.Option<RouteScopeFacts> {
    return #facts in proof ? proof.#facts : Option.none();
  }
}
export type SymmyRouteScopeProof = SymmyRouteScopeProofValue;
const proofSchema = Schema.instanceOf(SymmyRouteScopeProofValue);
export const proofFacts = (proof: SymmyRouteScopeProof) => {
  if (!Schema.is(proofSchema)(proof)) {
    return Effect.fail(delegationForbidden('symmy_route_not_admitted')());
  }
  return Effect.fromOption(SymmyRouteScopeProofValue.read(proof)).pipe(
    Effect.mapError(delegationForbidden('symmy_route_not_admitted')),
  );
};
export const sameIdentity = (left: TrustedPrincipalContext, right: TrustedPrincipalContext): boolean =>
  left.principalId === right.principalId &&
  left.tenantId === right.tenantId &&
  left.authMethod === right.authMethod &&
  left.authBindingId === right.authBindingId &&
  left.authContextRef === right.authContextRef &&
  left.authenticationNamespaceId === right.authenticationNamespaceId;

export const validateRoutePrincipal = Effect.fn('GatewayNativeEvidence.validateRoutePrincipal')(function* native(
  candidate: TrustedPrincipalContext,
  purpose: WorkloadPurpose,
  routeKey: string,
) {
  return yield* (yield* GatewayNativeEvidence).validateRoutePrincipal(
    candidate,
    yield* symmyRouteSourceWorkloads(purpose, routeKey),
  );
});
/**
 * The tenant-local Symmy workload the named endpoint requires, checked before its request is decoded: a write admits,
 * a business read admits or polls, and the job read polls. An unknown endpoint is forbidden.
 */
export const requireSymmyRouteWorkload = Effect.fn('SymmyRouteScope.requireWorkload')(function* requireWorkload(
  principal: TrustedPrincipalContext,
  route: string,
) {
  yield* validateRoutePrincipal(principal, yield* symmyRouteWorkloadPurpose(route), route);
});

/** Whether the named route only reads for its caller; an unknown one does not. */
export const isSymmyReadRoute = Effect.fn('SymmyRouteScope.isReadRoute')(
  function* isReadRoute(route: string) {
    return (yield* symmyRouteWorkloadPurpose(route)) === 'read';
  },
  Effect.orElseSucceed(() => false),
);

export const validateCompany = Effect.fn('SymmyRouteScope.validateCompany')(function* company(
  route: Route,
  tenantId: string,
) {
  if (route.tenantId !== tenantId) {
    return yield* delegationForbidden('symmy_route_not_admitted')();
  }
  if (route.legalEntityId !== undefined) {
    const entities = yield* LegalEntityContext;
    yield* entities
      .validateSelection(tenantId, route.legalEntityId)
      .pipe(
        Effect.mapError((cause) =>
          Predicate.isTagged(cause, 'LegalEntityContextUnavailableError')
            ? delegationUnavailable('symmy_route_unavailable')(cause)
            : delegationForbidden('symmy_route_not_admitted')(cause),
        ),
      );
  }
  return yield* Effect.void;
});

export const acquireSymmyRouteScopeProof = Effect.fn('SymmyRouteScope.acquire')(function* acquire(input: {
  readonly compositionRevision: string;
  readonly principal: TrustedPrincipalContext;
  readonly requestCorrelation: string;
  readonly routeRequest: RouteRequest;
}) {
  const { routeRequest, sourcePurpose } = yield* validateSymmyRouteRequest(input);
  const membership = routeRequest.routeKey === 'customerGroupCustomersBatch';
  if (membership && routeRequest.code === undefined) {
    return yield* delegationForbidden('symmy_route_not_admitted')();
  }
  const selector =
    membership && routeRequest.code !== undefined
      ? yield* decodeSymmySourceSelector(routeRequest.code).pipe(
          Effect.mapError(delegationForbidden('symmy_route_not_admitted')),
        )
      : undefined;
  const principal = yield* validateRoutePrincipal(input.principal, sourcePurpose, routeRequest.routeKey);
  const assertion = yield* issueSymmyGatewayContextAssertion({
    compositionRevision: input.compositionRevision,
    principal,
    principalKind: 'integration',
  }).pipe(Effect.mapError((failure) => delegationUnavailable(gatewayIssuerRefusalReason(failure))(failure)));
  if (assertion.compositionRevision !== input.compositionRevision) {
    return yield* delegationForbidden('symmy_route_not_admitted')();
  }
  const route = yield* resolveSymmyOwnerRoute({
    assertion,
    requestCorrelation: input.requestCorrelation,
    routeRequest,
  });
  // Qualified selectors identify a source; the owner resolves them to a different physical code.
  if (
    Predicate.isTagged(selector, 'Legacy') &&
    route.resolvedCode !== undefined &&
    route.resolvedCode !== selector.code
  ) {
    return yield* delegationForbidden('symmy_route_not_admitted')();
  }
  yield* validateCompany(route, principal.tenantId);
  const routeJson = yield* encodeSymmyOwnerRoute(route);
  const facts = {
    compositionRevision: assertion.compositionRevision,
    principal: Object.freeze({ ...principal }),
    routeJson,
    routeKey: routeRequest.routeKey,
    sourcePurpose,
  };
  return new SymmyRouteScopeProofValue(
    routeScopeMintKey,
    Object.freeze(selector === undefined ? facts : { ...facts, routeCode: selector.code }),
  );
});

export const readSymmyRouteScope = Effect.fn('SymmyRouteScope.read')(function* read(proof: SymmyRouteScopeProof) {
  const facts = yield* proofFacts(proof);
  return yield* decodeSymmyOwnerRoute(facts.routeJson);
});
