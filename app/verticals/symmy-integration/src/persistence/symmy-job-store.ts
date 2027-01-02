import type { RecordSymmyCopiesPayload, SymmySentCopy } from '../../shared/actions/record-symmy-copies.ts';
import type { SymmyCopyRecoveryResponseSchema } from '../../shared/apis/symmy-copy-recovery.ts';
import {
  readClock,
  readDueShopCopies,
  readDueStock,
  readShopPriceCounts,
  recordShopCopies,
} from './symmy-shop-copies.ts';
import {
  currentCustomerSourceMatches,
  SymmyAdmissionRefusalSchema,
  SymmyPartRefusalSchema,
  symmyCustomerRecordProven,
  symmyCustomerSourceRecordId,
  symmyRefusedItems,
} from '@app/shared-contracts/symmy';
import type { SymmyAdmissionRefusal, SymmyPartRefusal } from '@app/shared-contracts/symmy';
import { defineScopedRoutine, registeredAdmissionAuthContextRef, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { readVerifiedGatewayRouteScope } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  openScopedSourceExecutionFence,
  readActiveWorkloadBindingHolders,
  readScopedAdmittedWorkload,
  readScopedOriginalActionInvocation,
  readScopedSourceExecutionFence,
  readScopedWorkloadEnrollment,
  requireScopedSourceExecutionFenceOpen,
} from '@app/core-runtime/access/enforcement';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { and, asc, count, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { SQLWrapper } from 'drizzle-orm';
import { Array as EffectArray, DateTime, Duration, Effect, Match, Option, Result, Schema } from 'effect';
import { Base64Url, Hex } from 'effect/encoding';
import { symmyCustomerExportOriginalWorkload } from '../../shared/domain/symmy-route-workload-policy.ts';
import {
  SymmyFixtureExecutionPlanSchema,
  SymmyJobExecutionProjectionSchema,
  SymmyJobStatusFactsSchema,
  SymmyPinnedJobPlanSchema,
} from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyFixtureExecutionPlan,
  SymmyPinnedEffect,
  SymmyPinnedJobPlan,
} from '../../shared/domain/symmy-job-execution.ts';

import {
  symmyImportJobs,
  symmyJobEffects,
  symmyJobRoutes,
  symmySyncAdmissionAttempts,
  symmySyncAdmissions,
  symmyVariantCompanyTerms,
} from '../db/schema.ts';
import type { SymmyDurableRouteKey } from '../db/schema.ts';
import {
  projectSymmyJobStatus,
  projectSymmyRequest,
  SYMMY_REQUEST_PAGE_PARTS,
  symmyRequestPhase,
} from './symmy-job-execution-store.ts';
import { encodeSymmyCallerIntent, SYMMY_PUBLIC_ROWS_CONTRACT } from '../../shared/domain/symmy-admission-units.ts';
import { SymmyJobCursorRefused } from './symmy-job-cursor-refused.ts';
import { SymmyJobCursorSchema } from '../../shared/apis/symmy-job-status.ts';
import type { SymmyJobCursor } from '../../shared/apis/symmy-job-status.ts';
import {
  SymmyPartyCommerceIntentSchema,
  materializeSymmyPartyCommerceIntent,
} from '../../shared/domain/symmy-party-commerce-intents.ts';
import { symmyRetentionPolicyMatchesRoute } from '../../shared/domain/symmy-job-retention.ts';
import {
  prepareSymmyCatalogPricingInventoryRequestHash,
  materializeSymmyCatalogPricingInventorySourceOccurrence,
} from '../services/symmy-catalog-pricing-inventory-adapters.ts';
import { prepareSymmyPartyCommerceRequestHash } from '../services/symmy-party-commerce-adapters.ts';
import { SymmyProductMediaIntentSchema } from '../../shared/domain/symmy-product-media.ts';
import { SymmyCatalogPricingInventoryIntentSchema } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import { symmyPlanHoldsCompletion } from '../../shared/domain/symmy-source-product-completion.ts';
import { SymmyJobIdSchema, isSymmyCustomerIntakeRoute } from '../../shared/domain/symmy-job-identities.ts';
import { SymmyCustomerRowsSchema } from '../../shared/domain/symmy-customer-batch.ts';
import type { SymmyCustomerRows } from '../../shared/domain/symmy-customer-batch.ts';
import {
  SYMMY_ERP_MEMBERSHIP_CONTRACT,
  SymmyCustomerGroupRowsSchema,
  SymmyGroupCustomerRowsSchema,
  SymmyMembershipCustomerAuthoritySchema,
} from '../../shared/domain/symmy-customer-group-batch.ts';
import type {
  SymmyCustomerGroupRows,
  SymmyGroupCustomerRows,
  SymmyGroupMembershipCustomerFact,
  SymmyGroupMembershipCustomerResolution,
  SymmyMembershipCustomerAuthority,
} from '../../shared/domain/symmy-customer-group-batch.ts';
import { SymmyPriceBatchSchema } from '../../shared/domain/symmy-price-batch.ts';
import type { SymmyPriceBatch, SymmyPriceReviseFacts } from '../../shared/domain/symmy-price-batch.ts';
import { SymmyPriceListRowsSchema, SymmyRequestTenantSchema } from '../../shared/domain/symmy-price-list-batch.ts';
import type { SymmyPriceListRows } from '../../shared/domain/symmy-price-list-batch.ts';
import { SymmyProductRowsSchema } from '../../shared/domain/symmy-product-batch.ts';
import type {
  SymmyProductPriceGroupFacts,
  SymmyKeptVariantSalesTerms,
  SymmyProductRows,
} from '../../shared/domain/symmy-product-batch.ts';
import { SymmyStockRowsSchema } from '../../shared/domain/symmy-stock-batch.ts';
import type { SymmyStockRows } from '../../shared/domain/symmy-stock-batch.ts';
import { identityDigest } from './derived-identity.ts';
import { paceSymmyCustomers } from './symmy-customer-pacing.ts';
import { buildSymmyCustomerPlan, createPartyOperation, enrolledCustomerSource } from './symmy-customer-plan.ts';
import { buildSymmyCustomerGroupPlan } from './symmy-customer-group-plan.ts';
import { buildSymmyGroupMembershipPlan } from './symmy-customer-group-membership-plan.ts';
import type {
  SymmyGroupMembershipCustomerSource,
  SymmyGroupMembershipLineages,
} from './symmy-customer-group-membership-plan.ts';
import { buildSymmyPriceBatchPlan } from './symmy-price-batch-plan.ts';
import { buildSymmyPriceListPlan, priceContextOf } from './symmy-price-list-plan.ts';
import { buildSymmyProductPlan, symmyProductVariantSalesTerms } from './symmy-product-plan.ts';
import { buildSymmyStockPlan } from './symmy-stock-plan.ts';
import { readSymmyPriceReadSource, readSymmyRetentionPolicies } from './symmy-route-settings-store.ts';
import type { PriceSourceSystem } from '@app/pricing-contracts/domain/price-source-provenance';
import { decodeSymmySourceSelector, verifySymmySourceSelector } from '../../shared/domain/symmy-source-selector.ts';
import { AdmitSymmySyncPayloadSchema, AdmitSymmySyncResultSchema } from '../../shared/actions/admit-symmy-sync.ts';
import type { AdmitSymmySyncPayload } from '../../shared/actions/admit-symmy-sync.ts';
import type { SymmyDecodedSourceSelector } from '../../shared/domain/symmy-source-selector.ts';
import {
  mapSymmyPolicyFixtureIntent,
  SymmyPolicyFixtureIntentSchema,
  SymmyPolicyFixtureRouteKeySchema,
} from '../../shared/domain/symmy-policy-fixture-intents.ts';
import { symmyExecutionRegistration } from '../services/symmy-worker-identity.service.ts';
import { SymmyRouteContextResponseSchema } from '../../shared/apis/symmy-route-context.ts';
import type { SymmyRouteContextRequestSchema } from '../../shared/apis/symmy-route-context.ts';

export class SymmyJobStoreError extends Schema.TaggedError<SymmyJobStoreError>()('SymmyJobStoreError', {
  code: Schema.Literals(['route_denied', 'idempotency_conflict', 'stock_assertion_denied', 'unavailable']),
  /** The gate that refused a `route_denied` (or an authority-bound `unavailable`) admission. */
  refusal: Schema.optionalKey(SymmyAdmissionRefusalSchema),
}) {}

interface SymmyJobRequestPartFacts {
  /** The digest of the whole request body, the same in every part. */
  readonly bodyDigest: string;
  readonly index: number;
  readonly of: number;
  readonly requestKey: string;
}
export interface SymmyJobAdmissionRequest {
  readonly code?: string;
  readonly contractVersion?: 'INTERNAL_C14';
  readonly customerGroups?: SymmyCustomerGroupRows;
  readonly customers?: SymmyCustomerRows;
  readonly fixtureId?: string;
  /** The customers of the group the route code selects, each named by the source's own customer id. */
  readonly groupCustomerFacts?: SymmyGroupMembershipCustomerResolution;
  readonly groupCustomers?: SymmyGroupCustomerRows;
  readonly idempotencyKey: string;
  readonly plan?: SymmyFixtureExecutionPlan;
  readonly priceBatch?: SymmyPriceBatch;
  readonly priceGroupFacts?: SymmyProductPriceGroupFacts;
  readonly priceLists?: SymmyPriceListRows;
  readonly products?: SymmyProductRows;
  /** Why this part is refused while others of its request are admitted: it is recorded, and nothing is planned. */
  readonly refusal?: SymmyPartRefusal;
  /** The part of a larger request this admission is; its jobs are read back as one from the job of part 0. */
  readonly requestPart?: SymmyJobRequestPartFacts;
  readonly reviseFacts?: readonly SymmyPriceReviseFacts[];
  readonly routeKey: SymmyDurableRouteKey;
  readonly stock?: SymmyStockRows;
}

const unavailable = (cause?: unknown) => {
  const error = new SymmyJobStoreError({ code: 'unavailable' });
  return cause === undefined
    ? error
    : Object.defineProperty(error, 'cause', { configurable: false, enumerable: false, value: cause, writable: false });
};
const routeDenied = (refusal: SymmyAdmissionRefusal) => (cause?: unknown) => {
  const error = new SymmyJobStoreError({ code: 'route_denied', refusal });
  return cause === undefined
    ? error
    : Object.defineProperty(error, 'cause', { configurable: false, enumerable: false, value: cause, writable: false });
};

const requireCustomerExportRouteCompany = Effect.fn('SymmyJobStore.requireExportRouteCompany')(
  function* requireExportRouteCompany(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    routeKey: SymmyDurableRouteKey,
    rows: readonly (typeof symmyJobRoutes.$inferSelect)[],
  ) {
    if (routeKey !== 'adminCustomerExport') {
      return yield* Effect.void;
    }
    const [row, competing] = rows;
    if (
      row === undefined ||
      competing !== undefined ||
      row.legalEntityId === null ||
      scope.authMethod !== 'api_key' ||
      (scope.legalEntityId !== undefined && scope.legalEntityId !== row.legalEntityId)
    ) {
      return yield* routeDenied('principal_not_allowed')();
    }
    const admitted = yield* readScopedAdmittedWorkload(transaction, scope, symmyCustomerExportOriginalWorkload).pipe(
      Effect.mapError(unavailable),
    );
    if (!admitted) {
      return yield* routeDenied('principal_not_allowed')();
    }
    const holders = yield* readActiveWorkloadBindingHolders(
      transaction,
      scope.tenantId,
      symmyCustomerExportOriginalWorkload,
      row.legalEntityId,
    ).pipe(Effect.mapError(unavailable));
    if (
      !holders.some(
        (holder) =>
          holder.principalId === scope.principalId &&
          holder.kind === 'integration' &&
          holder.apiKey &&
          holder.companyRegistration === 'binding',
      )
    ) {
      return yield* routeDenied('route_not_enrolled')();
    }
    return yield* Effect.void;
  },
);

const hash = (value: string) =>
  Effect.tryPromise({
    catch: unavailable,
    try: globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle, 'SHA-256', new TextEncoder().encode(value)),
  }).pipe(
    Effect.timeoutOrElse({ duration: Duration.seconds(2), orElse: () => Effect.fail(unavailable()) }),
    Effect.map((digest) => Hex.encode(new Uint8Array(digest))),
  );

// A fixed tuple gives every request the same serialization independent of object property order.
const IntentSchema = Schema.fromJsonString(
  Schema.Tuple([Schema.String, Schema.OptionFromNullOr(Schema.String), Schema.String]),
);

/** The request an admission is one part of, as its row holds it; all null for a request that is one admission. */
const requestPartColumns = Effect.fn('SymmyJobStore.requestPartColumns')(function* requestPartColumns(
  part: SymmyJobRequestPartFacts | undefined,
) {
  if (part === undefined) {
    return { requestBodyDigest: null, requestDigest: null, requestPart: null, requestParts: null };
  }
  return {
    requestBodyDigest: part.bodyDigest,
    requestDigest: yield* hash(part.requestKey),
    requestPart: part.index,
    requestParts: part.of,
  };
});
type RequestPartColumns = Effect.Success<ReturnType<typeof requestPartColumns>>;
type RequestIdentity = Pick<
  typeof symmyImportJobs.$inferSelect,
  'requestBodyDigest' | 'requestDigest' | 'requestParts'
>;

/**
 * Whether a saved admission belongs to the request of this one: the same caller key, cut into as many parts from the
 * same body. A part saved without the digest of its body is told by its key and its cut.
 */
const isSameRequest = (saved: RequestIdentity, part: RequestPartColumns): boolean =>
  saved.requestDigest === part.requestDigest &&
  saved.requestParts === part.requestParts &&
  (saved.requestBodyDigest === null || saved.requestBodyDigest === part.requestBodyDigest);

/** How many request items the rows of a refused part stand for: each row is one item of the caller's request. */
const requestRows = (input: SymmyJobAdmissionRequest): number =>
  (input.customers ?? input.groupCustomers ?? input.priceBatch?.prices ?? input.priceLists ?? input.products ?? [])
    .length;

/** What a later admission under the key of a refused part answers: the refusal that part was recorded with. */
const recordedRefusal = ({ reason }: SymmyPartRefusal) =>
  routeDenied(Schema.is(SymmyAdmissionRefusalSchema)(reason) ? reason : 'request_outside_route')();

const receiptColumns = {
  jobId: symmyImportJobs.jobId,
  phase: symmyImportJobs.phase,
};
/** Whether a job holds a plan, answered by PostgreSQL so the plan itself is not transferred. */
const executionReady = sql<boolean>`${symmyImportJobs.executionPlan} is not null`;
/**
 * A job as its status is projected from (`SymmyJobStatusFactsSchema`): its items with the identity of each effect, and
 * the state and outcome of each stored effect. The owner commands stay in the database, which are nearly all of a job's
 * size and nothing a status shows. A stored effect repeats the pin of the plan, so its own is read only when the two
 * differ and every pin is still checked. Plan and effects come from one statement, because a purge replaces both
 * together.
 */
const jobStatusFacts = sql<unknown>`jsonb_build_object(
  'jobId', import_jobs.job_id, 'legalEntityId', import_jobs.legal_entity_id,
  'mappingVersion', import_jobs.mapping_version, 'originalPrincipalId', import_jobs.principal_id,
  'routeId', import_jobs.route_id, 'routeRevision', import_jobs.route_revision,
  'plan', jsonb_build_object('items', (
    select jsonb_agg(jsonb_set(item.value, '{effects}', coalesce((
      select jsonb_agg(jsonb_build_object('effectKey', pin.value->'effectKey', 'itemId', pin.value->'itemId',
        'ref', pin.value->'ref') order by pin.ordinality)
      from jsonb_array_elements(item.value->'effects') with ordinality as pin(value, ordinality)
    ), '[]'::jsonb)) order by item.ordinality)
    from jsonb_array_elements(import_jobs.execution_plan->'items') with ordinality as item(value, ordinality)
  )),
  'effects', coalesce((
    select jsonb_agg(jsonb_build_object(
      'effectId', e.effect_id,
      'outcome', e.outcome,
      'state', case when e.state = 'attempting' and e.lease_until <= clock_timestamp()
        then 'indeterminate' else e.state end,
      'version', e.version
    ) || case when own.pin = planned.pin then '{}'::jsonb else jsonb_build_object('effect', own.pin) end)
    from symmy_integration.job_effects e
    cross join lateral (select jsonb_build_object('effectKey', e.effect->'effectKey', 'itemId', e.effect->'itemId',
      'ref', e.effect->'ref') as pin) own
    left join (
      select pin.value#>>'{ref,effectId}' as effect_id, jsonb_build_object('effectKey', pin.value->'effectKey',
        'itemId', pin.value->'itemId', 'ref', pin.value->'ref') as pin
      from jsonb_array_elements(import_jobs.execution_plan->'items') as item(value)
      cross join lateral jsonb_array_elements(item.value->'effects') as pin(value)
    ) planned on planned.effect_id = e.effect_id::text
    where e.tenant_id = import_jobs.tenant_id and e.job_id = import_jobs.job_id
  ), '[]'::jsonb)
)`;

type SymmyJobPhase = (typeof SymmyJobExecutionProjectionSchema.Type)['phase'];
/** The effects of one part, as the opening of a query for any one of them. */
const partEffect = sql`select from symmy_integration.job_effects e
  where e.tenant_id = import_jobs.tenant_id and e.job_id = import_jobs.job_id`;
/**
 * How far one part of a request is, answered from the states of its effects alone. `ended` is a part that settled, is
 * blocked or has an unknown outcome, or holds no plan: the phases a request is projected in once no part is open.
 */
const partProgress = sql<'admitted' | 'ended' | 'running'>`case
  when import_jobs.execution_plan is null or not exists (${partEffect} and e.state <> 'settled') then 'ended'
  when exists (${partEffect} and e.state <> 'settled' and (e.state = 'blocked' or (e.outcome is null
    and (e.state = 'indeterminate' or (e.state = 'attempting' and e.lease_until <= clock_timestamp()))))) then 'ended'
  when not exists (${partEffect} and e.state <> 'planned') then 'admitted'
  else 'running' end`;
const acceptedOutcome = sql`e.outcome->>'status' in ('accepted_change', 'accepted_no_change', 'duplicate')`;
/**
 * The phase of one part as `projectSymmyExecutionJob` gives it, answered by PostgreSQL so that the status of a request
 * needs no part of it transferred. The plan is read last, and only for a part whose every effect was accepted.
 */
