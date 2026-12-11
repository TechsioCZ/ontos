import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Context, Effect, Option } from 'effect';

import {
  backfillTaxRuleStaffIndexEntry,
  taxRuleStaffIndexUnit,
  upsertTaxRuleStaffIndexEntry,
} from '../search/tax-rule.staff-index.ts';
import type { TaxRuleStaffIndexContradictoryGrants, TaxRuleStaffIndexEntry } from '../search/tax-rule.staff-index.ts';
import { unavailable } from './tax-governance-persistence.ts';
import type { PersistenceUnavailable } from './tax-governance-persistence.ts';
import { findTaxRuleListRow, listTaxRulePage } from './tax-rule-list-rows.ts';
import type { TaxRuleListRow } from './tax-rule-list-rows.ts';
import { taxRuleGovernancePersistenceForScope } from './tax-rule-governance.service.ts';
import type { TaxRuleGovernancePersistence } from './tax-rule-governance.service.ts';

/*
 * The Tax Rule unit (`commerce.tax.tax-rule`) of the OntOS Search staff corpus. A Tax Rule is listed under the
 * legal-entity scoped staff LIST read `commerce.tax.tax-rule.list`, which lists every Tax Rule of the selected legal
 * entity, so an entry carries the rule's legal entity and only the Tax Rule id as its record key. It shows what that
 * list shows: the stable code (title and hit title), the jurisdiction and rate of the latest revision (secondary) and
 * its tax classification code (exact code). A Tax Rule is never archived: ending or correcting a revision keeps the
 * rule, so every Tax Rule Action upserts the rule's entry in its own transaction. The entry's version counts the
 * rule's append-only revisions and end facts.
 */

/** Every indexed fact is shown in the Tax Rule list to every caller who may list the legal entity's rules. */
const SHOWN = { display: true, match: true } as const;

/** The staff entry of one listed Tax Rule. */
export const taxRuleStaffIndexEntry = (taxRule: TaxRuleListRow): TaxRuleStaffIndexEntry => ({
  fields: {
    jurisdiction: { grants: SHOWN, value: taxRule.jurisdiction },
    ratePercent: { grants: SHOWN, value: taxRule.ratePercent },
    stableCode: { grants: SHOWN, value: taxRule.stableCode },
    taxClassificationCode: [{ grants: SHOWN, value: taxRule.taxClassificationCode }],
  },
  legalEntityId: taxRule.legalEntityId,
  listAccess: { recordKey: taxRule.taxRuleId },
  resourceId: taxRule.taxRuleId,
  title: taxRule.stableCode,
  version: taxRule.version,
});

/** A refused staff write fails the Tax Rule change: the rule and its entry commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | TaxRuleStaffIndexContradictoryGrants) =>
  Effect.logWarning('A Tax Rule staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable())),
  );

/** The Tax Rule a change names: by itself, or by one of its revisions. */
type ChangedTaxRule = Parameters<typeof findTaxRuleListRow>[1];

/**
 * Writes the staff entry of the changed Tax Rule in the business transaction `transaction`, from the rule as that
 * transaction left it, so the entry changes in the commit that changes the rule.
 */
export const writeTaxRuleStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  changed: ChangedTaxRule,
): Effect.Effect<void, PersistenceUnavailable, CoreSearchStaffWriters> =>
  findTaxRuleListRow(transaction, changed).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (taxRule) =>
          withStaffWriterOf(transaction, upsertTaxRuleStaffIndexEntry(taxRuleStaffIndexEntry(taxRule), scope)).pipe(
            Effect.asVoid,
            Effect.catchTags({
              CoreSearchProjectionInvalid: refused,
              CoreSearchProjectionUnavailable: refused,
              CoreSearchStaffNotProvisioned: refused,
              TaxRuleStaffIndexContradictoryGrants: refused,
            }),
          ),
      }),
    ),
  );

/**
 * The Tax Rule governance services of the Tax Rule Actions: every change (create a rule, create, end or correct a
 * revision) also writes the rule's staff entry in the same transaction, on the staff writers the Action runtime
 * provides.
 */
export const taxRuleStaffSearchedServiceFactory = Effect.fn('TaxRuleStaffIndex.actionServices')(
  function* taxRuleStaffSearchedServiceFactory(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
  ): Effect.fn.Return<TaxRuleGovernancePersistence, never, CoreSearchStaffWriters> {
    const persistence = taxRuleGovernancePersistenceForScope(transaction, scope);
    const writers = yield* CoreSearchStaffWriters;
    const writeEntry = (changed: ChangedTaxRule) =>
      writeTaxRuleStaffEntry(transaction, scope, changed).pipe(
        Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
      );
    const searched: TaxRuleGovernancePersistence = {
      correctTaxRuleRevision: (input) =>
        persistence
          .correctTaxRuleRevision(input)
          .pipe(
            Effect.tap(() => writeEntry({ kind: 'revision', taxRuleRevisionId: input.wrongRevisionRef.resourceId })),
          ),
      createTaxRule: (input) =>
        persistence
          .createTaxRule(input)
          .pipe(
            Effect.tap((outcome) =>
              'taxRuleId' in outcome ? writeEntry({ kind: 'rule', taxRuleId: outcome.taxRuleId }) : Effect.void,
            ),
          ),
      createTaxRuleRevision: (input) =>
        persistence
          .createTaxRuleRevision(input)
          .pipe(Effect.tap(() => writeEntry({ kind: 'rule', taxRuleId: input.taxRuleRef.resourceId }))),
      endTaxRuleRevision: (input) =>
        persistence
          .endTaxRuleRevision(input)
          .pipe(
            Effect.tap(() => writeEntry({ kind: 'revision', taxRuleRevisionId: input.taxRuleRevisionRef.resourceId })),
          ),
    };
    return Object.freeze(searched);
  },
);

/** Tax Rules backfilled per short tenant-wide transaction of the first build. */
const TAX_RULE_STAFF_BUILD_PAGE_SIZE = 200;

/**
 * The first build of the Tax Rule unit in every Tenant Core provisioned it in. It runs tenant-wide, so the owner
 * routine lists every legal entity's rules and each entry names its own legal entity.
 */
export const TaxRuleStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (taxRule: TaxRuleListRow, rebuildEpoch, scope) =>
    backfillTaxRuleStaffIndexEntry(taxRuleStaffIndexEntry(taxRule), rebuildEpoch, scope),
  pageSize: TAX_RULE_STAFF_BUILD_PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: listTaxRulePage,
  resourceId: (taxRule) => taxRule.taxRuleId,
  unit: taxRuleStaffIndexUnit,
});
