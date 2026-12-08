import type { OperationalScope } from '@app/core-runtime';
import { LegalEntityCandidates } from '@app/core-runtime/access/enforcement';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { CoreSearchStructuredDocumentSchema } from '@app/core-runtime/search/structured/contracts';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Array as EffectArray, Context, Effect, Option, Schema } from 'effect';

import { taxRuleCorrections, taxRuleRevisions, taxRules } from '../database/schema.ts';
import {
  backfillTaxRulesStaffIndexEntry,
  beginTaxRulesStaffIndexRebuild,
  flipTaxRulesStaffIndexRebuild,
  upsertTaxRulesStaffIndexEntry,
} from '../search/tax-rules.staff-index.ts';
import type {
  TaxRulesStaffIndexEntry,
  TaxRulesStaffIndexOccurrence,
  TaxRulesStaffIndexValue,
} from '../search/tax-rules.staff-index.ts';
import { query, unavailable } from './tax-governance-persistence.ts';
import type { PersistenceUnavailable, ScopedTransaction } from './tax-governance-persistence.ts';

/*
 * The Tax Rule unit (`commerce.tax.tax-rule`) of the OntOS Search staff corpus (F-3, F-4). A Tax
 * Rule is governed per Selling Legal Entity and every staff caller who may read the Tax Rules of
 * that Legal Entity reads all of them: no row restriction and no field grant varies by caller, so
 * its complete staff visibility is the legal entity and the record key, and every indexed value
 * carries MATCH and DISPLAY.
 *
 * The entry is derived from the rule's owner state as the business transaction left it: the stable
 * code (title, hit title and the exact `tax-rule-code`), the Tax Classification codes of its
 * revisions (exact codes) and the rate of every revision no confirmed correction replaced (one
 * secondary value per revision, in revision order). Its version is the highest revision number:
 * creating, adding and correcting a revision each add a revision, and ending a revision changes
 * none of these facts. A Tax Rule is never deleted, so it never leaves the corpus; a corrected
 * revision's rate leaves the entry in the commit of the correction.
 *
 * Order Tax Finalizations are registered blocked: only Commerce Order reads them, for a verified
 * originating buyer, which Core Access does not evaluate for staff. Tax Rule Revisions are part of
 * their rule's entry, and Seller VAT Regime declarations are a seller's regime timeline with no
 * name or code to search; neither is registered.
 */

/** One revision of a Tax Rule as its staff entry reads it. */
export interface TaxRuleStaffRevision {
  /** A confirmed correction replaced the revision; it is never applicable again. */
  readonly corrected: boolean;
  readonly ratePercent: string;
  readonly revisionNumber: number;
  readonly taxClassificationCode: string;
  readonly taxRuleRevisionId: string;
}

/** The owner state of one Tax Rule its staff entry is derived from, read as one snapshot. */
export interface TaxRuleStaffState {
  readonly legalEntityId: string;
  readonly revisions: readonly TaxRuleStaffRevision[];
  readonly stableCode: string;
  readonly taxRuleId: string;
}

/** Whether Core can hold a value as an exact code: 1 to 240 representable characters. */
const isCodeValue = Schema.is(CoreSearchStructuredDocumentSchema.fields.codes.value.fields.value);
/** Whether Core can hold one text value: at most 16,000 UTF-16 units of representable text. */
const isTextValue = Schema.is(CoreSearchStructuredDocumentSchema.fields.fields.value.fields.text);

const shown = (value: string, representable: boolean): TaxRulesStaffIndexValue => ({
  grants: { display: true, match: representable },
  value,
});

/**
 * The rate of every revision no correction replaced, one occurrence per revision in revision
 * order with that revision's number and identity: equal rates of two revisions stay two
 * occurrences with their own evidence, never one joined text. The searchable rate is a rate Core
 * can hold as one text value; a longer (legal) owner rate is only not indexed (MATCH denied), and
 * the other rates and the owner's revision are unaffected.
 */
