import { Array as EffectArray, Option, Order, Schema } from 'effect';

/**
 * The runtime configuration delegated module callers read besides their database and SpiceDB, shared
 * by the Zerops deployment generator and the Cloudflare Worker secret plan so both name the same
 * keys. Owners read every value lazily, so a missing value fails only the work that needs it.
 *
 * A module calling another module presents one module credential, `ONTOS_GATEWAY_MODULE_API_KEY`, and
 * the Shell binds that credential to exactly one module through `ONTOS_GATEWAY_MODULE_BINDINGS`.
 */

/** How the stage cut-over checks a per-environment value before writing it to a Worker. */
export const OperatorValueFormatSchema = Schema.Literals(['reference']);
export type OperatorValueFormat = typeof OperatorValueFormatSchema.Type;

/** A per-environment value that is not secret, such as a key reference or the Shell's module bindings. */
export interface OperatorValue {
  readonly format: OperatorValueFormat;
  readonly variable: string;
}

/** One owner API a unit calls by URL: the variable naming its base and the topology unit serving it. */
export interface OwnerApiDependency {
  /**
   * `custom-domain` when the Cloudflare Worker calls it by URL; `none` when the Worker reaches it
   * through a service binding or never calls it (only the owner's Outbox Worker on Zerops does).
   */
  readonly edge: 'custom-domain' | 'none';
  readonly unitId: string;
  readonly variable: string;
}

const SERVICE_AND_WORKER = 'service-and-worker';
const WORKER_ONLY = 'worker-only';

export interface OwnerRuntimeConfiguration {
  readonly apiDependencies: readonly OwnerApiDependency[];
  /**
   * Variables holding other secrets the unit reads. Operators keep the values in the vault; the
   * repository only names them.
   */
  readonly credentialVariables: readonly string[];
  /**
   * Which of the unit's deployments hold the module credential. `service-and-worker`: the request service
   * and the Outbox Worker both hold it. `worker-only`: only the Outbox Worker makes delegated module calls,
   * so the request service never receives the credential.
   */
  readonly moduleCredentialHolders: typeof SERVICE_AND_WORKER | typeof WORKER_ONLY;
  /**
   * The operator-held module credential of this unit. Its runtime reads the value as
   * `ONTOS_GATEWAY_MODULE_API_KEY`; the Shell binds the key to this unit only.
   */
  readonly moduleCredentialVariable: string;
  readonly operatorValues: readonly OperatorValue[];
  /**
   * What only the unit's request service reads, so no worker of the unit is given it: its secrets, and settings no
   * worker acts on. Named like `credentialVariables`.
   */
  readonly requestServiceCredentialVariables?: readonly string[];
  readonly unitId: string;
  /**
   * Variables holding secrets only the unit's Outbox Worker reads, such as credentials it admits work with. The request
   * service never receives them.
   */
  readonly workerCredentialVariables?: readonly string[];
}

export const SHELL_GATEWAY_BASE_URL_VARIABLE = 'ONTOS_SHELL_GATEWAY_BASE_URL';
/** The module credential every module deployment reads, whichever operator value supplies it. */
export const GATEWAY_MODULE_API_KEY_VARIABLE = 'ONTOS_GATEWAY_MODULE_API_KEY';

/** The operator-held variable of one unit's module credential, e.g. `ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_ORDER`. */
export const moduleCredentialVariable = (unitId: string): string =>
  `${GATEWAY_MODULE_API_KEY_VARIABLE}_${unitId.replaceAll('-', '_').toUpperCase()}`;

const ASSORTMENT_UNIT = 'assortment';
const AVAILABILITY_UNIT = 'availability';
const CART_UNIT = 'commerce-cart';
const CUSTOMER_CONTEXT_UNIT = 'commerce-customer-context';
const SEARCH_UNIT = 'commerce-search';
const ORDER_UNIT = 'commerce-order';
const PRICING_UNIT = 'pricing';
const MARKET_CATALOG_UNIT = 'commerce-market-catalog';
const CATALOG_UNIT = 'catalog';
const CHANNEL_PUBLICATION_UNIT = 'channel-publication';
const COMMUNICATIONS_UNIT = 'communications';
const STOREFRONT_API_UNIT = 'commerce-storefront-api';
const CONTENT_UNIT = 'content';
const DELIVERY_UNIT = 'delivery';
const PAYMENT_UNIT = 'payment';
const PAYMENT_TERM_CATALOG_UNIT = 'payment-term-catalog';
const PARTY_REGISTRY_UNIT = 'party-registry';
const PRIVACY_UNIT = 'privacy';
const PROMOTION_UNIT = 'promotion';
const SYMMY_INTEGRATION_UNIT = 'symmy-integration';
const TAX_UNIT = 'tax';

