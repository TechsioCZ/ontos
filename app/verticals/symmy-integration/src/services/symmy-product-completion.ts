import { Effect, Option, Predicate, References } from 'effect';

import type {
  SymmyExecutionJob,
  SymmyExecutionEffectState,
  SymmyExecutionOutcome,
  SymmyPinnedEffect,
} from '../../shared/domain/symmy-job-execution.ts';
import { symmyRequestItemKey } from '../persistence/symmy-job-execution-store.ts';
import { priceOperation } from '../persistence/symmy-price-list-plan.ts';
import { createProductOperation } from '../persistence/symmy-product-plan.ts';

type CommittedStates = ReadonlyMap<string, SymmyExecutionJob['effects'][number]>;

const noValues = (): string[] => [];
const newRow = () => ({
  accepted: true,
  bases: 0,
  changedPrices: 0,
  creates: 0,
  groups: noValues(),
  priceRecords: noValues(),
  prices: 0,
  product: Option.none<string>(),
  source: Option.none<string>(),
});

type Row = ReturnType<typeof newRow>;
/** Each part with its length before it, so two different sources never share a key whatever their ids contain. */
const sourceKey = (parts: readonly string[]) => parts.map((part) => `${part.length}:${part}`).join('');
const addCreation = (row: Row, { effect: { intent, ref }, ownerReceipt }: SymmyExecutionEffectState) => {
  if (ref.operation.entrypointKey !== createProductOperation.entrypointKey) {
    return;
  }
  const correlation = Predicate.isTagged(intent, 'CatalogCreateProduct') ? intent.payload.sourceCorrelation : undefined;
  if (correlation !== undefined) {
    const { issuerId, recordId, recordNamespace, routeScope } = correlation;
    row.source = Option.some(sourceKey([issuerId, routeScope, recordNamespace, recordId]));
  }
  const receipt = Option.getOrUndefined(ownerReceipt ?? Option.none());
  if (Predicate.isTagged(receipt, 'ProductCreated')) {
    row.product = Option.some(receipt.productRef.resourceId);
  }
};

/** A row names at most a handful of prices, so a list holds its distinct ones without a Set for every row. */
const addDistinct = (values: string[], value: string) => {
  if (!values.includes(value)) {
    values.push(value);
  }
};

const addPrice = (row: Row, key: string, { intent, ref }: SymmyPinnedEffect, outcome: SymmyExecutionOutcome) => {
  row.prices += 1;
  if (
    ref.operation.entrypointKey !== priceOperation.entrypointKey ||
    !Predicate.isTagged(intent, 'CatalogProductDependentEffect') ||
    !Predicate.isTagged(intent.request, 'DefinePrice')
  ) {
    return;
  }
  const { parent, request, variantParent } = intent;
  if (parent.itemKey !== key || parent.effectKey !== 'product-create' || variantParent !== undefined) {
    return;
  }
  const { identityKey, sourceAssertion } = request.payload;
  addDistinct(row.priceRecords, sourceAssertion.sourceRecord.sourceRecordRef);
  if (identityKey.priceGroupSelector.kind === 'NO_GROUP') {
    row.bases += 1;
  } else {
    addDistinct(row.groups, identityKey.priceGroupSelector.priceGroupRef.resourceId);
  }
  if (outcome.status === 'accepted_change') {
    row.changedPrices += 1;
  }
};

const accepted = (outcome: SymmyExecutionOutcome, effect: SymmyPinnedEffect) =>
  (outcome.status === 'accepted_change' || outcome.status === 'accepted_no_change' || outcome.status === 'duplicate') &&
  outcome.effectId === effect.ref.effectId &&
  outcome.owner === effect.ref.operation.moduleId;

