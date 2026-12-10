import type {
  CatalogProductInventoryBasis,
  CatalogProductInventoryItem,
  CatalogProductInventoryRequest,
  CatalogProductInventoryResponse,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Array as Arr, Effect, Option } from 'effect';

const pageSize = 100;
const maxPages = 100;

const sameBasis = (left: CatalogProductInventoryBasis, right: CatalogProductInventoryBasis) =>
  left.tenantId === right.tenantId && left.epoch === right.epoch;

interface InventoryComplete {
  readonly active: readonly CatalogProductInventoryItem[];
  readonly basis: CatalogProductInventoryBasis;
  readonly kind: 'root_to_end';
}

interface InventoryPartial {
  readonly kind: 'partial';
  readonly reason: 'changed_epoch' | 'invalid_chain' | 'owner_unavailable' | 'page_budget';
}

export type ProductInventory = InventoryComplete | InventoryPartial;

type InventoryPage = Extract<CatalogProductInventoryResponse, { readonly kind: 'page' }>;
interface InventoryPending {
  readonly active: readonly CatalogProductInventoryItem[];
  readonly kind: 'pending';
  readonly request: CatalogProductInventoryRequest;
}

type InventoryTraversal = InventoryPending | ProductInventory;
const partial = (reason: InventoryPartial['reason']): InventoryPartial => ({ kind: 'partial', reason });

const validInterval = (request: CatalogProductInventoryRequest, page: InventoryPage): boolean => {
  if (
    page.items.length > request.limit ||
    page.interval.throughProductId !== page.items.at(-1)?.productRef.resourceId
  ) {
    return false;
  }
  return request.kind === 'root'
    ? page.interval.kind === 'root'
    : page.interval.kind === 'after' && page.interval.afterProductId === request.cursor.afterProductId;
};

const orderedTenantItems = (request: CatalogProductInventoryRequest, page: InventoryPage): boolean => {
  let previous = request.kind === 'after' ? request.cursor.afterProductId.toLowerCase() : undefined;
  for (const { productRef } of page.items) {
    const id = productRef.resourceId.toLowerCase();
    if (productRef.tenantId !== page.basis.tenantId || (previous !== undefined && id <= previous)) {
      return false;
    }
    previous = id;
  }
  return true;
};

const consumeInventoryPage = (
  trustedTenantId: string,
  state: InventoryPending,
  answer: CallOutcome<CatalogProductInventoryResponse>,
): InventoryTraversal => {
  const page = Option.getOrUndefined(callAnswer(answer));
  if (page === undefined) {
    return partial('owner_unavailable');
  }
  const { request } = state;
  if (page.basis.tenantId !== trustedTenantId) {
    return partial('invalid_chain');
  }
  if (request.kind === 'after' && !sameBasis(request.cursor.basis, page.basis)) {
    return partial('changed_epoch');
  }
  if (page.kind !== 'page' || !validInterval(request, page) || !orderedTenantItems(request, page)) {
    return partial('invalid_chain');
  }
  const active = [...state.active, ...page.items.filter((item) => item.lifecycle === 'ACTIVE')];
  if (page.position.kind === 'suffix_exhausted') {
    return { active, basis: page.basis, kind: 'root_to_end' };
  }
  const { cursor } = page.position;
  if (cursor.afterProductId !== page.interval.throughProductId || !sameBasis(cursor.basis, page.basis)) {
    return partial('invalid_chain');
  }
  return { active, kind: 'pending', request: { cursor, kind: 'after', limit: pageSize } };
};

/** A bounded bootstrap, never a revision cut and never an input for deleting existing documents. */
export const traverseProductInventory = (
  trustedTenantId: string,
  read: (request: CatalogProductInventoryRequest) => Effect.Effect<CallOutcome<CatalogProductInventoryResponse>>,
): Effect.Effect<ProductInventory> => {
  const initial: InventoryTraversal = { active: [], kind: 'pending', request: { kind: 'root', limit: pageSize } };
  return Effect.reduce(
    Arr.range(1, maxPages),
    () => initial,
    (state: InventoryTraversal): Effect.Effect<InventoryTraversal> =>
      state.kind === 'pending'
        ? read(state.request).pipe(Effect.map((answer) => consumeInventoryPage(trustedTenantId, state, answer)))
        : Effect.succeed(state),
  ).pipe(Effect.map((state) => (state.kind === 'pending' ? partial('page_budget') : state)));
};