const uncorrectedRates = (ordered: readonly TaxRuleStaffRevision[]): readonly TaxRulesStaffIndexOccurrence[] =>
  ordered.flatMap(({ corrected, ratePercent, revisionNumber, taxRuleRevisionId }) =>
    corrected
      ? []
      : [
          {
            ...shown(ratePercent, isTextValue(ratePercent)),
            locus: taxRuleRevisionId,
            revision: String(revisionNumber),
          },
        ],
  );

/**
 * The staff entry of one Tax Rule. A code Core cannot hold as an exact code is not indexed (MATCH
 * denied), so no write is refused for it; every other value is shown and matched.
 */
export const taxRuleStaffIndexEntry = (state: TaxRuleStaffState): TaxRulesStaffIndexEntry => {
  const ordered = state.revisions.toSorted((left, right) => left.revisionNumber - right.revisionNumber);
  const classificationCodes = [...new Set(ordered.map(({ taxClassificationCode }) => taxClassificationCode))];
  return {
    fields: {
      ratePercent: uncorrectedRates(ordered),
      stableCode: shown(state.stableCode, true),
      taxClassificationCode: classificationCodes.map((value) => shown(value, isCodeValue(value))),
      taxRuleCode: [shown(state.stableCode, isCodeValue(state.stableCode))],
    },
    legalEntityId: state.legalEntityId,
    listAccess: { recordKey: state.taxRuleId },
    resourceId: state.taxRuleId,
    title: state.stableCode,
    version: String(ordered.at(-1)?.revisionNumber ?? 0),
  };
};

/** Where the staff entries of Tax Rules are read from: the owner state of one seller's transaction. */
export interface TaxRuleStaffSource {
  /** The next Tax Rules of the transaction's seller after `after` in rule id order, at most `limit`. */
  readonly page: (
    after: string | undefined,
    limit: number,
  ) => Effect.Effect<readonly TaxRuleStaffState[], PersistenceUnavailable>;
  /** The Tax Rule of a revision of the transaction's seller, if there is one. */
  readonly ruleOfRevision: (revisionId: string) => Effect.Effect<Option.Option<string>, PersistenceUnavailable>;
  /** The state of the given Tax Rules of the transaction's seller, ordered by rule id. */
  readonly states: (
    taxRuleIds: readonly string[],
  ) => Effect.Effect<readonly TaxRuleStaffState[], PersistenceUnavailable>;
}