/** How far the best row of one source got; each step includes the one before it. */
const ACCEPTED = 0;
const FOUR_PRICES = 1;
const FOUR_CHANGED_PRICES = 2;
const progressOf = ({ bases, changedPrices, groups, priceRecords, prices }: Row) => {
  if (prices !== 4 || priceRecords.length !== 4 || bases !== 1 || groups.length !== 3) {
    return ACCEPTED;
  }
  return changedPrices === 4 ? FOUR_CHANGED_PRICES : FOUR_PRICES;
};
const countFrom = (best: ReadonlyMap<string, number>, least: number) => {
  let count = 0;
  for (const progress of best.values()) {
    count += progress >= least ? 1 : 0;
  }
  return count;
};

const summarize = (rows: ReadonlyMap<string, Row>) => {
  // Deduplicate only within this job. Never assemble four prices from different rows. Compact refreshes can omit
  // creation receipts; report only the observed Catalog subset, not an inferred one-to-one mapping from sources.
  const sources = new Map<string, number>();
  const products = new Map<string, number>();
  let acceptedRows = 0;
  for (const row of rows.values()) {
    if (!row.accepted || row.creates !== 1 || Option.isNone(row.source)) {
      continue;
    }
    acceptedRows += 1;
    const progress = progressOf(row);
    const source = row.source.value;
    sources.set(source, Math.max(progress, sources.get(source) ?? ACCEPTED));
    if (Option.isSome(row.product)) {
      const product = row.product.value;
      products.set(product, Math.max(progress, products.get(product) ?? ACCEPTED));
    }
  }
  return {
    acceptedRows,
    distinctAcceptedCatalogProductsWithReceiptAndFourAcceptedPricesInJob: countFrom(products, FOUR_PRICES),
    distinctAcceptedCatalogProductsWithReceiptInJob: products.size,
    distinctAcceptedSourcesInJob: sources.size,
    distinctAcceptedSourcesWithFourAcceptedPricesInJob: countFrom(sources, FOUR_PRICES),
    distinctAcceptedSourcesWithFourChangedPricesInJob: countFrom(sources, FOUR_CHANGED_PRICES),
    event: 'symmy.products.job_terminal',
    persistedPriceReadback: 'unavailable',
    terminalJobs: 1,
    terminalRows: rows.size,
  };
};

/**
 * One terminal ledger transition per job (not request). Settlements require an exclusive, still-valid claim. If another
 * delivery settled even one initially open effect, this delivery cannot prove it closed the job. Prefer a missed sample
 * to double credit. A crash after commit can also lose a sample; this isn't an accounting ledger.
 */
const counts = (before: SymmyExecutionJob, saved: CommittedStates, settlements: number) => {
  if (
    settlements === 0 ||
    before.effects.length !== saved.size ||
    before.routeKey !== 'productsBatch' ||
    before.effects.reduce((n, initial) => n + (initial.state === 'settled' ? 0 : 1), 0) !== settlements
  ) {
    return null;
  }
  const rows = new Map<string, Row>();
  for (const item of before.plan.items) {
    const key = symmyRequestItemKey(item.itemKey);
    const row = rows.get(key) ?? newRow();
    rows.set(key, row);
    if ((item.unsupportedBranches?.length ?? 0) > 0) {
      row.accepted = false;
    }
    for (const effect of item.effects) {
      const state = saved.get(effect.ref.effectId);
      if (state?.state !== 'settled' || Option.isNone(state.outcome)) {
        return null;
      }
      const outcome = state.outcome.value;
      row.accepted &&= accepted(outcome, effect);
      if (effect.effectKey === 'product-create') {
        row.creates += 1;
        if (item.itemKey === key) {
          addCreation(row, state);
        }
      } else if (effect.effectKey === 'price-define') {
        addPrice(row, key, effect, outcome);
      }
    }
  }
  return summarize(rows);
};

export const observeProductCompletion = (before: SymmyExecutionJob, saved: CommittedStates, settlements: number) =>
  Effect.suspend(() => {
    const summary = counts(before, saved, settlements);
    return summary === null
      ? Effect.void
      : Effect.logInfo(summary).pipe(
          Effect.updateService(References.CurrentLogAnnotations, () => ({})),
          Effect.updateService(References.CurrentLogSpans, () => []),
        );
  }).pipe(Effect.ignoreCause);