const partPhase = sql<SymmyJobPhase>`case
  when import_jobs.execution_plan is null then case when import_jobs.refusal is null then 'blocked' else 'completed_none' end
  when exists (${partEffect} and e.state <> 'settled' and e.outcome is null
    and (e.state = 'indeterminate' or (e.state = 'attempting' and e.lease_until <= clock_timestamp()))) then 'indeterminate'
  when exists (${partEffect} and e.state <> 'settled' and e.state = 'blocked') then 'blocked'
  when exists (${partEffect} and e.state <> 'settled') then
    case when exists (${partEffect} and e.state <> 'planned') then 'running' else 'admitted' end
  when not exists (${partEffect} and ${acceptedOutcome}) then 'completed_none'
  when exists (${partEffect} and not ${acceptedOutcome}) then 'completed_partial'
  when jsonb_path_exists(import_jobs.execution_plan, '$.items[*].unsupportedBranches[*]') then 'completed_partial'
  else 'completed_all' end`;

const lockEnrollment = defineScopedRoutine({
  name: 'lock_symmy_enrollment_snapshot',
  ownerModuleKey: 'integration.symmy',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ allowed: Schema.Boolean }),
  routineKey: 'symmy-route.lock-enrollment-snapshot',
  schema: 'symmy_integration',
});
const membershipRoutine = { ownerModuleKey: 'integration.symmy', schema: 'symmy_integration' } as const;
/**
 * Reserves the next membership order of each named profile for one admission, named by its route and idempotency digest,
 * and the time that goes with it; the locks it takes last until the admission commits.
 */
const reserveMembershipOrders = defineScopedRoutine({
  ...membershipRoutine,
  name: 'reserve_symmy_membership_orders',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    // No digest is the read-only preparation: it projects the next order and reserves nothing.
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid[]' },
  ],
  resultSchema: Schema.Struct({ effective_at: Schema.String, profile_position: Schema.Int, source_order: Schema.Int }),
  routineKey: 'symmy-membership.reserve-orders',
});
/** Binds every membership effect the admitted job pinned to the reservation its own admission made for its order. */
const recordMembershipOrders = defineScopedRoutine({
  ...membershipRoutine,
  name: 'record_symmy_membership_orders',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({ commitments: Schema.Array(Schema.String), recorded: Schema.Int }),
  routineKey: 'symmy-membership.record-orders',
});
/** Holds the route until commit and tells whether it is still the whole row `route`, its change token included. */
const lockUnchangedRoute = Effect.fn('SymmyJobStore.lockUnchangedRoute')(function* lockUnchangedRoute(
  transaction: ScopedTransactionExecutor,
  route: typeof symmyJobRoutes.$inferSelect,
) {
  const [locked] = yield* transaction.invoke(lockEnrollment, [route.routeId, route]).pipe(Effect.mapError(unavailable));
  return locked?.allowed === true;
});
const lockRoute = (transaction: ScopedTransactionExecutor, route: typeof symmyJobRoutes.$inferSelect) =>
  lockUnchangedRoute(transaction, route).pipe(
    Effect.flatMap((unchanged) => (unchanged ? Effect.void : Effect.fail(routeDenied('route_not_enrolled')()))),
  );

const sourceWorkloadEnrollments: ReadonlyMap<string, Parameters<typeof readScopedWorkloadEnrollment>[1]> = new Map([
  ['commerce.catalog', { enrollmentMode: 'system', workloadKey: 'commerce.catalog.symmy-product-import' }],
  ['commerce.pricing', { enrollmentMode: 'system', workloadKey: 'commerce.pricing.source-write' }],
  [
    'pricing.price-group-catalog',
    { enrollmentMode: 'system', workloadKey: 'pricing.price-group-catalog.source-write' },
  ],
  ['commerce.inventory', { enrollmentMode: 'system', workloadKey: 'commerce.inventory.source-write' }],
  [
    'party.registry',
    {
      enrollmentMode: 'system-or-canonical-company-service',
      workloadKey: 'party.registry.source-write',
    },
  ],
  [
    'commerce.customer-context',
    {
      enrollmentMode: 'system-or-canonical-company-service',
      workloadKey: 'commerce.customer-context.source-write',
    },
  ],
]);
export const symmySourceWorkloadEnrollmentFor = (moduleId: string) => sourceWorkloadEnrollments.get(moduleId);
const inventorySourceAllowed = (
  template: SymmyFixtureExecutionPlan,
  intent: NonNullable<SymmyPinnedEffect['intent']>,
) => {
  const matches = (source: NonNullable<SymmyFixtureExecutionPlan['inventorySource']>) =>
    template.inventorySource !== undefined &&
    computeCanonicalValueHash(source) === computeCanonicalValueHash(template.inventorySource);
  return Match.value(intent).pipe(
    Match.tag('CatalogProductDependentEffect', ({ request }) =>
      Match.value(request).pipe(
        Match.tag(
          'ProvisionSourceStockItem',
          ({ source, unitRef }) =>
            matches(source) &&
            [source.unitRef, ...(source.additionalUnits ?? []).map((unit) => unit.unitRef)].some(
              (ref) => computeCanonicalValueHash(ref) === computeCanonicalValueHash(unitRef ?? source.unitRef),
            ),
        ),
        Match.tag(
          'CatalogReadiness',
          ({ divisible, kind, locale, unitRef }) =>
            template.catalogReadiness !== undefined &&
            [
              template.catalogReadiness,
              ...(template.inventorySource?.additionalUnits ?? []).map((unit) => ({
                ...template.catalogReadiness,
                divisible: unit.divisible,
                unitRef: unit.unitRef,
              })),
            ].some(
              (rule) =>
                computeCanonicalValueHash({ divisible, kind, locale, unitRef }) === computeCanonicalValueHash(rule),
            ),
        ),
        Match.orElse(() => true),
      ),
    ),
    Match.tag('InventoryProvision', ({ source }) => matches(source)),
    Match.orElse(() => true),
  );
};
const inputPlanAllowed = (
  template: SymmyFixtureExecutionPlan,
  plan: SymmyFixtureExecutionPlan,
  scope: OperationalScope,
): boolean => {
  if (
    plan.inventoryBackendId !== undefined ||
    plan.pricingSourceSystem !== undefined ||
    plan.sourceRouteId !== undefined ||
    plan.sourceRouteRevision !== undefined ||
    plan.sourceMappingVersion !== undefined ||
    plan.selector !== undefined
  ) {
    return false;
  }
  return plan.items.every(({ effects, source }) => {
    const enrolledEffects = template.items.flatMap(({ effects: allowedEffects, source: allowed }) =>
      allowed.issuerId === source.issuerId &&
      allowed.sourceNamespace === source.sourceNamespace &&
      allowed.entityKind === source.entityKind
        ? allowedEffects
        : [],
    );
    return effects.every(
      ({ intent, operation, originalTarget }) =>
        intent !== undefined &&
        inventorySourceAllowed(template, intent) &&
        enrolledEffects.some(
          ({ operation: allowed }) =>
            allowed.moduleId === operation.moduleId &&
            allowed.entrypointKey === operation.entrypointKey &&
            allowed.schemaVersion === operation.schemaVersion,
        ) &&
        (originalTarget === undefined ||
          (originalTarget.tenantId === scope.tenantId && originalTarget.moduleId === operation.moduleId)),
    );
  });
};

const requireLifecyclePolicy = Effect.fn('SymmyJobStore.requireLifecyclePolicy')(function* requirePolicy(
  reader: Pick<ScopedTransactionExecutor, 'select'>,
  route: typeof symmyJobRoutes.$inferSelect,
  privatePayload: boolean,
) {
  if (!privatePayload) {
    return yield* Effect.void;
  }
  if (route.lifecyclePolicy === null) {
    return yield* routeDenied('route_not_enrolled')();
  }
  const configured = yield* readSymmyRetentionPolicies(reader, route).pipe(Effect.mapError(unavailable));
  const matches = configured.filter(
    (policy) =>
      symmyRetentionPolicyMatchesRoute(policy, route) &&
      policy.policyId === route.lifecyclePolicy?.policyId &&
      policy.revision === route.lifecyclePolicy?.revision &&
      Option.getOrNull(policy.targetLegalEntityId) === route.legalEntityId &&
      (route.legalEntityId === null || policy.governanceLegalEntityId === route.legalEntityId),
  );
  if (matches.length !== 1) {
    return yield* routeDenied('route_not_enrolled')();
  }
  return yield* Effect.void;
});
const configuredPlan = (
  source: SymmyFixtureExecutionPlan,
  configuration: SymmyFixtureExecutionPlan,
): SymmyFixtureExecutionPlan => {
  const plan: SymmyFixtureExecutionPlan = { items: source.items };
  if (configuration.pricingSourceSystem !== undefined) {
    Object.assign(plan, { pricingSourceSystem: configuration.pricingSourceSystem });
  }
  if (configuration.inventoryBackendId !== undefined) {
    Object.assign(plan, { inventoryBackendId: configuration.inventoryBackendId });
  }
  if (configuration.sourceRouteId !== undefined) {
    Object.assign(plan, { sourceRouteId: configuration.sourceRouteId });
  }
  if (configuration.sourceRouteRevision !== undefined) {
    Object.assign(plan, { sourceRouteRevision: configuration.sourceRouteRevision });
  }
  if (configuration.sourceMappingVersion !== undefined) {
    Object.assign(plan, { sourceMappingVersion: configuration.sourceMappingVersion });
  }
  if (configuration.selector !== undefined) {
    Object.assign(plan, { selector: configuration.selector });
  }
  return plan;
};
const materializePinnedEffect = (effect: SymmyPinnedEffect): SymmyPinnedEffect => {
  if (effect.intent !== undefined && Schema.is(SymmyPartyCommerceIntentSchema)(effect.intent)) {
    return { ...effect, intent: materializeSymmyPartyCommerceIntent(effect.intent, effect.ref) };
  }
  if (effect.intent !== undefined && Schema.is(SymmyCatalogPricingInventoryIntentSchema)(effect.intent)) {
    return {
      ...effect,
      intent: materializeSymmyCatalogPricingInventorySourceOccurrence(
        effect.intent,
        effect.ref.occurrence.occurrenceId,
      ),
    };
  }
  return effect;
};
const materializePinnedPlan = (plan: SymmyPinnedJobPlan): SymmyPinnedJobPlan => ({
  ...plan,
  items: EffectArray.map<SymmyPinnedJobPlan['items'], SymmyPinnedJobPlan['items'][number]>((item) => ({
    ...item,
    effects: EffectArray.map<SymmyPinnedJobPlan['items'][number]['effects'], SymmyPinnedEffect>(
      materializePinnedEffect,
    )(item.effects),
  }))(plan.items),
});

const encodeCallerPayload = Effect.fn('SymmyJobStore.encodeCallerPayload')(function* encodeCallerPayload(
  input: SymmyJobAdmissionRequest,
) {
  if (input.stock !== undefined) {
    return yield* Schema.encodeEffect(Schema.fromJsonString(SymmyStockRowsSchema))(input.stock).pipe(
      Effect.mapError(unavailable),
      Effect.map(Option.some),
    );
  }
  if (input.customers !== undefined) {
    return yield* Schema.encodeEffect(Schema.fromJsonString(SymmyCustomerRowsSchema))(input.customers).pipe(
      Effect.mapError(unavailable),
      Effect.map(Option.some),
    );
  }
  if (input.customerGroups !== undefined) {
    // What the owner held for each code is a fence read when the request arrived, not caller intent.
    return yield* Schema.encodeEffect(Schema.fromJsonString(SymmyCustomerGroupRowsSchema))(input.customerGroups).pipe(
      Effect.mapError(unavailable),
      Effect.map(Option.some),
    );
  }
  if (input.groupCustomers !== undefined) {
    // The profile each customer id resolves to is read when the request arrived, not caller intent.
    return yield* Schema.encodeEffect(Schema.fromJsonString(SymmyGroupCustomerRowsSchema))(input.groupCustomers).pipe(
      Effect.mapError(unavailable),
      Effect.map(Option.some),
    );
  }
  if (input.products !== undefined) {
    // The price lists the price group codes name are facts read when the request arrived, not caller intent.
    return yield* Schema.encodeEffect(Schema.fromJsonString(SymmyProductRowsSchema))(input.products).pipe(
      Effect.mapError(unavailable),
      Effect.map(Option.some),
    );
  }
  if (input.priceBatch !== undefined) {
    // What the owner held about each REVISE price is a fence read when the request arrived, not caller intent.
    return yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPriceBatchSchema))(input.priceBatch).pipe(
      Effect.mapError(unavailable),
      Effect.map(Option.some),
    );
  }
  if (input.priceLists !== undefined) {
    // The catalog head is a fence read when the request arrived, not caller intent: a replay after the head
    // moved is still the same request.
    return yield* Schema.encodeEffect(Schema.fromJsonString(SymmyPriceListRowsSchema))(input.priceLists).pipe(
      Effect.mapError(unavailable),
      Effect.map(Option.some),
    );
  }
  if (input.plan === undefined) {
    return Option.none<string>();
  }
  return yield* Schema.encodeEffect(Schema.fromJsonString(SymmyFixtureExecutionPlanSchema))(input.plan).pipe(
    Effect.mapError(unavailable),
    Effect.map(Option.some),
  );
});

const encodeCallerIntent = Effect.fn('SymmyJobStore.encodeCallerIntent')(function* encodeCallerIntent(
  input: SymmyJobAdmissionRequest,
  fixtureId: string,
) {
  // The stock rows are the whole caller intent. Nothing the route derives from them, such as the
  // admission time, takes part, so a replay of the same rows is the same intent.
  const encodedPlan = yield* encodeCallerPayload(input);
  return yield* (
    Option.isNone(encodedPlan)
      ? Schema.encodeEffect(IntentSchema)([input.routeKey, Option.fromNullishOr(input.code), fixtureId])
      : encodeSymmyCallerIntent({
          code: input.code,
          contract: fixtureId,
          payload: encodedPlan.value,
          routeKey: input.routeKey,
        })
  ).pipe(Effect.mapError(unavailable));
});

const policyFixtureTemplateAllowed = (template: SymmyFixtureExecutionPlan, isPolicyFixture: boolean): boolean => {
  if (!isPolicyFixture) {
    return template.items.every(({ effects }) =>
      effects.every(({ intent }) => !Schema.is(SymmyPolicyFixtureIntentSchema)(intent)),
    );
  }
  const [item] = template.items;
  const [effect] = item.effects;
  return (
    template.sourceRouteId === undefined &&
    template.sourceRouteRevision === undefined &&
    template.sourceMappingVersion === undefined &&
    template.selector === undefined &&
    template.inventoryBackendId === undefined &&
    template.pricingSourceSystem === undefined &&
    template.items.length === 1 &&
    item.effects.length === 1 &&
    effect !== undefined &&
    (item.unsupportedBranches?.length ?? 0) === 0 &&
    (effect.dependsOn?.length ?? 0) === 0 &&
    Schema.is(SymmyPolicyFixtureIntentSchema)(effect.intent)
  );
};

const requirePinnedPolicyFixture = (
  plan: SymmyPinnedJobPlan,
  routeKey: SymmyDurableRouteKey,
  legalEntityId?: string,
) => {
  const [item] = plan.items;
  const [effect] = item.effects;
  return effect !== undefined && Schema.is(SymmyPolicyFixtureIntentSchema)(effect.intent)
    ? mapSymmyPolicyFixtureIntent(effect.ref, effect.intent, routeKey, legalEntityId).pipe(
        Effect.asVoid,
        Effect.mapError(routeDenied('request_outside_route')),
      )
    : Effect.fail(routeDenied('request_outside_route')());
};

type SourceRouteAuthority = Pick<
  SymmyFixtureExecutionPlan,
  'sourceMappingVersion' | 'sourceRouteId' | 'sourceRouteRevision'
>;
const routeSourceAuthority = (route: typeof symmyJobRoutes.$inferSelect, template: SourceRouteAuthority | null) => ({
  sourceMappingVersion: template?.sourceMappingVersion ?? route.mappingVersion,
  sourceRouteId: template?.sourceRouteId ?? route.routeId,
  sourceRouteRevision: template?.sourceRouteRevision ?? route.routeRevision,
});

const exactRouteProofMatches = (
  route: typeof symmyJobRoutes.$inferSelect,
  scope: OperationalScope,
  template: SourceRouteAuthority | null,
  idempotencyDigest?: string,
): boolean => {
  const proof = readVerifiedGatewayRouteScope(scope);
  if (scope.legalEntityId === undefined) {
    return proof === undefined && route.legalEntityId === null;
  }
  const { sourceMappingVersion, sourceRouteId, sourceRouteRevision } = routeSourceAuthority(route, template);
  return (
    proof !== undefined &&
    proof.tenantId === route.tenantId &&
    proof.principalId === route.principalId &&
    proof.legalEntityId === route.legalEntityId &&
    proof.routeKey === route.routeKey &&
    proof.routeId === route.routeId &&
    proof.routeRevision === route.routeRevision &&
    proof.mappingVersion === route.mappingVersion &&
    (proof.replayIdempotencyDigest === undefined || proof.replayIdempotencyDigest === idempotencyDigest) &&
    proof.sourceRouteId === sourceRouteId &&
    proof.sourceRouteRevision === sourceRouteRevision &&
    proof.sourceMappingVersion === sourceMappingVersion
  );
};
const permitsNewAdmission = (route: typeof symmyJobRoutes.$inferSelect, scope: OperationalScope, fixtureId: string) =>
  route.fixtureIds.includes(fixtureId) && readVerifiedGatewayRouteScope(scope)?.replayIdempotencyDigest === undefined;
const isSyncAdmissionRoute = Schema.is(AdmitSymmySyncPayloadSchema.fields.routeKey);

const selectedPlanMatches = (
  input: SymmyJobAdmissionRequest,
  template: SymmyFixtureExecutionPlan,
  tenantId: string,
): boolean => {
  if (input.code === undefined) {
    return true;
  }
  const { selector } = template;
  return (
    selector?.target !== undefined &&
    selector.source.route.tenantId === tenantId &&
    selector.target.tenantId === tenantId &&
    selector.kind === 'CUSTOMER_GROUP'
  );
};

const decodeRouteTemplate = (route: typeof symmyJobRoutes.$inferSelect) =>
  route.fixturePlan === null
    ? Effect.succeed(null)
    : Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)(route.fixturePlan).pipe(Effect.mapError(unavailable));

