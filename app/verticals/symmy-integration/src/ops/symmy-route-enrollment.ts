/**
 * Operator enrollment of one Symmy job route: every decision, without I/O.
 *
 * A route row (`symmy_integration.job_routes`) is the only authority the runtime reads for a Symmy route, and the
 * runtime role can only read it. This module decides what one enrollment of one route for one Tenant and company may
 * write, and why it refuses otherwise:
 *
 * - every route kind has an operation inventory; the stock route requires its one-time Inventory policy;
 * - the configuration names owner operations only (never an executable intent), each one in the route's inventory
 *   (what the route's admission plan and executor call and what its Shell dispatch reads), with every required one;
 * - a route that reads or writes one company's data names that company, and a customers route enrolls at least one
 *   complete customer plan;
 * - the routes of one source share the logical source identity their readers and writers compare;
 * - the lifecycle policy is one the retention configuration names for exactly this route;
 * - an exact replay changes nothing, any other difference is refused unless the operator asks to replace the route at
 *   the change token it read, and a replacement is refused while the route has outstanding work;
 * - a route that revises prices has the price list read route of its own company, which the Shell reads the current
 *   prices through, with its price reads.
 *
 * The owner operations come from the plan builders that call them, so a builder and its route inventory never name two
 * versions of one operation.
 */
import { computeCanonicalValueHash } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { Option, Schema } from 'effect';

import { SymmyRouteContextRequestSchema } from '../../shared/apis/symmy-route-context.ts';
import {
  SYMMY_ERP_MEMBERSHIP_CONTRACT,
  isSymmyErpMembershipNamespace,
} from '../../shared/domain/symmy-customer-group-batch.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobIdSchema, isSymmyCustomerIntakeRoute } from '../../shared/domain/symmy-job-identities.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import {
  SymmyJobLifecyclePolicyRefSchema,
  SymmyLifecycleRouteIdSchema,
} from '../../shared/domain/symmy-job-notification.ts';
import type { SymmyJobRetentionPolicy } from '../../shared/domain/symmy-job-retention.ts';
import { SymmyDecodedSourceSelectorSchema } from '../../shared/domain/symmy-source-selector.ts';
import { SyncAdmissionIdSchema } from '../../shared/resources/sync-admission.ts';
import type { symmyJobRoutes } from '../db/schema.ts';
import {
  addAddressOperation,
  addContactOperation,
  buyerVatOperation,
  counterpartyProfileOperation,
  createPartyOperation,
  onboardOperation,
  organizationIcoOperation,
  retailProfileOperation,
  updatePartyOperation,
  endContactOperation,
  removeAddressOperation,
  replaceIdentifierOperation,
  setCustomerNoteOperation,
  updateAddressOperation,
  updateContactOperation,
} from '../persistence/symmy-customer-plan.ts';
import {
  groupOperation,
  groupRevisionOperation,
  priceOperation,
  reviseOperation,
} from '../persistence/symmy-price-list-plan.ts';
import { priceGroupAssignmentOperations } from '../persistence/symmy-price-list-customers-plan.ts';
import {
  categoryAssignmentOperation,
  provisionStockItemOperation,
  readinessOperations,
  confirmGtinOperation,
  bindInitialVariantOperation,
  correctProductOperation,
  createProductOperation,
  createVariantOperation,
  updateProductOperation,
  variantFactsOperation,
  createProductUnitOperation,
  reactivateProductOperation,
  reactivateVariantOperation,
  retireProductOperation,
  retireVariantOperation,
  removeVariantTextOperation,
  setCategoriesOperation,
  retireGtinOperation,
  supplementaryFactsOperation,
} from '../persistence/symmy-product-plan.ts';
import { assignCatalogMediaOperation, catalogMediaOperations } from '../persistence/symmy-product-media-plan.ts';
import { setSourceProductVisibilityOperation } from '../persistence/symmy-product-visibility-plan.ts';
import { stockOperation } from '../persistence/symmy-stock-plan.ts';
import {
  createCategoryOperation,
  moveCategoryOperation,
  reactivateCategoryOperation,
  renameCategoryOperation,
} from '../persistence/symmy-category-plan.ts';
import { orderInvoiceImportOperation } from '../persistence/symmy-invoices-plan.ts';
import { SymmyRouteEnrollmentRefused } from './symmy-route-enrollment-refused.ts';
import type { SymmyRouteEnrollmentRefusal, SymmyRouteEnrollmentRefusalCode } from './symmy-route-enrollment-refused.ts';

/**
 * The admission contract a route admits new work under. A customer group customers route whose membership source is of
 * a namespace reserved for ERP memberships is an ERP membership route: it admits the ERP's customers of its group,
 * ordered by the membership ledger, under that contract alone. Every other route admits under `INTERNAL_C14`
 * (`input.fixtureId ?? 'INTERNAL_C14'`), a membership route of any other namespace included: it keeps admitting the
 * memberships its callers order themselves and never an ERP customer id.
 */
const admissionFixtureIds = ({
  configuration,
  routeKey,
}: Pick<SymmyRouteEnrollmentRequest, 'configuration' | 'routeKey'>): readonly string[] =>
  routeKey === 'customerGroupCustomersBatch' &&
  configuration.items.some(({ source }) => isSymmyErpMembershipNamespace(source.sourceNamespace))
    ? [SYMMY_ERP_MEMBERSHIP_CONTRACT]
    : ['INTERNAL_C14'];
const catalogModule = 'commerce.catalog';
const pricingModule = 'commerce.pricing';
const priceGroupModule = 'pricing.price-group-catalog';
const partyModule = 'party.registry';
const customerModule = 'commerce.customer-context';
const customerProfileSourceRead = 'commerce.customer-context.api.customer-profile-source';
const partyProfileExportRead = 'party.registry.api.source-profile-export';
const organizationRecordFactsRead = 'party.registry.api.organization-record-facts';
const customerProfileSourceFactsRead = 'commerce.customer-context.api.customer-profile-source-facts';
const sourceContactPointsRead = 'party.registry.api.source-contact-points';
const savedAddressBindingsRead = 'commerce.customer-context.api.saved-address-source-bindings';
const organizationIcoRead = 'commerce.customer-context.api.organization-customer-profile-ico';
const priceWrites: ReadonlySet<string> = new Set([priceOperation.entrypointKey, reviseOperation.entrypointKey]);
const currentPricesEntrypoint = 'commerce.pricing.api.current-prices-by-identity';
/** The read `readSymmyPriceFacts` requires of the price list read route before a route may revise prices. */
const revisionReads: readonly SymmyOwnerOperation[] = [
  { entrypointKey: currentPricesEntrypoint, moduleId: pricingModule, schemaVersion: '1' },
];

const RouteKeySchema = SymmyRouteContextRequestSchema.fields.routeKey;
export type SymmyEnrollmentRouteKey = typeof RouteKeySchema.Type;
const versionText = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(80));

/**
 * What names one stored route: the selector it is found by (Tenant, integration principal, company, route kind and
 * code) and its route id. A deactivation names the route by nothing else.
 */
export const SymmyRouteReferenceSchema = Schema.Struct({
  /** Absent only for a Tenant-only route. */
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  /** The integration principal Symmy authenticates as, through its API-key binding. */
  principalId: PrincipalIdSchema,
  /** The code the Symmy path names a selected Customer Group by; only the Customer Group membership route has one. */
  routeCode: Schema.optionalKey(SymmyDecodedSourceSelectorSchema.members[0].fields.code),
  /** Chosen by the operator, so the retention configuration can name the route before it is written. */
  routeId: SymmyLifecycleRouteIdSchema,
  routeKey: RouteKeySchema,
  tenantId: TenantIdSchema,
});
export type SymmyRouteReference = typeof SymmyRouteReferenceSchema.Type;

/** One route of one Tenant, company and integration principal, exactly as the operator reviewed it. */
export const SymmyRouteEnrollmentRequestSchema = Schema.Struct({
  ...SymmyRouteReferenceSchema.fields,
  configuration: SymmyFixtureExecutionPlanSchema,
  /** Required for a route that admits writes; it pins their retention. */
  lifecyclePolicy: Schema.optionalKey(SymmyJobLifecyclePolicyRefSchema),
  mappingVersion: versionText,
  routeRevision: versionText,
});
export type SymmyRouteEnrollmentRequest = typeof SymmyRouteEnrollmentRequestSchema.Type;

const refusal = (code: SymmyRouteEnrollmentRefusalCode, detail: string): SymmyRouteEnrollmentRefusal => ({
  code,
  detail,
});
const refuseWhen = (failed: boolean, code: SymmyRouteEnrollmentRefusalCode, detail: string) =>
  failed ? [refusal(code, detail)] : [];

