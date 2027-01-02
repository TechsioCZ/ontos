import {
  symmyCustomerExportWorkload,
  symmyIntakeReadWorkload,
  symmyRouteSourceWorkloads,
} from '../symmy/native-evidence-policy.ts';
import { GatewayNativeEvidence } from './gateway-native-evidence.ts';

import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';

import { RegisteredGatewayRouteScopeSchema } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { RegisteredGatewayRouteScope } from '@app/core-runtime/auth/system-principal-context-provenance';
import { symmyAdmissionOwnerOperations } from '@app/symmy-integration/symmy-admission-owner-operations';
import type {
  SymmyRouteContextRequestSchema,
  SymmyRouteContextResponseSchema,
} from '@app/symmy-integration/api/symmy-route-context';
import { Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { GatewayDelegationError, delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { gatewayPublishedOperationAccess } from './gateway-delegation-policy.ts';

import {
  proofFacts,
  readSymmyRouteScope,
  sameIdentity,
  validateCompany,
  validateRoutePrincipal,
} from './gateway-symmy-route-proof.ts';
import type { RouteScopeFacts, SymmyRouteScopeProof } from './gateway-symmy-route-proof.ts';

export {
  acquireSymmyRouteScopeProof,
  isSymmyReadRoute,
  readSymmyRouteScope,
  requireSymmyRouteWorkload,
} from './gateway-symmy-route-proof.ts';
export type { SymmyRouteScopeProof } from './gateway-symmy-route-proof.ts';

const symmyAudience = 'symmy-integration';
type Route = typeof SymmyRouteContextResponseSchema.Type;
type RouteRequest = typeof SymmyRouteContextRequestSchema.Encoded;
const partyModule = 'party.registry';
const partySourceRead = 'party.registry.source-read';
const customerContextModule = 'commerce.customer-context';
const customerContextSourceRead = 'commerce.customer-context.source-read';
const priceGroupModule = 'pricing.price-group-catalog';
const priceGroupSourceRead = 'pricing.price-group-catalog.source-read';
const priceGroupAudience = 'price-group-catalog';
const priceGroupAssociationRead = 'pricing.price-group-catalog.api.price-group-source-associations';
const priceGroupDefinitionRead = 'pricing.price-group-catalog.api.price-group-definition';
const catalogProductPageRead = 'commerce.catalog.api.catalog-source-product-page';

/** These routes already enroll the source-association Read as their exact list prerequisite. */
export const requiresSymmyPriceGroupRouteProof = (
  routeKey: RouteRequest['routeKey'] | undefined,
  audience: string,
): boolean =>
  audience === priceGroupAudience &&
  (routeKey === 'customersBatch' ||
    routeKey === 'priceLists' ||
    routeKey === 'priceListPricesBatch' ||
    routeKey === 'productsBatch');

type SymmyOwnerRouteAdmission =
  | { readonly kind: 'refused' }
  | { readonly kind: 'unscoped' }
  | { readonly kind: 'route-proof'; readonly routeRequest: RouteRequest };

/** The integration owns which owner calls require its already-selected route; hosts only execute that decision. */
export const decideSymmyOwnerRouteAdmission = (
  selectedRoute: RouteRequest | undefined,
  input: { readonly audience: string; readonly legalEntityId?: string },
): SymmyOwnerRouteAdmission => {
  if (
    input.audience === 'inventory' &&
    selectedRoute?.routeKey !== 'inventoryStockBatch' &&
    // The demo store copy reads company on-hand figures under the company-qualified product read route.
    !(selectedRoute?.routeKey === 'adminProducts' && input.legalEntityId !== undefined)
  ) {
    return { kind: 'refused' };
  }
  if (
    input.legalEntityId === undefined &&
    input.audience !== 'inventory' &&
    !requiresSymmyPriceGroupRouteProof(selectedRoute?.routeKey, input.audience)
  ) {
    return { kind: 'unscoped' };
  }
  return selectedRoute === undefined ? { kind: 'refused' } : { kind: 'route-proof', routeRequest: selectedRoute };
};
type InstalledContract = ShellInstalledCatalog['contracts'][number];

const customerExportPageRead = 'commerce.customer-context.api.customer-profile-export-page';
const customerExportNativeWorkload = 'commerce.customer-context.customer-export';
const nativeReadOperations = [
  [customerContextModule, customerExportPageRead, customerExportNativeWorkload],
  [partyModule, 'party.registry.api.source-profile-export', partySourceRead],
  [partyModule, 'party.registry.api.source-party-search', partySourceRead],
  [partyModule, 'party.registry.api.organization-business-name-export', partySourceRead],
  [customerContextModule, 'commerce.customer-context.api.customer-profile-source-page', customerContextSourceRead],
  [customerContextModule, 'commerce.customer-context.api.customer-profile-source', customerContextSourceRead],
  [customerContextModule, 'commerce.customer-context.api.customer-profile-source-parties', customerContextSourceRead],
  [customerContextModule, 'commerce.customer-context.api.customer-profile-ico', customerContextSourceRead],
  [customerContextModule, 'commerce.customer-context.api.organization-customer-profile-ico', customerContextSourceRead],
  [customerContextModule, 'commerce.customer-context.api.customer-group-definition-source', customerContextSourceRead],
  [priceGroupModule, priceGroupDefinitionRead, priceGroupSourceRead],
  [priceGroupModule, priceGroupAssociationRead, priceGroupSourceRead],
  ['commerce.pricing', 'commerce.pricing.api.price-group-source-prices', 'commerce.pricing.source-read'],
  ['commerce.pricing', 'commerce.pricing.api.price-schedule', 'commerce.pricing.source-read'],
  ['commerce.catalog', catalogProductPageRead, 'commerce.catalog.symmy-product-read'],
  ['commerce.inventory', 'commerce.inventory.api.source-stock-position-resolution', 'commerce.inventory.source-read'],
] as const;
const tenantOnlyNativeReads = [
  ['catalog', 'commerce.catalog', catalogProductPageRead],
  [priceGroupAudience, priceGroupModule, priceGroupDefinitionRead],
  [priceGroupAudience, priceGroupModule, priceGroupAssociationRead],
] as const;

interface NativeReadEvidence {
  readonly audience: string;
  readonly compositionRevision: string;
  readonly principal: TrustedPrincipalContext;
  readonly routeScope: RegisteredGatewayRouteScope;
}
const nativeReadMintKey = Object.freeze({ kind: 'symmy_native_route_read' });
class AdmittedSymmyNativeReadValue {
  readonly #evidence: NativeReadEvidence | undefined;
  constructor(key: typeof nativeReadMintKey, evidence: NativeReadEvidence) {
    this.#evidence =
      key === nativeReadMintKey && evidence.routeScope.nativeReadReceiver !== undefined
        ? Object.freeze({
            ...evidence,
            principal: Object.freeze({ ...evidence.principal }),
            routeScope: Object.freeze({
              ...evidence.routeScope,
              nativeReadReceiver: Object.freeze({ ...evidence.routeScope.nativeReadReceiver }),
              operations: Object.freeze(
                evidence.routeScope.operations.map((operation) => Object.freeze({ ...operation })),
              ),
            }),
          })
        : undefined;
    Object.freeze(this);
  }
  static read(witness: AdmittedSymmyNativeReadValue): NativeReadEvidence | undefined {
    return #evidence in witness ? witness.#evidence : undefined;
  }
}
export type AdmittedSymmyNativeRead = AdmittedSymmyNativeReadValue;
const nativeReadWitnessSchema = Schema.instanceOf(AdmittedSymmyNativeReadValue);
/** Only complete current route and native enrollment proof can request the private V9 issuer path. */
export const readAdmittedSymmyNativeRead = (witness: AdmittedSymmyNativeRead): NativeReadEvidence | undefined =>
  Schema.is(nativeReadWitnessSchema)(witness) ? AdmittedSymmyNativeReadValue.read(witness) : undefined;

const selectNativeReadReceiver = Effect.fn('GatewayNativeEvidence.selectNativeReadReceiver')(function* native(
  facts: RouteScopeFacts,
  route: Route,
  workloadKey: string,
) {
  return yield* (yield* GatewayNativeEvidence).selectNativeReadReceiver(
    facts.principal,
    route.legalEntityId,
    workloadKey,
    yield* symmyRouteSourceWorkloads(facts.sourcePurpose, facts.routeKey),
  );
});

// The selected-group transport also carries contact and assignment plans. Only the exact enrolled
// Membership operation needs Commerce's profile proof, both when signing and at the live recheck.
const enrollsMembershipWrite = (route: Route) =>
  route.allowedOwnerOperations.some(
    ({ entrypointKey, moduleId, schemaVersion }) =>
      moduleId === 'commerce.customer-context' &&
      entrypointKey === 'commerce.customer-context.apply-customer-group-membership-source' &&
      schemaVersion === '1',
  );

/** The intake handoff uses the same current native enrollment proof, never an invocation-shaped substitute. */
export const selectSymmyIntakePrivacyReceiver = Effect.fn('SymmyRouteScope.selectIntakePrivacyReceiver')(
  function* selectIntakePrivacyReceiver(proof: SymmyRouteScopeProof, membershipProfile?: true) {
    const facts = yield* proofFacts(proof);
    if (
      facts.sourcePurpose !== 'admit' ||
      (facts.routeKey !== 'customersBatch' && facts.routeKey !== 'customerGroupCustomersBatch')
    ) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    const route = yield* readSymmyRouteScope(proof);
    const privacy = yield* selectNativeReadReceiver(facts, route, symmyIntakeReadWorkload);
    if (membershipProfile !== true) {
      return privacy;
    }
    if (
      facts.routeKey !== 'customerGroupCustomersBatch' ||
      facts.routeCode === undefined ||
      !enrollsMembershipWrite(route) ||
      route.legalEntityId === undefined
    ) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    const receiver = yield* selectNativeReadReceiver(facts, route, 'commerce.customer-context.source-profile-proof');
    if (
      privacy.originalWorkloadKey !== receiver.originalWorkloadKey ||
      privacy.originalWorkloadBindingIncarnation !== receiver.originalWorkloadBindingIncarnation
    ) {
      return yield* delegationForbidden('workload_binding_not_active')();
    }
    return receiver;
  },
);
/**
 * Read proofs name enrolled published reads. Admission proofs name only the finite operations above, once however
 * many enrollment items name them, with the declared company requirement and exact published access.
 */
const ownerRouteOperations = (destination: InstalledContract, route: Route, facts: RouteScopeFacts) => {
  if (facts.routeKey === 'adminCustomerExport' && route.allowedOwnerOperations.length !== 1) {
    return [];
  }
  if (facts.sourcePurpose === 'admit') {
    return symmyAdmissionOwnerOperations.flatMap(
      ({ access, entrypointKey, moduleId, requiresCompany, routeKey, schemaVersion }) =>
        routeKey === facts.routeKey &&
        (!requiresCompany || route.legalEntityId !== undefined) &&
        destination.manifest.module.id === moduleId &&
        route.allowedOwnerOperations.some(
          (operation) =>
            operation.moduleId === moduleId &&
            operation.entrypointKey === entrypointKey &&
            operation.schemaVersion === schemaVersion,
        ) &&
        gatewayPublishedOperationAccess(destination, entrypointKey, schemaVersion) === access
          ? [{ entrypointKey, schemaVersion }]
          : [],
    );
  }
  return route.allowedOwnerOperations.flatMap((operation) => {
    if (operation.entrypointKey === customerExportPageRead && facts.routeKey !== 'adminCustomerExport') {
      return [];
    }
    if (
      facts.routeKey === 'adminCustomerExport' &&
      (route.legalEntityId === undefined ||
        operation.moduleId !== customerContextModule ||
        operation.entrypointKey !== customerExportPageRead ||
        operation.schemaVersion !== '1')
    ) {
      return [];
    }
    if (operation.moduleId !== destination.manifest.module.id) {
      return [];
    }
    const access = gatewayPublishedOperationAccess(destination, operation.entrypointKey, operation.schemaVersion);
    if (facts.routeKey === 'adminCustomerExport' && access !== 'read') {
      return [];
    }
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
    return yield* delegationForbidden('symmy_route_not_admitted')();
  }
  const principal = yield* validateRoutePrincipal(input.principal, facts.sourcePurpose, facts.routeKey);
  const route = yield* readSymmyRouteScope(proof);
  const inventoryTenantRead =
    facts.sourcePurpose === 'admit' && facts.routeKey === 'inventoryStockBatch' && input.audience === 'inventory';
  const nativeTenantRead =
    (facts.sourcePurpose === 'read' || requiresSymmyPriceGroupRouteProof(facts.routeKey, input.audience)) &&
    tenantOnlyNativeReads.some(
      ([audience, moduleId, entrypointKey]) =>
        input.audience === audience &&
        route.allowedOwnerOperations.some(
          (operation) =>
            operation.moduleId === moduleId &&
            operation.entrypointKey === entrypointKey &&
            operation.schemaVersion === '1',
        ),
    );
  const receiverCompany = inventoryTenantRead || nativeTenantRead ? undefined : route.legalEntityId;
  if (input.legalEntityId !== receiverCompany) {
    return yield* delegationForbidden('symmy_route_not_admitted')();
  }
  yield* validateCompany(route, principal.tenantId);
  const catalog = yield* ShellInstalledModuleCatalog;
  const installed = yield* catalog.load.pipe(Effect.mapError(delegationUnavailable('installed_release_unavailable')));
  if (installed.composition.revision !== facts.compositionRevision) {
    return yield* new GatewayDelegationError({ code: 'reload_required', reason: 'release_changed' });
  }
  if (input.audience !== symmyAudience) {
    const destination = installed.contracts.find((contract) => contract.deployment.appId === input.audience);
    if (destination === undefined || ownerRouteOperations(destination, route, facts).length === 0) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
  }
  return receiverCompany === undefined ? principal : { ...principal, legalEntityId: receiverCompany };
});

const symmyAdmissionActions: ReadonlySet<string> = new Set([
  'integration.symmy.admit-symmy-job',
  'integration.symmy.admit-symmy-sync',
]);
/** What the products route may do besides admitting: read what the shop lacks, and record what its copies left. */
const symmyCopyRecordAction = 'integration.symmy.record-symmy-copies';
const symmyRouteReadKey = 'integration.symmy.api.symmy-route-context';
const symmySyncAdmissionReadKey = 'integration.symmy.api.symmy-sync-admission';
/** The copy into the shop reads these under the company's products read route, beside its prices and stock. */
const symmySalesTermsReadKey = 'integration.symmy.api.symmy-variant-sales-terms';
const routeScopeOperations = (destination: InstalledContract, route: Route, facts: RouteScopeFacts) => {
  if (destination.deployment.appId === symmyAudience) {
    if (facts.sourcePurpose === 'admit') {
      const syncRoute = facts.routeKey === 'customerGroupsBatch' || facts.routeKey === 'inventoryStockBatch';
      const replay = route.replayIdempotencyDigest !== undefined;
      const replayActionKey = syncRoute ? 'integration.symmy.admit-symmy-sync' : 'integration.symmy.admit-symmy-job';
      return [
        ...destination.manifest.publicSurface.actions.flatMap((action) =>
          action.entrypoint.access === 'write' &&
          (symmyAdmissionActions.has(action.actionKey)
            ? !replay || action.actionKey === replayActionKey
            : !replay && facts.routeKey === 'productsBatch' && action.actionKey === symmyCopyRecordAction)
            ? [{ entrypointKey: action.entrypoint.entrypointKey, schemaVersion: action.schemaVersion }]
            : [],
        ),
        ...(destination.manifest.publicSurface.operationContracts ?? []).flatMap((operation) =>
          (((!replay || syncRoute) &&
            operation.entrypoint.entrypointKey === symmySyncAdmissionReadKey &&
            operation.schemaVersion === '1') ||
            (!replay &&
              facts.routeKey === 'productsBatch' &&
              operation.entrypoint.entrypointKey === 'integration.symmy.api.symmy-copy-recovery' &&
              operation.schemaVersion === '2')) &&
          operation.entrypoint.access === 'read'
            ? [{ entrypointKey: operation.entrypoint.entrypointKey, schemaVersion: operation.schemaVersion }]
            : [],
        ),
      ];
    }
    return (destination.manifest.publicSurface.operationContracts ?? []).flatMap((operation) =>
      (operation.entrypoint.entrypointKey === symmyRouteReadKey ||
        (facts.routeKey === 'adminProducts' &&
          route.legalEntityId !== undefined &&
          operation.entrypoint.entrypointKey === symmySalesTermsReadKey &&
          operation.schemaVersion === '1')) &&
      operation.entrypoint.access === 'read'
        ? [{ entrypointKey: operation.entrypoint.entrypointKey, schemaVersion: operation.schemaVersion }]
        : [],
    );
  }
  return ownerRouteOperations(destination, route, facts);
};

const customerExportInitialMappingMatches = (
  facts: RouteScopeFacts,
  route: Route,
  operationCount: number,
  mapped: readonly { readonly workloadKey: string }[],
): boolean =>
  facts.routeKey !== 'adminCustomerExport' ||
  (facts.sourcePurpose === 'read' &&
    route.legalEntityId !== undefined &&
    mapped.length === 1 &&
    operationCount === 1 &&
    mapped[0]?.workloadKey === customerExportNativeWorkload);

const signedMembershipRoute = (audience: string, facts: RouteScopeFacts, route: Route) =>
  audience === symmyAudience &&
  facts.sourcePurpose === 'admit' &&
  facts.routeKey === 'customerGroupCustomersBatch' &&
  route.replayIdempotencyDigest === undefined &&
  enrollsMembershipWrite(route);

/** Derive the exact signing inputs from an authenticated, enrolled route proof. */
export const prepareSymmyRouteScopeAssertion = Effect.fn('SymmyRouteScope.prepareAssertion')(function* prepare(
  proof: SymmyRouteScopeProof,
  input: { readonly audience: string; readonly legalEntityId?: string; readonly principal: TrustedPrincipalContext },
) {
  const [principal, facts] = yield* Effect.all([projectSymmyRouteScopePrincipal(proof, input), proofFacts(proof)], {
    concurrency: 2,
  });
  // Symmy resolves its own companyless admission by route and principal. Delegation to an owner
  // always carries the signed operation restriction, regardless of the owner's company scope.
  if (input.audience === symmyAudience && principal.legalEntityId === undefined) {
    return { compositionRevision: facts.compositionRevision, kind: 'symmy' as const, principal };
  }
  const route = yield* readSymmyRouteScope(proof);
  const installed = yield* (yield* ShellInstalledModuleCatalog).load.pipe(
    Effect.mapError(delegationUnavailable('installed_release_unavailable')),
  );
  const destination = installed.contracts.find((contract) => contract.deployment.appId === input.audience);
  if (installed.composition.revision !== facts.compositionRevision || destination === undefined) {
    return yield* delegationForbidden('symmy_route_not_admitted')();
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
  if (facts.routeCode !== undefined) {
    Object.assign(routeScopeInput, { routeCode: facts.routeCode });
    if (signedMembershipRoute(input.audience, facts, route)) {
      Object.assign(routeScopeInput, { membershipWriteEnrolled: true });
    }
  }
  if (input.legalEntityId !== undefined) {
    Object.assign(routeScopeInput, { legalEntityId: input.legalEntityId });
  }
  if (route.replayIdempotencyDigest !== undefined) {
    Object.assign(routeScopeInput, { replayIdempotencyDigest: route.replayIdempotencyDigest });
  }
  if (
    input.audience !== symmyAudience &&
    routeScopeInput.operations.every(
      ({ entrypointKey, schemaVersion }) =>
        gatewayPublishedOperationAccess(destination, entrypointKey, schemaVersion) === 'read',
    )
  ) {
    const mapped = routeScopeInput.operations.flatMap((operation) => {
      const approved = nativeReadOperations.find(
        ([moduleId, entrypointKey]) =>
          moduleId === destination.manifest.module.id &&
          entrypointKey === operation.entrypointKey &&
          operation.schemaVersion === '1',
      );
      return approved === undefined ? [] : [{ operation, workloadKey: approved[2] }];
    });
    if (!customerExportInitialMappingMatches(facts, route, routeScopeInput.operations.length, mapped)) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    const workloadKeys = new Set(mapped.map(({ workloadKey }) => workloadKey));
    const [workloadKey] = workloadKeys;
    if (workloadKeys.size > 1) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    if (workloadKey !== undefined) {
      const receiver = yield* selectNativeReadReceiver(facts, route, workloadKey);
      if (facts.routeKey === 'adminCustomerExport' && receiver.originalWorkloadKey !== symmyCustomerExportWorkload) {
        return yield* delegationForbidden('symmy_route_not_admitted')();
      }
      const readAttemptId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
      const nativePrincipal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authContextRef: `job:integration.symmy.route-read:run:${readAttemptId}`,
        authMethod: 'system',
        principalId: receiver.principalId,
        tenantId: principal.tenantId,
      }).pipe(Effect.mapError(delegationForbidden('symmy_route_not_admitted')));
      const nativeReadReceiver = {
        bindingIncarnation: receiver.bindingIncarnation,
        originalPrincipalId: facts.principal.principalId,
        originalWorkloadBindingIncarnation: receiver.originalWorkloadBindingIncarnation,
        originalWorkloadKey: receiver.originalWorkloadKey,
        workloadKey,
      };
      const nativeScope = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)({
        ...routeScopeInput,
        nativeReadReceiver:
          route.legalEntityId === undefined
            ? nativeReadReceiver
            : { ...nativeReadReceiver, enrollmentLegalEntityId: route.legalEntityId },
        operations: mapped.map(({ operation }) => operation),
        principalId: receiver.principalId,
      }).pipe(Effect.mapError(delegationUnavailable('symmy_route_unavailable')));
      return {
        kind: 'native_read' as const,
        witness: new AdmittedSymmyNativeReadValue(nativeReadMintKey, {
          audience: input.audience,
          compositionRevision: facts.compositionRevision,
          principal: nativePrincipal,
          routeScope: nativeScope,
        }),
      };
    }
  }
  const routeScope = yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)(routeScopeInput).pipe(
    Effect.mapError(delegationUnavailable('symmy_route_unavailable')),
  );
  return {
    audience: input.audience,
    compositionRevision: facts.compositionRevision,
    kind: 'route' as const,
    principal,
    routeScope,
  };
});
