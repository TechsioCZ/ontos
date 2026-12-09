import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { Effect, Option, Schema } from 'effect';

import { ListedTaxRuleSchema } from '../../shared/apis/list-tax-rules.ts';
import { unavailable } from './tax-governance-persistence.ts';
import type { PersistenceUnavailable } from './tax-governance-persistence.ts';

/**
 * One listed Tax Rule with its latest revision, as the staff LIST read and its OntOS Search entry show it, its legal
 * entity and `version`: the count of its append-only changes (canonical decimal text).
 */
export const TaxRuleListRowSchema = Schema.Struct({
  ...ListedTaxRuleSchema.fields,
  legalEntityId: LegalEntityIdSchema,
  version: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
});
export type TaxRuleListRow = typeof TaxRuleListRowSchema.Type;

/**
 * `tax.list_tax_rules`: a page after a Tax Rule id, one Tax Rule, or the Tax Rule of one revision, of the session's
 * legal entity, or of every legal entity of the tenant under a tenant-wide session.
 */
const listTaxRulesRoutine = defineScopedRoutine({
  name: 'list_tax_rules',
  ownerModuleKey: 'commerce.tax',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({ payload: TaxRuleListRowSchema }),
  routineKey: 'tax.list-tax-rules',
  schema: 'tax',
});

type RoutineTransaction = Pick<ScopedTransactionExecutor, 'invoke'>;

/** Which Tax Rules one call lists: a page, one rule, or the rule of one revision. */
type TaxRuleSelection =
  | { readonly afterTaxRuleId: string | undefined; readonly kind: 'page' }
  | { readonly kind: 'rule'; readonly taxRuleId: string }
  | { readonly kind: 'revision'; readonly taxRuleRevisionId: string };

const invokeList = (
  transaction: RoutineTransaction,
  selection: TaxRuleSelection,
  limit: number,
): Effect.Effect<readonly TaxRuleListRow[], PersistenceUnavailable> =>
  transaction
    .invoke(listTaxRulesRoutine, [
      selection.kind === 'page' ? (selection.afterTaxRuleId ?? null) : null,
      selection.kind === 'rule' ? selection.taxRuleId : null,
      selection.kind === 'revision' ? selection.taxRuleRevisionId : null,
      limit,
    ])
    .pipe(
      Effect.map((rows) => rows.map(({ payload }) => payload)),
      Effect.mapError(unavailable),
    );

/** At most `limit` Tax Rules of the session after `afterTaxRuleId`, in Tax Rule id order. */
export const listTaxRulePage = (
  transaction: RoutineTransaction,
  afterTaxRuleId: string | undefined,
  limit: number,
): Effect.Effect<readonly TaxRuleListRow[], PersistenceUnavailable> =>
  invokeList(transaction, { afterTaxRuleId, kind: 'page' }, limit);

/** The listed facts of one Tax Rule of the session, named by itself or by one of its revisions, when it exists. */
export const findTaxRuleListRow = (
  transaction: RoutineTransaction,
  selection: Exclude<TaxRuleSelection, { readonly kind: 'page' }>,
): Effect.Effect<Option.Option<TaxRuleListRow>, PersistenceUnavailable> =>
  invokeList(transaction, selection, 1).pipe(Effect.map(([row]) => Option.fromUndefinedOr(row)));