/** Who makes a call: the Shell or the Symmy admission for the integration principal, or the route's executor. */
export const SymmyRouteCallerSchema = Schema.Literals(['integration', 'executor']);
/** One published operation, by entrypoint and version. */
export interface SymmyRouteCallRef {
  readonly entrypointKey: string;
  readonly schemaVersion: string;
}
/** One owner operation, as a plan builder calls it. */
export interface SymmyOwnerOperation extends SymmyRouteCallRef {
  readonly moduleId: string;
}
export interface SymmyRouteInventoryOperation extends SymmyRouteCallRef {
  readonly caller: typeof SymmyRouteCallerSchema.Type;
  /** The item entity kind the admission plan reads an executor operation from. */
  readonly entityKind?: string;
  /** Published reads the Shell makes with the integration principal's assertion before it admits this operation. */
  readonly integrationReads?: readonly SymmyRouteAdmissionRead[];
  readonly moduleId: string;
  /** Registered reads the executor makes for this operation, besides its own call and the recoveries of it. */
  readonly reads?: readonly SymmyRouteCallRef[];
  readonly required: boolean;
}
/** A published read the Symmy admission makes with the integration principal's own assertion. */
export interface SymmyRouteAdmissionRead extends SymmyRouteCallRef {
  readonly moduleId: string;
}
/** Logical sources whose routes the readers and writers compare field by field. */
const SourceFamilySchema = Schema.Literals(['customerGroups', 'customers', 'priceLists', 'products']);
type SourceFamily = typeof SourceFamilySchema.Type;
export interface SymmyRouteInventory {
  /** How the route admits work: a durable job, a synchronous admission, or none (a read). */
  readonly admission: 'job' | 'read' | 'sync';
  readonly admissionOperations?: readonly SymmyRouteAdmissionRead[];
  /** The route reads or writes a company's data and is unusable without one. */
  readonly companyRequired?: boolean;
  /** The complete owner plans of which the route enrolls at least one, each serving a request alone. */
  readonly completePlans?: readonly (readonly SymmyOwnerOperation[])[];
  readonly family?: SourceFamily;
  readonly operations: readonly SymmyRouteInventoryOperation[];
  /** The route is one per selected Customer Group: it names a route code and the selector it resolves to. */
  readonly selected?: boolean;
  /** Every item names one entity kind: the record type its reader asks the owner for. */
  readonly uniformEntityKind?: boolean;
}
const executor = (
  { entrypointKey, moduleId, schemaVersion }: SymmyOwnerOperation,
  options: {
    readonly entityKind?: string;
    readonly integrationReads?: readonly SymmyRouteAdmissionRead[];
    readonly reads?: readonly SymmyRouteCallRef[];
    readonly required?: boolean;
  } = {},
): SymmyRouteInventoryOperation => {
  const operation: SymmyRouteInventoryOperation = {
    caller: 'executor',
    entrypointKey,
    moduleId,
    required: options.required ?? false,
    schemaVersion,
  };
  if (options.entityKind !== undefined) {
    Object.assign(operation, { entityKind: options.entityKind });
  }
  if (options.integrationReads !== undefined) {
    Object.assign(operation, { integrationReads: options.integrationReads });
  }
  if (options.reads !== undefined) {
    Object.assign(operation, { reads: options.reads });
  }
  return operation;
};
const shellRead = (moduleId: string, entrypointKey: string, required = false): SymmyRouteInventoryOperation => ({
  caller: 'integration',
  entrypointKey,
  moduleId,
  required,
  schemaVersion: '1',
});
const read = (entrypointKey: string): SymmyRouteCallRef => ({ entrypointKey, schemaVersion: '1' });
const customerIntakeOperations = [
  // 2: the source-processing Read grew the Communications intended use (AD-1); Symmy's request is unchanged
  { entrypointKey: 'privacy.core.api.source-processing-eligibility', moduleId: 'privacy.core', schemaVersion: '2' },
  { entrypointKey: 'privacy.core.admit-source-processing-subject', moduleId: 'privacy.core', schemaVersion: '1' },
];
const catalogSourceProducts = read('commerce.catalog.api.catalog-source-products');
const productImportState = read('commerce.catalog.api.product-import-state');
const priceGroupAssociations = read('pricing.price-group-catalog.api.price-group-source-associations');
const currentPricesRead = read(currentPricesEntrypoint);
/** The Customer Group operations the synchronous admission and the membership adapter call; no plan builder names them. */
const customerGroupOperation = (entrypointKey: string): SymmyOwnerOperation => ({
  entrypointKey,
  moduleId: customerModule,
  schemaVersion: '1',
});

/**
 * The route-specific operation inventories, each read from the code that plans, executes and dispatches the route:
 *
 * - categoriesBatch: the create, rename and move `buildSymmyCategoryPlan` looks up, the reactivation it needs for a
 *   retired category sent again, and the Catalog category source
 *   read the Shell makes with the integration principal for what Catalog holds before it admits
 *   (`readSymmyCategoryFacts`). Its items name the CATEGORY record type.
 * - productsBatch: the operations `buildSymmyProductPlan` and `priceContextOf` look up by entity kind; the Catalog
 *   source lookup the adapters make before and after a Catalog write (`readCatalogSourceProduct`,
 *   `verifyExistingCatalogTarget`) and the Shell makes with the integration principal for what Catalog holds for
 *   each product before it admits (`readSymmyProductCatalogFacts`); the association read the Shell makes
 *   for a price that names a price group (`readSymmyProductPriceGroupFacts`); the current price read that proves a
 *   price sent unchanged is still held (`keptOutcome`). A products route enrolled without the
 *   Catalog source lookup replays what it admitted and admits nothing new until it is enrolled again. The
 *   Shell also reads what a re-import compares with (`product-import-state`), the direct category assignments
 *   (`catalog-category-source` ASSIGNMENTS; the LIST of the categories of the request runs in the categoriesBatch
 *   route's scope), the units the rows name (`product-units-by-code`) and the GTINs of held Variants
 *   (`variant-gtin-assignments`, company routes only). The adapters read the import state again for a Unit write
 *   and a readiness step of a held Product (`heldDependentIntent`). The supplementary facts, unit, category removal
 *   and GTIN retirement writes are needed only by rows that change them.
 * - priceListsBatchUpsert: the Price Group create, definition revision, Price define and revise
 *   `buildSymmyPriceListPlan` looks up; the catalog head read before a create (`readCatalogHead`), the association
 *   read that resolves a created list (`readCreatedPriceGroup`) and that fences a list sent unchanged
 *   (`keptOutcome`), and the reads of `verifyBatchPriceGroup`.
 * - priceListPricesBatch: the define and revise `buildSymmyPriceBatchPlan` looks up; the current price and
 *   association reads of `verifyBatchPriceGroup` and `keptOutcome`.
 *   Both price routes take only ERP keys, so an operator also has to configure `priceSource.defaults` (channel,
 *   market and unit basis), the principal's productsBatch route (its Catalog source resolves a `sku` to a variant)
 *   and its priceLists route, through which the Shell reads the current prices (`readSymmyPriceFacts`).
 * - customersBatch: the reads the Shell makes of what the owners hold for each customer before it admits
 *   (`readSymmyCustomerFacts`: the current profile, its source facts, the contacts and the saved addresses the source
 *   wrote); the Party and Customer Context operations `buildSymmyCustomerPlan` looks up on the entity kind of
 *   its Party create, which builds no plan without the route's company and needs a person plan (Party create, Retail
 *   profile) or an organization plan (Party create, Counterparty onboarding and profile) (`enrolledSource`); the
 *   current profile read before a company ICO change (`currentOrganizationIcoTarget`); the Privacy intake check the
 *   admission makes with the integration principal (`requireSymmyCustomerIntakePrivacy`).
 * - customerGroupsBatch: the Customer Group create and update a synchronous admission executes (`syncIntentAllowed`);
 *   the definition read the Shell makes for each group code with the integration principal before it admits, which
 *   it makes only for a route that enrolls it and names a company (`readSymmyCustomerGroupDefinitionFacts`).
 * - priceListCustomersBatch: the two price group assignments `buildSymmyPriceListCustomersPlan` plans; the current
 *   profile and source facts reads the Shell makes for each customer before it admits. The list's price group is read in the scope of
 *   the priceLists route (`readSymmyPriceListCustomersFacts`). It shares the customers' source, whose Privacy
 *   authority the owner checks on each assignment.
 * - customerGroupCustomersBatch: the membership apply of one selected Customer Group and the group definition read
 *   the adapter makes before it (`currentMembershipDefinition`).
 * - adminOrders: the Order export read, and optionally the Catalog variant code read (SKU and product name of the
 *   lines) and the Customer Context source facts read (ERP `customerId` and ICO of the buyer), which the Shell reads in
 *   the scope of the customersBatch route (`readSymmyOrders`).
 * - invoicesBatch: the Order invoice import `buildSymmyInvoicesPlan` plans, one per row. Its source is the route's.
 * - adminProducts, adminCustomers, priceLists, adminRegions: the reads `SymmyGovernedDispatch.read` and its
 *   projections require (`requireRouteRead`, `requireReadOperation`) or use when the route enrolls them
 *   (`routeAllows`). The customer page read is published for a company only (its `legalEntityScope: 'required'`)
 *   and so is the regions projection (`route.legalEntityId === undefined` answers projection_not_configured).
 *   priceLists also lends its reads to the two price routes (`readSymmyPriceFacts`).
 *
 * The job read (GET jobs/{id}) has no route: it is the poll workload every job route requires of its key.
 */
