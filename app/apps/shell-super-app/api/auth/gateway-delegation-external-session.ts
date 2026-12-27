import { PrincipalResolver } from '@app/core-runtime';
import type { PrincipalResolutionError } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import {
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  CommerceSessionReferenceSchema,
} from '@app/commerce-customer-context/portal-auth/contracts';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import type { SupportedGatewayContextClaims } from '@app/shared-contracts';
import { Effect, Option, Predicate, Schema } from 'effect';

import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import { ExternalIdentityHttpConfigurationService } from './external-identity/configuration.ts';
import type {
  ExternalIdentityHttpConfiguration,
  ExternalIdentityWorkloadGrant,
  ExternalIdentityWorkloadOperation,
} from './external-identity/configuration.ts';
import { DelegatedExternalSessionAuthority } from './external-identity/delegated-session.ts';
import { validateDelegationAuthentication } from './gateway-delegation-authentication.service.ts';
import { GatewayDelegationError, delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { isGatewayModuleCredential } from './gateway-delegation-policy.ts';
import type { GatewayModuleBinding, GatewayModuleCredentialBinding } from './gateway-delegation-policy.ts';
import { API_KEY_REFERENCE_PREFIX, optionalStorefrontClientAdmission } from './storefront-client/admission.ts';

/*
 * Delegation for a signed-in shop customer. Shell does not own that session, so before one module may relay the
 * customer to another it rechecks the Current facts behind the customer's assertion with their own authorities.
 * Nothing here is reached by any other subject, and by `Assertion` delegation only.
 */

const CUSTOMER_CONTEXT = { appId: 'commerce-customer-context', moduleId: 'commerce.customer-context' } as const;
const PRICING = { appId: 'pricing', moduleId: 'commerce.pricing' } as const;
const PRIVACY = { appId: 'privacy', moduleId: 'privacy.core' } as const;
const PROMOTION = { appId: 'promotion', moduleId: 'commerce.promotion' } as const;

/** The unconditional owner pairs a customer may be relayed over. Reviewed code, never deployment configuration. */
const CUSTOMER_DELEGATION_PAIRS = [
  // A signed-in customer's own payment term preference (ADR-0035, amendment of 8 December 2026): Customer Context asks
  // the catalog for the Current definition of the term the customer prefers, and nothing else.
  {
    destination: { appId: 'payment-term-catalog', moduleId: 'payment.term-catalog' },
    source: CUSTOMER_CONTEXT,
  },
  // A signed-in customer's own Consent (#332, ADR-0035 amendment of 8 December 2026): Privacy asks Customer Context
  // for the customer's own binding and its `retail.consent.manage` permission, and nothing else.
  {
    destination: CUSTOMER_CONTEXT,
    source: PRIVACY,
  },
  // A signed-in customer's own display price (ADR-0036): the owners one Pricing decision asks, and no other.
  {
    destination: CUSTOMER_CONTEXT,
    source: PRICING,
  },
  {
    destination: { appId: 'catalog', moduleId: 'commerce.catalog' },
    source: PRICING,
  },
  {
    destination: { appId: 'commerce-market-catalog', moduleId: 'commerce.market-catalog' },
    source: PRICING,
  },
  // The same display price when Promotion is installed (#1808): Pricing asks Promotion for the Current proof of every
  // price calculation, offer-free ones included. Promotion's `pricing-delegation-surface` test pins what it admits.
  {
    destination: PROMOTION,
    source: PRICING,
  },
  /*
   * A Counterparty Access Administrator invites a person or sends an invitation again (ADR-0035 amendment of
   * 8 December 2026): Customer Context asks Party Registry, as that customer, whether the named e-mail contact belongs
   * to the Counterparty's company (`party.registry.api.contact-point-counterparty-link`). Party Registry's
   * `customer-context-delegation-surface` test pins every operation this relay can reach.
   */
  {
    destination: { appId: 'party-registry', moduleId: 'party.registry' },
    source: CUSTOMER_CONTEXT,
  },
] as const;

/** A person's session in the Commerce Portal namespace; every other subject keeps Shell's own revalidation. */
export const isExternalSessionSubject = (principal: TrustedPrincipalContext): boolean =>
  principal.authMethod === 'session' && principal.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID;

/**
 * The facts a relayable customer assertion states: the customer's own single-hop assertion for one company and the
 * trusted Storefront it was issued through. Anything else, including a delegated assertion, states none.
 */
const relayableCustomer = (source: SupportedGatewayContextClaims) => {
  const { principal } = source;
  const { authBindingId, authContextRef, legalEntityId, trustedStorefrontId } = principal;
  if (
    source.ver !== EXTERNAL_GATEWAY_ASSERTION_VERSION ||
    source.tokenUse !== undefined ||
    source.routeScope !== undefined ||
    // an assertion restricted to one owner operation is never relayed to another owner
    source.operation !== undefined ||
    principal.impersonatedByPrincipalId !== undefined ||
    authBindingId === undefined ||
    authContextRef === undefined ||
    !Schema.is(CommerceSessionReferenceSchema)(authContextRef) ||
    legalEntityId === undefined ||
    trustedStorefrontId === undefined
  ) {
    return Option.none();
  }
  return Option.some({
    authBindingId,
    legalEntityId,
    principalId: principal.principalId,
    sessionRef: authContextRef,
    tenantId: principal.tenantId,
    trustedStorefrontId,
  });
};
type RelayableCustomer = Option.Option.Value<ReturnType<typeof relayableCustomer>>;

// Assertion exchanges carry audiences only. Require the installed recovery branch and both protected reads
// before allowing this pair. Order's declared call and Cart's actor policy enforce the operation at execution.
const orderRecoveryIsInstalled = (installed: ShellInstalledCatalog): boolean => {
  const order = installed.contracts.find(({ deployment }) => deployment.appId === 'commerce-order')?.manifest;
  const cart = installed.contracts.find(({ deployment }) => deployment.appId === 'commerce-cart')?.manifest;
  if (order?.module.id !== 'commerce.order' || cart?.module.id !== 'commerce.cart') {
    return false;
  }
  const [branch, ...others] = (order.requirements?.operations ?? []).filter(
    ({ provider }) => provider.moduleId === cart.module.id,
  );
  const source = 'commerce.order.api.order-commitment-state';
  const target = 'commerce.cart.api.direct-submission';
  const publishesRead = (manifest: NonNullable<typeof order>, key: string) =>
    manifest.publicSurface.operationContracts?.some(
      ({ entrypoint, schemaVersion }) =>
        entrypoint.entrypointKey === key &&
        entrypoint.moduleKey === manifest.module.id &&
        entrypoint.role === 'api' &&
        entrypoint.access === 'read' &&
        entrypoint.authorization.kind === 'protected' &&
        schemaVersion === '1',
    ) === true;
  const isRecoveryBranch = () =>
    branch?.key === 'commerce.order.requirement.direct-submission' &&
    branch.entrypointKey === source &&
    branch.condition === 'commerce.order.condition.direct-submission-recovery' &&
    branch.evidence.length === 1 &&
    branch.evidence[0] === 'commerce.order.evidence.direct-submission' &&
    branch.callers?.length === 1 &&
    branch.callers[0]?.kind === 'person' &&
    branch.callers[0].legalEntityScope === 'subject' &&
    branch.provider.entrypointKey === target &&
    branch.provider.schemaVersion === '1';
  return others.length === 0 && isRecoveryBranch() && publishesRead(order, source) && publishesRead(cart, target);
};

const pairIsAllowed = (installed: ShellInstalledCatalog, sourceAppId: string, audience: string): boolean => {
  if (sourceAppId === 'commerce-order' && audience === 'commerce-cart') {
    return orderRecoveryIsInstalled(installed);
  }
  const moduleIdOf = (appId: string) =>
    installed.contracts.find((contract) => contract.deployment.appId === appId)?.manifest.module.id;
  return CUSTOMER_DELEGATION_PAIRS.some(
    ({ destination, source }) =>
      source.appId === sourceAppId &&
      destination.appId === audience &&
      moduleIdOf(source.appId) === source.moduleId &&
      moduleIdOf(destination.appId) === destination.moduleId,
  );
};

const grantsOf = (
  configuration: ExternalIdentityHttpConfiguration,
  operation: ExternalIdentityWorkloadOperation,
  input: { readonly targetAudience: string; readonly tenantId: string },
): readonly ExternalIdentityWorkloadGrant[] =>
  configuration.grants.filter(
    (grant) =>
      grant.operation === operation &&
      grant.tenantId === input.tenantId &&
      grant.targetAudience === input.targetAudience &&
      grant.targetAuthenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID &&
      grant.receivingAudience === configuration.providerEndpointAudience,
  );

/**
 * The operator's opt-in for one Tenant, source and destination: it names exactly one revalidation Principal. Every pair
 * is switched on by itself (ADR-0036 for Pricing, ADR-0035 for every pair): only a grant that names the calling module
 * in `sourceAudience` admits it, and that grant admits no other source. A grant that names no source admits no relay.
 */
const requireOptIn = Effect.fn('GatewayDelegation.requireCustomerOptIn')(function* requireOptIn(input: {
  readonly audience: string;
  readonly sourceAppId: string;
  readonly tenantId: string;
}) {
  const configuration = yield* Effect.serviceOption(ExternalIdentityHttpConfigurationService);
  if (Option.isNone(configuration)) {
    return yield* delegationForbidden();
  }
  const [grant, ...others] = grantsOf(configuration.value, 'delegation-revalidate', {
    targetAudience: input.audience,
    tenantId: input.tenantId,
  }).filter(({ sourceAudience }) => sourceAudience === input.sourceAppId);
  if (grant === undefined || others.length > 0) {
    return yield* delegationForbidden();
  }
  return { configuration: configuration.value, grant };
});

const resolutionFailure = (error: PrincipalResolutionError) =>
  Predicate.isTagged(error, 'PrincipalResolverUnavailableError')
    ? delegationUnavailable(error)
    : delegationForbidden(error);

const requireStorefrontAdmission = optionalStorefrontClientAdmission.pipe(
  Effect.flatMap((admission) => Effect.fromOption(admission, () => delegationUnavailable())),
);

/**
 * The trusted Storefront is still Current for the company, as the first hop asked it: its client binding lists the
 * company, its workload, company and edge module are active, its Principal still holds a credential, and the operator
 * still lets it obtain a customer context for this calling module. The secret presented on the first hop is not
 * available here and is not rechecked.
 */
const requireCurrentStorefront = Effect.fn('GatewayDelegation.requireCurrentStorefront')(
  function* requireCurrentStorefront(input: {
    readonly configuration: ExternalIdentityHttpConfiguration;
    readonly customer: RelayableCustomer;
    readonly sourceAppId: string;
  }) {
    const { configuration, customer, sourceAppId } = input;
    const admission = yield* requireStorefrontAdmission;
    const { legalEntityId, tenantId, trustedStorefrontId } = customer;
    // Only a Principal the operator granted this context to can be the client; Registry says which one serves this Storefront.
    const client = yield* admission
      .admitStorefrontClient({
        candidates: grantsOf(configuration, 'gateway-context', { targetAudience: sourceAppId, tenantId }).map(
          (grant) => grant.workloadPrincipalId,
        ),
        legalEntityId,
        storefrontAppId: trustedStorefrontId,
        tenantId,
      })
      .pipe(
        Effect.catchTags({
          StorefrontClientRefused: (cause) => cause.pipe(delegationForbidden, Effect.fail),
          StorefrontClientUnavailable: (cause) => cause.pipe(delegationUnavailable, Effect.fail),
        }),
      );
    if (Option.isNone(client)) {
      return yield* delegationForbidden();
    }
    const clientPrincipalId = client.value;
    const resolver = yield* PrincipalResolver;
    yield* resolver
      .resolveServicePrincipalApiKeys({ principalId: clientPrincipalId, tenantId })
      .pipe(Effect.mapError(resolutionFailure));
    return yield* Effect.void;
  },
);

/**
 * The context Shell asks the authentication owner as. It is signed without that Principal presenting its secret, so it
 * must be a service Principal that exists for this question alone: no other external identity grant, never a
 * storefront client, never a module credential, and holding a usable managed key an operator can revoke.
 */
const requireRevalidationPrincipal = Effect.fn('GatewayDelegation.requireRevalidationPrincipal')(
  function* requireRevalidationPrincipal(input: {
    readonly configuration: ExternalIdentityHttpConfiguration;
    readonly customer: RelayableCustomer;
    readonly grant: ExternalIdentityWorkloadGrant;
    readonly moduleCredentials: readonly GatewayModuleCredentialBinding[];
    readonly now: number;
  }) {
    const { configuration, customer, grant, now } = input;
    const admission = yield* requireStorefrontAdmission;
    const resolver = yield* PrincipalResolver;
    const principalId = grant.workloadPrincipalId;
    const { tenantId } = customer;
    if (
      principalId === customer.principalId ||
      grant.workloadAuthenticationNamespaceId !== resolver.authenticationNamespaceId ||
      configuration.grants.some(
        (other) => other.workloadPrincipalId === principalId && other.operation !== 'delegation-revalidate',
      )
    ) {
      return yield* delegationForbidden();
    }
    const storefrontClient = yield* admission
      .isStorefrontClient({ principalId, tenantId })
      .pipe(Effect.mapError(delegationUnavailable));
    if (storefrontClient) {
      return yield* delegationForbidden();
    }
    const keys = yield* resolver
      .resolveServicePrincipalApiKeys({ principalId, tenantId })
      .pipe(Effect.mapError(resolutionFailure));
    if (keys.some((key) => isGatewayModuleCredential(input.moduleCredentials, key.providerKeyId))) {
      return yield* delegationForbidden();
    }
    const contexts = yield* Schema.decodeEffect(Schema.Array(TrustedPrincipalContextSchema))(
      keys.map((key) => ({
        authBindingId: key.authBindingId,
        authContextRef: `${API_KEY_REFERENCE_PREFIX}${key.providerKeyId}`,
        authenticationNamespaceId: resolver.authenticationNamespaceId,
        authMethod: 'api_key' as const,
        principalId,
        tenantId,
      })),
    ).pipe(Effect.mapError(delegationUnavailable));
    const usable = yield* Effect.findFirst(contexts, (context) =>
      validateDelegationAuthentication(context, now).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.code === 'forbidden',
          () => Effect.succeed(false),
        ),
      ),
    );
    return yield* Effect.fromOption(usable, () => delegationForbidden());
  },
);