const configuredEffectsAllowed = (routeKey: SymmyDurableRouteKey, plan: SymmyFixtureExecutionPlan): boolean => {
  if (routeKey === 'priceListsBatchUpsert' && plan.selector === undefined) {
    return plan.items.every(({ effects }) =>
      effects.every(({ intent }) =>
        Match.value(intent).pipe(
          Match.tag('PriceDefine', 'PriceRevise', () => false),
          Match.orElse(() => true),
        ),
      ),
    );
  }
  if (routeKey === 'customerGroupCustomersBatch') {
    return plan.items.every(({ effects }) =>
      effects.every(({ intent }) =>
        Match.value(intent).pipe(
          Match.tag('CustomerGroupMembership', ({ payload }) => payload.operation === 'ASSIGN'),
          Match.orElse(() => true),
        ),
      ),
    );
  }
  return true;
};

/** A request that brings its own plan or public rows to turn into one. A route without a template refuses it. */
const carriesCallerPlan = (input: SymmyJobAdmissionRequest): boolean =>
  input.plan !== undefined ||
  input.customers !== undefined ||
  input.groupCustomers !== undefined ||
  input.priceLists !== undefined ||
  input.priceBatch !== undefined ||
  input.products !== undefined;

/** The tenant of the route scope, as the tenant every ref of a price request must carry. */
const requestTenant = (scope: OperationalScope) =>
  Schema.decodeUnknownEffect(SymmyRequestTenantSchema)(scope.tenantId).pipe(Effect.mapError(unavailable));

/**
 * What a durable admission pins: the caller's internal plan, the route template, or the plan built from the public
 * price lists, price batch, products or customers. They are admitted for the enrolled operations only, so a route that does not
 * enroll them yields no plan, nothing is pinned and no owner call is made.
 */
const requireRecordProvenance = Effect.fn('SymmyJobStore.requireCustomerRecordProvenance')(function* requireProven(
  origin: Parameters<typeof symmyCustomerRecordProven>[0],
  rows: readonly { readonly customerId: string }[],
) {
  return yield* Effect.forEach(
    rows,
    Effect.fn('SymmyJobStore.proveOneCustomer')(function* proveOne({ customerId }) {
      const recordId = yield* symmyCustomerSourceRecordId(customerId, hash);
      if (!(yield* symmyCustomerRecordProven(origin, customerId, recordId, hash).pipe(Effect.mapError(unavailable)))) {
        return yield* routeDenied('source_record_not_proven')();
      }
      return yield* Effect.void;
    }),
    { concurrency: 1, discard: true },
  );
});
/** When the ledger received the rows. Owners refuse an instant ahead of the database clock, so it comes from there. */
const receivedNow = trustedNow.pipe(Effect.mapError(unavailable));

const admissionPlanSource = Effect.fn('SymmyJobStore.admissionPlanSource')(function* admissionPlanSource(
  route: typeof symmyJobRoutes.$inferSelect,
  input: SymmyJobAdmissionRequest,
  scope: OperationalScope,
  template: SymmyFixtureExecutionPlan,
) {
  if (input.customers !== undefined) {
    const enrolled = enrolledCustomerSource(input.customers, template);
    if (Result.isFailure(enrolled)) {
      // The operations are the route's enrollment, never a value of the request.
      yield* Effect.logWarning({
        boundary: 'symmy-job-admission',
        missingOperations: enrolled.failure.map(({ entrypointKey }) => entrypointKey),
        refusal: 'route_operation_not_enrolled',
        routeKey: input.routeKey,
      });
      return yield* routeDenied('route_operation_not_enrolled')();
    }
    yield* requireRecordProvenance(
      {
        issuer: enrolled.success.issuerId,
        namespace: enrolled.success.sourceNamespace,
        recordType: enrolled.success.entityKind,
        tenantId: scope.tenantId,
      },
      input.customers,
    );
    const { sourceMappingVersion, sourceRouteId, sourceRouteRevision } = routeSourceAuthority(route, template);
    return yield* buildSymmyCustomerPlan({
      authority: { mappingRevision: sourceMappingVersion, routeId: sourceRouteId, routeRevision: sourceRouteRevision },
      digest: hash,
      idempotencyKey: input.idempotencyKey,
      legalEntityId: scope.legalEntityId,
      priceGroups: input.priceGroupFacts ?? [],
      receivedAt: yield* receivedNow,
      rows: input.customers,
      template,
      tenantId: scope.tenantId,
    });
  }
  if (input.products !== undefined) {
    return input.priceGroupFacts === undefined
      ? Option.none<SymmyFixtureExecutionPlan>()
      : yield* buildSymmyProductPlan({
          digest: identityDigest,
          idempotencyKey: input.idempotencyKey,
          legalEntityId: scope.legalEntityId,
          priceGroups: input.priceGroupFacts,
          receivedAt: yield* receivedNow,
          route,
          rows: input.products,
          template,
          tenantId: scope.tenantId,
        });
  }
  if (input.priceBatch !== undefined) {
    return input.reviseFacts === undefined
      ? Option.none<SymmyFixtureExecutionPlan>()
      : yield* buildSymmyPriceBatchPlan({
          batch: input.priceBatch,
          digest: hash,
          idempotencyKey: input.idempotencyKey,
          legalEntityId: scope.legalEntityId,
          receivedAt: yield* receivedNow,
          reviseFacts: input.reviseFacts,
          template,
          tenantId: yield* requestTenant(scope),
        });
  }
  if (input.priceLists === undefined) {
    return Option.some(input.plan ?? template);
  }
  return yield* buildSymmyPriceListPlan({
    digest: hash,
    idempotencyKey: input.idempotencyKey,
    legalEntityId: scope.legalEntityId,
    receivedAt: yield* receivedNow,
    route,
    rows: input.priceLists,
    template,
    tenantId: yield* requestTenant(scope),
  });
});

/** The source route authority every group and membership assertion of a route cites. */
const sourceAuthority = (route: typeof symmyJobRoutes.$inferSelect, template: SymmyFixtureExecutionPlan) => {
  const { sourceMappingVersion, sourceRouteId, sourceRouteRevision } = routeSourceAuthority(route, template);
  return { mappingRevision: sourceMappingVersion, routeId: sourceRouteId, routeRevision: sourceRouteRevision };
};

/** The admission a membership order is reserved for: the route and the idempotency digest its job is admitted under. */
interface MembershipAdmission {
  readonly idempotencyDigest: string | null;
  readonly routeId: string;
}

/**
 * Reserves the next order of every named lineage for this admission inside its transaction, under their locks and in one
 * statement. Only the job this admission inserts can record them.
 */
const reserveLineageOrders = (transaction: ScopedTransactionExecutor, admission: MembershipAdmission) =>
  Effect.fn('SymmyJobStore.reserveLineageOrders')(function* reserveOrders({
    issuer,
    namespace,
    profileIds,
  }: SymmyGroupMembershipLineages) {
    const reserved = yield* transaction
      .invoke(reserveMembershipOrders, [admission.routeId, admission.idempotencyDigest, issuer, namespace, profileIds])
      .pipe(Effect.mapError(unavailable));
    if (
      reserved.length !== profileIds.length ||
      reserved.some(({ profile_position: position }, index) => position !== index + 1)
    ) {
      return yield* unavailable();
    }
    return yield* Effect.forEach(
      reserved,
      ({ effective_at: at, source_order: order }) =>
        Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString)(at).pipe(
          Effect.mapError(unavailable),
          Effect.map((effectiveAt) => ({ effectiveAt, order })),
        ),
      { concurrency: 1 },
    );
  });

const sameMembershipCustomerAuthority = Schema.toEquivalence(SymmyMembershipCustomerAuthoritySchema);

/** The queried authority must still be enrolled, even when ABSENT supplied no positive profile to fence. */
export const resolveSymmyMembershipCustomerProfiles = Effect.fn('SymmyJobStore.resolveCustomerProfiles')(
  function* resolveCustomerProfiles(input: {
    readonly enrolled: SymmyMembershipCustomerAuthority;
    readonly recordIds: readonly string[];
    readonly resolution: SymmyGroupMembershipCustomerResolution;
    readonly tenantId: string;
  }) {
    const { authority: queried, profiles: facts } = input.resolution;
    if (!sameMembershipCustomerAuthority(input.enrolled, queried)) {
      return yield* routeDenied('request_outside_route')();
    }
    const profiles = new Map<string, SymmyGroupMembershipCustomerFact>();
    const requestedRecords = new Set(input.recordIds);
    for (const fact of facts) {
      const { recordId } = fact.customerSource;
      if (
        !requestedRecords.has(recordId) ||
        profiles.has(recordId) ||
        fact.profile.profileRef.tenantId !== input.tenantId ||
        !currentCustomerSourceMatches({ ...queried, recordId }, fact.customerSource)
      ) {
        return yield* routeDenied('request_outside_route')();
      }
      profiles.set(recordId, fact);
    }
    return profiles;
  },
);

/**
 * Lock the actual customer enrollment before fencing the previously queried resolution against it. Membership source
 * namespaces need not equal customer namespaces. Receipt history is neither identity authority nor required data.
 * The read-only preparation takes no lock: it projects the same plan, and the admission write locks and fences again.
 */
const resolveSourceProfiles = Effect.fn('SymmyJobStore.resolveSourceProfiles')(function* resolveSourceProfiles(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  source: SymmyGroupMembershipCustomerSource,
  recordIds: readonly string[],
  facts: SymmyGroupMembershipCustomerResolution | undefined,
  lock: boolean,
) {
  if (scope.legalEntityId === undefined || facts === undefined) {
    return yield* unavailable();
  }
  const routes = yield* transaction
    .select()
    .from(symmyJobRoutes)
    .where(
      and(
        eq(symmyJobRoutes.tenantId, scope.tenantId),
        eq(symmyJobRoutes.legalEntityId, scope.legalEntityId),
        eq(symmyJobRoutes.principalId, scope.principalId),
        eq(symmyJobRoutes.active, true),
        eq(symmyJobRoutes.routeKey, 'customersBatch'),
      ),
    )
    .limit(2)
    .pipe(Effect.mapError(unavailable));
  const [customerRoute] = routes;
  if (routes.length !== 1 || customerRoute === undefined) {
    return yield* unavailable();
  }
  if (lock) {
    yield* lockRoute(transaction, customerRoute);
  }
  const customerTemplate = yield* decodeRouteTemplate(customerRoute);
  if (customerTemplate === null) {
    return yield* unavailable();
  }
  const sources = EffectArray.dedupeWith(
    customerTemplate.items.flatMap(({ effects, source: enrolledSource }) =>
      effects.some(
        ({ operation }) =>
          operation.moduleId === createPartyOperation.moduleId &&
          operation.entrypointKey === createPartyOperation.entrypointKey &&
          operation.schemaVersion === createPartyOperation.schemaVersion,
      )
        ? [enrolledSource]
        : [],
    ),
    (left, right) =>
      left.issuerId === right.issuerId &&
      left.sourceNamespace === right.sourceNamespace &&
      left.entityKind === right.entityKind,
  );
  const [customerSource] = sources;
  const authority = routeSourceAuthority(customerRoute, customerTemplate);
  if (sources.length !== 1 || customerSource === undefined || customerSource.issuerId !== source.issuerId) {
    return yield* routeDenied('request_outside_route')();
  }
  return yield* resolveSymmyMembershipCustomerProfiles({
    enrolled: {
      issuer: customerSource.issuerId,
      mappingRevision: authority.sourceMappingVersion,
      namespace: customerSource.sourceNamespace,
      recordType: customerSource.entityKind,
      route: { id: authority.sourceRouteId, revision: authority.sourceRouteRevision },
    },
    recordIds,
    resolution: facts,
    tenantId: scope.tenantId,
  });
});

type GroupCustomersRequest = SymmyJobAdmissionRequest & { readonly groupCustomers: SymmyGroupCustomerRows };

/**
 * The membership plan of the selected group. Each customer id is resolved to the profile its source record created,
 * and each resolved customer's lineage order is reserved inside this admission transaction, which makes no owner call;
 * the job it admits records the orders. A replay reads the saved plan.
 */
const membershipPlanSource = Effect.fn('SymmyJobStore.membershipPlanSource')(function* membershipPlanSource(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  idempotencyDigest: string | null,
  route: typeof symmyJobRoutes.$inferSelect,
  input: GroupCustomersRequest,
  template: SymmyFixtureExecutionPlan,
) {
  if (input.groupCustomerFacts === undefined) {
    return yield* routeDenied('request_outside_route')();
  }
  // resolveSourceProfiles independently locks and compares this origin with the actual customer enrollment.
  yield* requireRecordProvenance(
    { ...input.groupCustomerFacts.authority, tenantId: scope.tenantId },
    input.groupCustomers,
  );
  return yield* buildSymmyGroupMembershipPlan({
    admittedRouteId: route.routeId,
    authority: sourceAuthority(route, template),
    digest: hash,
    idempotencyKey: input.idempotencyKey,
    legalEntityId: scope.legalEntityId,
    // A public membership states the time its reservation issues.
    reserve: reserveLineageOrders(transaction, { idempotencyDigest, routeId: route.routeId }),
    // No idempotency digest is the read-only preparation, which may take no row lock.
    resolveProfiles: (source, recordIds) =>
      resolveSourceProfiles(
        transaction,
        scope,
        source,
        recordIds,
        input.groupCustomerFacts,
        idempotencyDigest !== null,
      ),
    rows: input.groupCustomers,
    template,
    tenantId: scope.tenantId,
  });
});

/** Plans the memberships of a request in the transaction that reserves their lineage orders. */
type MembershipPlanner = (
  route: typeof symmyJobRoutes.$inferSelect,
  input: GroupCustomersRequest,
  template: SymmyFixtureExecutionPlan,
) => ReturnType<typeof membershipPlanSource>;

/** What an admission plans with. */
interface AdmissionPlanContext {
  /** Absent before the Tenant lock, where no order may be reserved and so no membership is planned. */
  readonly planMembership?: MembershipPlanner;
  readonly scope: OperationalScope;
}

/**
 * The plan an admission on an enrolled route pins, before its identities are assigned: the public customers of a
 * selected group, each under the order the ledger reserves for its lineage, or the caller's plan, public rows or route
 * template, exactly as they state themselves.
 */
const orderedAdmissionPlan = Effect.fn('SymmyJobStore.orderedAdmissionPlan')(function* orderedAdmissionPlan(
  context: AdmissionPlanContext,
  route: typeof symmyJobRoutes.$inferSelect,
  input: SymmyJobAdmissionRequest,
  template: SymmyFixtureExecutionPlan,
) {
  const { groupCustomers } = input;
  // An ERP membership route admits the ERP's customers and nothing else, and no other route admits them.
  if ((groupCustomers !== undefined) !== route.fixtureIds.includes(SYMMY_ERP_MEMBERSHIP_CONTRACT)) {
    return yield* routeDenied('request_outside_route')();
  }
  const { planMembership, scope } = context;
  const source =
    groupCustomers === undefined
      ? yield* admissionPlanSource(route, input, scope, template)
      : yield* planMembership?.(route, { ...input, groupCustomers }, template) ?? unavailable();
  if (Option.isNone(source)) {
    // The route enrolls no complete plan for these rows: the service log names it, never the payload.
    yield* Effect.logWarning({
      boundary: 'symmy-job-admission',
      refusal: 'route_operation_not_enrolled',
      routeKey: input.routeKey,
    });
    return yield* routeDenied('route_operation_not_enrolled')();
  }
  const configured = configuredPlan(source.value, template);
  if (!configuredEffectsAllowed(input.routeKey, configured)) {
    return yield* routeDenied('route_operation_not_enrolled')();
  }
  return configured;
});

/** The retention policy of the private work an admission saves; it is read where the admission is decided. */
const requireAdmissionLifecycle = (
  reader: Pick<ScopedTransactionExecutor, 'select'>,
  route: typeof symmyJobRoutes.$inferSelect,
  input: SymmyJobAdmissionRequest,
  template: SymmyFixtureExecutionPlan | null,
) =>
  template === null
    ? Effect.void
    : requireLifecyclePolicy(
        reader,
        route,
        carriesCallerPlan(input) ||
          template.items.some(({ effects }) => effects.some(({ intent }) => intent !== undefined)),
      );

/** The plan an admission pins. It writes nothing, except the lineage orders a membership reserves. */
const prepareAdmissionPlan = Effect.fn('SymmyJobStore.prepareAdmissionPlan')(function* prepareAdmissionPlan(
  reader: Pick<ScopedTransactionExecutor, 'select'>,
  context: AdmissionPlanContext,
  route: typeof symmyJobRoutes.$inferSelect,
  input: SymmyJobAdmissionRequest,
  template: SymmyFixtureExecutionPlan | null,
) {
  const { scope } = context;
  const isPolicyFixture = Schema.is(SymmyPolicyFixtureRouteKeySchema)(input.routeKey);
  if (
    isPolicyFixture &&
    (input.fixtureId === undefined ||
      input.plan !== undefined ||
      template === null ||
      scope.legalEntityId === undefined)
  ) {
    return yield* routeDenied('request_outside_route')();
  }
  let preparedPlan: SymmyPinnedJobPlan | null = null;
  if (template !== null) {
    if (!policyFixtureTemplateAllowed(template, isPolicyFixture)) {
      return yield* routeDenied('request_outside_route')();
    }
    if (input.plan !== undefined && !inputPlanAllowed(template, input.plan, scope)) {
      return yield* routeDenied('request_outside_route')();
    }
    if (!selectedPlanMatches(input, template, scope.tenantId)) {
      return yield* routeDenied('request_outside_route')();
    }
    const plan = yield* orderedAdmissionPlan(context, route, input, template);
    const executionPlanJson = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyFixtureExecutionPlanSchema))(
      plan,
    ).pipe(Effect.mapError(unavailable));
    const [pinned] = yield* reader
      .select({
        plan: sql<SymmyPinnedJobPlan>`symmy_integration.pin_symmy_fixture_plan(${executionPlanJson}::jsonb,${symmyJobRoutes.tenantId},${symmyJobRoutes.routeId},${symmyJobRoutes.routeRevision},${symmyJobRoutes.mappingVersion})`.as(
          'plan',
        ),
      })
      .from(symmyJobRoutes)
      .where(and(eq(symmyJobRoutes.tenantId, scope.tenantId), eq(symmyJobRoutes.routeId, route.routeId)))
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (pinned === undefined) {
      return yield* unavailable();
    }
    preparedPlan = materializePinnedPlan(
      yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(pinned.plan).pipe(Effect.mapError(unavailable)),
    );
    if (isPolicyFixture) {
      yield* requirePinnedPolicyFixture(preparedPlan, input.routeKey, scope.legalEntityId);
    }
  } else if (carriesCallerPlan(input)) {
    return yield* routeDenied('request_outside_route')();
  }
  return preparedPlan;
});