const symmyRouteInventories = new Map<SymmyEnrollmentRouteKey, SymmyRouteInventory>([
  [
    'inventoryStockBatch',
    {
      admission: 'sync',
      operations: [
        executor(stockOperation, { entityKind: 'STOCK', required: true }),
        shellRead('commerce.inventory', 'commerce.inventory.api.source-stock-position-resolution', true),
      ],
      uniformEntityKind: true,
    },
  ],
  [
    'categoriesBatch',
    {
      admission: 'job',
      operations: [
        executor(createCategoryOperation, { entityKind: 'CATEGORY', required: true }),
        executor(renameCategoryOperation, { entityKind: 'CATEGORY', required: true }),
        executor(moveCategoryOperation, { entityKind: 'CATEGORY', required: true }),
        executor(reactivateCategoryOperation, { entityKind: 'CATEGORY' }),
        shellRead(catalogModule, 'commerce.catalog.api.catalog-category-source', true),
      ],
    },
  ],
  [
    'priceListCustomersBatch',
    {
      admission: 'sync',
      companyRequired: true,
      family: 'customers',
      operations: [
        shellRead(customerModule, customerProfileSourceRead, true),
        shellRead(customerModule, customerProfileSourceFactsRead, true),
        executor(priceGroupAssignmentOperations.retail, { required: true }),
        executor(priceGroupAssignmentOperations.counterparty, { required: true }),
      ],
      uniformEntityKind: true,
    },
  ],
  [
    'adminCustomers',
    {
      admission: 'read',
      companyRequired: true,
      family: 'customers',
      operations: [
        shellRead(customerModule, 'commerce.customer-context.api.customer-profile-source-page', true),
        shellRead(customerModule, 'commerce.customer-context.api.customer-profile-ico'),
        shellRead(customerModule, 'commerce.customer-context.api.organization-customer-profile-ico'),
        shellRead(customerModule, 'commerce.customer-context.api.customer-profile-source-parties'),
        shellRead(partyModule, 'party.registry.api.source-profile-export'),
        shellRead(partyModule, 'party.registry.api.organization-business-name-export'),
        shellRead(partyModule, 'party.registry.api.source-party-search'),
      ],
      uniformEntityKind: true,
    },
  ],
  [
    'adminOrders',
    {
      admission: 'read',
      companyRequired: true,
      operations: [
        shellRead('commerce.order', 'commerce.order.api.accepted-orders', true),
        // Without it lines carry no SKU and no name, without the second no order names its ERP customer.
        shellRead(catalogModule, 'commerce.catalog.api.variant-codes'),
        shellRead(customerModule, 'commerce.customer-context.api.customer-profile-source-facts'),
      ],
    },
  ],
  [
    'invoicesBatch',
    {
      admission: 'sync',
      companyRequired: true,
      operations: [executor(orderInvoiceImportOperation, { required: true })],
    },
  ],
  [
    'adminProducts',
    {
      admission: 'read',
      family: 'products',
      operations: [shellRead(catalogModule, 'commerce.catalog.api.catalog-source-product-page', true)],
    },
  ],
  [
    'adminRegions',
    {
      admission: 'read',
      companyRequired: true,
      operations: [
        shellRead('commerce.market-catalog', 'commerce.market-catalog.api.current-market-catalog', true),
        shellRead(pricingModule, 'commerce.pricing.api.current-supported-currencies', true),
      ],
    },
  ],
  [
    'customerGroupCustomersBatch',
    {
      admission: 'job',
      companyRequired: true,
      family: 'customerGroups',
      operations: [
        shellRead(customerModule, customerProfileSourceRead),
        executor(customerGroupOperation('commerce.customer-context.apply-customer-group-membership-source'), {
          reads: [read('commerce.customer-context.api.customer-group-definition-source')],
          required: true,
        }),
      ],
      selected: true,
    },
  ],
  [
    'customerGroupsBatch',
    {
      admission: 'sync',
      companyRequired: true,
      family: 'customerGroups',
      operations: [
        // Either write serves a request alone: a route may only create, only update the groups already bound, or both.
        // A route that enrolls neither is refused as one that admits writes and enrolls no owner write.
        executor(customerGroupOperation('commerce.customer-context.create-customer-group')),
        executor(customerGroupOperation('commerce.customer-context.update-customer-group')),
        shellRead(customerModule, 'commerce.customer-context.api.customer-group-definition-source', true),
      ],
    },
  ],
  [
    'customersBatch',
    {
      admission: 'job',
      companyRequired: true,
      completePlans: [
        [createPartyOperation, updatePartyOperation, replaceIdentifierOperation, retailProfileOperation],
        [
          createPartyOperation,
          updatePartyOperation,
          replaceIdentifierOperation,
          onboardOperation,
          counterpartyProfileOperation,
        ],
      ],
      family: 'customers',
      operations: [
        executor(createPartyOperation, { required: true }),
        executor(onboardOperation),
        executor(updatePartyOperation, {
          reads: [read(partyProfileExportRead), read(organizationRecordFactsRead)],
        }),
        executor(replaceIdentifierOperation, { required: true }),
        executor(addContactOperation, { reads: [read(partyProfileExportRead)] }),
        executor(updateContactOperation),
        executor(endContactOperation),
        executor(retailProfileOperation),
        executor(counterpartyProfileOperation),
        executor(addAddressOperation),
        executor(updateAddressOperation),
        executor(removeAddressOperation),
        executor(setCustomerNoteOperation),
        executor(buyerVatOperation),
        executor(organizationIcoOperation, {
          reads: [read(customerProfileSourceRead), read(organizationIcoRead)],
        }),
        shellRead(customerModule, customerProfileSourceRead, true),
        shellRead(customerModule, customerProfileSourceFactsRead, true),
        shellRead(partyModule, sourceContactPointsRead, true),
        shellRead(customerModule, savedAddressBindingsRead, true),
      ],
      uniformEntityKind: true,
    },
  ],
  [
    'priceListPricesBatch',
    {
      admission: 'job',
      family: 'priceLists',
      operations: [
        executor(priceOperation, { entityKind: 'PRICE', reads: [priceGroupAssociations] }),
        executor(reviseOperation, {
          entityKind: 'PRICE',
          integrationReads: revisionReads,
          reads: [currentPricesRead, priceGroupAssociations],
        }),
        shellRead(priceGroupModule, priceGroupAssociations.entrypointKey, true),
      ],
    },
  ],
  [
    'priceLists',
    {
      admission: 'read',
      family: 'priceLists',
      operations: [
        shellRead(priceGroupModule, priceGroupAssociations.entrypointKey, true),
        shellRead(priceGroupModule, 'pricing.price-group-catalog.api.price-group-definition', true),
        shellRead(pricingModule, 'commerce.pricing.api.price-group-source-prices'),
        shellRead(pricingModule, currentPricesEntrypoint),
      ],
    },
  ],
  [
    'priceListsBatchUpsert',
    {
      admission: 'job',
      family: 'priceLists',
      operations: [
        executor(groupOperation, {
          entityKind: 'PRICE_GROUP',
          reads: [read('pricing.price-group-catalog.api.price-group-catalog-head')],
          required: true,
        }),
        // Optional only so that a route of new lists can be enrolled: a list that already exists needs both
        // revisions, and its current prices are read through the principal's priceLists route.
        executor(groupRevisionOperation, { entityKind: 'PRICE_GROUP', reads: [priceGroupAssociations] }),
        executor(priceOperation, { entityKind: 'PRICE', reads: [priceGroupAssociations] }),
        executor(reviseOperation, {
          entityKind: 'PRICE',
          integrationReads: revisionReads,
          reads: [currentPricesRead, priceGroupAssociations],
        }),
        shellRead(priceGroupModule, priceGroupAssociations.entrypointKey, true),
      ],
    },
  ],
  [
    'productsBatch',
    {
      admission: 'job',
      family: 'products',
      operations: [
        executor(createProductOperation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts], required: true }),
        executor(bindInitialVariantOperation, {
          entityKind: 'PRODUCT',
          reads: [catalogSourceProducts],
          required: true,
        }),
        executor(correctProductOperation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts], required: true }),
        executor(categoryAssignmentOperation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts] }),
        executor(updateProductOperation, {
          entityKind: 'PRODUCT',
          reads: [catalogSourceProducts, productImportState],
        }),
        ...readinessOperations.flatMap((operation) =>
          operation.entrypointKey === updateProductOperation.entrypointKey
            ? []
            : [executor(operation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts, productImportState] })],
        ),
        executor(supplementaryFactsOperation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts] }),
        executor(createProductUnitOperation, { entityKind: 'PRODUCT' }),
        executor(setCategoriesOperation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts] }),
        executor(reactivateProductOperation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts] }),
        executor(reactivateVariantOperation, { entityKind: 'VARIANT', reads: [catalogSourceProducts] }),
        executor(retireProductOperation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts, productImportState] }),
        executor(retireVariantOperation, { entityKind: 'VARIANT', reads: [catalogSourceProducts] }),
        executor(removeVariantTextOperation, { entityKind: 'VARIANT', reads: [catalogSourceProducts] }),
        executor(retireGtinOperation, { entityKind: 'VARIANT', reads: [catalogSourceProducts] }),
        executor(provisionStockItemOperation, { entityKind: 'PRODUCT' }),
        executor(setSourceProductVisibilityOperation, { entityKind: 'PRODUCT', reads: [catalogSourceProducts] }),
        ...catalogMediaOperations.map((operation) =>
          executor(operation, {
            entityKind: 'PRODUCT',
            reads:
              operation === assignCatalogMediaOperation
                ? [catalogSourceProducts, read('commerce.catalog.api.catalog-media-current')]
                : [catalogSourceProducts],
          }),
        ),
        executor(createVariantOperation, { entityKind: 'VARIANT', reads: [catalogSourceProducts] }),
        executor(variantFactsOperation, { entityKind: 'VARIANT', reads: [catalogSourceProducts] }),
        executor(confirmGtinOperation, {
          entityKind: 'VARIANT',
          reads: [catalogSourceProducts, read('commerce.catalog.api.gtin-current')],
        }),
        executor(priceOperation, { entityKind: 'PRICE' }),
        // A route that enrolls it changes the price of a list it already holds; its current price is read through
        // the principal's priceLists route.
        executor(reviseOperation, {
          entityKind: 'PRICE',
          integrationReads: revisionReads,
          reads: [currentPricesRead],
        }),
        shellRead(catalogModule, catalogSourceProducts.entrypointKey, true),
        shellRead(catalogModule, productImportState.entrypointKey),
        shellRead(catalogModule, 'commerce.catalog.api.catalog-category-source'),
        shellRead(catalogModule, 'commerce.catalog.api.product-units-by-code'),
        shellRead(catalogModule, 'commerce.catalog.api.variant-gtin-assignments'),
        shellRead(priceGroupModule, priceGroupAssociations.entrypointKey),
      ],
    },
  ],
]);