interface ScopedRow {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

/**
 * Reads the Tax Rule state of the transaction's Selling Legal Entity. Every statement names the
 * scope's Tenant and Legal Entity and every row is checked against them before it is projected: a
 * row of another scope, a transaction installed in another scope, or a scope without a Legal Entity
 * (a tenant-wide read that row security would answer empty) is unavailable rather than an empty or
 * foreign answer. The revisions of a set of rules and whether a correction replaced each are one
 * statement, so an entry never mixes two committed states; its parameters are the scope and the
 * rule ids, never one per revision.
 */
export const taxRuleStaffSourceForTransaction = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): TaxRuleStaffSource => {
  // The transaction must run in exactly this scope; otherwise it reads as no seller at all.
  const sameScope =
    transaction.scope.tenantId === scope.tenantId && transaction.scope.legalEntityId === scope.legalEntityId;
  const seller = sameScope ? scope.legalEntityId : undefined;
  const inScope = (rows: readonly ScopedRow[]): boolean =>
    rows.every(({ legalEntityId, tenantId }) => tenantId === scope.tenantId && legalEntityId === seller);
  const rulesWhere = Effect.fn('TaxRuleStaffSource.rules')(function* rulesWhere(
    legalEntityId: string,
    selection: SQL | undefined,
    limit: number | undefined,
  ) {
    const statement = transaction
      .select({
        legalEntityId: taxRules.legalEntityId,
        stableCode: taxRules.stableCode,
        taxRuleId: taxRules.taxRuleId,
        tenantId: taxRules.tenantId,
      })
      .from(taxRules)
      .where(and(eq(taxRules.tenantId, scope.tenantId), eq(taxRules.legalEntityId, legalEntityId), selection))
      .orderBy(asc(taxRules.taxRuleId));
    return yield* query(limit === undefined ? statement : statement.limit(limit));
  });
  const statesWhere = Effect.fn('TaxRuleStaffSource.states')(function* statesWhere(
    selection: SQL | undefined,
    limit?: number,
  ) {
    if (seller === undefined) {
      return yield* unavailable();
    }
    const rules = yield* rulesWhere(seller, selection, limit);
    if (!inScope(rules)) {
      return yield* unavailable();
    }
    if (!EffectArray.isReadonlyArrayNonEmpty(rules)) {
      return [];
    }
    const revisions = yield* query(
      transaction
        .select({
          corrected: sql<boolean>`exists (select 1 from ${taxRuleCorrections} where ${taxRuleCorrections.tenantId} = ${taxRuleRevisions.tenantId} and ${taxRuleCorrections.legalEntityId} = ${taxRuleRevisions.legalEntityId} and ${taxRuleCorrections.wrongRevisionId} = ${taxRuleRevisions.taxRuleRevisionId})`,
          legalEntityId: taxRuleRevisions.legalEntityId,
          ratePercent: taxRuleRevisions.ratePercent,
          revisionNumber: taxRuleRevisions.revisionNumber,
          taxClassificationCode: taxRuleRevisions.taxClassificationCode,
          taxRuleId: taxRuleRevisions.taxRuleId,
          taxRuleRevisionId: taxRuleRevisions.taxRuleRevisionId,
          tenantId: taxRuleRevisions.tenantId,
        })
        .from(taxRuleRevisions)
        .where(
          and(
            eq(taxRuleRevisions.tenantId, scope.tenantId),
            eq(taxRuleRevisions.legalEntityId, seller),
            inArray(
              taxRuleRevisions.taxRuleId,
              rules.map(({ taxRuleId }) => taxRuleId),
            ),
          ),
        )
        .orderBy(asc(taxRuleRevisions.taxRuleId), asc(taxRuleRevisions.revisionNumber)),
    );
    if (!inScope(revisions)) {
      return yield* unavailable();
    }
    const byRule = Map.groupBy(revisions, ({ taxRuleId }) => taxRuleId);
    return rules.map((rule): TaxRuleStaffState => ({
      legalEntityId: rule.legalEntityId,
      revisions: (byRule.get(rule.taxRuleId) ?? []).map(
        ({ corrected, ratePercent, revisionNumber, taxClassificationCode, taxRuleRevisionId }) => ({
          corrected,
          ratePercent,
          revisionNumber,
          taxClassificationCode,
          taxRuleRevisionId,
        }),
      ),
      stableCode: rule.stableCode,
      taxRuleId: rule.taxRuleId,
    }));
  });
  const ruleOfRevision: TaxRuleStaffSource['ruleOfRevision'] = (revisionId) =>
    seller === undefined
      ? Effect.fail(unavailable())
      : query(
          transaction
            .select({ taxRuleId: taxRuleRevisions.taxRuleId })
            .from(taxRuleRevisions)
            .where(
              and(
                eq(taxRuleRevisions.tenantId, scope.tenantId),
                eq(taxRuleRevisions.legalEntityId, seller),
                eq(taxRuleRevisions.taxRuleRevisionId, revisionId),
              ),
            )
            .limit(1),
        ).pipe(Effect.map((rows) => Option.map(EffectArray.head(rows), ({ taxRuleId }) => taxRuleId)));
  const source: TaxRuleStaffSource = {
    page: (after, limit) => statesWhere(after === undefined ? undefined : gt(taxRules.taxRuleId, after), limit),
    ruleOfRevision,
    states: (taxRuleIds) => statesWhere(inArray(taxRules.taxRuleId, [...taxRuleIds])),
  };
  return Object.freeze(source);
};

