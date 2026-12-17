import { defineScopedRoutine, ReadHandlerUnavailable } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import {
  B2bDiscoveryEnrolledCounterpartySchema,
  B2bDiscoveryEnrolmentGenerationSchema,
} from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import type { B2bDiscoveryEnrolledCounterparty } from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import { Effect, Schema } from 'effect';

/**
 * One statement, one snapshot: the generation of the whole enrolled set and the page after `p_after` are read
 * together, so a page always belongs to the generation it is returned with.
 */
const listB2bDiscoveryCounterpartiesRoutine = defineScopedRoutine({
  name: 'list_b2b_discovery_counterparties',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({ generation: Schema.String, payload: Schema.Unknown }),
  routineKey: 'counterparty-access.list-b2b-discovery-counterparties',
  schema: 'commerce_customer_context',
});

const PageSchema = Schema.Struct({
  generation: B2bDiscoveryEnrolmentGenerationSchema,
  payload: Schema.Struct({ counterparties: Schema.Array(B2bDiscoveryEnrolledCounterpartySchema) }),
});

/** At most `take` enrolled Counterparties after `after`, with the generation of the set they were read from. */
export interface B2bDiscoveryEnrolmentPage {
  readonly counterparties: readonly B2bDiscoveryEnrolledCounterparty[];
  readonly generation: typeof B2bDiscoveryEnrolmentGenerationSchema.Type;
}

export interface B2bDiscoveryEnrolmentServices {
  readonly readEnrolmentPage: (
    storefrontAppId: string,
    after: string | undefined,
    take: number,
  ) => Effect.Effect<B2bDiscoveryEnrolmentPage, ReadHandlerUnavailable>;
}

const unavailable = (source: string) =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: `The B2B discovery enrolment cannot be read (${source})`,
  });

export const b2bDiscoveryEnrolmentServicesForTransaction = (
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
): Effect.Effect<B2bDiscoveryEnrolmentServices> =>
  Effect.succeed({
    readEnrolmentPage: (storefrontAppId, after, take) =>
      transaction.invoke(listB2bDiscoveryCounterpartiesRoutine, [storefrontAppId, after ?? null, take]).pipe(
        Effect.mapError((failure) => unavailable(failure._tag)),
        Effect.flatMap((rows) =>
          rows.length === 1
            ? Schema.decodeUnknownEffect(PageSchema)(rows[0], { onExcessProperty: 'error' }).pipe(
                Effect.mapError((failure) => unavailable(failure._tag)),
              )
            : Effect.fail(unavailable('projection')),
        ),
        Effect.map(({ generation, payload }) => ({ counterparties: payload.counterparties, generation })),
      ),
  });