const sameOperation = (left: SymmyOwnerOperation, right: SymmyOwnerOperation) =>
  left.moduleId === right.moduleId &&
  left.entrypointKey === right.entrypointKey &&
  left.schemaVersion === right.schemaVersion;
export const symmyOperationName = ({ entrypointKey, schemaVersion }: SymmyRouteCallRef) =>
  `${entrypointKey}@${schemaVersion}`;

/**
 * The inventory of the route, or the typed reason it cannot be enrolled. A route the runtime admits through the
 * customer intake check (`isSymmyCustomerIntakeRoute`) needs that check's operations besides its own.
 */
export const symmyRouteInventoryOf = (
  routeKey: SymmyEnrollmentRouteKey,
): Option.Option<SymmyRouteInventory> | SymmyRouteEnrollmentRefusal =>
  Option.fromUndefinedOr(symmyRouteInventories.get(routeKey)).pipe(
    Option.map((inventory) =>
      isSymmyCustomerIntakeRoute(routeKey)
        ? {
            ...inventory,
            admissionOperations: [...(inventory.admissionOperations ?? []), ...customerIntakeOperations],
          }
        : inventory,
    ),
  );

/** The operations a configuration enrolls, with the entity kind of the item naming each. */
const enrolledOperations = (configuration: SymmyFixtureExecutionPlan) =>
  configuration.items.flatMap(({ effects, source }) =>
    effects.map(({ operation }) => ({ entityKind: source.entityKind, operation })),
  );
/** The inventory operations a configuration enrolls. */
export const symmyEnrolledInventory = (inventory: SymmyRouteInventory, configuration: SymmyFixtureExecutionPlan) => {
  const configured = enrolledOperations(configuration);
  const ledger = configuration.items.some(({ source }) => isSymmyErpMembershipNamespace(source.sourceNamespace));
  return inventory.operations.flatMap((operation) => {
    if (!configured.some((enrolled) => sameOperation(enrolled.operation, operation))) {
      return [];
    }
    return [
      ledger && operation.entrypointKey === 'commerce.customer-context.apply-customer-group-membership-source'
        ? { ...operation, reads: [...(operation.reads ?? []), read(customerProfileSourceRead)] }
        : operation,
    ];
  });
};

/** A route with complete plans enrolls every operation of at least one of them. */
const completePlanRefusals = (
  routeKey: SymmyEnrollmentRouteKey,
  inventory: SymmyRouteInventory,
  enrolled: ReturnType<typeof enrolledOperations>,
) => {
  const plans = inventory.completePlans ?? [];
  return refuseWhen(
    plans.length > 0 &&
      !plans.some((plan) => plan.every((needed) => enrolled.some(({ operation }) => sameOperation(operation, needed)))),
    'required_operation_missing',
    `${routeKey} enrolls no complete plan: ${plans.map((plan) => plan.map(symmyOperationName).join(' + ')).join(' or ')}`,
  );
};

const selectorRefusals = (request: SymmyRouteEnrollmentRequest, inventory: SymmyRouteInventory) => {
  const { selector } = request.configuration;
  if (inventory.selected !== true) {
    return [
      ...refuseWhen(
        selector !== undefined,
        'configuration_field_not_allowed',
        `${request.routeKey} resolves no selected Customer Group`,
      ),
      ...refuseWhen(request.routeCode !== undefined, 'route_code_invalid', `${request.routeKey} has no route code`),
    ];
  }
  const logicalRoute: string = request.configuration.sourceRouteId ?? request.routeId;
  return [
    ...refuseWhen(
      request.routeCode === undefined,
      'route_code_invalid',
      'A selected Customer Group route names the code its path selects the group by',
    ),
    ...refuseWhen(
      selector === undefined ||
        selector.kind !== 'CUSTOMER_GROUP' ||
        selector.source.entityKind !== 'CUSTOMER_GROUP' ||
        selector.source.route.tenantId !== request.tenantId ||
        selector.source.route.integrationRouteId !== logicalRoute ||
        selector.target?.tenantId !== request.tenantId ||
        selector.target.moduleId !== customerModule ||
        selector.target.resourceType !== 'commerce.customer-context.customer-group',
      'selector_invalid',
      'The selector names one Customer Group of this Tenant, created by the source route this route runs under',
    ),
  ];
};

const inventoryPolicyRefusals = (
  request: SymmyRouteEnrollmentRequest,
  enrolled: ReturnType<typeof enrolledOperations>,
) => {
  const { configuration } = request;
  return refuseWhen(
    (request.routeKey === 'inventoryStockBatch' && configuration.inventorySource === undefined) ||
      ((configuration.inventorySource !== undefined || configuration.inventoryBackendId !== undefined) &&
        (configuration.inventorySource === undefined ||
          configuration.inventorySource.policyRef.tenantId !== request.tenantId ||
          configuration.inventorySource.issuer.backendId !== configuration.inventoryBackendId)) ||
      (request.routeKey === 'productsBatch' &&
        (configuration.inventorySource !== undefined) !==
          enrolled.some(({ operation }) => sameOperation(operation, provisionStockItemOperation))),
    'configuration_field_not_allowed',
    'Product provisioning and stock resolution name one tenant-local Inventory policy and its exact selected backend',
  );
};

const catalogCategoryRefusals = (
  { configuration, routeKey, tenantId: requestTenantId }: SymmyRouteEnrollmentRequest,
  enrolled: ReturnType<typeof enrolledOperations>,
) =>
  refuseWhen(
    configuration.catalogCategories !== undefined &&
      (routeKey !== 'productsBatch' ||
        configuration.catalogCategories.some(({ tenantId }) => tenantId !== requestTenantId) ||
        !enrolled.some(
          ({ entityKind, operation }) =>
            entityKind === 'PRODUCT' && sameOperation(operation, categoryAssignmentOperation),
        )),
    'configuration_field_not_allowed',
    'Catalog Categories are tenant-local, belong to a Product route and need its Category assignment operation',
  );