const syncIntentAllowed = (routeKey: SymmyDurableRouteKey, intent: SymmyPinnedEffect['intent']): boolean => {
  if (intent === undefined) {
    return false;
  }
  return Match.value(intent).pipe(
    Match.tag('InventoryImport', () => routeKey === 'inventoryStockBatch'),
    Match.tag('CustomerGroupCreate', 'CustomerGroupUpdate', () => routeKey !== 'inventoryStockBatch'),
    Match.orElse(() => false),
  );
};

const recoverOriginalEffect = Effect.fn('SymmyJobStore.recoverOriginalEffect')(function* recoverOriginalEffect(
  transaction: ScopedTransactionExecutor,
  effect: SymmyPinnedEffect,
) {
  if (
    effect.executorPrincipalId === undefined ||
    effect.requestHash === undefined ||
    effect.authContextRef === undefined
  ) {
    return effect;
  }
  const fact = yield* readScopedOriginalActionInvocation(transaction, {
    actionKey: effect.ref.operation.entrypointKey,
    authContextRef: effect.authContextRef,
    idempotencyKey: effect.ref.effectId,
    originalPrincipalId: effect.executorPrincipalId,
    requestHash: effect.requestHash,
  }).pipe(Effect.mapError(unavailable));
  return Option.isNone(fact)
    ? effect
    : { ...effect, originalInvocationId: fact.value.actionInvocationId, originalInvocationStatus: fact.value.status };
});
const recoverOriginalItem = Effect.fn('SymmyJobStore.recoverOriginalItem')(function* recoverOriginalItem(
  transaction: ScopedTransactionExecutor,
  item: SymmyPinnedJobPlan['items'][number],
) {
  const effects = yield* Effect.forEach(item.effects, (effect) => recoverOriginalEffect(transaction, effect), {
    concurrency: 1,
  });
  return { ...item, effects };
});
const syncReceipt = Effect.fn('SymmyJobStore.syncReceipt')(function* syncReceipt(
  transaction: ScopedTransactionExecutor,
  saved: typeof symmySyncAdmissions.$inferSelect,
  replayed: boolean,
) {
  if (replayed) {
    const fence = yield* readScopedSourceExecutionFence(transaction, saved.admissionId).pipe(
      Effect.mapError(unavailable),
    );
    if (Option.isNone(fence) || fence.value.state !== 'open') {
      return yield* routeDenied('request_outside_route')();
    }
  } else {
    yield* requireScopedSourceExecutionFenceOpen(transaction, saved.admissionId).pipe(Effect.mapError(unavailable));
  }
  const original = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(saved.executionPlan).pipe(
    Effect.mapError(unavailable),
  );
  // A new admission has no owner call to recover: this transaction just generated its effect ids, and no owner runs
  // before it commits. Only a replay can follow one.
  const items = replayed
    ? yield* Effect.forEach(original.items, (item) => recoverOriginalItem(transaction, item), { concurrency: 1 })
    : original.items;
  const plan = yield* Schema.decodeUnknownEffect(Schema.toType(SymmyPinnedJobPlanSchema))({ ...original, items }).pipe(
    Effect.mapError(unavailable),
  );
  const receipt = {
    admissionId: saved.admissionId,
    plan,
    replayed,
    tenantId: saved.tenantId,
  };
  if (saved.legalEntityId !== null) {
    Object.assign(receipt, { legalEntityId: saved.legalEntityId });
  }
  return yield* Schema.decodeUnknownEffect(Schema.toType(AdmitSymmySyncResultSchema))(receipt).pipe(
    Effect.mapError(unavailable),
  );
});
const syncAdmissionReceipt = Effect.fn('SymmyJobStore.syncAdmissionReceipt')(function* syncAdmissionReceipt(
  transaction: ScopedTransactionExecutor,
  saved: typeof symmySyncAdmissions.$inferSelect,
  attempt: { readonly invocationId: string; readonly replayed: boolean; readonly retiredRoute?: true },
) {
  const receipt = yield* syncReceipt(transaction, saved, attempt.replayed);
  // A retired route can recover committed history, never resume an unexecuted import.
  if (
    attempt.retiredRoute === true &&
    receipt.plan.items.some(({ effects }) =>
      effects.some(
        (effect) => effect.originalInvocationId === undefined || effect.originalInvocationStatus !== 'succeeded',
      ),
    )
  ) {
    return yield* routeDenied('request_outside_route')();
  }
  const [linked] = yield* transaction
    .insert(symmySyncAdmissionAttempts)
    .values({ admissionId: saved.admissionId, invocationId: attempt.invocationId, tenantId: saved.tenantId })
    .onConflictDoNothing()
    .returning({ admissionId: symmySyncAdmissionAttempts.admissionId })
    .pipe(Effect.mapError(unavailable));
  if (linked !== undefined) {
    return receipt;
  }
  // The invocation was linked before; it must name this same admission.
  const [link] = yield* transaction
    .select({ admissionId: symmySyncAdmissionAttempts.admissionId })
    .from(symmySyncAdmissionAttempts)
    .where(
      and(
        eq(symmySyncAdmissionAttempts.tenantId, saved.tenantId),
        eq(symmySyncAdmissionAttempts.invocationId, attempt.invocationId),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (link === undefined || link.admissionId !== saved.admissionId) {
    return yield* unavailable();
  }
  return receipt;
});

const verifySyncReplay = (
  saved: typeof symmySyncAdmissions.$inferSelect,
  intentDigest: string,
  part: RequestPartColumns,
) => {
  if (saved.retentionReceipt !== null) {
    return Effect.fail(routeDenied('request_outside_route')());
  }
  return saved.intentDigest === intentDigest && isSameRequest(saved, part)
    ? Effect.void
    : Effect.fail(new SymmyJobStoreError({ code: 'idempotency_conflict' }));
};

interface SyncPrincipalFacts {
  readonly legalEntityId?: string;
  readonly principalId: string;
  readonly tenantId: string;
}
const syncAdmissionKey = (
  identity: { readonly legalEntityId?: string | null; readonly principalId: string; readonly tenantId: string },
  routeKey: typeof symmySyncAdmissions.$inferSelect.routeKey,
  digest: string,
) =>
  and(
    eq(symmySyncAdmissions.tenantId, identity.tenantId),
    eq(symmySyncAdmissions.routeKey, routeKey),
    eq(symmySyncAdmissions.idempotencyDigest, digest),
    eq(symmySyncAdmissions.principalId, identity.principalId),
    identity.legalEntityId === null || identity.legalEntityId === undefined
      ? isNull(symmySyncAdmissions.legalEntityId)
      : eq(symmySyncAdmissions.legalEntityId, identity.legalEntityId),
  );
/** The enrollment of each receiver module one admission already read, so its effects share one read and one fact. */
type ReceiverEnrollments = Map<string, Effect.Success<ReturnType<typeof readScopedWorkloadEnrollment>>>;
interface SyncPinContext {
  readonly authContextRef: string;
  readonly enrollments: ReceiverEnrollments;
  readonly scope: OperationalScope;
  readonly transaction: ScopedTransactionExecutor;
}
const receiverEnrollment = Effect.fn('SymmyJobStore.receiverEnrollment')(function* receiverEnrollment(
  context: SyncPinContext,
  moduleId: string,
) {
  const { enrollments, transaction } = context;
  const known = enrollments.get(moduleId);
  if (known !== undefined) {
    return known;
  }
  const receiver = symmySourceWorkloadEnrollmentFor(moduleId);
  if (receiver === undefined) {
    return yield* routeDenied('request_outside_route')();
  }
  const enrollment = yield* readScopedWorkloadEnrollment(transaction, {
    ...receiver,
    executorJobKey: symmyExecutionRegistration.jobKey,
  }).pipe(Effect.mapError(unavailable));
  enrollments.set(moduleId, enrollment);
  return enrollment;
});
const pinSyncEffect = Effect.fn('SymmyJobStore.pinSyncEffect')(function* pinSyncEffect(
  context: SyncPinContext,
  effect: SymmyPinnedEffect,
) {
  const { authContextRef, scope } = context;
  const enrollment = yield* receiverEnrollment(context, effect.ref.operation.moduleId);
  if (
    Option.isNone(enrollment) ||
    effect.intent === undefined ||
    // A gallery belongs to the durable job, never to synchronous source writes.
    Schema.is(SymmyProductMediaIntentSchema)(effect.intent) ||
    Schema.is(SymmyPolicyFixtureIntentSchema)(effect.intent)
  ) {
    return yield* routeDenied('request_outside_route')();
  }
  const principalFacts: SyncPrincipalFacts = {
    principalId: enrollment.value.principalId,
    tenantId: scope.tenantId,
  };
  if (scope.legalEntityId !== undefined) {
    Object.assign(principalFacts, { legalEntityId: scope.legalEntityId });
  }
  const requestHash = yield* (
    Schema.is(SymmyCatalogPricingInventoryIntentSchema)(effect.intent)
      ? prepareSymmyCatalogPricingInventoryRequestHash(effect.intent, principalFacts, scope.legalEntityId)
      : prepareSymmyPartyCommerceRequestHash(effect.intent, principalFacts)
  ).pipe(Effect.mapError(unavailable));
  return {
    ...effect,
    authContextRef,
    executorBindingIncarnation: enrollment.value.bindingIncarnation,
    executorPrincipalId: enrollment.value.principalId,
    requestHash,
  };
});
const pinSyncItem = Effect.fn('SymmyJobStore.pinSyncItem')(function* pinSyncItem(
  context: SyncPinContext,
  item: SymmyPinnedJobPlan['items'][number],
) {
  const effects = yield* Effect.forEach(item.effects, (effect) => pinSyncEffect(context, effect), { concurrency: 1 });
  return { ...item, effects };
});

const configuredRouteSelector = (
  decoded: SymmyDecodedSourceSelector | undefined,
  tenantId: string,
  plan: SQLWrapper = symmyJobRoutes.fixturePlan,
) => {
  if (decoded === undefined) {
    return isNull(symmyJobRoutes.routeCode);
  }
  return Match.value(decoded).pipe(
    Match.tag('Legacy', ({ code }) => eq(symmyJobRoutes.routeCode, code)),
    Match.tag('Qualified', ({ code, targetResourceId }) =>
      and(
        sql`${plan} #>> '{selector,target,resourceId}' = ${targetResourceId}`,
        sql`symmy_integration.symmy_source_selector_code(
          ${tenantId}::text,
          ${plan} #>> '{selector,source,issuerId}',
          ${plan} #>> '{selector,source,sourceNamespace}',
          ${plan} #>> '{selector,source,route,integrationRouteId}',
          ${plan} #>> '{selector,kind}',
          ${plan} #>> '{selector,source,sourceRecordId}',
          ${plan} #>> '{selector,target,resourceId}'
        ) = ${code}`,
      ),
    ),
    Match.exhaustive,
  );
};
const qualifiedSelectorMatches = Effect.fn('SymmyJobStore.qualifiedSelectorMatches')(function* qualifiedSelectorMatches(
  decoded: Extract<SymmyDecodedSourceSelector, { _tag: 'Qualified' }>,
  plan: Pick<SymmyFixtureExecutionPlan, 'selector'>,
  scope: OperationalScope,
) {
  const selected = plan.selector;
  if (
    selected === undefined ||
    selected.target === undefined ||
    selected.source.route.tenantId !== scope.tenantId ||
    selected.target.tenantId !== scope.tenantId
  ) {
    return false;
  }
  return yield* verifySymmySourceSelector(
    decoded,
    {
      issuerId: selected.source.issuerId,
      routeId: selected.source.route.integrationRouteId,
      selectorKind: selected.kind,
      sourceNamespace: selected.source.sourceNamespace,
      tenantId: scope.tenantId,
    },
    selected.source.sourceRecordId,
    selected.target.resourceId,
  ).pipe(
    Effect.map(() => true),
    Effect.catchTag('SymmySourceSelectorError', () => Effect.succeed(false)),
  );
});
interface ConfiguredRouteContext {
  readonly acceptedParts?: readonly { readonly index: number; readonly jobId: string }[];
  readonly allowedOwnerOperations: readonly SymmyFixtureExecutionPlan['items'][number]['effects'][number]['operation'][];
  readonly inventorySource?: SymmyFixtureExecutionPlan['inventorySource'];
  readonly issuerId: SymmyFixtureExecutionPlan['items'][number]['source']['issuerId'];
  readonly legalEntityId?: string;
  readonly mappingVersion: string;
  /** The price source system a priceLists read route pages prices from (`route_price_read_sources`). */
  readonly priceReadSourceSystem?: PriceSourceSystem;
  readonly replayIdempotencyDigest?: NonNullable<typeof SymmyRouteContextResponseSchema.Type.replayIdempotencyDigest>;
  readonly resolvedCode?: string;
  readonly retryAfterSeconds?: number;
  readonly routeId: string;
  readonly routeRevision: string;
  readonly savedParts?: number;
  readonly selector?: SymmyFixtureExecutionPlan['selector'];
  readonly sourceEntityKind?: SymmyFixtureExecutionPlan['items'][number]['source']['entityKind'];
  readonly sourceMappingVersion: string;
  readonly sourceNamespace: SymmyFixtureExecutionPlan['items'][number]['source']['sourceNamespace'];
  readonly sourceRouteId: string;
  readonly sourceRouteRevision: string;
  readonly tenantId: string;
}
const retainedRouteContext = Effect.fn('SymmyJobStore.retainedRouteContext')(function* retainedRouteContext(
  row: typeof symmyJobRoutes.$inferSelect,
  original: SymmyPinnedJobPlan,
  digest: string,
  template: SourceRouteAuthority | null = null,
): Effect.fn.Return<ConfiguredRouteContext, SymmyJobStoreError> {
  // A membership job may hold no effect at all when no customer it names was sent; its selector names its source.
  const [effect] = original.items.flatMap(({ effects }) => effects);
  const record = original.selector?.source ?? effect?.ref.occurrence.record;
  const replayIdempotencyDigest = yield* Schema.decodeUnknownEffect(
    SymmyRouteContextResponseSchema.fields.replayIdempotencyDigest,
  )(digest).pipe(Effect.mapError(unavailable));
  if (
    replayIdempotencyDigest === undefined ||
    record === undefined ||
    record.route.tenantId !== row.tenantId ||
    (effect !== undefined && effect.ref.occurrence.record.route.tenantId !== row.tenantId)
  ) {
    return yield* unavailable();
  }
  const result: ConfiguredRouteContext = {
    allowedOwnerOperations: [],
    issuerId: record.issuerId,
    mappingVersion: row.mappingVersion,
    replayIdempotencyDigest,
    routeId: row.routeId,
    routeRevision: row.routeRevision,
    // The current enrollment is the authority carrier; the retained plan remains the only source for owner effects.
    ...routeSourceAuthority(row, template),
    sourceNamespace: record.sourceNamespace,
    tenantId: row.tenantId,
  };
  if (row.legalEntityId !== null) {
    Object.assign(result, { legalEntityId: row.legalEntityId });
  }
  if (row.routeCode !== null) {
    Object.assign(result, { resolvedCode: row.routeCode });
  }
  if (original.selector !== undefined) {
    Object.assign(result, { selector: original.selector });
  }
  return result;
});
/**
 * The context of a key's saved sync admission, even while its route is still configured: a saved admission is
 * answered from what it saved, never from a new owner read. A key whose
 * admission retention purged is refused here, as its admission refuses it, before any owner read.
 */
const qualifyRetainedSyncRoute = Effect.fn('SymmyJobStore.qualifyRetainedSyncRoute')(function* qualifyRetainedSyncRoute(
  transaction: ScopedTransactionExecutor,
  row: typeof symmyJobRoutes.$inferSelect,
  digest: string,
): Effect.fn.Return<Option.Option<ConfiguredRouteContext>, SymmyJobStoreError> {
  if (!isSyncAdmissionRoute(row.routeKey) || row.routeCode !== null) {
    return Option.none();
  }
  const [saved, duplicate] = yield* transaction
    .select({
      executionPlan: symmySyncAdmissions.executionPlan,
      retentionReceipt: symmySyncAdmissions.retentionReceipt,
    })
    .from(symmySyncAdmissions)
    .where(syncAdmissionKey(row, row.routeKey, digest))
    .limit(2)
    .pipe(Effect.mapError(unavailable));
  if (saved === undefined || duplicate !== undefined) {
    return Option.none();
  }
  if (saved.retentionReceipt !== null) {
    return yield* routeDenied('request_outside_route')();
  }
  const original = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(saved.executionPlan).pipe(
    Effect.mapError(unavailable),
  );
  return Option.some(yield* retainedRouteContext(row, original, digest, yield* decodeRouteTemplate(row)));
});

/**
 * A disabled stock enrollment is not a write authority. Only its one exact saved logical key can still carry a
 * history read; source identity comes from the saved plan, never from decoding a retired stockScope template.
 */
const retiredStockSyncAdmission = Effect.fn('SymmyJobStore.retiredStockSyncAdmission')(
  function* retiredStockSyncAdmission(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    digest: string,
    purpose: 'consume' | 'context',
  ) {
    const [entry, duplicate] = yield* transaction
      .select({ route: symmyJobRoutes, saved: symmySyncAdmissions })
      .from(symmySyncAdmissions)
      .innerJoin(
        symmyJobRoutes,
        and(
          eq(symmyJobRoutes.tenantId, symmySyncAdmissions.tenantId),
          eq(symmyJobRoutes.routeId, symmySyncAdmissions.routeId),
        ),
      )
      .where(
        purpose === 'context' && scope.legalEntityId === undefined
          ? and(
              eq(symmySyncAdmissions.tenantId, scope.tenantId),
              eq(symmySyncAdmissions.principalId, scope.principalId),
              eq(symmySyncAdmissions.routeKey, 'inventoryStockBatch'),
              eq(symmySyncAdmissions.idempotencyDigest, digest),
            )
          : syncAdmissionKey(scope, 'inventoryStockBatch', digest),
      )
      .limit(2)
      .pipe(Effect.mapError(unavailable));
    if (duplicate !== undefined) {
      return yield* routeDenied('request_outside_route')();
    }
    if (entry === undefined) {
      return Option.none();
    }
    const { route, saved } = entry;
    if (
      route.tenantId !== saved.tenantId ||
      route.principalId !== saved.principalId ||
      route.legalEntityId !== saved.legalEntityId ||
      route.routeKey !== saved.routeKey ||
      route.routeCode !== null
    ) {
      return yield* routeDenied('request_outside_route')();
    }
    if (route.active) {
      return Option.none();
    }
    if (
      scope.authMethod !== 'api_key' ||
      saved.retentionReceipt !== null ||
      route.mappingVersion !== saved.mappingVersion ||
      route.routeRevision !== saved.routeRevision
    ) {
      return yield* routeDenied('request_outside_route')();
    }
    yield* lockRoute(transaction, route);
    const original = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(saved.executionPlan).pipe(
      Effect.mapError(unavailable),
    );
    // The tenant Read resolves a unique company for Shell to validate and sign; only its consumer has that proof.
    if (purpose === 'consume' && !exactRouteProofMatches(route, scope, original, digest)) {
      return yield* routeDenied('request_outside_route')();
    }
    return Option.some({ original, route, saved });
  },
);
const qualifyRetainedJobRoute = Effect.fn('SymmyJobStore.qualifyRetainedJobRoute')(function* qualifyRetainedJobRoute(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  routeKey: SymmyDurableRouteKey,
  decoded: SymmyDecodedSourceSelector | undefined,
  digest: string,
): Effect.fn.Return<Option.Option<ConfiguredRouteContext>, SymmyJobStoreError> {
  // Only a qualified selector can prove which replaced source the accepted job used.
  const hasQualifiedSelector = Match.value(decoded).pipe(
    Match.tag('Qualified', () => true),
    Match.orElse(() => false),
  );
  const [saved, duplicate] = yield* transaction
    .select({ executionPlan: symmyImportJobs.executionPlan, route: symmyJobRoutes })
    .from(symmyImportJobs)
    .innerJoin(
      symmyJobRoutes,
      and(
        eq(symmyJobRoutes.tenantId, symmyImportJobs.tenantId),
        eq(symmyJobRoutes.principalId, symmyImportJobs.principalId),
        eq(symmyJobRoutes.routeKey, symmyImportJobs.routeKey),
        sql`${symmyJobRoutes.legalEntityId} IS NOT DISTINCT FROM ${symmyImportJobs.legalEntityId}`,
        sql`${symmyJobRoutes.routeCode} IS NOT DISTINCT FROM ${symmyImportJobs.routeCode}`,
      ),
    )
    .where(
      and(
        eq(symmyImportJobs.tenantId, scope.tenantId),
        eq(symmyImportJobs.principalId, scope.principalId),
        eq(symmyImportJobs.routeKey, routeKey),
        eq(symmyImportJobs.idempotencyDigest, digest),
        eq(symmyJobRoutes.active, true),
        hasQualifiedSelector ? undefined : isNull(symmyJobRoutes.fixturePlan),
        configuredRouteSelector(decoded, scope.tenantId, symmyImportJobs.executionPlan),
      ),
    )
    .limit(2)
    .pipe(Effect.mapError(unavailable));
  if (saved === undefined || duplicate !== undefined || saved.executionPlan === null) {
    return Option.none();
  }
  const [original, template] = yield* Effect.all(
    [
      Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(saved.executionPlan).pipe(Effect.mapError(unavailable)),
      decodeRouteTemplate(saved.route),
    ],
    { concurrency: 2 },
  );
  return Option.some(yield* retainedRouteContext(saved.route, original, digest, template));
});
const qualifyConfiguredRoute = Effect.fn('SymmyJobStore.qualifyConfiguredRoute')(function* qualifyConfiguredRoute(
  context: { readonly decoded: SymmyDecodedSourceSelector | undefined; readonly scope: OperationalScope },
  row: typeof symmyJobRoutes.$inferSelect,
) {
  if (row.fixturePlan === null) {
    return Option.none();
  }
  const { decoded, scope } = context;
  const plan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)(row.fixturePlan).pipe(
    Effect.mapError(unavailable),
  );
  if (decoded !== undefined) {
    const matches = yield* Match.value(decoded).pipe(
      Match.tag('Legacy', () => Effect.succeed(true)),
      Match.tag('Qualified', (qualified) => qualifiedSelectorMatches(qualified, plan, scope)),
      Match.exhaustive,
    );
    if (!matches) {
      return Option.none();
    }
  }
  const [first] = plan.items;
  if (
    plan.items.some(
      ({ source }) =>
        source.issuerId !== first.source.issuerId || source.sourceNamespace !== first.source.sourceNamespace,
    )
  ) {
    return Option.none();
  }
  const mayReadCustomer =
    row.routeKey !== 'customerGroupCustomersBatch' || row.fixtureIds.includes(SYMMY_ERP_MEMBERSHIP_CONTRACT);
  const result: ConfiguredRouteContext = {
    // Legacy selected-group enrollment is not a grant to resolve ERP customer IDs.
    allowedOwnerOperations: plan.items.flatMap(({ effects }) =>
      effects.flatMap(({ operation }) =>
        mayReadCustomer || operation.entrypointKey !== 'commerce.customer-context.api.customer-profile-source'
          ? [operation]
          : [],
      ),
    ),
    issuerId: first.source.issuerId,
    mappingVersion: row.mappingVersion,
    routeId: row.routeId,
    routeRevision: row.routeRevision,
    ...routeSourceAuthority(row, plan),
    sourceNamespace: first.source.sourceNamespace,
    tenantId: scope.tenantId,
  };
  if (plan.inventorySource !== undefined) {
    Object.assign(result, { inventorySource: plan.inventorySource });
  }
  if (row.routeCode !== null) {
    Object.assign(result, { resolvedCode: row.routeCode });
  }
  if (plan.selector !== undefined) {
    Object.assign(result, { selector: plan.selector });
  }
  if (row.legalEntityId !== null) {
    Object.assign(result, { legalEntityId: row.legalEntityId });
  }
  if (plan.items.every(({ source }) => source.entityKind === first.source.entityKind)) {
    Object.assign(result, { sourceEntityKind: first.source.entityKind });
  }
  return Option.some(result);
});

/** The plan a synchronous admission pins: the one of its public customer groups or of its stock rows. */
const syncPlanSource = Effect.fn('SymmyJobStore.syncPlanSource')(function* syncPlanSource(
  route: typeof symmyJobRoutes.$inferSelect,
  input: AdmitSymmySyncPayload,
  template: SymmyFixtureExecutionPlan,
) {
  if (input.customerGroups !== undefined) {
    const { sourceMappingVersion, sourceRouteId, sourceRouteRevision } = routeSourceAuthority(route, template);
    return yield* buildSymmyCustomerGroupPlan({
      authority: { mappingRevision: sourceMappingVersion, routeId: sourceRouteId, routeRevision: sourceRouteRevision },
      digest: hash,
      facts: input.groupFacts,
      idempotencyKey: input.idempotencyKey,
      rows: input.customerGroups,
      template,
    });
  }
  if (input.stock === undefined) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  // Every row needs a current public Inventory resolution under the one source policy.
  // One unresolved or out-of-policy row rejects the batch before any native command is pinned.
  return yield* buildSymmyStockPlan({
    digest: hash,
    facts: input.stockFacts,
    idempotencyKey: input.idempotencyKey,
    receivedAt: yield* receivedNow,
    rows: input.stock,
    template,
  });
});

const prepareSyncPlan = Effect.fn('SymmyJobStore.prepareSyncPlan')(function* prepareSyncPlan(
  transaction: ScopedTransactionExecutor,
  route: typeof symmyJobRoutes.$inferSelect,
  input: AdmitSymmySyncPayload,
  scope: OperationalScope,
  template: SymmyFixtureExecutionPlan | null,
) {
  if (template === null || !permitsNewAdmission(route, scope, 'INTERNAL_C14')) {
    return yield* routeDenied('route_not_enrolled')();
  }
  const isStockRoute = input.routeKey === 'inventoryStockBatch';
  if (isStockRoute !== (input.stock !== undefined) || (isStockRoute && template.inventoryBackendId === undefined)) {
    return yield* routeDenied('request_outside_route')();
  }
  if ((input.routeKey === 'customerGroupsBatch') !== (input.customerGroups !== undefined)) {
    return yield* routeDenied('request_outside_route')();
  }
  // Public groups and stock rows are caller payload the admission retains.
  yield* requireLifecyclePolicy(transaction, route, true);
  const source = yield* syncPlanSource(route, input, template);
  if (Option.isNone(source)) {
    return yield* new SymmyJobStoreError({
      code: input.stock === undefined ? 'route_denied' : 'stock_assertion_denied',
      refusal: 'route_operation_not_enrolled',
    });
  }
  const plan = configuredPlan(source.value, template);
  if (plan.items.some(({ effects }) => effects.some(({ intent }) => !syncIntentAllowed(input.routeKey, intent)))) {
    return yield* routeDenied('request_outside_route')();
  }
  return plan;
});

/** The rows of a synchronous admission their owner resolved: the only ones an effect is planned for. */
const resolvedSyncRows = Effect.fn('SymmyJobStore.resolvedSyncRows')(function* resolvedSyncRows(
  input: AdmitSymmySyncPayload,
) {
  if (input.unresolvedRows === undefined) {
    return input;
  }
  const unresolved = new Set<number>(input.unresolvedRows);
  const stock = input.stock?.filter((_row, index) => !unresolved.has(index)) ?? [];
  const customerGroups = input.customerGroups?.filter((_row, index) => !unresolved.has(index)) ?? [];
  if (EffectArray.isArrayNonEmpty(stock)) {
    return { ...input, stock };
  }
  return EffectArray.isArrayNonEmpty(customerGroups)
    ? { ...input, customerGroups }
    : yield* routeDenied('request_outside_route')();
});

/** Puts the unresolved rows back in their place in the plan, each as an item without an effect: no owner is called. */
const withUnresolvedSyncRows = Effect.fn('SymmyJobStore.withUnresolvedSyncRows')(function* withUnresolvedSyncRows(
  plan: SymmyFixtureExecutionPlan,
  input: AdmitSymmySyncPayload,
) {
  if (input.unresolvedRows === undefined) {
    return plan;
  }
  const [{ source }] = plan.items;
  const kind = input.stock === undefined ? 'CustomerHint' : 'StockProvisioningHint';
  const items: unknown[] = [...plan.items];
  for (const index of input.unresolvedRows.toSorted((left, right) => left - right)) {
    const itemKey = `unresolved-${index}`;
    items.splice(index, 0, {
      effects: [],
      itemKey,
      // The admission pins none of this for an item without an effect.
      source: { ...source, sourceRecordId: itemKey },
      unsupportedBranches: [{ branchKey: 'unresolved-row', kind }],
    });
  }
  return yield* Schema.decodeUnknownEffect(Schema.toType(SymmyFixtureExecutionPlanSchema))({ ...plan, items }).pipe(
    Effect.mapError(unavailable),
  );
});

interface SymmyJobAdmissionReceipt {
  readonly executionReady: boolean;
  readonly inserted: boolean;
  readonly jobId: string;
  readonly phase: 'admitted';
  readonly sourceBindingCommitments?: readonly string[];
  readonly sourceEffectCommitments?: readonly string[];
  readonly sourcePreparationId?: string;
}

type SymmySyncAdmissionReceiptDecoded = typeof AdmitSymmySyncResultSchema.Type;
export interface SymmySyncAdmissionReceipt extends SymmySyncAdmissionReceiptDecoded {
  readonly plan: SymmyPinnedJobPlan;
}

interface SymmyJobPollResult extends Schema.Schema.Type<typeof SymmyJobExecutionProjectionSchema> {
  readonly nextCursor?: SymmyJobCursor;
}

type BeforeJobInsert<R> = (
  plan: SymmyPinnedJobPlan,
) => Effect.Effect<
  Option.Option<{ readonly sourceBindingCommitments: readonly string[]; readonly sourcePreparationId: string }>,
  SymmyJobStoreError,
  R
>;

const authorizeNewJob = Effect.fn('SymmyJobStore.authorizeNewJob')(function* authorize<R>(
  plan: SymmyPinnedJobPlan | null,
  routeKey: SymmyDurableRouteKey,
  admissionInvocationId: string | undefined,
  beforeInsert: BeforeJobInsert<R> | undefined,
) {
  if (admissionInvocationId === undefined) {
    if (plan?.items.some(({ effects }) => effects.some(({ intent }) => intent !== undefined)) === true) {
      return yield* routeDenied('request_outside_route')();
    }
    return Option.none();
  }
  if (plan === null) {
    return yield* routeDenied('request_outside_route')();
  }
  if (!isSymmyCustomerIntakeRoute(routeKey)) {
    return Option.none();
  }
  if (beforeInsert === undefined) {
    return yield* unavailable();
  }
  return yield* beforeInsert(plan);
});

/** The plan of a new job as its row stores it, and the sales terms its products state. */
interface PlannedJob {
  /** The JSON of `plan`, as the job row stores it. */
  readonly encodedPlan: string | null;
  readonly plan: SymmyPinnedJobPlan | null;
  readonly salesTerms: readonly { readonly salesTerms: SymmyKeptVariantSalesTerms; readonly variantId: string }[];
}

const encodeStoredPlan = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
/** Plans a new job, checks the exact plan it stores and encodes it. */
const planNewJob = Effect.fn('SymmyJobStore.planNewJob')(function* planNewJob(
  reader: Pick<ScopedTransactionExecutor, 'select'>,
  context: AdmissionPlanContext,
  route: typeof symmyJobRoutes.$inferSelect,
  input: SymmyJobAdmissionRequest,
  template: SymmyFixtureExecutionPlan | null,
) {
  const plan = yield* prepareAdmissionPlan(reader, context, route, input, template);
  if (plan === null) {
    return { encodedPlan: null, plan, salesTerms: [] } satisfies PlannedJob;
  }
  // Workers execute a stored completion, but this release admits none, whoever wrote the plan.
  if (symmyPlanHoldsCompletion(plan)) {
    return yield* routeDenied('request_outside_route')();
  }
  yield* Schema.decodeUnknownEffect(Schema.toType(SymmyPinnedJobPlanSchema), { onExcessProperty: 'error' })(plan).pipe(
    Effect.mapError(unavailable),
  );
  const { products: rows } = input;
  const prices = Option.fromNullishOr(template).pipe(
    Option.flatMap((routeTemplate) => priceContextOf(routeTemplate, context.scope.legalEntityId)),
  );
  return {
    encodedPlan: yield* encodeStoredPlan(plan).pipe(Effect.mapError(unavailable)),
    plan,
    salesTerms:
      rows === undefined
        ? []
        : yield* symmyProductVariantSalesTerms({ digest: identityDigest, prices, rows, tenantId: route.tenantId }),
  } satisfies PlannedJob;
});
/** A refused part of a request pins no plan and asks no authority: only its refusal is recorded. */
const refusedPart: PlannedJob = { encodedPlan: null, plan: null, salesTerms: [] };

/** The digests an admission is identified by and the request it is one part of. */
const admissionIdentity = Effect.fn('SymmyJobStore.admissionIdentity')(function* admissionIdentity(
  input: SymmyJobAdmissionRequest,
) {
  const callerIntent = yield* encodeCallerIntent(input, input.fixtureId ?? SYMMY_PUBLIC_ROWS_CONTRACT);
  const [idempotencyDigest, intentDigest, part] = yield* Effect.all(
    [hash(input.idempotencyKey), hash(callerIntent), requestPartColumns(input.requestPart)],
    { concurrency: 3 },
  );
  return { idempotencyDigest, intentDigest, part };
});

/** The one active route of the caller this request names; unique indexes let no second one exist. */
const readAdmissionRoute = Effect.fn('SymmyJobStore.readAdmissionRoute')(function* readAdmissionRoute(
  reader: Pick<ScopedTransactionExecutor, 'select'>,
  scope: OperationalScope,
  input: SymmyJobAdmissionRequest,
) {
  const activeRoute = and(
    eq(symmyJobRoutes.active, true),
    eq(symmyJobRoutes.tenantId, scope.tenantId),
    eq(symmyJobRoutes.principalId, scope.principalId),
    scope.legalEntityId === undefined
      ? isNull(symmyJobRoutes.legalEntityId)
      : eq(symmyJobRoutes.legalEntityId, scope.legalEntityId),
    eq(symmyJobRoutes.routeKey, input.routeKey),
    input.code === undefined ? isNull(symmyJobRoutes.routeCode) : eq(symmyJobRoutes.routeCode, input.code),
  );

  const routes = yield* reader
    .select()
    .from(symmyJobRoutes)
    .where(activeRoute)
    .limit(2)
    .pipe(Effect.mapError(unavailable));
  const [route] = routes;
  return routes.length === 1 && route !== undefined ? route : yield* routeDenied('route_not_enrolled')();
});

const requireRouteProof = (
  { route, template }: AdmissionRoute,
  scope: OperationalScope,
  idempotencyDigest: string,
  mustProve: boolean,
) =>
  (mustProve ||
    Schema.is(SymmyPolicyFixtureRouteKeySchema)(route.routeKey) ||
    readVerifiedGatewayRouteScope(scope) !== undefined) &&
  !exactRouteProofMatches(route, scope, template, idempotencyDigest)
    ? Effect.fail(routeDenied('request_outside_route')())
    : Effect.void;

interface AdmissionRoute {
  readonly route: typeof symmyJobRoutes.$inferSelect;
  readonly template: SymmyFixtureExecutionPlan | null;
}

/** The job a request key was admitted as, for this principal, company and route. */
const jobOfRequestKey = (
  scope: OperationalScope,
  input: Pick<SymmyJobAdmissionRequest, 'code' | 'routeKey'>,
  idempotencyDigest: string,
) =>
  and(
    eq(symmyImportJobs.tenantId, scope.tenantId),
    eq(symmyImportJobs.routeKey, input.routeKey),
    eq(symmyImportJobs.principalId, scope.principalId),
    input.code === undefined ? isNull(symmyImportJobs.routeCode) : eq(symmyImportJobs.routeCode, input.code),
    scope.legalEntityId === undefined
      ? isNull(symmyImportJobs.legalEntityId)
      : eq(symmyImportJobs.legalEntityId, scope.legalEntityId),
    eq(symmyImportJobs.idempotencyDigest, idempotencyDigest),
  );

/** The contract a route must enroll to admit new work of this request. */
const admissionContract = (input: SymmyJobAdmissionRequest) =>
  input.groupCustomers === undefined ? (input.fixtureId ?? SYMMY_PUBLIC_ROWS_CONTRACT) : SYMMY_ERP_MEMBERSHIP_CONTRACT;

/**
 * An admission worked out before the Tenant lock. It is good only while its route is still the row it read and no other
 * admission committed since; everything else the plan is made of is the request itself. A refusal to plan is part of it
 * and is answered under the lock.
 *
 * The time a plan is received at orders the assertions of two admissions, so it must follow their commits. The import
 * queue keeps other admissions out of this turn, but a container of a release without that queue goes to the row. A plan
 * that is no longer good is made again under the lock, and received there.
 */
export interface PreparedSymmyJobAdmission extends AdmissionRoute {
  /** How many admissions the company committed of late (`countRecentAdmissions`), before this plan was received. */
  readonly admissions: number;
  readonly identity: Effect.Success<ReturnType<typeof admissionIdentity>>;
  readonly planned: Result.Result<PlannedJob, SymmyJobStoreError>;
}

/**
 * The company's committed admissions of the last five minutes before this transaction began, far longer than a request
 * may live. Within one transaction the count therefore moves exactly when another admission commits.
 */
const countRecentAdmissions = Effect.fn('SymmyJobStore.countRecentAdmissions')(function* countRecentAdmissions(
  reader: Pick<ScopedTransactionExecutor, 'select'>,
  route: Pick<typeof symmyJobRoutes.$inferSelect, 'legalEntityId' | 'tenantId'>,
) {
  const [row] = yield* reader
    .select({ admissions: count() })
    .from(symmyImportJobs)
    .where(
      and(
        eq(symmyImportJobs.tenantId, route.tenantId),
        route.legalEntityId === null
          ? isNull(symmyImportJobs.legalEntityId)
          : eq(symmyImportJobs.legalEntityId, route.legalEntityId),
        gt(symmyImportJobs.admittedAt, sql`now() - interval '5 minutes'`),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  return row === undefined ? yield* unavailable() : row.admissions;
});

/**
 * Prepares an admission that will plan a new job; absent when there is nothing to plan ahead: the key already names a
 * job, the part is refused, no active route admits it, or it is a membership, whose lineage orders are reserved under
 * the locks its admission takes in their order.
 */
export const prepareSymmyJobAdmission = Effect.fn('SymmyJobStore.prepareAdmission')(function* prepareAdmission(
  reader: Pick<ScopedTransactionExecutor, 'select'>,
  scope: OperationalScope,
  input: SymmyJobAdmissionRequest,
) {
  if (input.refusal !== undefined || input.groupCustomers !== undefined) {
    return Option.none<PreparedSymmyJobAdmission>();
  }
  const identity = yield* admissionIdentity(input);
  const accepted = yield* reader
    .select({ jobId: symmyImportJobs.jobId })
    .from(symmyImportJobs)
    .where(jobOfRequestKey(scope, input, identity.idempotencyDigest))
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (accepted.length > 0) {
    return Option.none<PreparedSymmyJobAdmission>();
  }
  const read = yield* Effect.result(readAdmissionRoute(reader, scope, input));
  if (Result.isFailure(read)) {
    return read.failure.code === 'unavailable' ? yield* read.failure : Option.none<PreparedSymmyJobAdmission>();
  }
  const route = read.success;
  const [template, admissions] = yield* Effect.all([decodeRouteTemplate(route), countRecentAdmissions(reader, route)], {
    concurrency: 1,
  });
  const planned = yield* Effect.result(
    permitsNewAdmission(route, scope, admissionContract(input))
      ? planNewJob(reader, { scope }, route, input, template)
      : Effect.fail(routeDenied('route_not_enrolled')()),
  );
  // A statement that failed ended this transaction: nothing can be confirmed in it any more.
  return Result.isFailure(planned) && planned.failure.code === 'unavailable'
    ? yield* planned.failure
    : Option.some<PreparedSymmyJobAdmission>({ admissions, identity, planned, route, template });
});

/**
 * Holds the prepared route until commit; false when it changed since, and with it perhaps the plan, or when another
 * admission committed since, whose assertions this plan must be received after.
 */
export const confirmSymmyJobAdmission = Effect.fn('SymmyJobStore.confirmAdmission')(function* confirmAdmission(
  transaction: ScopedTransactionExecutor,
  { admissions, route }: PreparedSymmyJobAdmission,
) {
  return (
    (yield* lockUnchangedRoute(transaction, route)) && (yield* countRecentAdmissions(transaction, route)) === admissions
  );
});

/**
 * Writes the planned effects of a newly admitted job, each as the stored plan pins it: one statement whatever the size of
 * the job, and no effect is sent a second time. An ERP membership job binds each of its memberships to the ledger order
 * its own admission reserved; one whose customers the owner names no profile for pins no effect at all, its items are
 * refusals.
 */
const insertPlannedEffects = Effect.fn('SymmyJobStore.insertPlannedEffects')(function* insertPlannedEffects(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  jobId: string,
  ledgerOrdered: boolean,
) {
  yield* transaction
    .insert(symmyJobEffects)
    .select((query) =>
      query
        .select({
          effect: sql<SymmyPinnedEffect>`pin.value`.as('effect'),
          effectId: sql<string>`(pin.value #>> '{ref,effectId}')::uuid`.as('effect_id'),
          effectKey: sql<string>`pin.value ->> 'effectKey'`.as('effect_key'),
          itemId: sql<string>`(item.value ->> 'itemId')::uuid`.as('item_id'),
          jobId: symmyImportJobs.jobId,
          state: sql<'planned'>`'planned'`.as('state'),
          tenantId: symmyImportJobs.tenantId,
        })
        .from(symmyImportJobs)
        .crossJoinLateral(sql`jsonb_array_elements(${symmyImportJobs.executionPlan} -> 'items') item`)
        .crossJoinLateral(sql`jsonb_array_elements(item.value -> 'effects') pin`)
        .where(and(eq(symmyImportJobs.tenantId, scope.tenantId), eq(symmyImportJobs.jobId, jobId))),
    )
    .pipe(Effect.mapError(unavailable));
  if (!ledgerOrdered) {
    return Option.none<readonly string[]>();
  }
  const [ledger] = yield* transaction.invoke(recordMembershipOrders, [jobId]).pipe(Effect.mapError(unavailable));
  if (ledger === undefined || ledger.commitments.length !== ledger.recorded) {
    return yield* unavailable();
  }
  return Option.some(ledger.commitments);
});

/** What the status of one part is projected from. */
const partColumns = {
  executionReady,
  facts: jobStatusFacts,
  jobId: symmyImportJobs.jobId,
  refusal: symmyImportJobs.refusal,
  refusedItems: symmyImportJobs.refusedItems,
};
interface StoredPart {
  readonly executionReady: boolean;
  readonly facts: unknown;
  readonly jobId: string;
  readonly refusal: SymmyPartRefusal | null;
  readonly refusedItems: number | null;
}
/**
 * The status of one part. A part recorded as refused holds no plan and has ended: each of its rows is not accepted,
 * with the refusal. Any other job without a plan is blocked and shows no items.
 */
const projectPart = Effect.fn('SymmyJobStore.projectPart')(function* projectPart(part: StoredPart) {
  if (part.executionReady) {
    return yield* Schema.decodeUnknownEffect(SymmyJobStatusFactsSchema)(part.facts).pipe(
      Effect.flatMap(({ effects, jobId, plan }) =>
        projectSymmyJobStatus({
          effects: effects.map(({ effect, effectId, outcome, state }) => ({
            effectId: effect?.ref.effectId ?? effectId,
            outcome,
            state,
          })),
          jobId,
          plan,
        }),
      ),
      Effect.mapError(unavailable),
    );
  }
  const refusal = yield* Schema.decodeUnknownEffect(Schema.OptionFromNullishOr(SymmyPartRefusalSchema))(
    part.refusal,
  ).pipe(Effect.mapError(unavailable));
  return yield* Schema.decodeUnknownEffect(Schema.toType(SymmyJobExecutionProjectionSchema))({
    items: Option.isSome(refusal) ? symmyRefusedItems(part.jobId, part.refusedItems ?? 0, refusal.value) : [],
    jobId: part.jobId,
    phase: Option.isSome(refusal) ? 'completed_none' : 'blocked',
  }).pipe(Effect.mapError(unavailable));
});

/** A request cut into jobs, as the row of its handle names it. */
interface PolledRequest {
  readonly handle: SymmyJobPollResult['jobId'];
  readonly intentDigest: string;
  /** Selects the parts of this request among the jobs the caller may read. */
  readonly ofRequest: ReturnType<typeof and>;
  readonly parts: number;
}
/** The part a page starts at, the status the first page answered, and the seal of both. */
const RequestCursorSchema = Schema.fromJsonString(
  Schema.Tuple([Schema.Int, SymmyJobExecutionProjectionSchema.fields.phase, Schema.String]),
);
const CursorSealSchema = Schema.String.pipe(Schema.Array, Schema.fromJsonString);
/** Binds a page to one handle of one principal, by facts of its row that no answer carries. */
const sealPage = (scope: OperationalScope, { handle, intentDigest }: PolledRequest, from: number, phase: string) =>
  Schema.encodeEffect(CursorSealSchema)([
    scope.tenantId,
    scope.principalId,
    handle,
    intentDigest,
    String(from),
    phase,
  ]).pipe(Effect.mapError(unavailable), Effect.flatMap(hash));
const sealRequestCursor = Effect.fn('SymmyJobStore.sealRequestCursor')(function* sealRequestCursor(
  scope: OperationalScope,
  request: PolledRequest,
  from: number,
  phase: SymmyJobPhase,
) {
  const page = yield* Schema.encodeEffect(RequestCursorSchema)([
    from,
    phase,
    yield* sealPage(scope, request, from, phase),
  ]).pipe(Effect.mapError(unavailable));
  return SymmyJobCursorSchema.make(Base64Url.encode(page));
});
const cursorRefused = (cause?: unknown) =>
  Object.defineProperty(new SymmyJobCursorRefused(), 'cause', { enumerable: false, value: cause });
const openRequestCursor = Effect.fn('SymmyJobStore.openRequestCursor')(function* openRequestCursor(
  scope: OperationalScope,
  request: PolledRequest,
  cursor: SymmyJobCursor,
) {
  const page = yield* Effect.fromResult(Base64Url.decodeString(cursor)).pipe(Effect.mapError(cursorRefused));
  const [from, phase, seal] = yield* Schema.decodeEffect(RequestCursorSchema)(page).pipe(
    Effect.mapError(cursorRefused),
  );
  if (seal !== (yield* sealPage(scope, request, from, phase)) || from < 1 || from >= request.parts) {
    return yield* cursorRefused();
  }
  return { from, phase };
});

/** The parts of one page, in request order, in one statement whatever they are. */
const readRequestPage = Effect.fn('SymmyJobStore.readRequestPage')(function* readRequestPage(
  transaction: ScopedTransactionExecutor,
  { ofRequest, parts }: PolledRequest,
  from: number,
) {
  const page = EffectArray.range(from, Math.min(from + SYMMY_REQUEST_PAGE_PARTS, parts) - 1);
  const stored = yield* transaction
    .select(partColumns)
    .from(symmyImportJobs)
    .where(and(ofRequest, inArray(symmyImportJobs.requestPart, page)))
    .orderBy(asc(symmyImportJobs.requestPart))
    .pipe(Effect.mapError(unavailable));
  return stored.length === page.length
    ? yield* Effect.forEach(stored, projectPart, { concurrency: 1 })
    : yield* unavailable();
});

/** The one phase of a request, from the phases of its parts and not from the parts. */
const readRequestPhase = Effect.fn('SymmyJobStore.readRequestPhase')(function* readRequestPhase(
  transaction: ScopedTransactionExecutor,
  { ofRequest }: PolledRequest,
) {
  const parts = transaction
    .select({ phase: partPhase.as('phase') })
    .from(symmyImportJobs)
    .where(ofRequest)
    .as('parts');
  const phases = yield* transaction
    .select({ phase: parts.phase })
    .from(parts)
    .groupBy(parts.phase)
    .pipe(Effect.mapError(unavailable));
  return symmyRequestPhase(
    phases.map(({ phase }) => phase),
    phases.length,
  );
});

/**
 * The status of a whole request, which the job of its part 0 answers for. While the request runs it is the phase alone.
 * Finished, it is one page of the items: the first page finds the status, and the cursor carries it to the others.
 */
const pollRequest = Effect.fn('SymmyJobStore.pollRequest')(function* pollRequest(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: PolledRequest,
  cursor: SymmyJobCursor | undefined,
): Effect.fn.Return<SymmyJobPollResult, SymmyJobCursorRefused | SymmyJobStoreError> {
  const { handle, ofRequest, parts } = request;
  const pageOf = Effect.fnUntraced(function* pageOf(from: number, phase: SymmyJobPhase) {
    const items = (yield* readRequestPage(transaction, request, from)).flatMap((part) => part.items);
    const next = from + SYMMY_REQUEST_PAGE_PARTS;
    const page: SymmyJobPollResult = { items, jobId: handle, phase };
    return next < parts ? { ...page, nextCursor: yield* sealRequestCursor(scope, request, next, phase) } : page;
  });
  if (cursor !== undefined) {
    const { from, phase } = yield* openRequestCursor(scope, request, cursor);
    return yield* pageOf(from, phase);
  }
  const progress = transaction
    .select({ progress: partProgress.as('progress') })
    .from(symmyImportJobs)
    .where(ofRequest)
    .as('parts');
  const [state] = yield* transaction
    .select({
      ended: sql<number>`(count(*) filter (where ${progress.progress} = 'ended'))::integer`,
      started: sql<boolean>`coalesce(bool_or(${progress.progress} <> 'admitted'), false)`,
    })
    .from(progress)
    .pipe(Effect.mapError(unavailable));
  if (state === undefined) {
    return yield* unavailable();
  }
  // An open request answers its phase alone, whatever number of parts it has: its items come with its results.
  if (state.ended < parts) {
    return { items: [], jobId: handle, phase: state.started ? 'running' : 'admitted' };
  }
  if (parts <= SYMMY_REQUEST_PAGE_PARTS) {
    return projectSymmyRequest(handle, yield* readRequestPage(transaction, request, 0));
  }
  return yield* pageOf(0, yield* readRequestPhase(transaction, request));
});

type ReplayedRequest = NonNullable<typeof SymmyRouteContextRequestSchema.Type.replayRequest>;
/**
 * The context with the parts of a repeated request that are admitted already, in one read and under no lock. A part is named only when
 * its admission would answer its saved job: the same caller, route, key, cut, body and intent. A part recorded as
 * refused is left out, and so is one of another intent: their admission answers them, with the refusal or the conflict.
 *
 * The cut the caller's key is saved in is named beside them, whatever was saved: every admission of a key is of one
 * request in one cut (`holdsRequestKey`), so any of them tells it. It only picks the cut to repeat the request in, and
 * the admission of each unit still decides under its lock whether the key is this request's.
 */
const withAcceptedParts = Effect.fn('SymmyJobStore.withAcceptedParts')(function* withAcceptedParts(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  context: ConfiguredRouteContext,
  { replayRequest, routeKey }: Parameters<SymmyJobStore['routeContext']>[0],
) {
  if (replayRequest === undefined) {
    return context;
  }
  const { bodyDigest, intentDigests, requestKey } = replayRequest;
  const callerKey = yield* hash(requestKey);
  const saved = yield* transaction
    .select({
      bodyDigest: symmyImportJobs.requestBodyDigest,
      index: symmyImportJobs.requestPart,
      intentDigest: symmyImportJobs.intentDigest,
      jobId: symmyImportJobs.jobId,
      parts: symmyImportJobs.requestParts,
      refusal: symmyImportJobs.refusal,
    })
    .from(symmyImportJobs)
    .where(
      and(
        eq(symmyImportJobs.tenantId, scope.tenantId),
        eq(symmyImportJobs.routeId, context.routeId),
        eq(symmyImportJobs.routeKey, routeKey),
        eq(symmyImportJobs.principalId, scope.principalId),
        or(eq(symmyImportJobs.idempotencyDigest, callerKey), eq(symmyImportJobs.requestDigest, callerKey)),
      ),
    )
    .orderBy(asc(symmyImportJobs.requestPart))
    .pipe(Effect.mapError(unavailable));
  const [any] = saved;
  if (any === undefined) {
    return { ...context, acceptedParts: [] };
  }
  const acceptedParts = saved.flatMap((part) =>
    part.index !== null &&
    part.refusal === null &&
    part.parts === intentDigests.length &&
    part.bodyDigest === bodyDigest &&
    part.intentDigest === intentDigests[part.index]
      ? [{ index: part.index, jobId: part.jobId }]
      : [],
  );
  return { ...context, acceptedParts, savedParts: any.parts ?? 1 };
});

/**
 * Tells a new bulk customers request to wait while the Tenant has too many customer effects open. A key that names any
 * saved admission is never held back: its request replays, or goes on with the parts it still misses.
 */
const withPacing = Effect.fn('SymmyJobStore.withPacing')(function* withPacing(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  context: ConfiguredRouteContext,
  { bulkRequestKey, routeKey }: Parameters<SymmyJobStore['routeContext']>[0],
) {
  if (bulkRequestKey === undefined || routeKey !== 'customersBatch' || context.savedParts !== undefined) {
    return context;
  }
  const wait = yield* paceSymmyCustomers(transaction, scope).pipe(Effect.mapError(unavailable));
  if (Option.isNone(wait)) {
    return context;
  }
  const callerKey = yield* hash(bulkRequestKey);
  const [saved] = yield* transaction
    .select({ jobId: symmyImportJobs.jobId })
    .from(symmyImportJobs)
    .where(
      and(
        eq(symmyImportJobs.tenantId, scope.tenantId),
        eq(symmyImportJobs.routeId, context.routeId),
        eq(symmyImportJobs.routeKey, routeKey),
        or(eq(symmyImportJobs.idempotencyDigest, callerKey), eq(symmyImportJobs.requestDigest, callerKey)),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (saved !== undefined) {
    return context;
  }
  yield* Effect.logWarning({
    boundary: 'symmy-customer-pacing',
    refusal: 'bulk_customers_wait',
    retryAfterSeconds: wait.value,
    tenantId: scope.tenantId,
  });
  return { ...context, retryAfterSeconds: wait.value };
});

interface SymmyJobStore {
  readonly admit: <R = never>(
    input: SymmyJobAdmissionRequest,
    admissionInvocationId?: string,
    beforeInsert?: BeforeJobInsert<R>,
    /** This same request prepared before the Tenant lock, confirmed in this transaction (`confirmSymmyJobAdmission`). */
    prepared?: PreparedSymmyJobAdmission,
  ) => Effect.Effect<SymmyJobAdmissionReceipt, SymmyJobStoreError, R>;
  readonly admitSync: (
    input: AdmitSymmySyncPayload,
    admissionId: string,
  ) => Effect.Effect<SymmySyncAdmissionReceipt, SymmyJobStoreError>;

  /** The status of a job. A finished request answers one page of its items, the page `cursor` names or the first. */
  readonly poll: (
    jobId: string,
    cursor?: SymmyJobCursor,
  ) => Effect.Effect<Option.Option<SymmyJobPollResult>, SymmyJobCursorRefused | SymmyJobStoreError>;
  /** The plan whose intake Privacy prepares; none when the key already names a job, which its admission answers. */
  readonly prepareIntake: (
    input: SymmyJobAdmissionRequest,
  ) => Effect.Effect<Option.Option<SymmyPinnedJobPlan>, SymmyJobStoreError>;
  readonly readSyncAdmission: (admissionId: string) => Effect.Effect<SymmySyncAdmissionReceipt, SymmyJobStoreError>;
  /** The sales terms the ERP stated for each of the Catalog Variants that has any (`products/batch`). */
  readonly readVariantSalesTerms: (
    variantIds: readonly string[],
  ) => Effect.Effect<
    readonly { readonly salesTerms: SymmyKeptVariantSalesTerms; readonly variantId: string }[],
    SymmyJobStoreError
  >;
  /** Records what copies into the shop left; see `RecordSymmyCopiesPayloadSchema`. */
  readonly recordCopies: (
    payload: RecordSymmyCopiesPayload,
  ) => Effect.Effect<readonly SymmySentCopy[], SymmyJobStoreError>;
  /** What the shop does not hold yet of the scope's company. */
  readonly recover: () => Effect.Effect<typeof SymmyCopyRecoveryResponseSchema.Encoded, SymmyJobStoreError>;
  readonly routeContext: (input: {
    readonly bulkRequestKey?: string;
    readonly code?: string;
    readonly replayIdempotencyKey?: string;
    readonly replayRequest?: ReplayedRequest;
    readonly routeKey: SymmyDurableRouteKey;
  }) => Effect.Effect<ConfiguredRouteContext, SymmyJobStoreError>;
}

/**
 * Holds a named lock until the admission commits: another admission naming it waits, and then reads what this one saved.
 *
 * Every admission takes its locks in this order, so two of them never wait for each other: the admitted route (shared),
 * the exact ERP membership replay, the customer route (shared), the membership lineages by ascending profile, the
 * caller's key, and then the rows it inserts. It takes one replay lock and one key at most. The claim of a notification
 * and the worker take none of the named locks, and wait for no admission: they lock rows of committed jobs alone.
 */
const lockAdmission = (
  transaction: ScopedTransactionExecutor,
  route: typeof symmyJobRoutes.$inferSelect,
  lockKey: string,
) =>
  transaction
    .select({ locked: sql`pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))` })
    .from(symmyJobRoutes)
    .where(and(eq(symmyJobRoutes.tenantId, route.tenantId), eq(symmyJobRoutes.routeId, route.routeId)))
    .pipe(Effect.mapError(unavailable));

interface RequestKeyClaim {
  readonly idempotencyDigest: string;
  readonly part: RequestPartColumns;
  readonly route: typeof symmyJobRoutes.$inferSelect;
  /** Where the admissions of the route are saved: the durable jobs or the synchronous admissions. */
  readonly table: typeof symmyImportJobs | typeof symmySyncAdmissions;
}

/**
 * A caller's key names one request, whatever number of admissions that request was cut into. The parts of a cut request
 * have keys of their own, so the key alone would not meet them. This answers whether a saved admission already holds the
 * caller's key for this same request, and refuses a key held by another: one cut differently, one with another body, or
 * one admission where this is a part, and the reverse. Every saved admission of a key is of one request, so any of them
 * answers.
 */
const holdsRequestKey = Effect.fn('SymmyJobStore.holdsRequestKey')(function* holdsRequestKey(
  transaction: ScopedTransactionExecutor,
  { idempotencyDigest, part, route, table }: RequestKeyClaim,
) {
  const callerKey = part.requestDigest ?? idempotencyDigest;
  const [holder] = yield* transaction
    .select({
      requestBodyDigest: table.requestBodyDigest,
      requestDigest: table.requestDigest,
      requestParts: table.requestParts,
    })
    .from(table)
    .where(
      and(
        eq(table.tenantId, route.tenantId),
        eq(table.routeId, route.routeId),
        eq(table.routeKey, route.routeKey),
        or(eq(table.idempotencyDigest, callerKey), eq(table.requestDigest, callerKey)),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (holder === undefined) {
    return false;
  }
  return isSameRequest(holder, part) || (yield* new SymmyJobStoreError({ code: 'idempotency_conflict' }));
});

/**
 * Takes a caller's key no saved admission holds yet. Two requests under one key can arrive at once, and neither reads
 * what the other has not committed: the lock lets the first one commit before the second looks again.
 */
const claimRequestKey = Effect.fn('SymmyJobStore.claimRequestKey')(function* claimRequestKey(
  transaction: ScopedTransactionExecutor,
  claim: RequestKeyClaim,
) {
  const callerKey = claim.part.requestDigest ?? claim.idempotencyDigest;
  yield* lockAdmission(transaction, claim.route, `symmy-request-key:${claim.route.routeId}:${callerKey}`);
  yield* holdsRequestKey(transaction, claim);
});

/** Serialize an exact ERP membership replay before reserving lineage orders or rechecking intake. */
const lockMembershipAdmission = Effect.fn('SymmyJobStore.lockMembershipAdmission')(function* lockMembershipAdmission(
  transaction: ScopedTransactionExecutor,
  route: typeof symmyJobRoutes.$inferSelect,
  input: SymmyJobAdmissionRequest,
  digest: string,
) {
  if (input.groupCustomers === undefined) {
    return;
  }
  yield* lockAdmission(transaction, route, `symmy-membership-admission:${route.routeId}:${digest}`);
});

/** On an active route, reuse a saved membership only if it still names the exact selected source and group. */
const membershipRouteForKey = Effect.fn('SymmyJobStore.membershipRouteForKey')(function* membershipRouteForKey(
  transaction: ScopedTransactionExecutor,
  match: ConfiguredRouteContext,
  rows: readonly (typeof symmyJobRoutes.$inferSelect)[],
  input: Parameters<SymmyJobStore['routeContext']>[0],
) {
  if (input.routeKey !== 'customerGroupCustomersBatch' || input.replayIdempotencyKey === undefined) {
    return match;
  }
  const row = rows.find(({ routeId }) => routeId === match.routeId);
  if (row === undefined) {
    return yield* routeDenied('request_outside_route')();
  }
  // Only an ERP membership route reuses a saved plan through its selector. A route whose callers order their own
  // memberships, and may retarget its selector, replays exactly as before.
  if (!row.fixtureIds.includes(SYMMY_ERP_MEMBERSHIP_CONTRACT)) {
    return match;
  }
  const digest = yield* hash(input.replayIdempotencyKey);
  const [saved] = yield* transaction
    .select({ plan: symmyImportJobs.executionPlan, refusal: symmyImportJobs.refusal })
    .from(symmyImportJobs)
    .where(
      and(
        eq(symmyImportJobs.tenantId, row.tenantId),
        eq(symmyImportJobs.principalId, row.principalId),
        eq(symmyImportJobs.routeId, row.routeId),
        eq(symmyImportJobs.idempotencyDigest, digest),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  // A refused part pinned no plan: the key is answered by the enrollment, and its admission by the recorded refusal.
  if (saved === undefined || saved.refusal !== null) {
    return match;
  }
  const plan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(saved.plan).pipe(
    Effect.mapError(routeDenied('request_outside_route')),
  );
  if (
    plan.selector?.kind !== 'CUSTOMER_GROUP' ||
    match.selector?.kind !== 'CUSTOMER_GROUP' ||
    !Schema.toEquivalence(SymmyPinnedJobPlanSchema.fields.selector)(plan.selector, match.selector)
  ) {
    return yield* routeDenied('request_outside_route')();
  }
  return yield* retainedRouteContext(row, plan, digest, yield* decodeRouteTemplate(row));
});

/** When an SEO text is stated, on the database's clock; the row's `updated_at` is taken after it. */
const seoStatedNow = sql`to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const titleStatedNow = sql`jsonb_build_object('seoTitleStatedAt', ${seoStatedNow})`;
const descriptionStatedNow = sql`jsonb_build_object('seoDescriptionStatedAt', ${seoStatedNow})`;
/** The stated terms, each SEO text among them with the time it was stated. */
const datedSeo = (stated: SymmyKeptVariantSalesTerms) => {
  const terms = sql`${sql.param(stated, symmyVariantCompanyTerms.terms)}::jsonb`;
  const titled = stated.seoTitle === undefined ? terms : sql`${terms} || ${titleStatedNow}`;
  return stated.seoDescription === undefined ? titled : sql`${titled} || ${descriptionStatedNow}`;
};
/** The same of a row that waited for another job's: dated again, as the later one. */
const redatedSeo = sql`excluded.terms
  || case when excluded.terms ? 'seoTitle' then ${titleStatedNow} else '{}'::jsonb end
  || case when excluded.terms ? 'seoDescription' then ${descriptionStatedNow} else '{}'::jsonb end`;

/**
 * Keeps the sales terms a newly admitted products job states, per Catalog Variant, merged term by term into what is
 * kept for the same company and integration: a stated term (null included) replaces the kept one, a term left out stays. A replayed admission keeps nothing
 * again, so a retried old request never brings back terms a newer one replaced. An SEO text is kept with its own time:
 * the shop takes each statement once, so a later job without it never brings it back over what staff wrote since.
 */
const keepVariantSalesTerms = Effect.fn('SymmyJobStore.keepVariantSalesTerms')(function* keepVariantSalesTerms(
  transaction: ScopedTransactionExecutor,
  { legalEntityId, principalId, tenantId }: OperationalScope,
  jobId: string,
  stated: PlannedJob['salesTerms'],
) {
  // Without a company there is no shop they are for.
  if (stated.length === 0 || legalEntityId === undefined) {
    return;
  }
  yield* transaction
    .insert(symmyVariantCompanyTerms)
    .values(
      stated.map(({ salesTerms, variantId }) => ({
        jobId,
        legalEntityId,
        principalId,
        tenantId,
        terms: datedSeo(salesTerms),
        updatedAt: sql`clock_timestamp()`,
        variantId,
      })),
    )
    .onConflictDoUpdate({
      set: {
        jobId: sql`excluded.job_id`,
        terms: sql`${symmyVariantCompanyTerms.terms} || ${redatedSeo}`,
        // Of two jobs the one that waited for the other's row is the later one, whenever its transaction began.
        updatedAt: sql`clock_timestamp()`,
      },
      target: [
        symmyVariantCompanyTerms.tenantId,
        symmyVariantCompanyTerms.legalEntityId,
        symmyVariantCompanyTerms.principalId,
        symmyVariantCompanyTerms.variantId,
      ],
    })
    .pipe(Effect.mapError(unavailable));
});

/** The one company whose copies into the shop the caller reads and records, and the caller: its own alone. */
const copyScope = (
  transaction: ScopedTransactionExecutor,
  { legalEntityId, principalId, tenantId }: OperationalScope,
) =>
  legalEntityId === undefined ||
  transaction.scope.tenantId !== tenantId ||
  transaction.scope.legalEntityId !== legalEntityId
    ? Effect.fail(unavailable())
    : Effect.succeed({ legalEntityId, principalId, tenantId });

/** The sales terms the caller's own imports stated in its company, for each Catalog Variant that has any, in order. */
const readVariantSalesTerms = Effect.fn('SymmyJobStore.readVariantSalesTerms')(function* readVariantSalesTerms(
  transaction: ScopedTransactionExecutor,
  { legalEntityId, principalId, tenantId }: Effect.Success<ReturnType<typeof copyScope>>,
  variantIds: readonly string[],
) {
  if (variantIds.length === 0) {
    return [];
  }
  const rows = yield* transaction
    .select({
      statedAt: symmyVariantCompanyTerms.updatedAt,
      terms: symmyVariantCompanyTerms.terms,
      variantId: symmyVariantCompanyTerms.variantId,
    })
    .from(symmyVariantCompanyTerms)
    .where(
      and(
        eq(symmyVariantCompanyTerms.tenantId, tenantId),
        eq(symmyVariantCompanyTerms.legalEntityId, legalEntityId),
        eq(symmyVariantCompanyTerms.principalId, principalId),
        inArray(symmyVariantCompanyTerms.variantId, [...variantIds]),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  const byVariant = new Map(rows.map((row) => [row.variantId, row] as const));
  return variantIds.flatMap((variantId) => {
    const kept = byVariant.get(variantId);
    return kept === undefined
      ? []
      : [{ salesTerms: kept.terms, statedAt: DateTime.formatIso(DateTime.fromDateUnsafe(kept.statedAt)), variantId }];
  });
});

export const symmyJobStoreFactory = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
): Effect.Effect<SymmyJobStore> =>
  Effect.succeed({
    admit: Effect.fn('SymmyJobStore.admit')(function* admit<R>(
      input: SymmyJobAdmissionRequest,
      admissionInvocationId?: string,
      beforeInsert?: BeforeJobInsert<R>,
      prepared?: PreparedSymmyJobAdmission,
    ) {
      if (transaction.scope.tenantId !== scope.tenantId || transaction.scope.legalEntityId !== scope.legalEntityId) {
        return yield* unavailable();
      }

      // The contract a route must enroll to admit new work. It is the route's eligibility, not what the caller asked
      // for: the caller's intent keeps the identity it always had, so a retained request replays under its own key.
      const fixtureId = admissionContract(input);
      const { idempotencyDigest, intentDigest, part } = prepared?.identity ?? (yield* admissionIdentity(input));
      let admissionRoute: AdmissionRoute;
      if (prepared === undefined) {
        const read = yield* readAdmissionRoute(transaction, scope, input);
        yield* lockRoute(transaction, read);
        admissionRoute = { route: read, template: yield* decodeRouteTemplate(read) };
      } else {
        admissionRoute = prepared;
      }
      const { route, template } = admissionRoute;
      yield* requireRouteProof(admissionRoute, scope, idempotencyDigest, admissionInvocationId !== undefined);
      yield* lockMembershipAdmission(transaction, route, input, idempotencyDigest);
      const readAcceptedJob = transaction
        .select({
          ...receiptColumns,
          executionReady,
          intentDigest: symmyImportJobs.intentDigest,
          refusal: symmyImportJobs.refusal,
          requestBodyDigest: symmyImportJobs.requestBodyDigest,
          requestDigest: symmyImportJobs.requestDigest,
          requestParts: symmyImportJobs.requestParts,
        })
        .from(symmyImportJobs)
        .where(jobOfRequestKey(scope, input, idempotencyDigest))
        .limit(2)
        .pipe(
          Effect.mapError(unavailable),
          Effect.flatMap(([existing, duplicate]) => {
            if (duplicate !== undefined) {
              return Effect.fail(unavailable());
            }
            if (existing === undefined) {
              return Effect.succeed(Option.none<SymmyJobAdmissionReceipt>());
            }
            if (existing.intentDigest !== intentDigest || !isSameRequest(existing, part)) {
              return Effect.fail(new SymmyJobStoreError({ code: 'idempotency_conflict' }));
            }
            // The key keeps its first answer: a part refused once is refused again, and recorded no second time.
            if (existing.refusal !== null && input.refusal === undefined) {
              return Effect.fail(recordedRefusal(existing.refusal));
            }
            return Effect.succeed(
              Option.some({
                executionReady: existing.executionReady,
                inserted: false,
                jobId: existing.jobId,
                phase: existing.phase,
              }),
            );
          }),
        );
      const accepted = yield* readAcceptedJob;
      if (Option.isSome(accepted)) {
        return accepted.value;
      }
      if (!permitsNewAdmission(route, scope, fixtureId)) {
        return yield* routeDenied('route_not_enrolled')();
      }
      const claim: RequestKeyClaim = { idempotencyDigest, part, route, table: symmyImportJobs };
      let planned = refusedPart;
      let selection: Effect.Success<ReturnType<typeof authorizeNewJob>> = Option.none();
      if (prepared === undefined) {
        const keyHeld = yield* holdsRequestKey(transaction, claim);
        if (input.refusal === undefined) {
          yield* requireAdmissionLifecycle(transaction, route, input, template);
          planned = yield* planNewJob(
            transaction,
            {
              planMembership: (...request) => membershipPlanSource(transaction, scope, idempotencyDigest, ...request),
              scope,
            },
            route,
            input,
            template,
          );
          selection = yield* authorizeNewJob(planned.plan, input.routeKey, admissionInvocationId, beforeInsert);
        }
        // Claimed last, so that the parts of one request plan side by side and wait for one another's commit alone.
        if (!keyHeld) {
          yield* claimRequestKey(transaction, claim);
        }
      } else {
        yield* claimRequestKey(transaction, claim);
        yield* requireAdmissionLifecycle(transaction, route, input, template);
        planned = yield* Effect.fromResult(prepared.planned);
        selection = yield* authorizeNewJob(planned.plan, input.routeKey, admissionInvocationId, beforeInsert);
      }
      const { encodedPlan } = planned;
      // The shared route lock retains the exact enrollment while typed effect bookkeeping is pinned.
      // All inserts, native Action receipt and outbox admission commit in the same Core operation.
      const [inserted] = yield* transaction
        .insert(symmyImportJobs)
        .values({
          admissionInvocationId: admissionInvocationId ?? null,
          executionPlan: encodedPlan === null ? null : sql`${encodedPlan}::jsonb`,
          fixtureId,
          idempotencyDigest,
          intentDigest,
          legalEntityId: route.legalEntityId,
          lifecyclePolicy: route.lifecyclePolicy,
          mappingVersion: route.mappingVersion,
          phase: 'admitted',
          principalId: route.principalId,
          refusal: input.refusal ?? null,
          refusedItems: input.refusal === undefined ? null : requestRows(input),
          ...part,
          routeCode: route.routeCode,
          routeId: route.routeId,
          routeKey: route.routeKey,
          routeRevision: route.routeRevision,
          tenantId: route.tenantId,
        })
        .onConflictDoNothing()
        .returning(receiptColumns)
        .pipe(Effect.mapError(unavailable));

      if (inserted !== undefined) {
        const receipt: SymmyJobAdmissionReceipt = {
          executionReady: encodedPlan !== null,
          inserted: true,
          jobId: inserted.jobId,
          phase: inserted.phase,
        };
        if (encodedPlan !== null) {
          if (admissionInvocationId !== undefined) {
            yield* openScopedSourceExecutionFence(transaction, admissionInvocationId, {
              gateId: route.routeId,
              mappingVersion: route.mappingVersion,
              revision: route.routeRevision,
            }).pipe(Effect.mapError(unavailable));
          }
          const commitments = yield* insertPlannedEffects(
            transaction,
            scope,
            inserted.jobId,
            fixtureId === SYMMY_ERP_MEMBERSHIP_CONTRACT,
          );
          if (Option.isSome(commitments)) {
            Object.assign(receipt, { sourceEffectCommitments: commitments.value });
          }
          yield* keepVariantSalesTerms(transaction, scope, inserted.jobId, planned.salesTerms);
        }
        if (Option.isSome(selection)) {
          Object.assign(receipt, selection.value);
        }
        return receipt;
      }

      // A new READ COMMITTED statement observes the winning transaction after an insert conflict.
      return yield* readAcceptedJob.pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.catchTag('NoSuchElementError', routeDenied('request_outside_route')),
      );
    }),
    admitSync: Effect.fn('SymmyJobStore.admitSync')(function* admitSync(
      input: AdmitSymmySyncPayload,
      admissionId: string,
    ) {
      if (!isSyncAdmissionRoute(input.routeKey)) {
        return yield* routeDenied('request_outside_route')();
      }
      const callerIntent = yield* encodeCallerIntent(input, 'INTERNAL_C14');
      const [keyDigest, intentDigest, part] = yield* Effect.all(
        [hash(input.idempotencyKey), hash(callerIntent), requestPartColumns(input.requestPart)],
        { concurrency: 3 },
      );
      const rows = yield* transaction
        .select()
        .from(symmyJobRoutes)
        .where(
          and(
            eq(symmyJobRoutes.active, true),
            eq(symmyJobRoutes.tenantId, scope.tenantId),
            eq(symmyJobRoutes.principalId, scope.principalId),
            eq(symmyJobRoutes.routeKey, input.routeKey),
            isNull(symmyJobRoutes.routeCode),
            scope.legalEntityId === undefined
              ? isNull(symmyJobRoutes.legalEntityId)
              : eq(symmyJobRoutes.legalEntityId, scope.legalEntityId),
          ),
        )
        .limit(2)
        .pipe(Effect.mapError(unavailable));
      // Retired history is a separate read-only authority only when no current receiving route exists.
      if (rows.length === 0 && input.routeKey === 'inventoryStockBatch') {
        const retired = yield* retiredStockSyncAdmission(transaction, scope, keyDigest, 'consume');
        if (Option.isSome(retired)) {
          yield* verifySyncReplay(retired.value.saved, intentDigest, part);
          return yield* syncAdmissionReceipt(transaction, retired.value.saved, {
            invocationId: admissionId,
            replayed: true,
            retiredRoute: true,
          });
        }
      }
      const [route] = rows;
      if (rows.length !== 1 || route === undefined) {
        return yield* routeDenied('route_not_enrolled')();
      }
      yield* lockRoute(transaction, route);
      const template = yield* decodeRouteTemplate(route);
      if (!exactRouteProofMatches(route, scope, template, keyDigest)) {
        return yield* routeDenied('request_outside_route')();
      }
      const existingWhere = syncAdmissionKey(scope, input.routeKey, keyDigest);
      const [existing, duplicate] = yield* transaction
        .select()
        .from(symmySyncAdmissions)
        .where(existingWhere)
        .limit(2)
        .pipe(Effect.mapError(unavailable));
      if (duplicate !== undefined) {
        return yield* unavailable();
      }
      if (existing !== undefined) {
        yield* verifySyncReplay(existing, intentDigest, part);
        return yield* syncAdmissionReceipt(transaction, existing, { invocationId: admissionId, replayed: true });
      }
      const claim: RequestKeyClaim = { idempotencyDigest: keyDigest, part, route, table: symmySyncAdmissions };
      // One after the other: a request its key refuses is not planned.
      const { keyHeld, plan } = yield* Effect.all(
        {
          keyHeld: holdsRequestKey(transaction, claim),
          plan: resolvedSyncRows(input).pipe(
            Effect.flatMap((resolved) => prepareSyncPlan(transaction, route, resolved, scope, template)),
            Effect.flatMap((resolved) => withUnresolvedSyncRows(resolved, input)),
          ),
        },
        { concurrency: 1 },
      );
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(SymmyFixtureExecutionPlanSchema))(plan).pipe(
        Effect.mapError(unavailable),
      );
      const [row] = yield* transaction
        .select({
          plan: sql<SymmyPinnedJobPlan>`symmy_integration.pin_symmy_fixture_plan(${encoded}::jsonb,${symmyJobRoutes.tenantId},${symmyJobRoutes.routeId},${symmyJobRoutes.routeRevision},${symmyJobRoutes.mappingVersion})`.as(
            'plan',
          ),
        })
        .from(symmyJobRoutes)
        .where(and(eq(symmyJobRoutes.tenantId, scope.tenantId), eq(symmyJobRoutes.routeId, route.routeId)))
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      if (row === undefined) {
        return yield* unavailable();
      }
      const pinned = materializePinnedPlan(
        yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)(row.plan).pipe(Effect.mapError(unavailable)),
      );
      const authContextRef = yield* registeredAdmissionAuthContextRef(symmyExecutionRegistration, admissionId).pipe(
        Effect.mapError(unavailable),
      );
      const enrollments: ReceiverEnrollments = new Map();
      const pinnedItems = yield* Effect.forEach(
        pinned.items,
        (item) => pinSyncItem({ authContextRef, enrollments, scope, transaction }, item),
        { concurrency: 1 },
      );
      const savedPlan = yield* Schema.decodeUnknownEffect(Schema.toType(SymmyPinnedJobPlanSchema))({
        ...pinned,
        items: pinnedItems,
      }).pipe(Effect.mapError(unavailable));
      if (!keyHeld) {
        yield* claimRequestKey(transaction, claim);
      }
      const [inserted] = yield* transaction
        .insert(symmySyncAdmissions)
        .values({
          admissionId,
          executionPlan: savedPlan,
          idempotencyDigest: keyDigest,
          intentDigest,
          legalEntityId: scope.legalEntityId ?? null,
          lifecyclePolicy: route.lifecyclePolicy,
          mappingVersion: route.mappingVersion,
          principalId: scope.principalId,
          ...part,
          routeId: route.routeId,
          routeKey: input.routeKey,
          routeRevision: route.routeRevision,
          tenantId: scope.tenantId,
        })
        .onConflictDoNothing()
        .returning()
        .pipe(Effect.mapError(unavailable));
      if (inserted !== undefined) {
        yield* openScopedSourceExecutionFence(transaction, admissionId, {
          gateId: route.routeId,
          mappingVersion: route.mappingVersion,
          revision: route.routeRevision,
        }).pipe(Effect.mapError(unavailable));
        return yield* syncAdmissionReceipt(transaction, inserted, { invocationId: admissionId, replayed: false });
      }
      const [winner, competingReceipt] = yield* transaction
        .select()
        .from(symmySyncAdmissions)
        .where(existingWhere)
        .limit(2)
        .pipe(Effect.mapError(unavailable));
      if (winner === undefined || competingReceipt !== undefined) {
        return yield* unavailable();
      }
      yield* verifySyncReplay(winner, intentDigest, part);
      return yield* syncAdmissionReceipt(transaction, winner, { invocationId: admissionId, replayed: true });
    }),
    poll: Effect.fn('SymmyJobStore.poll')(function* poll(jobId: string, cursor?: SymmyJobCursor) {
      if (transaction.scope.tenantId !== scope.tenantId || transaction.scope.legalEntityId !== scope.legalEntityId) {
        return yield* unavailable();
      }
      const owned = and(
        eq(symmyImportJobs.tenantId, scope.tenantId),
        eq(symmyImportJobs.principalId, scope.principalId),
        scope.legalEntityId === undefined ? undefined : eq(symmyImportJobs.legalEntityId, scope.legalEntityId),
      );
      const [job] = yield* transaction
        .select({
          ...receiptColumns,
          executionReady,
          // A job that is one part of a cut request is projected with the other parts instead.
          facts: sql<unknown>`case when ${symmyImportJobs.executionPlan} is not null
            and ${symmyImportJobs.requestPart} is distinct from 0 then ${jobStatusFacts} end`,
          intentDigest: symmyImportJobs.intentDigest,
          refusal: symmyImportJobs.refusal,
          refusedItems: symmyImportJobs.refusedItems,
          requestDigest: symmyImportJobs.requestDigest,
          requestPart: symmyImportJobs.requestPart,
          requestParts: symmyImportJobs.requestParts,
          routeId: symmyImportJobs.routeId,
          routeKey: symmyImportJobs.routeKey,
        })
        .from(symmyImportJobs)
        .where(and(owned, eq(symmyImportJobs.jobId, jobId)))
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      if (job === undefined) {
        return Option.none();
      }
      const { requestDigest, requestPart, requestParts } = job;
      if (requestPart !== 0 || requestDigest === null || requestParts === null) {
        if (cursor !== undefined) {
          return yield* new SymmyJobCursorRefused();
        }
        return Option.some<SymmyJobPollResult>(yield* projectPart(job));
      }
      const request: PolledRequest = {
        handle: yield* Schema.decodeUnknownEffect(SymmyJobIdSchema)(job.jobId).pipe(Effect.mapError(unavailable)),
        intentDigest: job.intentDigest,
        ofRequest: and(
          owned,
          eq(symmyImportJobs.routeId, job.routeId),
          eq(symmyImportJobs.routeKey, job.routeKey),
          eq(symmyImportJobs.requestDigest, requestDigest),
          eq(symmyImportJobs.requestParts, requestParts),
        ),
        parts: requestParts,
      };
      return Option.some(yield* pollRequest(transaction, scope, request, cursor));
    }),
    prepareIntake: Effect.fn('SymmyJobStore.prepareIntake')(function* prepareIntake(input) {
      if (input.refusal !== undefined) {
        // A refused part plans nothing, so there is no intake to prepare with Privacy.
        return yield* routeDenied('request_outside_route')();
      }
      if (
        !isSymmyCustomerIntakeRoute(input.routeKey) ||
        transaction.scope.tenantId !== scope.tenantId ||
        transaction.scope.legalEntityId !== scope.legalEntityId
      ) {
        return yield* routeDenied('principal_not_allowed')();
      }
      const digest = yield* hash(input.idempotencyKey);
      const accepted = yield* transaction
        .select({ jobId: symmyImportJobs.jobId })
        .from(symmyImportJobs)
        .where(jobOfRequestKey(scope, input, digest))
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      if (accepted.length > 0) {
        return Option.none();
      }
      const route = yield* readAdmissionRoute(transaction, scope, input);
      const template = yield* decodeRouteTemplate(route);
      yield* requireRouteProof({ route, template }, scope, digest, true);
      if (!permitsNewAdmission(route, scope, admissionContract(input))) {
        return yield* routeDenied('route_not_enrolled')();
      }
      yield* requireAdmissionLifecycle(transaction, route, input, template);
      const plan = yield* prepareAdmissionPlan(
        transaction,
        { planMembership: (...request) => membershipPlanSource(transaction, scope, null, ...request), scope },
        route,
        input,
        template,
      );
      return Option.some(plan ?? (yield* routeDenied('route_operation_not_enrolled')()));
    }),
    readSyncAdmission: Effect.fn('SymmyJobStore.readSyncAdmission')(function* readSyncAdmission(admissionId: string) {
      if (transaction.scope.tenantId !== scope.tenantId || transaction.scope.legalEntityId !== scope.legalEntityId) {
        return yield* unavailable();
      }
      const [entry] = yield* transaction
        .select({ admission: symmySyncAdmissions, route: symmyJobRoutes })
        .from(symmySyncAdmissionAttempts)
        .innerJoin(
          symmySyncAdmissions,
          and(
            eq(symmySyncAdmissions.admissionId, symmySyncAdmissionAttempts.admissionId),
            eq(symmySyncAdmissions.tenantId, symmySyncAdmissionAttempts.tenantId),
          ),
        )
        .innerJoin(
          symmyJobRoutes,
          and(
            eq(symmyJobRoutes.tenantId, symmySyncAdmissions.tenantId),
            eq(symmyJobRoutes.routeKey, symmySyncAdmissions.routeKey),
            eq(symmyJobRoutes.principalId, symmySyncAdmissions.principalId),
          ),
        )
        .where(
          and(
            eq(symmySyncAdmissionAttempts.invocationId, admissionId),
            eq(symmySyncAdmissions.tenantId, scope.tenantId),
            eq(symmySyncAdmissions.principalId, scope.principalId),
            eq(symmyJobRoutes.active, true),
            isNull(symmySyncAdmissions.retentionReceipt),
            scope.legalEntityId === undefined
              ? isNull(symmySyncAdmissions.legalEntityId)
              : eq(symmySyncAdmissions.legalEntityId, scope.legalEntityId),
            scope.legalEntityId === undefined
              ? isNull(symmyJobRoutes.legalEntityId)
              : eq(symmyJobRoutes.legalEntityId, scope.legalEntityId),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      if (entry === undefined) {
        return yield* routeDenied('request_outside_route')();
      }
      yield* lockRoute(transaction, entry.route);
      const template = yield* decodeRouteTemplate(entry.route);
      if (!exactRouteProofMatches(entry.route, scope, template, entry.admission.idempotencyDigest)) {
        return yield* routeDenied('request_outside_route')();
      }
      // Reading the immutable original receipt does not require the writer to remain enrolled.
      // The issuer independently checks fresh WRITE authority for Actions and READ authority for recovery.
      return yield* syncReceipt(transaction, entry.admission, true);
    }),
    readVariantSalesTerms: Effect.fn('SymmyJobStore.readVariantSalesTermsOf')(function* readSalesTerms(
      variantIds: readonly string[],
    ) {
      return yield* readVariantSalesTerms(transaction, yield* copyScope(transaction, scope), variantIds);
    }),
    recordCopies: Effect.fn('SymmyJobStore.recordCopies')(function* recordCopies(payload: RecordSymmyCopiesPayload) {
      const company = yield* copyScope(transaction, scope);
      return yield* recordShopCopies(transaction, company, payload).pipe(Effect.mapError(unavailable));
    }),
    recover: Effect.fn('SymmyJobStore.recover')(function* recover() {
      const company = yield* copyScope(transaction, scope);
      return yield* Effect.gen(function* readCopies() {
        const { confirmed, unanswered } = yield* readDueStock(transaction, company, (call) =>
          readScopedOriginalActionInvocation(transaction, call).pipe(Effect.mapError(unavailable)),
        );
        const { due, prices, readAt } = yield* Effect.all(
          {
            due: readDueShopCopies(transaction, company, confirmed),
            prices: readShopPriceCounts(transaction, company),
            readAt: readClock(transaction),
          },
          { concurrency: 1 },
        );
        return {
          due:
            unanswered.length === 0
              ? due
              : [
                  {
                    catalogProductId: null,
                    codes: [],
                    copyIds: unanswered,
                    kind: 'UNFINISHED' as const,
                  },
                  ...due,
                ],
          prices,
          readAt,
        };
      }).pipe(Effect.mapError(unavailable));
    }),
    routeContext: Effect.fn('SymmyJobStore.routeContext')(function* routeContext(input: {
      readonly bulkRequestKey?: string;
      readonly code?: string;
      readonly replayIdempotencyKey?: string;
      readonly replayRequest?: ReplayedRequest;
      readonly routeKey: SymmyDurableRouteKey;
    }) {
      const decoded =
        input.code === undefined
          ? undefined
          : yield* decodeSymmySourceSelector(input.code).pipe(Effect.mapError(routeDenied('request_outside_route')));
      const selector = configuredRouteSelector(decoded, scope.tenantId);
      const rows = yield* transaction
        .select()
        .from(symmyJobRoutes)
        .where(
          and(
            eq(symmyJobRoutes.active, true),
            eq(symmyJobRoutes.tenantId, scope.tenantId),
            eq(symmyJobRoutes.principalId, scope.principalId),
            eq(symmyJobRoutes.routeKey, input.routeKey),
            selector,
          ),
        )
        .limit(2)
        .pipe(Effect.mapError(unavailable));
      yield* requireCustomerExportRouteCompany(transaction, scope, input.routeKey, rows);
      if (
        rows.length === 0 &&
        input.routeKey === 'inventoryStockBatch' &&
        input.code === undefined &&
        input.replayIdempotencyKey !== undefined
      ) {
        const digest = yield* hash(input.replayIdempotencyKey);
        const retired = yield* retiredStockSyncAdmission(transaction, scope, digest, 'context');
        if (Option.isSome(retired)) {
          const { original, route } = retired.value;
          return yield* retainedRouteContext(route, original, digest, original);
        }
      }
      // A saved sync key resolves before fresh owner facts, even on a still-configured route.
      const [groupRow, competingGroupRoute] = rows;
      if (
        isSyncAdmissionRoute(input.routeKey) &&
        input.replayIdempotencyKey !== undefined &&
        groupRow !== undefined &&
        competingGroupRoute === undefined
      ) {
        const saved = yield* qualifyRetainedSyncRoute(transaction, groupRow, yield* hash(input.replayIdempotencyKey));
        if (Option.isSome(saved)) {
          return saved.value;
        }
      }
      const checked = yield* Effect.forEach(rows, (row) => qualifyConfiguredRoute({ decoded, scope }, row), {
        concurrency: 1,
      });
      const matches = checked.flatMap(Option.toArray);
      const [match] = matches;
      if (matches.length === 1 && match !== undefined) {
        if (input.routeKey !== 'priceLists') {
          const context = yield* membershipRouteForKey(transaction, match, rows, input);
          const replayed = yield* withAcceptedParts(transaction, scope, context, input);
          return yield* withPacing(transaction, scope, replayed, input);
        }
        const priceReadSource = yield* readSymmyPriceReadSource(transaction, {
          routeId: match.routeId,
          tenantId: scope.tenantId,
        }).pipe(Effect.mapError(unavailable));
        return Option.match(priceReadSource, {
          onNone: () => match,
          onSome: (priceReadSourceSystem): ConfiguredRouteContext => ({ ...match, priceReadSourceSystem }),
        });
      }
      if (matches.length > 1 || input.replayIdempotencyKey === undefined) {
        return yield* routeDenied('route_not_enrolled')();
      }
      const digest = yield* hash(input.replayIdempotencyKey);
      if (isSyncAdmissionRoute(input.routeKey)) {
        const [row, competingRoute] = rows;
        if (row === undefined || competingRoute !== undefined) {
          return yield* routeDenied('request_outside_route')();
        }
        const retained = yield* qualifyRetainedSyncRoute(transaction, row, digest);
        return yield* Effect.fromOption(retained).pipe(Effect.mapError(routeDenied('request_outside_route')));
      }
      const retained = yield* qualifyRetainedJobRoute(transaction, scope, input.routeKey, decoded, digest);
      return yield* Effect.fromOption(retained).pipe(Effect.mapError(routeDenied('request_outside_route')));
    }),
  });
