import { probeSkuOnly } from './exact-codes.mts';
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
  readonly omitVariantDisplay?: boolean;
  /** A word added to the word Product's description, which the code Product holds in its title (field weights). */
  readonly rankWord?: string;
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
    const allGrants = [
      { field: 'SKU', use: 'LOOKUP' },
      { field: 'SKU', use: 'MATCH' },
      { field: 'SKU', use: 'DISPLAY' },
      { field: 'VARIANT_IDENTITY', use: 'DISPLAY' },
    ] as const;
    const grants = allGrants.filter(({ field }) => spec.omitVariantDisplay !== true || field !== 'VARIANT_IDENTITY');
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

/** Only the localized description carries this word; the run retires it with the word Product. */
export const descriptionWord = (marker: string) => `popis${marker}`;

/** Creates, names and activates one Product; FAIL with the owner's refusal answers none. */
const activateTextProduct = (input: OwnerInput, spec: TextProductSpec, owned: TextProduct[]) =>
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
      const revision = yield* Ref.make(created.product.revision);
      const product: TextProduct = {
        key: spec.key,
        name: spec.name,
        productId: productRef.resourceId,
        revision,
        servedBy: spec.servedBy,
        variantId: created.variantId,
      };
      owned.push(product);
      yield* governedAction({
        audience: CATALOG,
        candidate: {
          evidenceRefs: [`${OWNER_ACTOR}:${input.runId}`],
          expectedRevision: 0,
          facts:
            spec.key === 'word'
              ? { description: [descriptionWord(spec.servedBy), spec.rankWord].join(' ').trim(), name: spec.name }
              : { name: spec.name },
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
      yield* activateProduct(
        { runId: input.runId, session },
        { productId: product.productId, revision, step: `text ${spec.key}`, variantId: product.variantId },
      );
      return product;
    }),
    (product) => ({ productId: product.productId, variantId: product.variantId }),
  );

/** Cleanup owns every acknowledged draft, but checks require successful activation and any requested SKU. */
export interface TextProducts {
  readonly owned: readonly TextProduct[];
  readonly usable: readonly TextProduct[];
}

export const createTextProducts = (input: OwnerInput, specs: readonly TextProductSpec[]) =>
  Effect.gen(function* create() {
    const owned: TextProduct[] = [];
    const usable: TextProduct[] = [];
    for (const spec of specs) {
      const product = yield* activateTextProduct(input, spec, owned);
      if (Option.isNone(product)) {
        continue;
      }
      if (spec.sku === undefined) {
        usable.push(product.value);
      } else {
        const { sku } = spec;
        const coded = yield* ownerStep(
          PHASE,
          `give product "${spec.name}" its SKU`,
          assignSku(input, spec, product.value.variantId, sku),
          () => ({ productId: product.value.productId, sku }),
        );
        if (Option.isSome(coded)) {
          usable.push(product.value);
        }
      }
    }
    return { owned, usable } satisfies TextProducts;
  });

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
export const retireTextProducts = (input: OwnerInput, products: readonly TextProduct[], confirmed?: Set<string>) =>
  Effect.forEach(
    products,
    (product) =>
      Effect.gen(function* retire() {
        const run = { runId: input.runId };
        const step = `text ${product.key} retire`;
        const receipt = yield* ownerStep(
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
          }).pipe(
            Effect.filterOrFail(
              ({ product: retired }) =>
                retired.lifecycle === 'RETIRED' &&
                retired.productRef.resourceId === product.productId &&
                retired.productRef.tenantId === input.session.tenantId,
              () => stepFailed(PHASE, step, 'the same Product retired', 'mismatched retirement receipt'),
            ),
          ),
          ({ product: retired }) => ({ lifecycle: retired.lifecycle, productId: product.productId }),
        );
        if (Option.isSome(receipt)) {
          confirmed?.add(product.productId);
        }
      }),
    { discard: true },
  );

export const seedSkuOnly = (input: TextProductsInput, token: string) =>
  Effect.gen(function* skuOnlyFixture() {
    const key = 'sku-only';
    const sku = `${token.toUpperCase()}HX`;
    const name = `skryta${token}`;
    const run = { ...input, runId: `${input.runId}/sku-only` };
    const created = yield* Effect.acquireRelease(
      createTextProducts(run, [{ key, name, omitVariantDisplay: true, servedBy: name, sku }]),
      (products) => retireTextProducts(run, products.owned),
    );
    const served = created.usable.length === 0 ? undefined : (yield* serveTextProducts(run, created.usable)).get(key);
    return yield* probeSkuOnly(input.read, sku, served, input.timeout);
  });