/** The configured e-shops sell for the route's company, and their rules are written by one Assortment operation. */
const catalogEshopRefusals = (
  { configuration, legalEntityId, routeKey }: SymmyRouteEnrollmentRequest,
  enrolled: ReturnType<typeof enrolledOperations>,
) =>
  refuseWhen(
    configuration.catalogEshops !== undefined &&
      (routeKey !== 'productsBatch' ||
        legalEntityId === undefined ||
        !enrolled.some(
          ({ entityKind, operation }) =>
            entityKind === 'PRODUCT' && sameOperation(operation, setSourceProductVisibilityOperation),
        )),
    'configuration_field_not_allowed',
    'E-shops belong to a Product route of one company and need its Assortment visibility operation',
  );

const catalogImageSourceRefusals = (
  { configuration, routeKey }: SymmyRouteEnrollmentRequest,
  enrolled: ReturnType<typeof enrolledOperations>,
) =>
  refuseWhen(
    configuration.catalogImageSources !== undefined &&
      (routeKey !== 'productsBatch' ||
        catalogMediaOperations.some(
          (needed) =>
            !enrolled.some(({ entityKind, operation }) => entityKind === 'PRODUCT' && sameOperation(operation, needed)),
        )),
    'configuration_field_not_allowed',
    'Image sources belong to a Product route and need its Catalog media operations',
  );

const catalogTaxCategoryRefusals = ({ configuration, routeKey }: SymmyRouteEnrollmentRequest) =>
  refuseWhen(
    configuration.catalogTaxCategories !== undefined && routeKey !== 'productsBatch',
    'configuration_field_not_allowed',
    'Only a Product route maps VAT rates to Catalog tax categories',
  );

/** What the request itself must satisfy, before any state is read. */
export const symmyRouteRequestRefusals = (
  request: SymmyRouteEnrollmentRequest,
  inventory: SymmyRouteInventory,
): readonly SymmyRouteEnrollmentRefusal[] => {
  const { configuration } = request;
  const enrolled = enrolledOperations(configuration);
  const [first] = configuration.items;
  const writesPrices = enrolled.some(({ operation }) => priceWrites.has(operation.entrypointKey));
  return [
    ...refuseWhen(
      configuration.items.some(({ effects }) => effects.some(({ intent }) => intent !== undefined)),
      'owner_intent_enrolled',
      'A route names the owner operations it may use, never an executable intent',
    ),
    ...refuseWhen(
      (configuration.inventorySource !== undefined || configuration.inventoryBackendId !== undefined) &&
        request.routeKey !== 'inventoryStockBatch' &&
        request.routeKey !== 'productsBatch',
      'configuration_field_not_allowed',
      `${request.routeKey} enrolls no Inventory source policy`,
    ),
    ...inventoryPolicyRefusals(request, enrolled),
    ...catalogCategoryRefusals(request, enrolled),
    ...catalogImageSourceRefusals(request, enrolled),
    ...catalogEshopRefusals(request, enrolled),
    ...catalogTaxCategoryRefusals(request),
    ...refuseWhen(
      configuration.catalogReadiness !== undefined &&
        (request.routeKey !== 'productsBatch' ||
          configuration.catalogReadiness.unitRef.tenantId !== request.tenantId ||
          readinessOperations.some(
            (operation) =>
              !enrolled.some((entry) => entry.entityKind === 'PRODUCT' && sameOperation(entry.operation, operation)),
          ) ||
          (configuration.inventorySource !== undefined &&
            computeCanonicalValueHash(configuration.catalogReadiness.unitRef) !==
              computeCanonicalValueHash(configuration.inventorySource.unitRef))),
      'configuration_field_not_allowed',
      'Catalog readiness is a Product route policy with the tenant-local Inventory Unit',
    ),
    ...selectorRefusals(request, inventory),
    ...refuseWhen(
      request.routeKey !== 'customerGroupCustomersBatch' &&
        configuration.items.some(({ source }) => isSymmyErpMembershipNamespace(source.sourceNamespace)),
      'configuration_field_not_allowed',
      'Only an ERP membership route may enroll the ledger namespace',
    ),
    ...enrolled.flatMap(({ entityKind, operation }) => {
      const listed = inventory.operations.find((candidate) => sameOperation(candidate, operation));
      if (listed === undefined) {
        return [
          refusal(
            'operation_not_in_route_inventory',
            `${symmyOperationName(operation)} is neither called by the ${request.routeKey} plan nor read by its dispatch`,
          ),
        ];
      }
      return refuseWhen(
        listed.entityKind !== undefined && listed.entityKind !== entityKind,
        'operation_entity_kind_mismatch',
        `${symmyOperationName(operation)} is read from a ${listed.entityKind ?? ''} item, not ${entityKind}`,
      );
    }),
    ...refuseWhen(
      inventory.uniformEntityKind === true &&
        configuration.items.some(({ source }) => source.entityKind !== first.source.entityKind),
      'operation_entity_kind_mismatch',
      `Every item of ${request.routeKey} names the one record type its reader and writer share`,
    ),
    ...inventory.operations.flatMap((operation) =>
      refuseWhen(
        operation.required && !enrolled.some((candidate) => sameOperation(candidate.operation, operation)),
        'required_operation_missing',
        `${request.routeKey} cannot serve a request without ${symmyOperationName(operation)}`,
      ),
    ),
    // An ERP membership route names customers by their ERP id, so the Shell reads each one's current profile.
    ...refuseWhen(
      admissionFixtureIds(request).includes(SYMMY_ERP_MEMBERSHIP_CONTRACT) &&
        !enrolled.some(
          ({ operation }) =>
            operation.moduleId === customerModule && operation.entrypointKey === customerProfileSourceRead,
        ),
      'required_operation_missing',
      `${request.routeKey} of an ERP membership namespace cannot serve a request without ${customerProfileSourceRead}`,
    ),
    ...refuseWhen(
      inventory.admission !== 'read' &&
        !symmyEnrolledInventory(inventory, configuration).some(({ caller }) => caller === 'executor'),
      'required_operation_missing',
      `${request.routeKey} admits writes and enrolls no owner write`,
    ),
    ...completePlanRefusals(request.routeKey, inventory, enrolled),
    ...refuseWhen(
      writesPrices !== (configuration.priceSource !== undefined && configuration.pricingSourceSystem !== undefined) ||
        (!writesPrices && (configuration.priceSource !== undefined || configuration.pricingSourceSystem !== undefined)),
      'price_source_mismatch',
      'A route names its price source and source system exactly when it writes prices',
    ),
    ...refuseWhen(
      request.legalEntityId === undefined && inventory.companyRequired === true,
      'company_scope_required',
      `${request.routeKey} reads or writes the data of one company and cannot be enrolled on a Tenant-only route`,
    ),
    ...refuseWhen(
      configuration.items.some(
        ({ source }) =>
          source.issuerId !== first.source.issuerId || source.sourceNamespace !== first.source.sourceNamespace,
      ),
      'source_identity_mixed',
      'Every item of a route names the same source issuer and namespace',
    ),
    ...refuseWhen(
      inventory.admission !== 'read' && request.lifecyclePolicy === undefined,
      'lifecycle_policy_required',
      `${request.routeKey} admits writes and pins their lifecycle policy`,
    ),
    ...refuseWhen(
      inventory.admission === 'read' && request.lifecyclePolicy !== undefined,
      'configuration_field_not_allowed',
      `${request.routeKey} admits no work and pins no lifecycle policy`,
    ),
  ];
};

/** The fields of a source family's logical identity, as its readers and writers compare them. */
const familyFields = {
  // Commerce resolves the group a membership route writes to by its company, so both routes name the same one.
  customerGroups: [
    'issuerId',
    'legalEntityId',
    'sourceNamespace',
    'sourceRouteId',
    'sourceRouteRevision',
    'sourceMappingVersion',
  ],
  // The customer reader reads the profiles of its route's company, which the writer creates for its own company.
  customers: [
    'entityKind',
    'issuerId',
    'legalEntityId',
    'sourceNamespace',
    'sourceRouteId',
    'sourceRouteRevision',
    'sourceMappingVersion',
  ],
  priceLists: ['issuerId', 'sourceNamespace', 'sourceRouteId'],
  products: ['issuerId', 'sourceNamespace', 'sourceRouteId'],
} as const satisfies Record<SourceFamily, readonly (keyof SymmyLogicalSourceIdentity)[]>;
/**
 * The route kinds whose logical source a route of this kind must share, when they are enrolled. The membership route
 * of each selected Customer Group shares the source of the group route, not of another group's membership route.
 */