/** An owner API the Cloudflare Worker calls by URL on the owner's custom domain. */
const byUrl = (unitId: string, variable: string): OwnerApiDependency => ({ edge: 'custom-domain', unitId, variable });
/** An owner API only Zerops reaches by URL. */
const zeropsOnly = (unitId: string, variable: string): OwnerApiDependency => ({ edge: 'none', unitId, variable });
const reference = (variable: string): OperatorValue => ({ format: 'reference', variable });

const shellGateway = byUrl('shell-super-app', SHELL_GATEWAY_BASE_URL_VARIABLE);
const cartApi = byUrl(CART_UNIT, 'ONTOS_COMMERCE_CART_API_BASE_URL');
const customerContextApi = byUrl(CUSTOMER_CONTEXT_UNIT, 'ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL');

/**
 * Secrets only the Shell reads. `ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS` is a JSON array
 * `[{ "tenantId": <uuid>, "apiKey": <managed API key> }]` of each Tenant's payment notification relay
 * integration principal; the Shell decodes it per entry and only when a provider notification arrives.
 */
export const SHELL_CREDENTIAL_VARIABLES: readonly string[] = ['ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS'];

/**
 * Every module deployment that calls another module, each with its own module credential. A module calls
 * another when its manifest declares it (`declaresModuleCalls`) or, in code not yet on the SDK, through
 * `acquireDelegatedGatewayContext`. A module that starts calling another module must add its entry here;
 * the deployment contract test derives the callers from both and fails when an entry is missing.
 */
