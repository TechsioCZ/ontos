import { Clock, DateTime, Effect } from 'effect';
import type { Redacted } from 'effect';

import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import { executeCreateApplicabilityBindingWithAuthorization } from '../../verticals/assortment/src/api/create-applicability-binding-action-client.ts';
import { executeCreateRuleWithAuthorization } from '../../verticals/assortment/src/api/create-rule-action-client.ts';
import { AddProductCategoryAssignmentPayloadSchema } from '../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { CreateProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-category.ts';
import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
} from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { MoveProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/move-product-category.ts';
import { RetireProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product-category.ts';
import { RetireProductPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product.ts';
import { executeAddProductCategoryAssignmentWithAuthorization } from '../../verticals/catalog/src/api/add-product-category-assignment-action-client.ts';
import { executeCreateProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/create-product-category-action-client.ts';
import { executeCreateProductWithAuthorization } from '../../verticals/catalog/src/api/create-product-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeMoveProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/move-product-category-action-client.ts';
import { executeRetireProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/retire-product-category-action-client.ts';
import { executeRetireProductWithAuthorization } from '../../verticals/catalog/src/api/retire-product-action-client.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { longText } from '../search-local/seed-data.mts';
import { ownerCallContext } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import type { StorefrontClient } from './config.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, reason } from './seed.mts';
import { tenantContext, tenantRef } from './storefront.mts';

/*
 * The Catalog and Assortment Actions of the filter checks (#1629, #1684–#1686, #1693), as demo-owner through the
 * owners' governed Actions with run-stable idempotency keys of their own (`filters …`): run Products named with one run
 * word, a small Category tree, the guest FACET grant of each Category, a Category move, VISIBILITY rules on the
 * registered storefront, and the cleanup that retires what the checks created. Nothing outside the run is touched.
 */

const PHASE = 'storefront';
const CATALOG = 'catalog';
const ASSORTMENT = 'assortment';
const CATALOG_MODULE = 'commerce.catalog';
const CATALOG_PRODUCT = 'commerce.catalog.product';

/** The run the filter checks belong to: its id (keys and reasons) and demo-owner's session. */
export interface FilterRun {
  readonly runId: string;
  readonly session: StaffSession;
}

const keyOf = (run: FilterRun, step: string) => idempotencyKey(run, `filters ${step}`);
const isoNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));
const productRefOf = (run: FilterRun, productId: string) =>
  tenantRef(run.session, CATALOG_MODULE, CATALOG_PRODUCT, productId);

/** One run Product as Catalog created it. */
export interface RunProduct {
  readonly name: string;
  readonly productId: string;
  readonly revision: number;
  readonly variantId: string;
}

/** A new Product whose storefront name (`cs`) is `name`; its facts are at revision 1 after the first set. */
export const createRunProduct = (run: FilterRun, step: string, name: string) =>
  Effect.gen(function* createProduct() {
    const created = yield* governedAction({
      audience: CATALOG,
      candidate: {
        classification: { kind: 'INDEPENDENT_PRODUCT' },
        description: longText('cs-CZ', 7, 400),
        name,
        reason: reason(run),
      },
      execute: executeCreateProductWithAuthorization,
      idempotencyKey: keyOf(run, step),
      phase: PHASE,
      schema: CreateProductPayloadSchema,
      session: run.session,
      step,
    });
    const { productRef } = created.product;
    if (productRef.tenantId !== run.session.tenantId || created.product.name !== name) {
      return yield* stepFailed(PHASE, step, 'the run Product', 'mismatched creation receipt');
    }
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        evidenceRefs: [`${OWNER_ACTOR}:${run.runId}`],
        expectedRevision: 0,
        facts: { description: longText('cs-CZ', 7, 400), name },
        locale: STOREFRONT_LOCALE,
        productRef,
        reason: reason(run),
      },
      execute: executeSetProductLocalizedFactsWithAuthorization,
      idempotencyKey: keyOf(run, `${step} facts`),
      phase: PHASE,
      schema: SetProductLocalizedFactsPayloadSchema,
      session: run.session,
      step: `${step} facts`,
    });
    return {
      name,
      productId: productRef.resourceId,
      revision: created.product.revision,
      variantId: created.variantId,
    } satisfies RunProduct;
  });

type CategoryRef = typeof AddProductCategoryAssignmentPayloadSchema.fields.categoryRef.Type;