export const symmySourceFamilyPeers = (routeKey: SymmyEnrollmentRouteKey): readonly SymmyEnrollmentRouteKey[] => {
  const family = symmyRouteInventories.get(routeKey)?.family;
  return [...symmyRouteInventories.entries()].flatMap(([key, inventory]) =>
    key !== routeKey &&
    ((family !== undefined && inventory.family === family) ||
      (routeKey === 'productsBatch' && key === 'inventoryStockBatch') ||
      (routeKey === 'inventoryStockBatch' && key === 'productsBatch'))
      ? [key]
      : [],
  );
};

/** Issuer, namespace, record type, company and logical source route, as the owners record them and the readers compare. */
interface SymmyLogicalSourceIdentity {
  readonly entityKind: string;
  readonly issuerId: string;
  readonly legalEntityId: string | null;
  readonly sourceMappingVersion: string;
  readonly sourceNamespace: string;
  readonly sourceRouteId: string;
  readonly sourceRouteRevision: string;
}
/** A route row or request as the logical source comparison needs it. */
export interface SymmyEnrolledSource {
  readonly configuration: SymmyFixtureExecutionPlan;
  readonly legalEntityId: string | null;
  readonly mappingVersion: string;
  readonly routeId: string;
  readonly routeKey: SymmyEnrollmentRouteKey;
  readonly routeRevision: string;
}
const logicalSourceIdentity = ({
  configuration,
  legalEntityId,
  mappingVersion,
  routeId,
  routeRevision,
}: SymmyEnrolledSource): SymmyLogicalSourceIdentity => {
  const [{ source }] = configuration.items;
  // A selected membership route writes for the group its selector names: the group's source is the one compared.
  const named = configuration.selector?.source ?? source;
  return {
    entityKind: source.entityKind,
    issuerId: named.issuerId,
    legalEntityId,
    sourceMappingVersion: configuration.sourceMappingVersion ?? mappingVersion,
    sourceNamespace: named.sourceNamespace,
    sourceRouteId: configuration.sourceRouteId ?? routeId,
    sourceRouteRevision: configuration.sourceRouteRevision ?? routeRevision,
  };
};

/** The routes of one source must name the same logical source, or a reader answers an empty page. */
export const symmyFamilyRefusals = (
  request: SymmyEnrolledSource,
  peers: readonly SymmyEnrolledSource[],
): readonly SymmyRouteEnrollmentRefusal[] => {
  const family = symmyRouteInventories.get(request.routeKey)?.family;
  if (family === undefined) {
    return [];
  }
  const own = logicalSourceIdentity(request);
  return peers.flatMap((peer) => {
    if (symmyRouteInventories.get(peer.routeKey)?.family !== family) {
      return [];
    }
    const other = logicalSourceIdentity(peer);
    const differing = familyFields[family].filter((field) => own[field] !== other[field]);
    return refuseWhen(
      differing.length > 0,
      'source_identity_differs_from_counterpart',
      `Route ${peer.routeId} (${peer.routeKey}) of the same source names another ${differing.join(', ')}`,
    );
  });
};

/** The same exactly-one match `requireLifecyclePolicy` makes when work is admitted. */
export const symmyRetentionRefusals = (
  request: SymmyRouteEnrollmentRequest,
  configured: readonly SymmyJobRetentionPolicy[],
): readonly SymmyRouteEnrollmentRefusal[] => {
  const { legalEntityId, lifecyclePolicy } = request;
  if (lifecyclePolicy === undefined) {
    return [];
  }
  const matches = configured.filter(
    (policy) =>
      policy.tenantId === request.tenantId &&
      policy.routeId === request.routeId &&
      policy.policyId === lifecyclePolicy.policyId &&
      policy.revision === lifecyclePolicy.revision &&
      Option.getOrUndefined(policy.targetLegalEntityId) === legalEntityId &&
      (legalEntityId === undefined || policy.governanceLegalEntityId === legalEntityId),
  );
  return refuseWhen(
    matches.length !== 1,
    'lifecycle_policy_not_configured',
    `ONTOS_SYMMY_JOB_RETENTION_POLICIES must name policy ${lifecyclePolicy.policyId}@${
      lifecyclePolicy.revision
    } for route ${request.routeId} exactly once`,
  );
};

type RouteRow = typeof symmyJobRoutes.$inferSelect;
const ROUTE_FIELDS = [
  'active',
  'configuration',
  'fixtureIds',
  'legalEntityId',
  'lifecyclePolicy',
  'mappingVersion',
  'principalId',
  'routeCode',
  'routeId',
  'routeKey',
  'routeRevision',
  'tenantId',
] as const;
export type SymmyRouteField = (typeof ROUTE_FIELDS)[number];
const sameConfiguration = Schema.toEquivalence(SymmyFixtureExecutionPlanSchema);
const samePolicy = Schema.toEquivalence(SymmyJobLifecyclePolicyRefSchema);
const decodeStoredConfiguration = Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema);
const decodeStoredPolicy = Schema.decodeUnknownOption(SymmyJobLifecyclePolicyRefSchema);

/**
 * The fields in which a stored route differs from the request. Stored pins are decoded through their own schemas and
 * compared by schema equivalence, so jsonb key order is no difference and an undecodable pin always is one.
 */
export const symmyRouteDifferences = (
  request: SymmyRouteEnrollmentRequest,
  row: RouteRow,
): readonly SymmyRouteField[] => {
  const requestedFixtureIds = admissionFixtureIds(request);
  const differs = {
    active: !row.active,
    configuration: !Option.exists(decodeStoredConfiguration(row.fixturePlan), (stored) =>
      sameConfiguration(stored, request.configuration),
    ),
    fixtureIds:
      row.fixtureIds.length !== requestedFixtureIds.length ||
      row.fixtureIds.some((fixtureId, index) => fixtureId !== requestedFixtureIds[index]),
    legalEntityId: row.legalEntityId !== (request.legalEntityId ?? null),
    lifecyclePolicy: Option.match(Option.fromUndefinedOr(request.lifecyclePolicy), {
      onNone: () => row.lifecyclePolicy !== null,
      onSome: (requested) =>
        !Option.exists(decodeStoredPolicy(row.lifecyclePolicy), (stored) => samePolicy(stored, requested)),
    }),
    mappingVersion: row.mappingVersion !== request.mappingVersion,
    principalId: row.principalId !== request.principalId,
    routeCode: row.routeCode !== (request.routeCode ?? null),
    routeId: row.routeId !== request.routeId,
    routeKey: row.routeKey !== request.routeKey,
    routeRevision: row.routeRevision !== request.routeRevision,
    tenantId: row.tenantId !== request.tenantId,
  } satisfies Record<SymmyRouteField, boolean>;
  return ROUTE_FIELDS.filter((field) => differs[field]);
};

/** The row columns one enrollment writes, as the job store reads them back. */
export const symmyPlannedRouteRow = (request: SymmyRouteEnrollmentRequest) => ({
  active: true,
  fixtureIds: [...admissionFixtureIds(request)],
  legalEntityId: request.legalEntityId ?? null,
  mappingVersion: request.mappingVersion,
  principalId: request.principalId,
  routeCode: request.routeCode ?? null,
  routeId: request.routeId,
  routeKey: request.routeKey,
  routeRevision: request.routeRevision,
  tenantId: request.tenantId,
});

/**
 * What the operator asks of the route: enroll it as requested, or replace or deactivate it at the change token the
 * operator read from the stored route. The database gives the route a new token with every change, deactivation and
 * reactivation included, from a sequence that never hands one out twice, so a change prepared against a state that has
 * changed since is refused, even when the route went back to the configuration and revision the operator saw, or was
 * deleted and enrolled again.
 */
export type SymmyRouteChange =
  | { readonly expectedChangeToken: number; readonly kind: 'deactivate' }
  | { readonly expectedChangeToken: number; readonly kind: 'replace' }
  | { readonly kind: 'enroll' };

/** The revision and change token of the stored route a change starts from. */
export interface SymmyRouteVersion {
  readonly changeToken: number;
  readonly routeRevision: string;
}

/** The decided enrollment or replacement, with the stored route it changes. */
export type SymmyRouteEnrollmentWrite =
  | { readonly kind: 'insert' }
  | { readonly changed: readonly SymmyRouteField[]; readonly kind: 'replace'; readonly previous: SymmyRouteVersion }
  | { readonly kind: 'unchanged' };

const refused = (code: SymmyRouteEnrollmentRefusalCode, detail: string) =>
  new SymmyRouteEnrollmentRefused({ refusals: [refusal(code, detail)] });