/**
 * Admits one `Assertion` delegation of a customer session and answers what its scope is resolved with. Every refusal is
 * fail closed; an authority that cannot be read is unavailable, never an allow.
 */
export const admitExternalSessionDelegation = (request: {
  readonly audience: string;
  readonly binding: GatewayModuleBinding;
  readonly compositionRevision: string;
  readonly installed: ShellInstalledCatalog;
  readonly legalEntityScope: string;
  readonly moduleCredentials: readonly GatewayModuleCredentialBinding[];
  readonly now: number;
}) =>
  Effect.fn('GatewayDelegation.admitExternalSession')(function* admitExternalSession(
    source: SupportedGatewayContextClaims,
  ) {
    const { audience, binding, installed, now } = request;
    const relayable = relayableCustomer(source);
    // `tenant` would drop the company and the trusted Storefront the checks below are about.
    if (
      Option.isNone(relayable) ||
      request.legalEntityScope !== 'subject' ||
      !pairIsAllowed(installed, binding.sourceAppId, audience)
    ) {
      return yield* delegationForbidden();
    }
    const customer = relayable.value;
    // The opt-in comes first: without a grant a customer is refused exactly as any session Shell does not own.
    const { configuration, grant } = yield* requireOptIn({
      audience,
      sourceAppId: binding.sourceAppId,
      tenantId: customer.tenantId,
    });
    if (installed.composition.revision !== request.compositionRevision) {
      return yield* new GatewayDelegationError({ code: 'reload_required' });
    }
    const authority = yield* Effect.serviceOption(DelegatedExternalSessionAuthority);
    if (Option.isNone(authority)) {
      return yield* delegationUnavailable();
    }
    // Check the dedicated verifier's local keys while Registry answers about the storefront. Resolve
    // failures in admission order and contact the session provider only after all three checks pass.
    const [storefront, principal] = yield* Effect.all(
      [
        requireCurrentStorefront({ configuration, customer, sourceAppId: binding.sourceAppId }),
        requireRevalidationPrincipal({
          configuration,
          customer,
          grant,
          moduleCredentials: request.moduleCredentials,
          now,
        }),
      ],
      { concurrency: 2, mode: 'result' },
    );
    yield* Effect.fromResult(storefront);
    const resolver = yield* PrincipalResolver;
    // The subject comes from the Current binding the assertion names, never from the request.
    const providerSubjectId = yield* resolver
      .resolveExternalUserBindingSubject({
        authBindingId: customer.authBindingId,
        authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
        principalId: customer.principalId,
        tenantId: customer.tenantId,
      })
      .pipe(Effect.mapError(resolutionFailure));
    const verifier = yield* Effect.fromResult(principal);
    const registry = yield* authority.value
      .revalidate({
        compositionRevision: request.compositionRevision,
        destinationAudience: audience,
        providerSubjectId,
        receivingAudience: binding.sourceAppId,
        sessionRef: customer.sessionRef,
        tenantId: customer.tenantId,
        verifier,
      })
      .pipe(Effect.mapError(delegationUnavailable));
    return yield* Effect.fromOption(registry, () => delegationForbidden());
  });
