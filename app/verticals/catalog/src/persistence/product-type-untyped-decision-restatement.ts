import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { ProductImportStateResponse } from '../../shared/apis/product-import-state.ts';
import { Effect, Option } from 'effect';

import { CatalogPersistenceUnavailable } from './errors.ts';
import { productImportStateReadsForScope } from './product-import-state-reads.ts';
import { productTypeUntypedDecisionPersistenceForScope } from './product-type-untyped-decision-persistence.ts';

interface UntypedDecisionRestatementInput {
  readonly actionInvocationId: string;
  readonly evidenceRefs: readonly [string, ...string[]];
  readonly productRef: ProductRef;
  readonly reason: string;
}

export type UntypedDecisionRestatement = (
  input: UntypedDecisionRestatementInput,
) => Effect.Effect<void, CatalogPersistenceUnavailable>;

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const unavailable = (cause: unknown): CatalogPersistenceUnavailable => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'Catalog persistence is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/**
 * States a confirmed "needs no Product Type" decision again on the Current Product, axis, value and Variant basis.
 * A Product with a Type, or without a confirmed decision, is left as it is; a basis the decision cannot be made on
 * (axes or structured values) leaves it unconfirmed, which the caller's readiness check then reports.
 */
export const untypedDecisionRestatementForScope = Effect.fn('untypedDecisionRestatementForScope')(
  function* restatementForScope(transaction: ScopedTransaction, scope: OperationalScope) {
    const [importStates, decisions] = yield* Effect.all(
      [
        productImportStateReadsForScope(transaction, scope),
        productTypeUntypedDecisionPersistenceForScope(transaction, scope),
      ],
      { concurrency: 1 },
    );
    const decideAgain = (
      { actionInvocationId, evidenceRefs, productRef, reason }: Parameters<UntypedDecisionRestatement>[0],
      state: ProductImportStateResponse,
    ) =>
      state.productTypeAssigned || state.untypedDecision.state !== 'CONFIRMED'
        ? Effect.void
        : decisions
            .decide({
              actionInvocationId,
              payload: {
                decisionState: 'CONFIRMED',
                evidenceRefs,
                expectedAxisRevision: state.axisRevision,
                expectedDecisionRevision: state.untypedDecision.revision,
                expectedProductRevision: state.revision,
                expectedValueRevisionTokens: state.untypedDecision.expectedValueRevisionTokens,
                expectedVariantRevisionTokens: state.untypedDecision.expectedVariantRevisionTokens,
                productRef,
                reason,
                structuredAttributesRequired: false,
                variantAxesRequired: false,
              },
              principalId: scope.principalId,
            })
            .pipe(
              Effect.asVoid,
              Effect.catchTag('ProductTypeUntypedDecisionRejected', () => Effect.void),
            );
    const restate: UntypedDecisionRestatement = (input) =>
      importStates
        .find(input.productRef)
        .pipe(
          Effect.mapError(unavailable),
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (state) => decideAgain(input, state) })),
        );
    return restate;
  },
);