const staleToken = (current: RouteRow, expectedChangeToken: number) =>
  refused(
    'change_token_not_current',
    `Route ${current.routeId} is at change token ${String(current.changeToken)}, not ${String(expectedChangeToken)}`,
  );
const reboundSelector = (current: RouteRow) =>
  refused('route_id_conflict', `The selector is enrolled as route ${current.routeId}; a route id is never rebound`);

/**
 * What one enrollment or replacement does with the routes already holding its selector (Tenant, principal, company,
 * route kind and code) or its route id, decided under the enrollment lock. A replacement is decided only at the token
 * the operator names; a request the stored route already satisfies writes nothing, so the replay of an applied change
 * is unchanged at any token. A replacement is decided here only as allowed: the store refuses it while work is
 * outstanding.
 */
export const decideSymmyRouteWrite = (
  request: SymmyRouteEnrollmentRequest,
  existing: { readonly byRouteId: Option.Option<RouteRow>; readonly bySelector: Option.Option<RouteRow> },
  change: Exclude<SymmyRouteChange, { readonly kind: 'deactivate' }>,
): SymmyRouteEnrollmentWrite | SymmyRouteEnrollmentRefused => {
  if (Option.isNone(existing.bySelector)) {
    if (change.kind !== 'enroll') {
      return refused('route_not_enrolled', `No route ${request.routeId} holds this selector`);
    }
    return Option.isSome(existing.byRouteId)
      ? refused('route_id_conflict', `Route id ${request.routeId} is already enrolled for another selector`)
      : { kind: 'insert' };
  }
  const current = existing.bySelector.value;
  if (current.routeId !== request.routeId) {
    return reboundSelector(current);
  }
  const changed = symmyRouteDifferences(request, current);
  if (changed.length === 0) {
    return { kind: 'unchanged' };
  }
  if (change.kind === 'enroll') {
    return refused(
      'route_drift',
      `Route ${current.routeId} at change token ${String(current.changeToken)} is enrolled with another ${changed.join(', ')}`,
    );
  }
  if (current.changeToken !== change.expectedChangeToken) {
    return staleToken(current, change.expectedChangeToken);
  }
  if (current.routeRevision === request.routeRevision) {
    return refused('revision_not_advanced', 'A replacement names a new route revision');
  }
  return {
    changed,
    kind: 'replace',
    previous: { changeToken: current.changeToken, routeRevision: current.routeRevision },
  };
};

/** The stored route a deactivation stops, or finds stopped already. */
export type SymmyRouteDeactivation =
  | { readonly kind: 'deactivate'; readonly route: RouteRow }
  | { readonly kind: 'unchanged'; readonly route: RouteRow };

/**
 * What a deactivation does with the route holding its selector, decided under the enrollment lock: it stops the route
 * of its route id at the token the operator names, whatever the route enrolls or admitted; a stopped route stays
 * unchanged at any token, so the replay of an applied deactivation writes nothing.
 */
export const decideSymmyRouteDeactivation = (
  reference: SymmyRouteReference,
  bySelector: Option.Option<RouteRow>,
  expectedChangeToken: number,
): SymmyRouteDeactivation | SymmyRouteEnrollmentRefused => {
  if (Option.isNone(bySelector)) {
    return refused('route_not_enrolled', `No route ${reference.routeId} holds this selector`);
  }
  const route = bySelector.value;
  if (route.routeId !== reference.routeId) {
    return reboundSelector(route);
  }
  if (!route.active) {
    return { kind: 'unchanged', route };
  }
  return route.changeToken === expectedChangeToken
    ? { kind: 'deactivate', route }
    : staleToken(route, expectedChangeToken);
};

/**
 * The key every apply transaction locks first: the Tenant, the integration principal and the route's source family (its
 * route kind when it has none), never the company. The route lookup resolves a route across companies and the routes
 * of one source compare their logical source, so both checks then read every enrollment of the same key committed
 * before them, including routes that did not exist when the transaction began.
 */
export const symmyRouteEnrollmentLockKey = (
  request: Pick<SymmyRouteEnrollmentRequest, 'principalId' | 'routeKey' | 'tenantId'>,
) =>
  [
    'symmy-route-enrollment',
    request.tenantId,
    request.principalId,
    symmyRouteInventories.get(request.routeKey)?.family ?? request.routeKey,
  ].join(':');

/** The Core facts a route depends on, as their owners' readers report them. */
export const symmyCoreRefusals = (facts: {
  readonly activeModules: ReadonlySet<string>;
  /** False only when the request names a company that is not an active company of the Tenant. */
  readonly companyActive: boolean;
  readonly moduleKeys: readonly string[];
  /** Why the integration principal is not eligible, when it is not. */
  readonly principalIneligible: Option.Option<string>;
}): readonly SymmyRouteEnrollmentRefusal[] => [
  ...facts.moduleKeys.flatMap((moduleKey) =>
    refuseWhen(
      !facts.activeModules.has(moduleKey),
      'module_not_active',
      `Module ${moduleKey} is not active in the Tenant`,
    ),
  ),
  ...refuseWhen(!facts.companyActive, 'company_not_active', 'The company is not an active company of the Tenant'),
  ...Option.match(facts.principalIneligible, {
    onNone: () => [],
    onSome: (reason) => [refusal('integration_principal_not_active', `The integration principal is ${reason}`)],
  }),
];

const sameSelectedSource = (stored: RouteRow['fixturePlan'], requested: SymmyFixtureExecutionPlan['selector']) =>
  Option.exists(
    decodeStoredConfiguration(stored),
    ({ selector }) =>
      selector !== undefined &&
      requested !== undefined &&
      selector.target?.resourceId === requested.target?.resourceId &&
      selector.kind === requested.kind &&
      selector.source.issuerId === requested.source.issuerId &&
      selector.source.sourceNamespace === requested.source.sourceNamespace &&
      selector.source.sourceRecordId === requested.source.sourceRecordId &&
      selector.source.route.integrationRouteId === requested.source.route.integrationRouteId,
  );

const enrolls = (configuration: SymmyFixtureExecutionPlan, operation: SymmyOwnerOperation) =>
  enrolledOperations(configuration).some((enrolled) => sameOperation(enrolled.operation, operation));

/**
 * The Shell reads current prices only through the principal's active priceLists route and its read of current prices
 * by identity (`readSymmyPriceFacts`), which answers for the company of that route: a price route that revises needs
 * that route in its own company with the read, and a priceLists route keeps it, in the company of every active price
 * route of the principal that revises.
 */
const writesExistingPrices: ReadonlySet<SymmyEnrollmentRouteKey> = new Set([
  'priceListPricesBatch',
  'priceListsBatchUpsert',
  'productsBatch',
]);
const revisionSupportRefusals = (
  request: SymmyRouteEnrollmentRequest,
  peers: readonly SymmyEnrolledSource[],
): readonly SymmyRouteEnrollmentRefusal[] => {
  const company = request.legalEntityId ?? null;
  if (writesExistingPrices.has(request.routeKey) && enrolls(request.configuration, reviseOperation)) {
    const lists = peers.filter(({ routeKey }) => routeKey === 'priceLists');
    return [
      ...refuseWhen(
        company === null,
        'company_scope_required',
        'A current price is read for one company, which this price route does not name',
      ),
      ...refuseWhen(
        lists.length === 0,
        'price_revision_reads_missing',
        'A current price is read through the active priceLists route of this principal, and none is enrolled',
      ),
      ...lists.flatMap(({ configuration, legalEntityId, routeId }) => [
        ...refuseWhen(
          legalEntityId !== company,
          'price_revision_company_differs',
          `Route ${routeId} (priceLists) reads the prices of company ${legalEntityId ?? 'none'}, not of ${company ?? 'none'}, which this route revises`,
        ),
        ...revisionReads.flatMap((needed) =>
          refuseWhen(
            !enrolls(configuration, needed),
            'price_revision_reads_missing',
            `Route ${routeId} (priceLists) does not enroll ${symmyOperationName(needed)}, which a current price is read by`,
          ),
        ),
      ]),
    ];
  }
  if (request.routeKey !== 'priceLists') {
    return [];
  }
  return peers.flatMap(({ configuration, legalEntityId, routeId, routeKey }) =>
    writesExistingPrices.has(routeKey) && enrolls(configuration, reviseOperation)
      ? [
          ...refuseWhen(
            legalEntityId !== company,
            'price_revision_company_differs',
            `Route ${routeId} (${routeKey}) revises the prices of company ${legalEntityId ?? 'none'}, which this route, of ${company ?? 'none'}, does not read`,
          ),
          ...revisionReads.flatMap((needed) =>
            refuseWhen(
              !enrolls(request.configuration, needed),
              'price_revision_reads_missing',
              `Route ${routeId} (${routeKey}) revises prices, which are read through ${symmyOperationName(needed)} of this route`,
            ),
          ),
        ]
      : [],
  );
};

