/*
 * Tax's own fixture for the public gross price (#1722, #1731): the seller's declared VAT payer regime and one governed
 * Czech standard rate, written by Tax's own persistence.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { CreateTaxRulePayloadSchema } from '../../shared/actions/create-tax-rule.ts';
import { DeclareSellerVatRegimePayloadSchema } from '../../shared/actions/declare-seller-vat-regime.ts';
import { sellerVatRegimeDeclarationsForScope } from '../../src/services/seller-vat-regime-declaration.service.ts';
import { taxRuleGovernancePersistenceForScope } from '../../src/services/tax-rule-governance.service.ts';

const nextUuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());
const EFFECTIVE_FROM = '2026-01-01T00:00:00.000Z';

/** The seller declares, ahead of time, that it stops paying VAT at `effectiveFrom`. */
export const scheduleNonPayer = Effect.fn('PublicGrossPriceFixture.scheduleNonPayer')(function* scheduleNonPayer(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  effectiveFrom: string,
) {
  const declaration = yield* Schema.decodeEffect(DeclareSellerVatRegimePayloadSchema)({
    effectiveFrom,
    expectedCurrentRevision: 1,
    regime: 'NON_PAYER',
  });
  yield* sellerVatRegimeDeclarationsForScope(transaction, scope).declare({
    ...declaration,
    actionInvocationId: yield* nextUuid,
    actorPrincipalId: scope.principalId,
    legalEntityId: scope.legalEntityId ?? '',
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(EFFECTIVE_FROM)),
    tenantId: scope.tenantId,
  });
});

export const seedStandardVat = Effect.fn('PublicGrossPriceFixture.seed')(function* seedStandardVat(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) {
  const invocation = {
    actorPrincipalId: scope.principalId,
    legalEntityId: scope.legalEntityId ?? '',
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(EFFECTIVE_FROM)),
    tenantId: scope.tenantId,
  };
  const declaration = yield* Schema.decodeEffect(DeclareSellerVatRegimePayloadSchema)({
    effectiveFrom: EFFECTIVE_FROM,
    expectedCurrentRevision: 0,
    regime: 'VAT_PAYER',
  });
  yield* sellerVatRegimeDeclarationsForScope(transaction, scope).declare({
    ...declaration,
    ...invocation,
    actionInvocationId: yield* nextUuid,
  });
  const rule = yield* Schema.decodeEffect(CreateTaxRulePayloadSchema)({
    initialRevision: {
      compositionKind: 'EXCLUSIVE',
      effectiveFrom: EFFECTIVE_FROM,
      jurisdiction: 'CZ_DOMESTIC',
      ratePercent: '21',
      taxClassificationCode: 'cz-standard-goods',
      treatmentCategory: 'TAXABLE',
    },
    meaningKind: 'VAT_RATE',
    provenanceRef: 'acceptance:public-gross-price',
    reason: 'Czech VAT rate',
    stableCode: 'cz.standard-goods',
  });
  yield* taxRuleGovernancePersistenceForScope(transaction, scope).createTaxRule({
    ...rule,
    ...invocation,
    actionInvocationId: yield* nextUuid,
  });
});