export const OWNER_RUNTIME_CONFIGURATIONS: readonly OwnerRuntimeConfiguration[] = [
  {
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(SEARCH_UNIT),
    operatorValues: [],
    // Search's own consumer identity per Tenant, to confirm storefront addresses in its storefront reads.
    requestServiceCredentialVariables: ['ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS'],
    unitId: SEARCH_UNIT,
  },
  {
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(ASSORTMENT_UNIT),
    operatorValues: [],
    unitId: ASSORTMENT_UNIT,
  },
  {
    // Availability relays the verified requester to Inventory's published reads. The setting names the one
    // Inventory Customer Configuration of each Tenant; a Tenant without it gets no stock conclusion.
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(AVAILABILITY_UNIT),
    operatorValues: [reference('ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS')],
    unitId: AVAILABILITY_UNIT,
  },
  {
    apiDependencies: [byUrl(CATALOG_UNIT, 'ONTOS_CATALOG_API_BASE_URL'), customerContextApi, shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(CART_UNIT),
    operatorValues: [],
    unitId: CART_UNIT,
  },
  {
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(CATALOG_UNIT),
    // The public Shell API base of the link a message recipient opens (#1791). Without it Catalog decides no
    // document disclosure.
    operatorValues: [reference('ONTOS_DOCUMENT_LINK_BASE_URL')],
    unitId: CATALOG_UNIT,
  },
  {
    // Channel Publication's builder and operator Actions ask their owners through the Shell's delegation.
    // ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS is a JSON array `[{ "tenantId": <uuid>, "apiKey": <managed
    // API key> }]` of each Tenant's enrolled integration principal, under which due refreshes are admitted; a Tenant
    // without an entry gets no owner read, so nothing of it is built.
    // Public addresses are the OntOS Registry's (#2244); no address credential is held here until D25 delivers its Reads.
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(CHANNEL_PUBLICATION_UNIT),
    operatorValues: [],
    unitId: CHANNEL_PUBLICATION_UNIT,
    // the public request service admits nothing, so no Tenant's integration key reaches it
    workerCredentialVariables: ['ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS'],
  },
  {
    // The Storefront API edge delegates every owner read through the Shell as the storefront workload. Its route
    // limits are required configuration without an unlimited default. It asks the Commerce Portal realm, at this
    // pinned base, which customer session a presented cookie proves. The cursor key seals the anonymous Product
    // list's cursor (32 random bytes in base64); without it that list answers unavailable.
    apiDependencies: [customerContextApi, shellGateway],
    credentialVariables: ['ONTOS_STOREFRONT_CURSOR_KEY'],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(STOREFRONT_API_UNIT),
    operatorValues: [reference('ONTOS_STOREFRONT_ROUTE_LIMITS')],
    unitId: STOREFRONT_API_UNIT,
  },
  {
    // Communications asks Privacy for Current Processing Eligibility, from its intake Action and from its pre-handoff
    // Outbox Worker; Privacy is reached inside Zerops only. The handoff relay of the Outbox Worker (#1618) calls the
    // module's own relay Action, also inside Zerops only.
    apiDependencies: [
      zeropsOnly(COMMUNICATIONS_UNIT, 'ONTOS_COMMUNICATIONS_API_BASE_URL'),
      zeropsOnly(PRIVACY_UNIT, 'ONTOS_PRIVACY_API_BASE_URL'),
      shellGateway,
    ],
    // ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS is the relay's `[{ tenantId, apiKey }]` JSON array;
    // ONTOS_COMMUNICATIONS_PROVIDER_SENDERS and ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY configure the Messaging
    // Adapter (#1619). Without them nothing is relayed or submitted. ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS lists the
    // provider callback routes (#1651): while nobody created it, its reference counts as unset; once it exists, every
    // sender needs its entry there before anything is sent.
    credentialVariables: [
      'ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY',
      'ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS',
      'ONTOS_COMMUNICATIONS_PROVIDER_SENDERS',
      'ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS',
    ],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(COMMUNICATIONS_UNIT),
    operatorValues: [],
    // ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED is not a secret: the public provider webhook is mounted only for
    // exactly `true` (AD-10). Unset, or a `${...}` nothing resolved, it stays off, which is the reviewed default.
    requestServiceCredentialVariables: ['ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED'],
    unitId: COMMUNICATIONS_UNIT,
  },
  {
    // Content's media read relays its requester to Core Media's current-asset read, which the Shell serves, and its
    // Storefront contexts and targets to Storefront Registry's current-application read, at the address the Shell's
    // delegation names. Both need only the module credential and the Shell base.
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(CONTENT_UNIT),
    operatorValues: [],
    unitId: CONTENT_UNIT,
  },
  {
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(DELIVERY_UNIT),
    operatorValues: [],
    unitId: DELIVERY_UNIT,
  },
  {
    apiDependencies: [
      // Party Registry's Outbox Worker calls its own API and Privacy's; both are reached inside Zerops only.
      zeropsOnly(PARTY_REGISTRY_UNIT, 'ONTOS_PARTY_REGISTRY_API_BASE_URL'),
      zeropsOnly('privacy', 'ONTOS_PRIVACY_API_BASE_URL'),
      shellGateway,
    ],
    credentialVariables: [],
    moduleCredentialHolders: WORKER_ONLY,
    moduleCredentialVariable: moduleCredentialVariable(PARTY_REGISTRY_UNIT),
    operatorValues: [],
    unitId: PARTY_REGISTRY_UNIT,
  },
  {
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(MARKET_CATALOG_UNIT),
    operatorValues: [],
    unitId: MARKET_CATALOG_UNIT,
  },
  {
    apiDependencies: [
      cartApi,
      byUrl(ORDER_UNIT, 'ONTOS_COMMERCE_ORDER_API_BASE_URL'),
      // The Worker reaches Price Group Catalog through its VERTICAL_PRICE_GROUP_CATALOG_WORKER binding.
      zeropsOnly('price-group-catalog', 'ONTOS_PRICE_GROUP_CATALOG_BASE_URL'),
      // The opt-in Portal Auth communication relay of the Outbox Worker (#1406) calls the module's own relay Action, and its
      // source worker calls Communications; both are reached inside Zerops only. A topology without Communications omits
      // that base, and a deployment that never enables the relay reads neither.
      zeropsOnly(CUSTOMER_CONTEXT_UNIT, 'ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL'),
      zeropsOnly(COMMUNICATIONS_UNIT, 'ONTOS_COMMUNICATIONS_API_BASE_URL'),
      // The same source worker binds the pre-verification Privacy subject first, and the Privacy measure worker calls Privacy.
      zeropsOnly(PRIVACY_UNIT, 'ONTOS_PRIVACY_API_BASE_URL'),
      shellGateway,
    ],
    // COMMERCE_PORTAL_AUTH_COMMUNICATION_RELAY_API_KEY is the one managed API key of the Portal Auth realm's trusted Tenant
    // for the relay workload (one key per Tenant). It is optional: without it the relay is not enabled and nothing else
    // changes; once it is set, the relay requires the Shell, own-API, Communications and Privacy bases too.
    // COMMERCE_PORTAL_AUTH_EMAIL_ROUTE is not a secret: the operator declares DIRECT or COMMUNICATIONS for the API and the
    // worker alike (#1681). A deployment that names the relay key must declare it, or its Portal Auth e-mail is blocked.
    // COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID is not a secret: it names the one Tenant of the Portal Auth realm, for the
    // API and the worker's relay alike. Unset, or a `${...}` nothing resolved, both Portal Auth Reads answer unavailable
    // and the relay relays nothing.
    // COMMERCE_INVITATION_PROOF_SEAL_KEY is the seal key of invitation proofs (#1661). Only the API uses it. Set it only
    // after the consumer of the invitation delivery message (#1405) is deployed; see docs/architecture/DEPLOYMENT.md.
    // ONTOS_PURCHASING_CONTEXT_KEY (32 random bytes in base64) authenticates display purchasing context references
    // (ADR-0036); without it none is issued or verified.
    // ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS is that consumer's `[{ tenantId, apiKey }]` JSON array (#1405). Without
    // it no invitation reference is relayed and each one waits while its invitation can still be used.
    // COMMERCE_INVITATION_PROOF_SEAL_KEY is the seal key of invitation proofs (#1661). Only the API uses it. Leave it unset
    // until OD-6 is closed and the relay credential is bound; see docs/architecture/DEPLOYMENT.md.
    // ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS is that credential, the `[{ tenantId, apiKey }]` JSON array of the
    // delivery message's consumer (#1405). Without it each invitation reference ends dead after Core's retry budget.
    // ONTOS_COMMERCE_INVITATION_COMPANY_NAMES and ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES are the per-company
    // display name and claim-link template of the invitation message; they are not secrets, there is no default, and
    // while one is unset (or a `${...}` nothing resolved) no invitation message is released. Only the API reads them.
    credentialVariables: [
      'COMMERCE_INVITATION_PROOF_SEAL_KEY',
      'COMMERCE_PORTAL_AUTH_COMMUNICATION_RELAY_API_KEY',
      'COMMERCE_PORTAL_AUTH_EMAIL_ROUTE',
      'COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID',
      'ONTOS_PURCHASING_CONTEXT_KEY',
      'ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES',
      'ONTOS_COMMERCE_INVITATION_COMPANY_NAMES',
      'ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS',
    ],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(CUSTOMER_CONTEXT_UNIT),
    // Which workload may ask the Portal Auth realm about a customer session, per Tenant. Without it the
    // verification route grants nobody.
    // ONTOS_GUEST_SESSION_LIFETIME is how long an issued Guest session stays Current, for example `24 hours`; there is no
    // default and without it no Guest session is issued.
    // ONTOS_CUSTOMER_CONTEXT_CUSTOMER_CONFIGURATIONS names the one Inventory Customer Configuration of each Tenant the
    // Inventory-qualified context asks Inventory about; a Tenant without it gets no positive slice.
    operatorValues: [
      reference('COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS'),
      reference('ONTOS_CUSTOMER_CONTEXT_CUSTOMER_CONFIGURATIONS'),
      reference('ONTOS_GUEST_SESSION_LIFETIME'),
    ],
    unitId: CUSTOMER_CONTEXT_UNIT,
  },
  {
    apiDependencies: [
      cartApi,
      customerContextApi,
      // Only the Order Outbox Worker, which runs on Zerops, calls the Order API.
      zeropsOnly(ORDER_UNIT, 'ONTOS_ORDER_API_BASE_URL'),
      byUrl('payment-term-catalog', 'ONTOS_PAYMENT_TERM_CATALOG_API_BASE_URL'),
      byUrl('pricing', 'ONTOS_PRICING_API_BASE_URL'),
      shellGateway,
      byUrl('tax', 'ONTOS_TAX_API_BASE_URL'),
    ],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(ORDER_UNIT),
    operatorValues: [],
    unitId: ORDER_UNIT,
  },
  {
    apiDependencies: [shellGateway],
    // ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS is the reconciliation driver's `[{ tenantId, apiKey }]` JSON
    // array, read lazily per entry by the Payment Outbox Worker only.
    credentialVariables: ['ONTOS_PAYMENT_PROVIDER_CREDENTIALS', 'ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS'],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(PAYMENT_UNIT),
    // The public Shell origin Payment composes provider notification URLs from.
    operatorValues: [reference('ONTOS_PAYMENT_NOTIFICATION_BASE_URL')],
    unitId: PAYMENT_UNIT,
  },
  {
    // Payment Term Catalog asks Customer Context which customer payment terms use a Payment Term before retiring it,
    // with a context the Shell delegates to its module credential.
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(PAYMENT_TERM_CATALOG_UNIT),
    operatorValues: [],
    unitId: PAYMENT_TERM_CATALOG_UNIT,
  },
  {
    apiDependencies: [shellGateway],
    credentialVariables: ['ONTOS_PRICING_CONFIRMATION_SIGNING_SECRET'],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(PRICING_UNIT),
    operatorValues: [
      reference('ONTOS_PRICING_CONFIRMATION_KEY_LINEAGE_REF'),
      reference('ONTOS_PRICING_CONFIRMATION_KEY_REF'),
      reference('ONTOS_PRICING_CONFIRMATION_KEY_VERSION'),
    ],
    unitId: PRICING_UNIT,
  },
  {
    apiDependencies: [shellGateway],
    // ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES is the Privacy owner's JSON array of pre-verification binding
    // policies (#1406 D.8, #1405). It is not a secret and has no default: while it is unset (or a `${...}` nothing
    // resolved) Privacy binds nobody, so no invitation message is sent. Its values (controller, purpose version, legal
    // basis, validity) are the Privacy owner's decision, never this repository's. It is wired into every service that
    // runs Privacy code (`privacy`, `privacy-worker`, `outbox-worker-host`), but only the bind Action and the
    // eligibility Read read it; Portal Auth and the invitation source worker ask Privacy over its operations and hold
    // no policy. A set value that is not a valid policy array makes those two operations unavailable, never "no policy".
    // ONTOS_PRIVACY_RETENTION_RULE_APPROVALS is the Controller's approved Retention Rule versions (#586, #587), operator
    // data with no default: without it no rule can be recorded. Only the upsert Action reads it.
    credentialVariables: ['ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES', 'ONTOS_PRIVACY_RETENTION_RULE_APPROVALS'],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(PRIVACY_UNIT),
    operatorValues: [],
    // ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS is the Privacy owner's JSON array of exact source-processing contexts,
    // read by the source-processing Read alone. Only an absent variable or an unresolved reference names no
    // context. A malformed document, including a blank value or one invalid entry, makes that Read unavailable.
    requestServiceCredentialVariables: ['ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS'],
    unitId: PRIVACY_UNIT,
  },
  {
    // Promotion verifies the purchase-purpose context and the gross basis it was handed (E29 #1957).
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(PROMOTION_UNIT),
    operatorValues: [],
    unitId: PROMOTION_UNIT,
  },
  {
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(SYMMY_INTEGRATION_UNIT),
    operatorValues: [],
    unitId: SYMMY_INTEGRATION_UNIT,
  },
  {
    // TAX verifies the purchase-purpose context and states the gross basis of a candidate (E29 #898).
    apiDependencies: [shellGateway],
    credentialVariables: [],
    moduleCredentialHolders: SERVICE_AND_WORKER,
    moduleCredentialVariable: moduleCredentialVariable(TAX_UNIT),
    operatorValues: [],
    unitId: TAX_UNIT,
  },
];

export interface UnitRuntimeValues {
  readonly unitId: string;
  readonly variables: readonly string[];
}

/**
 * Per-environment values a unit's request service and Outbox Worker both read, whether or not it holds a module
 * credential. Operators keep them on `migrator`, a secret one as a sensitive service secret. A unit holds the work that
 * needs a missing one and says so.
 */
export const UNIT_RUNTIME_VALUES: readonly UnitRuntimeValues[] = [
  // Channel Publication (D27): the API base channels reach the unit at, the secret its public document keys are derived
  // from (sensitive, at least 32 bytes, never rotated in v1), the restore epoch its database must hold, the Controller
  // Legal Entity of each Tenant's sitemap records, and the base of the Shell's anonymous Core Media route, without which no
  // image address is published.
  {
    unitId: CHANNEL_PUBLICATION_UNIT,
    variables: [
      'ONTOS_CHANNEL_PUBLICATION_PUBLIC_BASE_URL',
      'ONTOS_CHANNEL_PUBLICATION_PUBLIC_KEY_SECRET',
      'ONTOS_CHANNEL_PUBLICATION_RECORD_CONTROLLERS',
      'ONTOS_CHANNEL_PUBLICATION_RESTORE_HOLD',
      'ONTOS_CORE_MEDIA_PUBLIC_BASE_URL',
    ],
  },
];

export interface WorkerOperatorValues {
  readonly unitId: string;
  readonly variables: readonly string[];
}

/**
 * Per-environment values only a unit's Outbox Worker reads, for units that need none on their request service. None is
 * a secret. Operators keep them as `migrator` variables; the worker holds the work that needs a missing one and says so.
 */
export const WORKER_OPERATOR_VALUES: readonly WorkerOperatorValues[] = [
  // The Tenants the refresh scheduler serves (a JSON array of ids).
  { unitId: CHANNEL_PUBLICATION_UNIT, variables: ['ONTOS_CHANNEL_PUBLICATION_SCHEDULER_TENANTS'] },
];

/** The part of a module manifest that declares its calls to other modules. */
interface ModuleCallDeclarations {
  readonly registeredWorkloadCalls?: readonly unknown[];
  readonly requirements?: {
    readonly operations: readonly { readonly callers?: readonly unknown[] }[];
  };
}

/**
 * Whether a module's manifest declares a call to another module: an operation requirement naming the
 * callers its SDK `call` may carry (only a requirement on another module's operation names any; Core runs
 * its own in-process), or a registered-workload call. Such a module needs its module credential.
 */
export const declaresModuleCalls = (manifest: ModuleCallDeclarations): boolean =>
  (manifest.registeredWorkloadCalls ?? []).length > 0 ||
  (manifest.requirements?.operations ?? []).some(({ callers }) => (callers ?? []).length > 0);

export const ownerRuntimeConfiguration = (unitId: string) =>
  OWNER_RUNTIME_CONFIGURATIONS.find((configuration) => configuration.unitId === unitId);

/** Whether the unit's request service receives its module credential; a `worker-only` unit's Outbox Worker alone does. */
export const requestServiceHoldsModuleCredential = (configuration: OwnerRuntimeConfiguration): boolean =>
  configuration.moduleCredentialHolders === SERVICE_AND_WORKER;

/** An owner API base under its origin: every unit serves its API below `/<unit>-api`. */
export const unitApiBaseUrl = (origin: string, unitId: string) => `${origin}/${unitId}-api`;

/**
 * One entry of `ONTOS_GATEWAY_MODULE_BINDINGS`: the Shell's key, the module it binds, and the release it runs.
 * `sourceAppId` takes the Shell's audience rule (a stable topology app ID, as in gateway-delegation-policy.ts).
 */
const GatewayModuleBindingSchema = Schema.Struct({
  compositionRevision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  providerKeyId: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('ProviderKeyId')),
  sourceAppId: Schema.String.check(
    Schema.makeFilter((value) =>
      /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u.test(value) ? undefined : 'sourceAppId must be a stable topology app ID',
    ),
  ).pipe(Schema.brand('SourceAppId')),
  sourceBuildMarker: Schema.String.check(Schema.isMinLength(1)),
});
const GatewayModuleBindingsSchema = Schema.fromJsonString(Schema.Array(GatewayModuleBindingSchema));

