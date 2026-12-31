import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../../../../packages/core-runtime/tests/support/database-identities.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { PublicGrossPriceQuestionSchema } from '@app/tax-contracts/public-gross-price';
import { publicGrossPriceSources } from '../../src/api/public-gross-price.read.ts';
import { resolvePublicGrossPrice } from '../../src/services/public-gross-price.service.ts';
import { scheduleNonPayer, seedStandardVat } from '../support/public-gross-price.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nextUuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());
const NOW = '2026-12-13T10:00:00.000Z';

/*
 * The gross amount D27 and the Storefront edge read (#1722, #1731), from the seller's declared VAT regime and the
 * governed Tax Rule that Tax's own persistence wrote, under the runtime role.
 */

const publicGrossPrice = Effect.scoped(
  Effect.gen(function* publicGrossPrice() {
    const [tenantId, legalEntityId, otherLegalEntityId] = [yield* nextUuid, yield* nextUuid, yield* nextUuid];
    const principalId = yield* nextUuid;
    const { admin, runtime: runtimeClient } = yield* testDatabaseClients;
    const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
    const session = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: yield* nextUuid,
      authContextRef: 'better-auth-session:public-gross-price-test',
      authMethod: 'session',
      principalId,
      tenantId,
    });
    const companyScope = (sellingLegalEntityId: string): OperationalScope => ({
      ...session,
      correlationId: 'public-gross-price-test',
      legalEntityId: sellingLegalEntityId,
    });
    const inCompany = <Value, Failure, Requirements>(
      sellingLegalEntityId: string,
      operation: (
        transaction: ScopedTransactionExecutor,
        scope: OperationalScope,
      ) => Effect.Effect<Value, Failure, Requirements>,
    ) =>
      runtime.transaction((transaction) => {
        const scope = companyScope(sellingLegalEntityId);
        return installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
          Effect.flatMap((scoped) => operation(scoped, scope)),
        );
      });
    yield* inCompany(legalEntityId, seedStandardVat);

    const gross = (sellingLegalEntityId: string, category: string, priorNetAmount?: string) =>
      inCompany(sellingLegalEntityId, (transaction, scope) =>
        Effect.gen(function* ask() {
          const priorPrice = priorNetAmount !== undefined && {
            categoryStatedSince: '2026-01-01T00:00:00.000Z',
            charges: [{ from: '2026-11-10T00:00:00.000Z', netAmount: priorNetAmount, to: '2026-12-10T00:00:00.000Z' }],
          };
          return yield* resolvePublicGrossPrice(
            yield* Schema.decodeUnknownEffect(PublicGrossPriceQuestionSchema)({
              ...(priorPrice === false ? undefined : { priorPrice }),
              category,
              currencyCode: 'CZK',
              factRef: 'commerce.catalog.attribute-value:tax:variant',
              factRevisionRef: 'commerce.catalog.attribute-value:tax:variant@1',
              netAmount: '30.02',
              productId: yield* nextUuid,
              variantId: yield* nextUuid,
            }),
            DateTime.makeUnsafe(NOW),
            yield* publicGrossPriceSources(transaction, scope, 'public-gross-price-test'),
          );
        }),
      );

    expect(yield* gross(legalEntityId, 'cz-standard-goods')).toMatchObject({
      currencyCode: 'CZK',
      grossAmount: '36.32',
      outcome: 'GROSS',
      vatRatePercent: '21',
    });
    // #1731: a rule recorded after the instant it is asked about says nothing about what was charged then
    expect(yield* gross(legalEntityId, 'cz-standard-goods', '40')).not.toHaveProperty('referenceGrossAmount');
    // LABELLED: the append-only rule history cannot be written in the past, so the test backdates the recording
    yield* admin.withTransaction(
      Effect.all(
        [
          admin`set local session_replication_role = replica`,
          admin`update tax.tax_rule_revisions set recorded_at = '2026-01-01T00:00:00.000Z'::timestamptz
            where tenant_id = ${tenantId}::uuid`,
        ],
        { concurrency: 1, discard: true },
      ),
    );
    // The reference price of a reduction is computed by the same governed rule and regime at each past instant
    expect(yield* gross(legalEntityId, 'cz-standard-goods', '40')).toMatchObject({
      grossAmount: '36.32',
      referenceGrossAmount: '48.40',
    });
    expect(yield* gross(legalEntityId, 'cz-reduced-books')).toEqual({
      outcome: 'INDETERMINATE',
      reason: 'TAX_RULE',
    });
    expect(yield* gross(otherLegalEntityId, 'cz-standard-goods')).toEqual({
      outcome: 'INDETERMINATE',
      reason: 'SELLER_VAT_REGIME',
    });
    // A declared later regime bounds the amount stated under the present one.
    yield* inCompany(legalEntityId, (transaction, scope) =>
      scheduleNonPayer(transaction, scope, '2027-01-01T00:00:00.000Z'),
    );
    expect(yield* gross(legalEntityId, 'cz-standard-goods')).toMatchObject({
      grossAmount: '36.32',
      validUntil: '2027-01-01T00:00:00.000Z',
    });
  }),
);

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Tax public gross price',
  (suite) => {
    suite.effect(
      "adds the governed rate of the seller's regime and states nothing for a category without a rule",
      () => publicGrossPrice,
    );
  },
);
