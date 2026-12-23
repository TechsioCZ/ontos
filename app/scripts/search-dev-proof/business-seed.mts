import { Effect, Ref } from 'effect';
import type { Redacted } from 'effect';

import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { RetireProductPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product.ts';
import { executeCreateProductWithAuthorization } from '../../verticals/catalog/src/api/create-product-action-client.ts';
import { executeRetireProductWithAuthorization } from '../../verticals/catalog/src/api/retire-product-action-client.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import type { OwnerCallContext, StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import type { StorefrontClient } from './config.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, productFacts, reason } from './seed.mts';
import { publishOnStorefront } from './storefront.mts';

const PHASE = 'storefront';
const CATALOG = 'catalog';

/** One business check run: its own id (every idempotency key and reason), demo-owner and the B2B storefront. */
export interface BusinessRun {
  readonly client: StorefrontClient;
  readonly runId: string;
  readonly session: StaffSession;
  /** The proof run's token: the words of everything the check names. */
  readonly token: string;
}

type ProductRun = Pick<BusinessRun, 'runId' | 'session'>;
const tenantRef = (run: ProductRun, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: run.session.tenantId,
});

export interface BusinessProduct {
  readonly name: string;
  readonly productId: string;
  readonly revision: Ref.Ref<number>;
}

/** Catalog: one Product whose storefront name carries `words`, made ACTIVE like the storefront proof's Product. */
export const createProduct = <R,>(
  run: ProductRun,
  label: string,
  words: string,
  ordinal: number,
  hold: (product: BusinessProduct) => Effect.Effect<void, never, R>,
  locales: readonly string[] = [STOREFRONT_LOCALE],
) =>
  Effect.gen(function* product() {
    const step = `${label} product`;
    const facts = productFacts(words, ordinal);
    const created = yield* governedAction({
      audience: CATALOG,
      candidate: {
        classification: { kind: 'INDEPENDENT_PRODUCT' },
        description: facts.description,
        name: facts.name,
        reason: reason(run),
      },
      execute: executeCreateProductWithAuthorization,
      idempotencyKey: idempotencyKey(run, step),
      phase: PHASE,
      schema: CreateProductPayloadSchema,
      session: run.session,
      step,
    });
    const { productRef } = created.product;
    if (productRef.tenantId !== run.session.tenantId) {
      return yield* stepFailed(PHASE, step, 'a Demo tenant Product', 'another tenant');
    }
    const revision = yield* Ref.make(created.product.revision);
    const owned = { name: facts.name, productId: productRef.resourceId, revision };
    yield* hold(owned);
    for (const locale of locales) {
      yield* governedAction({
        audience: CATALOG,
        candidate: {
          evidenceRefs: [`${OWNER_ACTOR}:${run.runId}`],
          expectedRevision: 0,
          facts,
          locale,
          productRef,
          reason: reason(run),
        },
        execute: executeSetProductLocalizedFactsWithAuthorization,
        idempotencyKey: idempotencyKey(run, `${step} ${locale} facts`),
        phase: PHASE,
        schema: SetProductLocalizedFactsPayloadSchema,
        session: run.session,
        step: `${step} ${locale} facts`,
      });
    }

    yield* activateProduct(run, { productId: productRef.resourceId, revision, step, variantId: created.variantId });
    return owned;
  });

/**
 * Assortment on the B2B Channel of the B2B storefront: the shared Product for every company (SHARED), the private
 * Product for company A only (its Counterparty as SUBJECT). Rules in the Tenant context of demo-owner's API key,
 * Bindings from demo-owner's session, as the storefront proof publishes its Product on B2C.
 */
export const publishForCompanies = (
  run: BusinessRun,
  apiKey: Redacted.Redacted,
  issued: OwnerCallContext,
  grants: readonly { readonly counterpartyId?: string; readonly label: string; readonly productId: string }[],
) =>
  Effect.gen(function* publishAll() {
    for (const [index, { counterpartyId, label, productId }] of grants.entries()) {
      yield* publishOnStorefront(
        run.runId,
        run.session,
        apiKey,
        run.client,
        productId,
        {
          channel: 'B2B',
          counterpartyId,
          label,
        },
        index === 0 ? issued : undefined,
      );
    }
  });

/** Cleanup: Catalog retires the Product, which ends its discovery everywhere. */
export const retireProduct = (run: ProductRun, product: BusinessProduct) =>
  Effect.gen(function* retire() {
    return yield* governedAction({
      audience: CATALOG,
      candidate: {
        expectedRevision: yield* Ref.get(product.revision),
        productRef: tenantRef(run, 'commerce.catalog', 'commerce.catalog.product', product.productId),
        reason: reason(run),
      },
      execute: executeRetireProductWithAuthorization,
      idempotencyKey: idempotencyKey(run, `retire ${product.productId}`),
      phase: PHASE,
      schema: RetireProductPayloadSchema,
      session: run.session,
      step: `retire ${product.productId}`,
    }).pipe(
      Effect.filterOrFail(
        ({ product: receipt }) =>
          receipt.lifecycle === 'RETIRED' &&
          receipt.productRef.resourceId === product.productId &&
          receipt.productRef.tenantId === run.session.tenantId,
        () => stepFailed(PHASE, `retire ${product.productId}`, 'the run Product RETIRED', 'mismatched retire receipt'),
      ),
    );
  });