/** One run Category: its ref and current revision (a move advances it, a retire expects the advanced one). */
export interface RunCategory {
  readonly categoryRef: CategoryRef;
  readonly revision: number;
}

/** A new ACTIVE Category named `name`, under `parent` when given. */
export const createRunCategory = (run: FilterRun, step: string, name: string, parent?: RunCategory) =>
  governedAction({
    audience: CATALOG,
    candidate:
      parent === undefined
        ? { name, reason: reason(run) }
        : { name, parentRef: parent.categoryRef, reason: reason(run) },
    execute: executeCreateProductCategoryWithAuthorization,
    idempotencyKey: keyOf(run, step),
    phase: PHASE,
    schema: CreateProductCategoryPayloadSchema,
    session: run.session,
    step,
  }).pipe(
    Effect.filterOrFail(
      ({ category, changed }) =>
        changed &&
        category.categoryRef.tenantId === run.session.tenantId &&
        category.name === name &&
        category.lifecycle === 'ACTIVE',
      () => stepFailed(PHASE, step, 'a new active run Category', 'mismatched creation receipt'),
    ),
    Effect.map(({ category }): RunCategory => ({ categoryRef: category.categoryRef, revision: category.revision })),
  );

/** The Product's direct assignment to the Category. */
export const assignRunCategory = (run: FilterRun, step: string, product: RunProduct, category: RunCategory) =>
  governedAction({
    audience: CATALOG,
    candidate: {
      categoryRef: category.categoryRef,
      productRef: productRefOf(run, product.productId),
      reason: reason(run),
    },
    execute: executeAddProductCategoryAssignmentWithAuthorization,
    idempotencyKey: keyOf(run, step),
    phase: PHASE,
    schema: AddProductCategoryAssignmentPayloadSchema,
    session: run.session,
    step,
  }).pipe(
    Effect.filterOrFail(
      (assigned) =>
        assigned.changed &&
        assigned.productRef.resourceId === product.productId &&
        assigned.categoryRef.resourceId === category.categoryRef.resourceId,
      () => stepFailed(PHASE, step, 'the run Product and Category refs', 'mismatched assignment receipt'),
    ),
  );

/** Guest FACET use of each run Category's identity, granted by the owner's discovery authority Action. */
export const grantRunCategoryFacets = (run: FilterRun, step: string, categories: readonly RunCategory[]) =>
  Effect.gen(function* grant() {
    const effectiveFrom = yield* isoNow;
    return yield* governedAction({
      audience: CATALOG,
      candidate: {
        changes: categories.map(({ categoryRef: { resourceId, resourceType, tenantId } }) => ({
          decision: {
            effectiveFrom,
            revision: 1,
            state: 'GRANTED',
            target: { field: 'CATEGORY_IDENTITY', resourceId, resourceType, scope: 'B2C_GUEST_DISCOVERY', tenantId },
            use: 'FACET',
          },
          evidenceRefs: [`${OWNER_ACTOR}:${run.runId}`],
          expectedRevision: 0,
          kind: DISCOVERY_FIELD_GRANT_CHANGE,
        })),
        reason: reason(run),
      },
      execute: executeGovernDiscoveryAuthorityWithAuthorization,
      idempotencyKey: keyOf(run, step),
      phase: PHASE,
      schema: GovernDiscoveryAuthorityPayloadSchema,
      session: run.session,
      step,
    }).pipe(
      Effect.filterOrFail(
        ({ changes }) =>
          changes.length === categories.length &&
          changes.every((change) => change.kind === DISCOVERY_FIELD_GRANT_CHANGE && change.revision === 1),
        () => stepFailed(PHASE, step, 'one field grant per run Category at revision 1', 'mismatched receipt'),
      ),
    );
  });

/** Moves the Category under a new parent without touching any Product: a hierarchy change only. */
export const moveRunCategory = (run: FilterRun, step: string, category: RunCategory, parent: RunCategory) =>
  governedAction({
    audience: CATALOG,
    candidate: {
      categoryRef: category.categoryRef,
      expectedRevision: category.revision,
      parentRef: parent.categoryRef,
      reason: reason(run),
    },
    execute: executeMoveProductCategoryWithAuthorization,
    idempotencyKey: keyOf(run, step),
    phase: PHASE,
    schema: MoveProductCategoryPayloadSchema,
    session: run.session,
    step,
  }).pipe(
    Effect.filterOrFail(
      ({ category: moved, changed }) =>
        changed && moved.parentRef?.resourceId === parent.categoryRef.resourceId && moved.revision > category.revision,
      () => stepFailed(PHASE, step, 'the Category under its new parent', 'mismatched move receipt'),
    ),
    Effect.map(({ category: moved }): RunCategory => ({ categoryRef: moved.categoryRef, revision: moved.revision })),
  );