/** The module that owns each module credential, which the Shell must bind one-to-one. */
export const GATEWAY_MODULE_UNITS: readonly string[] = OWNER_RUNTIME_CONFIGURATIONS.map(({ unitId }) => unitId);

/**
 * Why `ONTOS_GATEWAY_MODULE_BINDINGS` must not be deployed, or `undefined` when it names exactly one
 * binding per module credential, all for one composition revision. It cannot see the published release:
 * the revision and build markers must still equal the release's at publish time (see DEPLOYMENT.md).
 */
export const gatewayModuleBindingsProblem = (value: string): string | undefined => {
  const decoded = Schema.decodeUnknownOption(GatewayModuleBindingsSchema)(value);
  if (Option.isNone(decoded)) {
    return 'a JSON array of module bindings is required';
  }
  const bindings = decoded.value;
  const sourceAppIds = EffectArray.sort(
    bindings.map(({ sourceAppId }) => sourceAppId),
    Order.String,
  );
  if (sourceAppIds.join('\n') !== EffectArray.sort(GATEWAY_MODULE_UNITS, Order.String).join('\n')) {
    return `exactly one binding per module credential is required (${GATEWAY_MODULE_UNITS.join(', ')})`;
  }
  if (new Set(bindings.map(({ providerKeyId }) => providerKeyId)).size !== bindings.length) {
    return 'each module credential must have its own provider key ID';
  }
  if (new Set(bindings.map(({ compositionRevision }) => compositionRevision)).size !== 1) {
    return 'every binding must name the same composition revision';
  }
  return undefined;
};