/** Writes the staff entries of changed Tax Rules in the business transaction of the change. */
export interface TaxRuleStaffIndexer {
  /** Writes the entry of the Tax Rule from its current state. */
  readonly rule: (taxRuleId: string) => Effect.Effect<void, PersistenceUnavailable>;
  /** Writes the entry of the Tax Rule a revision belongs to. */
  readonly ruleOfRevision: (revisionId: string) => Effect.Effect<void, PersistenceUnavailable>;
}

/** What the indexer of one business transaction writes with: its owner state, its staff writer and its scope. */
export interface TaxRuleStaffIndexerInput {
  readonly scope: OperationalScope;
  readonly source: TaxRuleStaffSource;
  /** The Core staff writer bound to the same business transaction, resolved only when an indexed fact changes. */
  readonly writer: Effect.Effect<CoreSearchStaffWriterService, { readonly _tag: string }>;
}

/**
 * The indexer of one business transaction. A staff write that fails fails the owner's change, so
 * the Tax Rule and its entry commit or roll back together.
 */
export const taxRuleStaffIndexerForTransaction = ({
  scope,
  source,
  writer,
}: TaxRuleStaffIndexerInput): TaxRuleStaffIndexer => {
  const rule: TaxRuleStaffIndexer['rule'] = Effect.fn('TaxRuleStaffIndexer.rule')(function* indexRule(taxRuleId) {
    const states = yield* source.states([taxRuleId]);
    const [state] = states;
    if (state === undefined || states.length !== 1) {
      return yield* unavailable();
    }
    return yield* writer.pipe(
      Effect.flatMap((service) =>
        upsertTaxRulesStaffIndexEntry(taxRuleStaffIndexEntry(state), scope).pipe(
          Effect.provideContext(Context.make(CoreSearchStaffWriter, service)),
        ),
      ),
      Effect.mapError((cause) => unavailable(cause)),
      Effect.asVoid,
    );
  });
  const ruleOfRevision: TaxRuleStaffIndexer['ruleOfRevision'] = (revisionId) =>
    source.ruleOfRevision(revisionId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(unavailable()),
          onSome: rule,
        }),
      ),
    );
  return Object.freeze({ rule, ruleOfRevision });
};

/**
 * Opens one short owner transaction in `scope` (row security installs its Tenant and, for a seller,
 * its Legal Entity), runs `body` with the owner state of that transaction and the Core staff writer
 * bound to it (`CoreSearchStaffWriter`), and commits when it succeeds.
 */
export type TaxRuleStaffTransactions = <Value>(
  scope: OperationalScope,
  body: (source: TaxRuleStaffSource) => Effect.Effect<Value, PersistenceUnavailable, CoreSearchStaffWriter>,
) => Effect.Effect<Value, PersistenceUnavailable>;

/**
 * Runs `body` in an open owner transaction with its owner state and the Core staff writer of the
 * deployment bound to the same transaction.
 */
export const inTaxRuleStaffOwnerTransaction = Effect.fn('TaxRuleStaffIndex.inOwnerTransaction')(
  function* inTaxRuleStaffOwnerTransaction<Value, Failure>(
    transaction: ScopedTransaction,
    scope: OperationalScope,
    body: (source: TaxRuleStaffSource) => Effect.Effect<Value, Failure, CoreSearchStaffWriter>,
  ) {
    const writers = yield* CoreSearchStaffWriters;
    const writer = yield* writers.forTransaction(transaction).pipe(Effect.mapError((cause) => unavailable(cause)));
    return yield* body(taxRuleStaffSourceForTransaction(transaction, scope)).pipe(
      Effect.provideContext(Context.make(CoreSearchStaffWriter, writer)),
    );
  },
);

