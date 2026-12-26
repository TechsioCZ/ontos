import { Schema } from 'effect';
import { FinanceStateSchema } from '../../shared/apis/records.ts';

/** Apply the worker's actual row changes to its in-memory fixture, retaining unrelated opportunities. */
const SaveParametersSchema = Schema.Tuple([
  Schema.Int,
  Schema.Struct({
    put: Schema.Record(Schema.String, Schema.Json),
    remove: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  }),
]);
export const decodeOpportunitySave = Schema.decodeUnknownSync(SaveParametersSchema);
export const applyOpportunityChanges = (
  before: typeof FinanceStateSchema.Encoded,
  [expected, changes]: typeof SaveParametersSchema.Type,
) => {
  const decode = Schema.decodeUnknownSync(Schema.toEncoded(FinanceStateSchema));
  const put = decode({ financialPlanEntries: [], invoices: [], ...changes.put });
  const combine = <A extends { readonly opportunityId: string }>(
    name: string,
    prior: readonly A[],
    updated: readonly A[],
  ) => [
    ...prior.filter(
      (record) =>
        changes.remove[name]?.includes(record.opportunityId) !== true &&
        !updated.some((item) => item.opportunityId === record.opportunityId),
    ),
    ...updated,
  ];
  return [
    expected,
    {
      ...before,
      invoices: [...before.invoices, ...put.invoices],
      opportunitiesAwaitingVat: combine(
        'opportunitiesAwaitingVat',
        before.opportunitiesAwaitingVat ?? [],
        put.opportunitiesAwaitingVat ?? [],
      ),
      opportunitiesLeftWon: combine(
        'opportunitiesLeftWon',
        before.opportunitiesLeftWon ?? [],
        put.opportunitiesLeftWon ?? [],
      ),
    },
  ] as const;
};
