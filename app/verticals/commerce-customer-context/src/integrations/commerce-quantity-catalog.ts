/**
 * The Catalog port of Quantity Resolution (#1950): the exact Current Selection and the Quantity Normalization of every
 * line are Catalog's, asked through its quantity-preparation Read with a delegated gateway credential of the requester
 * this Read serves. Customer Context never traverses the Catalog hierarchy and never normalizes a Quantity itself; a
 * Catalog answer that is not `READY`, that does not decode as the Current facts, or that cannot be asked is typed
 * unavailability, never a guess.
 *
 * The call is buyer-independent, but only the requester's own delegation reaches Catalog today: a Guest (the Storefront
 * workload) is admitted, a signed-in customer's relay from this module is not an approved pair, so it stays unavailable.
 */
import { requireModuleOperation } from '@app/core-runtime';
import { executeQuantityPreparationWithAuthorization } from '@app/catalog/api/quantity-preparation-client';
import type { CatalogQuantityHandoff as QuantityPreparationResponse } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { Array as Arr, Effect, Redacted, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { CurrentCommerceQuantityCatalogLineSchema } from '../../shared/domain/commerce-quantity-catalog-port.ts';
import type {
  CommerceQuantityCatalogLineRequest,
  CommerceQuantityCatalogPortService,
  CommerceQuantityCatalogUnavailable,
  CurrentCommerceQuantityCatalogLine,
} from '../../shared/domain/commerce-quantity-catalog-port.ts';

type CatalogExecutor = (
  payload: Parameters<typeof executeQuantityPreparationWithAuthorization>[0],
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: { readonly baseUrl: URL; readonly compositionRevision: string },
) => ReturnType<typeof executeQuantityPreparationWithAuthorization>;
type DelegatedGatewayAcquisition = typeof acquireDelegatedGatewayContext;

const executeAuthorizedQuantityPreparation: CatalogExecutor = (payload, credential, requestCorrelation, options) =>
  executeQuantityPreparationWithAuthorization(payload, Redacted.value(credential), requestCorrelation, options);

const unavailable = (
  code: CommerceQuantityCatalogUnavailable['code'],
  reason: string,
): CommerceQuantityCatalogUnavailable => ({
  _tag: 'CommerceQuantityCatalogUnavailable',
  code,
  reason,
  retryable: true,
});

const FAILURE_CODES = {
  INVALID: 'catalog_selection_invalid',
  STALE: 'catalog_selection_stale',
  UNVERIFIABLE: 'catalog_selection_unverifiable',
} as const satisfies Record<'INVALID' | 'STALE' | 'UNVERIFIABLE', CommerceQuantityCatalogUnavailable['code']>;

/** The Current facts of one prepared line, or the typed reason Catalog's answer cannot be used. */
export const quantityCatalogLineFromHandoff = (
  line: CommerceQuantityCatalogLineRequest,
  handoff: QuantityPreparationResponse,
): Effect.Effect<CurrentCommerceQuantityCatalogLine, CommerceQuantityCatalogUnavailable> => {
  if (handoff.status !== 'READY') {
    return Effect.fail(
      unavailable(FAILURE_CODES[handoff.status], `Catalog could not prepare the line: ${handoff.reason}`),
    );
  }
  return Schema.decodeUnknownEffect(CurrentCommerceQuantityCatalogLineSchema)({
    lineId: line.lineId,
    selection: {
      basis: handoff.quantityBasis,
      catalogSelection: handoff.selection,
      completeness: handoff.completeness,
      divisible: handoff.divisible,
      equivalentSelectionKey: handoff.equivalentSelectionKey,
      hierarchyRevision: handoff.hierarchyRevision,
      normalizedQuantity: handoff.quantity.resulting,
      ownerRevision: handoff.ownerRevision,
      physicalMultiple: handoff.quantity.step,
      requestedQuantity: handoff.quantity.requested,
    },
  }).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        unavailable('catalog_selection_unverifiable', 'Catalog returned facts that are not the Current quantity facts'),
        'cause',
        { configurable: true, value: cause },
      ),
    ),
  );
};

/** The port of a Read that asks Catalog as the requester it serves; `requirementKey` is the Read's own requirement. */
export const commerceQuantityCatalogPortFromEnvironment = Effect.fn('CommerceQuantityCatalog.portFromEnvironment')(
  function* commerceQuantityCatalogPortFromEnvironment(
    requestContext: {
      readonly requestCorrelation: string;
      readonly requirementKey: string;
      readonly subject: GatewayDelegationSubject;
    },
    execute: CatalogExecutor = executeAuthorizedQuantityPreparation,
    acquire: DelegatedGatewayAcquisition = acquireDelegatedGatewayContext,
  ) {
    const crypto = yield* SecureRandom.SecureRandom;
    const prepare = (page: readonly CommerceQuantityCatalogLineRequest[]) =>
      requireModuleOperation(requestContext.requirementKey).pipe(
        Effect.flatMap(() =>
          // Catalog redeems each gateway assertion once, so every batch needs its own credential.
          acquire(
            {
              audience: 'catalog',
              callingAppId: 'commerce-customer-context',
              legalEntityScope: 'subject',
              requestCorrelation: requestContext.requestCorrelation,
              subject: requestContext.subject,
            },
            crypto,
          ),
        ),
        Effect.flatMap((issued) =>
          execute(
            {
              items: page.map((line) => ({
                amount: line.requestedQuantity,
                purpose: 'CART_VALIDATION' as const,
                selection: line.selection,
              })),
            },
            Redacted.make(issued.authorization),
            requestContext.requestCorrelation,
            { baseUrl: new URL(issued.apiBaseUrl), compositionRevision: issued.compositionRevision },
          ),
        ),
        Effect.result,
        Effect.flatMap((outcome) => {
          if (Result.isFailure(outcome)) {
            return Effect.fail(
              unavailable(
                'catalog_quantity_normalization_unavailable',
                'Catalog could not be asked to prepare the lines',
              ),
            );
          }
          const { items } = outcome.success;
          if (items.length !== page.length) {
            return Effect.fail(
              unavailable('catalog_selection_unverifiable', 'Catalog returned the wrong number of answers'),
            );
          }
          return Effect.forEach(
            page,
            (line, index) => {
              const answer = items[index];
              return answer === undefined
                ? Effect.fail(unavailable('catalog_selection_unverifiable', 'Catalog omitted a line'))
                : quantityCatalogLineFromHandoff(line, answer);
            },
            { concurrency: 1 },
          );
        }),
      );
    const port: CommerceQuantityCatalogPortService = {
      resolveCurrentSelections: ({ lines }) =>
        Effect.forEach(Arr.chunksOf(lines, 30), prepare, { concurrency: 1 }).pipe(Effect.map(Arr.flatten)),
    };
    return port;
  },
);
