import { Clock, DateTime, Effect, Option, Ref } from 'effect';
import type { Duration } from 'effect';

import { AssignSkuPayloadSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
} from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { RetireProductPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product.ts';
import { executeAssignSkuWithAuthorization } from '../../verticals/catalog/src/api/assign-sku-action-client.ts';
import { executeCreateProductWithAuthorization } from '../../verticals/catalog/src/api/create-product-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeRetireProductWithAuthorization } from '../../verticals/catalog/src/api/retire-product-action-client.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import type { StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import type { StorefrontClient } from './config.mts';
import { httpStatusField } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { pollPage, questionFor } from './product-hits.mts';
import { check, record } from './report.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, ownerStep, reason } from './seed.mts';
import { publishOnStorefront, withOwnerApiKey } from './storefront.mts';

/*
 * The run's own Products for the text and order checks (#1639, #1640, #1766), as demo-owner through the owners'
 * governed Actions with run-stable idempotency keys: each is created with its `cs` name, made ACTIVE in Catalog, given
 * its SKU (with the guest lookup, match and display grants of that one Variant) when it has one, and published by
 * Assortment on the Storefront Client's storefront. A check uses a Product only once the listing serves it. Every
 * Product the run made ACTIVE is retired again at the end, whatever happened in between.
 */

const PHASE = 'storefront';
const CATALOG = 'catalog';
const CATALOG_MODULE = 'commerce.catalog';
const isoNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));

export interface TextProductSpec {
  /** A short run-unique key, part of every step and idempotency key of the Product. */
  readonly key: string;
  readonly name: string;
  /** The word a listing question finds the Product by once it is served. */
  readonly servedBy: string;
  /** The current SKU of the Product's initial Variant, when it has one. */
  readonly sku?: string;
}

export interface TextProduct {
  readonly key: string;
  readonly name: string;
  readonly productId: string;
  /** The Product's revision after activation: the retirement expects it. */
  readonly revision: Ref.Ref<number>;
  readonly servedBy: string;
  readonly variantId: string;
}

export interface TextProductsInput {
  readonly client: StorefrontClient;
  readonly read: GuestRead;
  readonly runId: string;
  readonly session: StaffSession;
  readonly timeout: Duration.Duration;
}

/** What the owner Actions of the run need: its id and demo-owner's session. */
type OwnerInput = Pick<TextProductsInput, 'runId' | 'session'>;

const ref = (session: StaffSession, resourceType: string, resourceId: string) => ({
  moduleId: CATALOG_MODULE,
  resourceId,
  resourceType,
  tenantId: session.tenantId,
});

/** The Variant's SKU and the guest grants that let a Guest find and see it as that Variant's current code. */
const assignSku = (input: OwnerInput, spec: TextProductSpec, variantId: string, sku: string) =>
  Effect.gen(function* codes() {
    const run = { runId: input.runId };
    const evidenceRefs = [`${OWNER_ACTOR}:${input.runId}`];
    const { session } = input;
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        code: sku,
        evidenceRefs,
        expectedRevision: 0,
        reason: reason(run),
        target: { kind: 'VARIANT', tenantId: session.tenantId, variantId },
      },
      execute: executeAssignSkuWithAuthorization,
      idempotencyKey: idempotencyKey(run, `text ${spec.key} sku`),
      phase: PHASE,
      schema: AssignSkuPayloadSchema,
      session,
      step: `text ${spec.key} sku`,
    });
    const effectiveFrom = yield* isoNow;
    const grants = [
      { field: 'SKU', use: 'LOOKUP' },
      { field: 'SKU', use: 'MATCH' },
      { field: 'SKU', use: 'DISPLAY' },
      { field: 'VARIANT_IDENTITY', use: 'DISPLAY' },
    ] as const;
    const step = `text ${spec.key} code grants`;
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        changes: grants.map(({ field, use }) => ({
          decision: {
            effectiveFrom,
            revision: 1,
            state: 'GRANTED',
            target: {
              field,
              memberVariantId: variantId,
              resourceId: variantId,
              resourceType: 'commerce.catalog.variant',
              scope: 'B2C_GUEST_DISCOVERY',
              tenantId: session.tenantId,
            },
            use,
          },
          evidenceRefs,
          expectedRevision: 0,
          kind: DISCOVERY_FIELD_GRANT_CHANGE,
        })),
        reason: reason(run),
      },
      execute: executeGovernDiscoveryAuthorityWithAuthorization,
      idempotencyKey: idempotencyKey(run, step),
      phase: PHASE,
      schema: GovernDiscoveryAuthorityPayloadSchema,
      session,
      step,
    }).pipe(
      Effect.filterOrFail(
        ({ changes }) =>
          changes.length === grants.length &&
          changes.every(({ kind, revision }) => kind === DISCOVERY_FIELD_GRANT_CHANGE && revision === 1),
        () => stepFailed(PHASE, step, 'one field grant at revision 1 per use', 'mismatched authority receipt'),
      ),
    );
  });

