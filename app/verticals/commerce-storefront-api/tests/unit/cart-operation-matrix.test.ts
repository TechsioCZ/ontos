import { readFileSync, writeFileSync } from 'node:fs';

import { channelRouteKeys, channelRouteOwnerAttempts } from '@app/commerce-storefront-api-contracts/deployment';
import { storefrontOpenApiDocument } from '@app/commerce-storefront-api-contracts/openapi';
import { Config, Effect, Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { commerceStorefrontApiApi, commerceStorefrontApiApiContract } from '../../shared/api.ts';
import {
  cartOperationMatrix,
  readAuthorizationCatalogue,
  readPublishedDocument,
  renderCartOperationMatrix,
} from '../support/cart-operation-matrix.ts';

/*
 * The operation and contract matrix of the Cart (E29 #1906, #2004 B2): generated from the OpenAPI document the mounted
 * definition publishes and from the generated authorization catalogue of the owners' manifests, then compared with the
 * sources the document itself was made from (the route table's owner-attempt budget, the error catalogue) and with the
 * owners' manifests. `UPDATE_CART_OPERATION_MATRIX=<path>` writes the rendered table, for the evidence folder.
 */

const catalogue = readAuthorizationCatalogue(
  JSON.parse(readFileSync(new URL('../../../../topology/authorization-catalog.json', import.meta.url), 'utf-8')),
);
const matrix = cartOperationMatrix(
  readPublishedDocument(
    storefrontOpenApiDocument(commerceStorefrontApiApi, commerceStorefrontApiApiContract.apiPrefix),
  ),
  catalogue,
);
const rowOf = (operationId: string) => {
  const found = matrix.rows.find((row) => row.operationId === operationId);
  if (found === undefined) {
    throw new Error(`the matrix has no operation ${operationId}`);
  }
  return found;
};

/** `UPDATE_CART_OPERATION_MATRIX=<file>` writes the rendered table there, for the evidence folder. */
const updateTarget = Config.String('UPDATE_CART_OPERATION_MATRIX').pipe(Config.option);

const WRITES = ['cart-changes.add', 'cart-changes.change', 'cart-changes.remove', 'cart-changes.set-choice'] as const;

describe('the Cart operation matrix', () => {
  it('lists exactly the public Cart operations, each once, with its route and method', () => {
    expect(matrix.contractVersion).toBe('1');
    expect(
      matrix.rows.map(({ method, operationId, path }) => `${operationId} ${method} ${path}`).toSorted(),
    ).toStrictEqual(
      [
        'cart-changes.add POST /storefront/v1/carts/current/lines',
        'cart-changes.change PATCH /storefront/v1/carts/current/lines/{lineId}',
        'cart-changes.confirm-price POST /storefront/v1/carts/current/price-confirmation',
        'cart-changes.remove DELETE /storefront/v1/carts/current/lines/{lineId}',
        'cart-changes.repeat-order POST /storefront/v1/carts/current/repeat-order',
        'cart-changes.set-choice POST /storefront/v1/carts/current/choices',
        'cart-changes.transfer POST /storefront/v1/carts/current/transfer',
        'carts.checkout-entry GET /storefront/v1/carts/current/checkout-entry',
        'carts.read GET /storefront/v1/carts/current',
      ].toSorted(),
    );
  });

  it('names no owner operation that no owner manifest publishes, as a Read of an api or an Action', () => {
    for (const row of matrix.rows) {
      for (const operation of row.ownerOperations) {
        expect(
          operation.access,
          `${row.operationId} calls ${operation.key}, which no manifest publishes`,
        ).toBeDefined();
        expect(['read', 'historical_read', 'write'], `${operation.key} is a ${String(operation.role)}`).toContain(
          operation.access,
        );
        expect(operation.role === 'api', `${operation.key}: only a Read is an api`).toBe(operation.access !== 'write');
      }
    }
  });

  it('states an owner call budget equal to the route table and covering every owner call', () => {
    for (const row of matrix.rows) {
      const route = channelRouteKeys.find((known) => known === row.operationId);
      expect(route, `${row.operationId} is a route of the channel route table`).toBeDefined();
      expect(row.attemptBudget, row.operationId).toBe(route === undefined ? -1 : channelRouteOwnerAttempts(route));
      expect(row.attemptBudget, row.operationId).toBeGreaterThanOrEqual(row.ownerCalls);
      expect(
        new Set(row.ownerOperations.map(({ key }) => key)).size,
        `${row.operationId} repeats an owner operation`,
      ).toBe(row.ownerCalls);
    }
  });

  it('catalogues every error code of every route and lists the status of each in the route responses', () => {
    for (const row of matrix.rows) {
      const answered = new Set(row.statuses);
      for (const error of row.errorClasses) {
        expect(error.recovery, `${row.operationId} ${error.code}`).not.toBe('UNCATALOGUED');
        expect(error.statuses.length, `${row.operationId} ${error.code}`).toBeGreaterThan(0);
        expect(
          error.statuses.some((status) => answered.has(String(status))),
          `${row.operationId} declares ${error.code} (${error.statuses.join('/')}) but lists only ${[...answered].join(', ')}`,
        ).toBe(true);
      }
    }
  });

  it('gives a change the revision, idempotency and unconfirmed-commit classes and a read none of the change classes', () => {
    const changeClasses = [
      'ACTION_COMMIT_UNCONFIRMED',
      'ACTION_IDEMPOTENCY_CONFLICT',
      'ACTION_IDEMPOTENCY_KEY_REQUIRED',
      'ACTION_REVISION_CONFLICT',
    ];
    for (const id of WRITES) {
      const codes = rowOf(id).errorClasses.map(({ code }) => code);
      for (const code of changeClasses) {
        expect(codes, `${id} lacks ${code}`).toContain(code);
      }
      expect(rowOf(id).errorClasses.find(({ code }) => code === 'ACTION_COMMIT_UNCONFIRMED')?.retry).toBe('yes');
    }
    for (const id of ['carts.read', 'carts.checkout-entry']) {
      const codes = rowOf(id).errorClasses.map(({ code }) => code);
      for (const code of changeClasses.filter((one) => one !== 'ACTION_REVISION_CONFLICT')) {
        expect(codes, `${id} must not state ${code}`).not.toContain(code);
      }
    }
  });

  it('asks no Payment or Approval owner of a read or a removal, and a removal is one Cart Action', () => {
    for (const id of ['carts.read', 'cart-changes.remove']) {
      const owners = rowOf(id).ownerOperations.map(({ owner }) => owner);
      expect(
        owners.filter((owner) => /payment-term|approval|payment/u.test(owner)),
        id,
      ).toStrictEqual([]);
    }
    expect(
      rowOf('cart-changes.remove')
        .ownerOperations.filter(({ role }) => role === 'action')
        .map(({ key }) => key)
        .filter((key) => key.startsWith('commerce.cart.')),
    ).toStrictEqual(['commerce.cart.remove-cart-item']);
    // The Cart owner is asked by an Action on every write and by a Read on the read.
    for (const id of WRITES) {
      expect(
        rowOf(id).ownerOperations.some(({ key, role }) => key.startsWith('commerce.cart.') && role === 'action'),
        id,
      ).toBe(true);
    }
    expect(
      rowOf('carts.read').ownerOperations.some(
        ({ key, role }) => key === 'commerce.cart.api.current-cart' && role === 'api',
      ),
    ).toBe(true);
  });

  it('serves the three actors and both Channels on the routes of the first add and the read', () => {
    for (const id of ['cart-changes.add', 'carts.read']) {
      expect(rowOf(id).actors).toStrictEqual(['guest', 'retail', 'b2b']);
      expect(rowOf(id).channels).toStrictEqual(['B2C', 'B2B']);
    }
  });

  it.effect('writes the rendered matrix where it is asked to', () =>
    Effect.gen(function* writes() {
      const target = yield* updateTarget;
      if (Option.isSome(target)) {
        writeFileSync(target.value, renderCartOperationMatrix(matrix));
      }
    }),
  );

  it('renders every operation once', () => {
    const text = renderCartOperationMatrix(matrix);
    for (const row of matrix.rows) {
      expect(text.split(row.operationId).length - 1, row.operationId).toBe(1);
    }
  });
});