/**
 * One VISIBILITY rule (ALLOW publishes, DENY hides) for one Product in the Tenant context of demo-owner's API key, and
 * one shared Binding over the registered storefront's scope from the signed-in session, as `storefront.mts` publishes.
 */
export const publishRunRule = (
  run: FilterRun,
  step: string,
  apiKey: Redacted.Redacted,
  client: StorefrontClient,
  productId: string,
  effect: 'ALLOW' | 'DENY',
) =>
  Effect.gen(function* publish() {
    const { session } = run;
    const rule = yield* governedAction({
      audience: ASSORTMENT,
      candidate: {
        effect,
        provenanceRef: `${OWNER_ACTOR}:${run.runId}`,
        purpose: 'VISIBILITY',
        reason: reason(run),
        selector: { kind: 'PRODUCT', productRef: productRefOf(run, productId) },
        stableCode: `${OWNER_ACTOR}-${effect.toLowerCase()}-${productId}`,
      },
      context: tenantContext(session, apiKey, ASSORTMENT, `${step} rule`),
      execute: executeCreateRuleWithAuthorization,
      idempotencyKey: keyOf(run, `${step} rule`),
      phase: PHASE,
      schema: CreateRulePayloadSchema,
      session,
      step: `${step} rule`,
    });
    return yield* governedAction({
      audience: ASSORTMENT,
      candidate: {
        audience: { kind: 'SHARED' },
        commercialScope: {
          channelRef: tenantRef(session, 'commerce.channel', 'commerce.channel.channel', 'B2C'),
          commerceMarketRef: tenantRef(
            session,
            'commerce.market-catalog',
            'commerce.market-catalog.market',
            client.marketId,
          ),
          sellingLegalEntityRef: tenantRef(
            session,
            'core.identity',
            'core.identity.legal-entity',
            client.sellingLegalEntityId,
          ),
          storefrontRef: tenantRef(
            session,
            'commerce.storefront-registry',
            'commerce.storefront-registry.storefront-application',
            client.storefrontApplicationId,
          ),
        },
        effectiveFrom: yield* isoNow,
        provenanceRef: `${OWNER_ACTOR}:${run.runId}`,
        reason: reason(run),
        ruleRevisionRef: rule.initialRuleRevisionRef,
      },
      context: ownerCallContext(session, PHASE, `${step} binding`, ASSORTMENT),
      execute: executeCreateApplicabilityBindingWithAuthorization,
      idempotencyKey: keyOf(run, `${step} binding`),
      phase: PHASE,
      schema: CreateApplicabilityBindingPayloadSchema,
      session,
      step: `${step} binding`,
    });
  });

/** Cleanup: Catalog retires the run Product, so no storefront serves it again. */
export const retireRunProduct = (run: FilterRun, step: string, productId: string, expectedRevision: number) =>
  governedAction({
    audience: CATALOG,
    candidate: { expectedRevision, productRef: productRefOf(run, productId), reason: reason(run) },
    execute: executeRetireProductWithAuthorization,
    idempotencyKey: keyOf(run, step),
    phase: PHASE,
    schema: RetireProductPayloadSchema,
    session: run.session,
    step,
  }).pipe(
    Effect.filterOrFail(
      ({ product }) => product.lifecycle === 'RETIRED',
      () => stepFailed(PHASE, step, 'the run Product RETIRED', 'mismatched retire receipt'),
    ),
  );

/** Cleanup: Catalog retires the run Category. */
export const retireRunCategory = (run: FilterRun, step: string, category: RunCategory) =>
  governedAction({
    audience: CATALOG,
    candidate: { categoryRef: category.categoryRef, expectedRevision: category.revision, reason: reason(run) },
    execute: executeRetireProductCategoryWithAuthorization,
    idempotencyKey: keyOf(run, step),
    phase: PHASE,
    schema: RetireProductCategoryPayloadSchema,
    session: run.session,
    step,
  }).pipe(
    Effect.filterOrFail(
      ({ category: retired }) => retired.lifecycle === 'RETIRED',
      () => stepFailed(PHASE, step, 'the run Category RETIRED', 'mismatched retire receipt'),
    ),
  );