/** Creates, names and activates one Product; FAIL with the owner's refusal answers none. */
const activateTextProduct = (input: OwnerInput, spec: TextProductSpec) =>
  ownerStep(
    PHASE,
    `create and activate product "${spec.name}"`,
    Effect.gen(function* create() {
      const run = { runId: input.runId };
      const { session } = input;
      const created = yield* governedAction({
        audience: CATALOG,
        candidate: { classification: { kind: 'INDEPENDENT_PRODUCT' }, name: spec.name, reason: reason(run) },
        execute: executeCreateProductWithAuthorization,
        idempotencyKey: idempotencyKey(run, `text ${spec.key} product`),
        phase: PHASE,
        schema: CreateProductPayloadSchema,
        session,
        step: `text ${spec.key} product`,
      });
      const { productRef } = created.product;
      if (productRef.tenantId !== session.tenantId || created.product.name !== spec.name) {
        return yield* stepFailed(PHASE, `text ${spec.key} product`, 'the run Product', 'mismatched creation receipt');
      }
      yield* governedAction({
        audience: CATALOG,
        candidate: {
          evidenceRefs: [`${OWNER_ACTOR}:${input.runId}`],
          expectedRevision: 0,
          facts: { name: spec.name },
          locale: STOREFRONT_LOCALE,
          productRef,
          reason: reason(run),
        },
        execute: executeSetProductLocalizedFactsWithAuthorization,
        idempotencyKey: idempotencyKey(run, `text ${spec.key} facts ${STOREFRONT_LOCALE}`),
        phase: PHASE,
        schema: SetProductLocalizedFactsPayloadSchema,
        session,
        step: `text ${spec.key} facts ${STOREFRONT_LOCALE}`,
      });
      const revision = yield* Ref.make(created.product.revision);
      const product: TextProduct = {
        key: spec.key,
        name: spec.name,
        productId: productRef.resourceId,
        revision,
        servedBy: spec.servedBy,
        variantId: created.variantId,
      };
      yield* activateProduct(
        { runId: input.runId, session },
        { productId: product.productId, revision, step: `text ${spec.key}`, variantId: product.variantId },
      );
      return product;
    }),
    (product) => ({ productId: product.productId, variantId: product.variantId }),
  );

/** The run's text Products: every one the run made ACTIVE (all retired at the end), and those the checks may use. */
export interface TextProducts {
  readonly active: readonly TextProduct[];
  readonly usable: readonly TextProduct[];
}

/**
 * Creates and activates every Product, then gives each its SKU when it has one. A Product an owner refused before it
 * was ACTIVE is absent; one whose SKU was refused stays among the active ones, so it is still retired, but no check
 * uses it. Every refusal is recorded as its step's FAIL.
 */
export const createTextProducts = (input: OwnerInput, specs: readonly TextProductSpec[]) =>
  Effect.forEach(
    specs,
    (spec) =>
      Effect.gen(function* create() {
        const product = yield* activateTextProduct(input, spec);
        if (Option.isNone(product) || spec.sku === undefined) {
          return { product, usable: Option.isSome(product) };
        }
        const { sku } = spec;
        const coded = yield* ownerStep(
          PHASE,
          `give product "${spec.name}" its SKU`,
          assignSku(input, spec, product.value.variantId, sku),
          () => ({ productId: product.value.productId, sku }),
        );
        return { product, usable: Option.isSome(coded) };
      }),
    { concurrency: 1 },
  ).pipe(
    Effect.map((created): TextProducts => ({
      active: created.flatMap(({ product }) => Option.toArray(product)),
      usable: created.flatMap(({ product, usable }) => (usable ? Option.toArray(product) : [])),
    })),
  );

/**
 * Assortment publishes every Product on the storefront with one owner API key, each with its own rule and binding;
 * then each must be served by the listing. Answers the Products the listing serves, by key.
 */
export const serveTextProducts = (input: TextProductsInput, products: readonly TextProduct[]) =>
  Effect.gen(function* serve() {
    const published = yield* ownerStep(
      PHASE,
      `assortment publishes ${String(products.length)} text products on ${input.client.storefrontAppId}`,
      withOwnerApiKey(`${input.runId}/text`, input.session, (apiKey) =>
        Effect.forEach(
          products,
          (product) =>
            publishOnStorefront(
              `${input.runId}/text-${product.key}`,
              input.session,
              apiKey,
              input.client,
              product.productId,
            ),
          { discard: true },
        ),
      ),
      () => ({ products: products.length }),
    );
    const served = new Map<string, TextProduct>();
    if (Option.isNone(published)) {
      return served;
    }
    for (const product of products) {
      const outcome = yield* pollPage(
        input.read,
        'listing',
        questionFor('listing', product.servedBy),
        (page) => {
          const found = page.hits.some((hit) => hit.productId === product.productId);
          return { fields: { found, hits: page.hits.length }, passes: found };
        },
        input.timeout,
      );
      yield* record(
        check(PHASE, `listing serves text product "${product.name}"`, outcome.passes ? 'PASS' : 'FAIL', {
          expected: `${product.productId} among the items`,
          fields: { ...outcome.fields, query: product.servedBy },
          ...httpStatusField(outcome.status),
        }),
      );
      if (outcome.passes) {
        served.set(product.key, product);
      }
    }
    return served;
  });

/** Retires every Product the run made ACTIVE, so no run Product stays on the storefront. */
export const retireTextProducts = (input: OwnerInput, products: readonly TextProduct[]) =>
  Effect.forEach(
    products,
    (product) =>
      Effect.gen(function* retire() {
        const run = { runId: input.runId };
        const step = `text ${product.key} retire`;
        yield* ownerStep(
          'cleanup',
          `catalog retires text product "${product.name}"`,
          governedAction({
            audience: CATALOG,
            candidate: {
              expectedRevision: yield* Ref.get(product.revision),
              productRef: ref(input.session, 'commerce.catalog.product', product.productId),
              reason: reason(run),
            },
            execute: executeRetireProductWithAuthorization,
            idempotencyKey: idempotencyKey(run, step),
            phase: PHASE,
            schema: RetireProductPayloadSchema,
            session: input.session,
            step,
          }),
          ({ product: retired }) => ({ lifecycle: retired.lifecycle, productId: product.productId }),
        );
      }),
    { discard: true },
  );