/** Tax Rules backfilled per short seller transaction; bounds every rebuild statement and transaction. */
export const TAX_RULE_STAFF_REBUILD_PAGE_SIZE = 100;

/** Runs one Core staff writer operation in its own short owner transaction of `scope`. */
const inWriterTransaction = <Value, Failure>(
  transactions: TaxRuleStaffTransactions,
  scope: OperationalScope,
  operation: Effect.Effect<Value, Failure, CoreSearchStaffWriter>,
): Effect.Effect<Value, PersistenceUnavailable> =>
  transactions(scope, () => operation.pipe(Effect.mapError((cause) => unavailable(cause))));

/**
 * Backfills every Tax Rule of one seller into the rebuild epoch: keyset pages in rule id order,
 * each read and written in its own short seller transaction, until a page comes back short.
 */
const backfillSeller = (
  transactions: TaxRuleStaffTransactions,
  scope: OperationalScope,
  rebuildEpoch: string,
  after?: string,
): Effect.Effect<void, PersistenceUnavailable> =>
  transactions(scope, (source) =>
    source
      .page(after, TAX_RULE_STAFF_REBUILD_PAGE_SIZE)
      .pipe(
        Effect.tap((states) =>
          Effect.forEach(
            states,
            (state) => backfillTaxRulesStaffIndexEntry(taxRuleStaffIndexEntry(state), rebuildEpoch, scope),
            { concurrency: 1, discard: true },
          ).pipe(Effect.mapError((cause) => unavailable(cause))),
        ),
      ),
  ).pipe(
    Effect.flatMap((states) => {
      const last = states.at(-1);
      return states.length < TAX_RULE_STAFF_REBUILD_PAGE_SIZE || last === undefined
        ? Effect.void
        : backfillSeller(transactions, scope, rebuildEpoch, last.taxRuleId);
    }),
  );

/**
 * Rebuilds the Tax Rule unit from fresh owner reads. It commits a new unit epoch first; live
 * changes of Tax Rules reach both epochs from then on. It then backfills every Tax Rule of every
 * Selling Legal Entity of the Tenant (Core's company list of the Tenant, never a caller's list)
 * into that epoch in short seller transactions, and finally serves it by compare-and-set on the
 * serving and the rebuilt epoch in a transaction of its own. A failed page, a row of another scope
 * or a lost compare-and-set fails the rebuild before the flip: the serving epoch stays served.
 */
export const rebuildTaxRuleStaffIndex = Effect.fn('TaxRuleStaffIndex.rebuild')(function* rebuildTaxRuleStaffIndex(
  transactions: TaxRuleStaffTransactions,
  tenantScope: OperationalScope,
) {
  // Opening and serving an epoch affect every Legal Entity of the unit: a tenant-wide scope only.
  if (tenantScope.legalEntityId !== undefined) {
    return yield* unavailable();
  }
  const { buildingEpoch, servingEpoch } = yield* inWriterTransaction(
    transactions,
    tenantScope,
    beginTaxRulesStaffIndexRebuild(tenantScope),
  );
  // `begin` always answers the epoch it opened; without one there is nothing to rebuild into.
  if (buildingEpoch === undefined) {
    return yield* unavailable();
  }
  const candidates = yield* LegalEntityCandidates;
  const sellers = yield* candidates.listCandidateIds(tenantScope).pipe(Effect.mapError((cause) => unavailable(cause)));
  yield* Effect.forEach(
    sellers,
    (legalEntityId) => backfillSeller(transactions, { ...tenantScope, legalEntityId }, buildingEpoch),
    { concurrency: 1, discard: true },
  );
  return yield* inWriterTransaction(
    transactions,
    tenantScope,
    flipTaxRulesStaffIndexRebuild(servingEpoch, buildingEpoch, tenantScope),
  );
});
