import { LegalEntityContext, recoverSqlTransactionError } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { RegisteredGatewayRouteScopeSchema } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { SYMMY_FIXTURE_ROUTES, SYMMY_ROUTES } from '@app/shared-contracts/symmy';
import {
  SymmyRouteContextRequestSchema,
  SymmyRouteContextResponseSchema,
} from '@app/symmy-integration/api/symmy-route-context';
import { executeSymmyRouteContextWithAuthorization } from '@app/symmy-integration/api/symmy-route-context/client';
import { sql } from 'drizzle-orm';
import { Effect, Option, Predicate, Schema } from 'effect';

import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { resolveSymmyOwnerReleaseBase } from '../symmy/owner-release-transport.ts';
import { GatewayDelegationError, delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { gatewayPublishedOperationAccess } from './gateway-delegation-policy.ts';
import { issueRouteScopedGatewayContextAssertion, issueSymmyGatewayContextAssertion } from './gateway-issuer.ts';

const symmyAudience = 'symmy-integration';
type Route = typeof SymmyRouteContextResponseSchema.Type;
type RouteRequest = typeof SymmyRouteContextRequestSchema.Encoded;
const SourcePurposeSchema = Schema.Literals(['admit', 'read']);
type SourcePurpose = typeof SourcePurposeSchema.Type;
/** The job read polls: the owner's job status Read admits only the poll workload. */
type WorkloadPurpose = SourcePurpose | 'poll';
const routeJsonSchema = Schema.fromJsonString(SymmyRouteContextResponseSchema);
const symmyRouteInventory = { ...SYMMY_ROUTES, ...SYMMY_FIXTURE_ROUTES };
const purposeByMode = {
  business_read: 'read',
  durable_job: 'admit',
  item_results: 'admit',
  job_read: 'poll',
} as const satisfies Record<(typeof symmyRouteInventory)[keyof typeof symmyRouteInventory]['mode'], WorkloadPurpose>;
const routePurposes: ReadonlyMap<string, WorkloadPurpose> = new Map(
  Object.entries(symmyRouteInventory).map(([route, { mode }]) => [route, purposeByMode[mode]]),
);
/**
 * What the named Symmy route asks of its caller, read from the route inventory: a write admits, a business read
 * reads and the job read polls. A route in neither inventory is forbidden.
 */
const symmyRoutePurpose = (route: string): Effect.Effect<WorkloadPurpose, GatewayDelegationError> => {
  const purpose = routePurposes.get(route);
  return purpose === undefined ? Effect.fail(delegationForbidden()) : Effect.succeed(purpose);
};
interface RouteScopeFacts {
  readonly compositionRevision: string;
  readonly principal: TrustedPrincipalContext;
  readonly routeJson: string;
  readonly routeKey: RouteRequest['routeKey'];
  readonly sourcePurpose: SourcePurpose;
}

const routeScopeMintKey = Object.freeze({ kind: 'symmy_route_scope' });

/** Only a successful, protected route-context invocation constructs this request-local proof. */
class SymmyRouteScopeProofValue {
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
const proofFacts = (proof: SymmyRouteScopeProof) => {
  if (!Schema.is(proofSchema)(proof)) {
    return Effect.fail(delegationForbidden());
  }
  return Effect.fromOption(SymmyRouteScopeProofValue.read(proof)).pipe(Effect.mapError(delegationForbidden));
};
const sameIdentity = (left: TrustedPrincipalContext, right: TrustedPrincipalContext): boolean =>
  left.principalId === right.principalId &&
  left.tenantId === right.tenantId &&
  left.authMethod === right.authMethod &&
  left.authBindingId === right.authBindingId &&
  left.authContextRef === right.authContextRef &&
  left.authenticationNamespaceId === right.authenticationNamespaceId;

/** Native identity and source-workload facts are read again for every projection attempt. */
const validateRoutePrincipal = Effect.fn('SymmyRouteScope.validatePrincipal')(function* validatePrincipal(
  candidate: TrustedPrincipalContext,
  purpose: WorkloadPurpose,
) {
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(candidate).pipe(
    Effect.mapError(delegationForbidden),
  );
  if (
    principal.authMethod !== 'api_key' ||
    principal.legalEntityId !== undefined ||
    principal.authBindingId === undefined ||
    principal.authContextRef === undefined ||
    !principal.authContextRef.startsWith('better-auth-api-key:')
  ) {
    return yield* delegationForbidden();
  }
  const providerKeyId = principal.authContextRef.slice('better-auth-api-key:'.length);
  const database = yield* CoreDatabase;
  const eligible = yield* database.executor
    .transaction(
      Effect.fn('SymmyRouteScope.nativeIdentity')(function* nativeIdentity(transaction) {
        yield* transaction.execute(
          sql`select set_config('ontos.tenant_id', ${principal.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
          'objects',
        );
        return yield* transaction.execute(
          sql`
      select p.principal_id
      from core.principals p
      join core.tenants t on t.tenant_id=p.tenant_id and t.status='active'
      join core.principal_auth_bindings a on a.tenant_id=p.tenant_id and a.principal_id=p.principal_id
        and a.principal_auth_binding_id=${principal.authBindingId}::uuid and a.status='active' and a.revoked_at is null
        and a.subject_type='api_key' and a.provider='better_auth' and a.provider_subject_id=${providerKeyId}
        and a.authentication_namespace_id=${principal.authenticationNamespaceId ?? ''}
      where p.tenant_id=${principal.tenantId}::uuid and p.principal_id=${principal.principalId}::uuid
        and p.kind='integration' and p.status='active'
        and exists(select 1 from core.access_workload_bindings w where w.tenant_id=p.tenant_id and w.principal_id=p.principal_id
          and w.status='active' and ((${purpose}<>'poll' and w.workload_key='integration.symmy-admit') or (${purpose}<>'admit' and w.workload_key='integration.symmy-poll')))
      limit 2`,
          'objects',
        );
      }),
    )
    .pipe(recoverSqlTransactionError, Effect.mapError(delegationUnavailable));
  if (eligible.length !== 1) {
    return yield* delegationForbidden();
  }
  return principal;
});
/**
 * The tenant-local Symmy workload the named route requires, checked before its request is decoded: a write admits,
 * a business read admits or polls, and the job read polls. An unknown route is forbidden.
 */
export const requireSymmyRouteWorkload = Effect.fn('SymmyRouteScope.requireWorkload')(function* requireWorkload(
  principal: TrustedPrincipalContext,
  route: string,
) {
  yield* validateRoutePrincipal(principal, yield* symmyRoutePurpose(route));
});

const validateCompany = Effect.fn('SymmyRouteScope.validateCompany')(function* company(route: Route, tenantId: string) {
  if (route.tenantId !== tenantId) {
    return yield* delegationForbidden();
  }
  if (route.legalEntityId !== undefined) {
    const entities = yield* LegalEntityContext;
    yield* entities
      .validateSelection(tenantId, route.legalEntityId)
      .pipe(
        Effect.mapError((cause) =>
          Predicate.isTagged(cause, 'LegalEntityContextUnavailableError')
            ? delegationUnavailable(cause)
            : delegationForbidden(cause),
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
  const routeRequest = yield* Schema.decodeUnknownEffect(SymmyRouteContextRequestSchema)(input.routeRequest).pipe(
    Effect.mapError(delegationForbidden),
  );
  const sourcePurpose = yield* symmyRoutePurpose(routeRequest.routeKey);
  if (sourcePurpose === 'poll') {
    return yield* delegationForbidden();
  }
  const principal = yield* validateRoutePrincipal(input.principal, sourcePurpose);
  const assertion = yield* issueSymmyGatewayContextAssertion({
    compositionRevision: input.compositionRevision,
    principal,
    principalKind: 'integration',
  }).pipe(Effect.mapError(delegationUnavailable));
  if (assertion.compositionRevision !== input.compositionRevision) {
    return yield* delegationForbidden();
  }
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, symmyAudience).pipe(
    Effect.mapError(delegationUnavailable),
  );
  const route = yield* executeSymmyRouteContextWithAuthorization(
    routeRequest,
    `Bearer ${assertion.token}`,
    input.requestCorrelation,
    { baseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(
    Effect.mapError((cause) =>
      Predicate.isTagged(cause, 'SymmyRouteContextForbiddenProblem') ||
      Predicate.isTagged(cause, 'SymmyRouteContextAuthenticationProblem')
        ? delegationForbidden(cause)
        : delegationUnavailable(cause),
    ),
  );
  yield* validateCompany(route, principal.tenantId);
  const routeJson = yield* Schema.encodeEffect(routeJsonSchema)(route).pipe(Effect.mapError(delegationUnavailable));
  return new SymmyRouteScopeProofValue(
    routeScopeMintKey,
    Object.freeze({
      compositionRevision: assertion.compositionRevision,
      principal: Object.freeze({ ...principal }),
      routeJson,
      routeKey: routeRequest.routeKey,
      sourcePurpose,
    }),
  );
});

export const readSymmyRouteScope = Effect.fn('SymmyRouteScope.read')(function* read(proof: SymmyRouteScopeProof) {
  const facts = yield* proofFacts(proof);
  return yield* Schema.decodeUnknownEffect(routeJsonSchema)(facts.routeJson).pipe(
    Effect.mapError(delegationUnavailable),
  );
});

type InstalledContract = ShellInstalledCatalog['contracts'][number];
const commerceModuleId = 'commerce.customer-context';
const customerProfileSourceRead = 'commerce.customer-context.api.customer-profile-source';
/** A company-scoped owner read an admission route makes about the customers its body names. */
const companyRead = <RouteKey extends string>(routeKey: RouteKey, moduleId: string, entrypointKey: string) => ({
  entrypointKey,
  moduleId,
  requiresCompany: true,
  routeKey,
  schemaVersion: '1',
});
const customerProfileSourceFactsRead = 'commerce.customer-context.api.customer-profile-source-facts';
/**
 * The owner reads an admission route makes before it admits: the customer groups route reads Commerce's definition of
 * each group code it names, an ERP membership route the current Commerce profile of each customer id, the price list
 * customers route that profile and its source facts, the customers route also what Party Registry and Commerce hold of
 * each customer's contacts and saved addresses, and the stock route Inventory’s current position of a stock key pair.
 * The orders export borrows the customers route for the source facts of the buyers. Other admission routes reach no
 * company-scoped owner read, and a route is signed only the reads it enrolls.
 */
const admissionOwnerReads = [
  companyRead(
    'customerGroupsBatch',
    commerceModuleId,
    'commerce.customer-context.api.customer-group-definition-source',
  ),
  companyRead('customerGroupCustomersBatch', commerceModuleId, customerProfileSourceRead),
  companyRead('priceListCustomersBatch', commerceModuleId, customerProfileSourceRead),
  companyRead('priceListCustomersBatch', commerceModuleId, customerProfileSourceFactsRead),
  companyRead('customersBatch', commerceModuleId, customerProfileSourceRead),
  companyRead('customersBatch', commerceModuleId, customerProfileSourceFactsRead),
  companyRead('customersBatch', commerceModuleId, 'commerce.customer-context.api.saved-address-source-bindings'),
  companyRead('customersBatch', 'party.registry', 'party.registry.api.source-contact-points'),
  {
    entrypointKey: 'commerce.inventory.api.source-stock-position-resolution',
    moduleId: 'commerce.inventory',
    requiresCompany: false,
    routeKey: 'inventoryStockBatch',
    schemaVersion: '1',
  },
] as const;
/**
 * The owner reads of the destination that an assertion for this route proof may name. A read proof names every
 * enrolled, published read. An admission proof names only its configured pre-admission reads, each once however many
 * enrollment items name it, and only where the destination publishes it as a current read.
 */
const ownerReadOperations = (destination: InstalledContract, route: Route, facts: RouteScopeFacts) => {
  if (facts.sourcePurpose === 'admit') {
    return admissionOwnerReads.flatMap(({ entrypointKey, moduleId, requiresCompany, routeKey, schemaVersion }) =>
      routeKey === facts.routeKey &&
      (!requiresCompany || route.legalEntityId !== undefined) &&
      destination.manifest.module.id === moduleId &&
      route.allowedOwnerOperations.some(
        (operation) =>
          operation.moduleId === moduleId &&
          operation.entrypointKey === entrypointKey &&
          operation.schemaVersion === schemaVersion,
      ) &&
      gatewayPublishedOperationAccess(destination, entrypointKey, schemaVersion) === 'read'
        ? [{ entrypointKey, schemaVersion }]
        : [],
    );
  }
  return route.allowedOwnerOperations.flatMap((operation) => {
    if (operation.moduleId !== destination.manifest.module.id) {
      return [];
    }
    const access = gatewayPublishedOperationAccess(destination, operation.entrypointKey, operation.schemaVersion);
    return access === 'read' || access === 'historical_read'
      ? [{ entrypointKey: operation.entrypointKey, schemaVersion: operation.schemaVersion }]
      : [];
  });
};

export const projectSymmyRouteScopePrincipal = Effect.fn('SymmyRouteScope.projectPrincipal')(function* project(
  proof: SymmyRouteScopeProof,
  input: { readonly audience: string; readonly legalEntityId?: string; readonly principal: TrustedPrincipalContext },
) {
  const facts = yield* proofFacts(proof);
  if (!sameIdentity(facts.principal, input.principal)) {
    return yield* delegationForbidden();
  }
  const principal = yield* validateRoutePrincipal(input.principal, facts.sourcePurpose);
  const route = yield* readSymmyRouteScope(proof);
  const inventoryTenantRead =
    facts.sourcePurpose === 'admit' && facts.routeKey === 'inventoryStockBatch' && input.audience === 'inventory';
  const receiverCompany = inventoryTenantRead ? undefined : route.legalEntityId;
  if (input.legalEntityId !== receiverCompany) {
    return yield* delegationForbidden();
  }
  yield* validateCompany(route, principal.tenantId);
  const catalog = yield* ShellInstalledModuleCatalog;
  const installed = yield* catalog.load.pipe(Effect.mapError(delegationUnavailable));
  if (installed.composition.revision !== facts.compositionRevision) {
    return yield* new GatewayDelegationError({ code: 'reload_required' });
  }
  if (input.audience !== symmyAudience) {
    const destination = installed.contracts.find((contract) => contract.deployment.appId === input.audience);
    if (destination === undefined || ownerReadOperations(destination, route, facts).length === 0) {
      return yield* delegationForbidden();
    }
  }
  return receiverCompany === undefined ? principal : { ...principal, legalEntityId: receiverCompany };
});

const syncAdmissionRoutes: ReadonlySet<string> = new Set([
  'customerGroupsBatch',
  'inventoryStockBatch',
  'invoicesBatch',
  'priceListCustomersBatch',
]);
const symmyAdmissionActions: ReadonlySet<string> = new Set([
  'integration.symmy.admit-symmy-job',
  'integration.symmy.admit-symmy-sync',
]);
const symmyRouteReadKey = 'integration.symmy.api.symmy-route-context';
const symmySyncAdmissionReadKey = 'integration.symmy.api.symmy-sync-admission';
const routeScopeOperations = (destination: InstalledContract, route: Route, facts: RouteScopeFacts) => {
  if (destination.deployment.appId === symmyAudience) {
    if (facts.sourcePurpose === 'admit') {
      const syncRoute = syncAdmissionRoutes.has(facts.routeKey);
      const replay = route.replayIdempotencyDigest !== undefined;
      const replayActionKey = syncRoute ? 'integration.symmy.admit-symmy-sync' : 'integration.symmy.admit-symmy-job';
      return [
        ...destination.manifest.publicSurface.actions.flatMap((action) =>
          symmyAdmissionActions.has(action.actionKey) &&
          action.entrypoint.access === 'write' &&
          (!replay || action.actionKey === replayActionKey)
            ? [{ entrypointKey: action.entrypoint.entrypointKey, schemaVersion: action.schemaVersion }]
            : [],
        ),
        ...(destination.manifest.publicSurface.operationContracts ?? []).flatMap((operation) =>
          (!replay || syncRoute) &&
          operation.entrypoint.entrypointKey === symmySyncAdmissionReadKey &&
          operation.schemaVersion === '1' &&
          operation.entrypoint.access === 'read'
            ? [{ entrypointKey: operation.entrypoint.entrypointKey, schemaVersion: operation.schemaVersion }]
            : [],
        ),
      ];
    }
    return (destination.manifest.publicSurface.operationContracts ?? []).flatMap((operation) =>
      operation.entrypoint.entrypointKey === symmyRouteReadKey && operation.entrypoint.access === 'read'
        ? [{ entrypointKey: operation.entrypoint.entrypointKey, schemaVersion: operation.schemaVersion }]
        : [],
    );
  }
  return ownerReadOperations(destination, route, facts);
};

/**
 * One of the two private callers of the route-scope signing wrapper; the other is the Payment binding route
 * proof (`gateway-payment-route-scope.ts`), which signs only for the Payment audience.
 */
export const issueSymmyRouteScopeAssertion = Effect.fn('SymmyRouteScope.issueAssertion')(function* issue(
  proof: SymmyRouteScopeProof,
  input: { readonly audience: string; readonly legalEntityId?: string; readonly principal: TrustedPrincipalContext },
) {
  const [principal, facts] = yield* Effect.all([projectSymmyRouteScopePrincipal(proof, input), proofFacts(proof)], {
    concurrency: 2,
  });
  // Symmy resolves its own companyless admission by route and principal. Delegation to an owner
  // always carries the signed operation restriction, regardless of the owner's company scope.
  if (input.audience === symmyAudience && principal.legalEntityId === undefined) {
    return yield* issueSymmyGatewayContextAssertion({
      compositionRevision: facts.compositionRevision,
      principal,
      principalKind: 'integration',
    }).pipe(Effect.mapError(delegationUnavailable));
  }
  const route = yield* readSymmyRouteScope(proof);
  const installed = yield* (yield* ShellInstalledModuleCatalog).load.pipe(Effect.mapError(delegationUnavailable));
  const destination = installed.contracts.find((contract) => contract.deployment.appId === input.audience);
  if (installed.composition.revision !== facts.compositionRevision || destination === undefined) {
    return yield* delegationForbidden();
  }
  const routeScopeInput = {
    mappingVersion: route.mappingVersion,
    operations: routeScopeOperations(destination, route, facts),
    principalId: principal.principalId,
    routeId: route.routeId,
    routeKey: facts.routeKey,
    routeRevision: route.routeRevision,
    sourceMappingVersion: route.sourceMappingVersion,
    sourceRouteId: route.sourceRouteId,
    sourceRouteRevision: route.sourceRouteRevision,
    tenantId: principal.tenantId,
  };
  if (principal.legalEntityId !== undefined) {
    Object.assign(routeScopeInput, { legalEntityId: principal.legalEntityId });
  }
  if (route.replayIdempotencyDigest !== undefined) {
    Object.assign(routeScopeInput, { replayIdempotencyDigest: route.replayIdempotencyDigest });
  }
  const routeScope = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)(routeScopeInput).pipe(
    Effect.mapError(delegationUnavailable),
  );
  return yield* issueRouteScopedGatewayContextAssertion({
    audience: input.audience,
    compositionRevision: facts.compositionRevision,
    principal,
    routeScope,
  }).pipe(Effect.mapError(delegationUnavailable));
});