/**
 * The principal's other active routes of this kind and of the kinds sharing its source. The route context resolves a
 * route by Tenant, principal, kind and code (or qualified selector) across companies, so a second active route that
 * answers the same lookup makes both unreachable; the routes of one source must name the same logical source.
 */
export const symmyRelatedRouteRefusals = (
  request: SymmyRouteEnrollmentRequest,
  inventory: SymmyRouteInventory,
  related: readonly RouteRow[],
) => {
  const others = related.filter(({ active, routeId }) => active && routeId !== request.routeId);
  // A route of the same company and code is the enrolled route itself, which the write decision handles.
  const ambiguous = others.filter(
    (row) =>
      row.routeKey === request.routeKey &&
      ((row.routeCode === (request.routeCode ?? null) && row.legalEntityId !== (request.legalEntityId ?? null)) ||
        (inventory.selected === true && sameSelectedSource(row.fixturePlan, request.configuration.selector))),
  );
  const peerKeys = new Set(symmySourceFamilyPeers(request.routeKey));
  const peers = others.filter(({ routeKey }) => peerKeys.has(routeKey));
  const readable = peers.flatMap((row): readonly SymmyEnrolledSource[] =>
    Option.match(decodeStoredConfiguration(row.fixturePlan), {
      onNone: () => [],
      onSome: (configuration) => [{ ...row, configuration }],
    }),
  );
  return {
    peers: readable.map(({ routeId, routeKey }) => ({ routeId, routeKey })),
    refusals: [
      ...ambiguous.map(({ routeId }) =>
        refusal('route_selector_ambiguous', `Active route ${routeId} answers the same route lookup of this principal`),
      ),
      ...peers.flatMap(({ routeId, routeKey }) =>
        refuseWhen(
          !readable.some((peer) => peer.routeId === routeId),
          'source_identity_differs_from_counterpart',
          `Route ${routeId} (${routeKey}) of the same source has no readable configuration`,
        ),
      ),
      ...readable.flatMap((peer) =>
        refuseWhen(
          (request.routeKey === 'productsBatch' || request.routeKey === 'inventoryStockBatch') &&
            (peer.routeKey === 'productsBatch' || peer.routeKey === 'inventoryStockBatch') &&
            (request.configuration.inventorySource !== undefined || peer.configuration.inventorySource !== undefined) &&
            (request.configuration.inventorySource === undefined ||
              peer.configuration.inventorySource === undefined ||
              computeCanonicalValueHash(request.configuration.inventorySource) !==
                computeCanonicalValueHash(peer.configuration.inventorySource)),
          'source_identity_differs_from_counterpart',
          `Route ${peer.routeId} must name the same integration-wide Inventory source policy`,
        ),
      ),
      ...symmyFamilyRefusals({ ...request, legalEntityId: request.legalEntityId ?? null }, readable),
      ...revisionSupportRefusals(request, readable),
    ],
  };
};

/** The governed Action that erases the intents of a route's outstanding work once its retention has elapsed. */
export const SYMMY_RETENTION_ACTION = 'integration.symmy.execute-symmy-retention';

/**
 * Runtime configuration a route depends on that the command cannot read, because it is the Shell's or Symmy's own
 * process configuration: what it is, which process reads it, whether the command saw it, and what a sender observes
 * while the running process lacks the entry for this route.
 */
export const SymmyRuntimePrerequisiteSchema = Schema.Struct({
  checked: Schema.Literals(['not_checked', 'operator_copy_only']),
  configuration: Schema.Literals([
    'ONTOS_SYMMY_JOB_RETENTION_POLICIES',
    'ONTOS_SYMMY_PRICE_READ_SOURCES',
    'ONTOS_SYMMY_REGIONS_PROJECTION',
    'ONTOS_TAX_BUYER_VAT_STATUS_SOURCES',
  ]),
  runtime: Schema.Literals(['shell', 'symmy-integration', 'tax']),
  whenMissing: Schema.String,
});
type SymmyRuntimePrerequisite = typeof SymmyRuntimePrerequisiteSchema.Type;

/**
 * The runtime prerequisites of one route: the regions projection (`SymmyGovernedDispatch.read`), the price read source
 * of the principal's priceLists route (`configuredPriceSource`, read for a price list page), and the retention policy every write is admitted under (`requireLifecyclePolicy`).
 */
export const symmyRuntimePrerequisites = (
  request: SymmyRouteEnrollmentRequest,
): readonly SymmyRuntimePrerequisite[] => [
  ...(request.routeKey === 'customersBatch' && enrolls(request.configuration, buyerVatOperation)
    ? [
        {
          checked: 'not_checked',
          configuration: 'ONTOS_TAX_BUYER_VAT_STATUS_SOURCES',
          runtime: 'tax',
          whenMissing: 'TAX refuses buyer VAT imports without an ERP_VIA_SYMMY handover for this source and route',
        } as const,
      ]
    : []),
  ...(request.routeKey === 'adminRegions'
    ? [
        {
          checked: 'not_checked',
          configuration: 'ONTOS_SYMMY_REGIONS_PROJECTION',
          runtime: 'shell',
          whenMissing: 'GET admin/regions answers 422 SymmyUnsupportedProblem projection_not_configured',
        } as const,
      ]
    : []),
  ...(request.routeKey === 'priceLists'
    ? [
        {
          checked: 'not_checked',
          configuration: 'ONTOS_SYMMY_PRICE_READ_SOURCES',
          runtime: 'shell',
          whenMissing:
            'GET price-lists answers its lists without prices (unsupported_fields: prices) and 422 SymmyUnsupportedProblem projection_not_configured when it pages prices',
        } as const,
      ]
    : []),
  ...(request.lifecyclePolicy === undefined
    ? []
    : [
        {
          checked: 'operator_copy_only',
          configuration: 'ONTOS_SYMMY_JOB_RETENTION_POLICIES',
          runtime: 'symmy-integration',
          whenMissing: `Every new write is refused as unavailable, which the Shell answers as 503 SymmyUnavailableProblem, and ${SYMMY_RETENTION_ACTION} cannot erase what the route admitted`,
        } as const,
      ]),
];

/**
 * The outstanding work of a route: jobs with an effect that has not settled and whose intents retention has not
 * erased, and synchronous admissions whose intents retention has not erased, as many of each as a receipt or refusal lists.
 */
export const SymmyOutstandingWorkSchema = Schema.Struct({
  admissions: Schema.Array(SyncAdmissionIdSchema),
  jobs: Schema.Array(Schema.Struct({ jobId: SymmyJobIdSchema, state: Schema.String })),
  /** False when the route has more outstanding jobs or admissions than are listed. */
  listedAll: Schema.Boolean,
});
export type SymmyOutstandingWork = typeof SymmyOutstandingWorkSchema.Type;

/**
 * Work a deactivation strands, as its receipt names it: a deactivation stops the route whatever it has admitted, and
 * with the route inactive its outstanding jobs and admissions never complete; the governed retention Action erases
 * their intents once the retention of their lifecycle policy has elapsed.
 */
export const SymmyStrandedWorkSchema = Schema.Struct({
  ...SymmyOutstandingWorkSchema.fields,
  resolvedBy: Schema.Literal(SYMMY_RETENTION_ACTION),
});

/**
 * Work a replacement would strand, which refuses it: the rotated epoch would close the fence of every job the route
 * admitted. A blocked effect never settles by itself, so the refusal names the governed retention Action that erases
 * a blocked job's intents once the retention of its lifecycle policy has elapsed; an erased job carries no intent and
 * can never call an owner again.
 */
export const symmyOutstandingRefusals = (work: SymmyOutstandingWork): readonly SymmyRouteEnrollmentRefusal[] => {
  const blocked = work.jobs.flatMap(({ jobId, state }) => (state === 'blocked' ? [jobId] : []));
  const listed = work.jobs.map(({ jobId, state }) => `${jobId} (${state})`).join(', ');
  return [
    ...refuseWhen(work.jobs.length > 0, 'outstanding_work', `Settle these jobs first: ${listed}`),
    ...refuseWhen(
      blocked.length > 0,
      'outstanding_work',
      `Blocked jobs ${blocked.join(', ')} never settle by themselves: ${SYMMY_RETENTION_ACTION} erases their intents once the retention of their lifecycle policy has elapsed, and an erased job is no outstanding work`,
    ),
    ...refuseWhen(
      work.admissions.length > 0,
      'outstanding_work',
      `${SYMMY_RETENTION_ACTION} must erase these synchronous admissions first: ${work.admissions.join(', ')}`,
    ),
    ...refuseWhen(!work.listedAll, 'outstanding_work', 'The route has more outstanding work than is listed'),
  ];
};
