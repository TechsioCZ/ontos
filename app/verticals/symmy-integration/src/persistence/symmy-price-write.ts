/**
 * What one public price row means for a price Pricing already holds, and the source assertion every Symmy price write
 * states. The ERP is the master: the row is compared with what Pricing holds now, whoever wrote it.
 */
import type { CurrentPriceByIdentity } from '@app/pricing/apis/current-prices-by-identity';
import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import { DateTime, Option } from 'effect';

import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SYMMY_PRICE_BATCH_REASON } from '../../shared/domain/symmy-price-batch.ts';

export type SymmyPriceIdentityKey = CurrentPriceByIdentity['identityKey'];
/** A price Pricing holds under an identity, with its schedule; a price it does not hold has no fact. */
export type SymmyHeldPrice = Exclude<CurrentPriceByIdentity, { readonly outcome: 'ABSENT' }>;
type SymmyHeldRevision = Extract<SymmyHeldPrice, { readonly outcome: 'CURRENT' }>['current'];
type PriceSource = NonNullable<SymmyFixtureExecutionPlan['priceSource']>;
type SourceSystem = NonNullable<SymmyFixtureExecutionPlan['pricingSourceSystem']>;

/** The money of one row as the ERP states it. */
export interface SymmyPriceMoney {
  readonly amount: string;
  readonly amountWithVat?: string;
  readonly currencyCode: string;
  readonly effectiveFrom?: string;
}

const canonicalDecimal = (value: string) =>
  value.includes('.') ? value.replace(/(?<!0)0+$/u, '').replace(/\.$/u, '') : value;

/** Every part of the identity Pricing holds one price under, comparable as one text. */
export const symmyPriceIdentityText = ({
  catalogSelection,
  commercialScope,
  currencyCode,
  priceGroupSelector,
  unitBasis,
}: SymmyPriceIdentityKey): string =>
  [
    catalogSelection.variantRef.resourceId,
    currencyCode,
    commercialScope.channelId,
    commercialScope.marketId,
    commercialScope.sellingLegalEntityId,
    unitBasis.unitRef.resourceId,
    canonicalDecimal(unitBasis.quantity),
    priceGroupSelector.kind === 'PRICE_GROUP' ? priceGroupSelector.priceGroupRef.resourceId : '',
  ]
    .map((part) => `${part.length}:${part}`)
    .join('');

export const findSymmyHeldPrice = (
  prices: readonly CurrentPriceByIdentity[],
  identityKey: SymmyPriceIdentityKey,
): Option.Option<SymmyHeldPrice> => {
  const wanted = symmyPriceIdentityText(identityKey);
  return Option.fromUndefinedOr(
    prices.find(
      (price): price is SymmyHeldPrice =>
        price.outcome !== 'ABSENT' && symmyPriceIdentityText(price.identityKey) === wanted,
    ),
  );
};

const withVatMarker = ';vat=';

/**
 * The reads of a current price do not return the asserted amount with VAT, so the source record version of every
 * write carries it: a later import then knows what the revision was written with.
 */
export const symmyPriceRecordVersion = (version: string, amountWithVat: string | undefined): string =>
  amountWithVat === undefined ? version : `${version}${withVatMarker}${canonicalDecimal(amountWithVat)}`;

/** The amount with VAT this source wrote a revision with; another source's version says nothing about it. */
const heldAmountWithVat = (revision: SymmyHeldRevision, sourceSystem: SourceSystem): string | undefined => {
  const { provenance } = revision;
  if (
    provenance.kind !== 'SOURCE_ASSERTION' ||
    provenance.sourceSystem.ownerModuleId !== sourceSystem.ownerModuleId ||
    provenance.sourceSystem.sourceSystemRef !== sourceSystem.sourceSystemRef
  ) {
    return undefined;
  }
  const at = provenance.sourceRecordVersion.lastIndexOf(withVatMarker);
  return at === -1 ? undefined : provenance.sourceRecordVersion.slice(at + withVatMarker.length);
};

/** The amounts as the source asserts them: the stored canonical price is always the amount without VAT. */
export const symmyOriginalPriceAssertion = (
  money: SymmyPriceMoney,
  unitBasis: SymmyPriceIdentityKey['unitBasis'],
  sourceAuthority: PriceSource['sourceAuthority'],
) => {
  const { amount, amountWithVat, currencyCode } = money;
  return amountWithVat === undefined
    ? {
        originalAssertion: {
          monetaryAmount: { amount, currencyCode },
          monetaryBoundary: 'PRE_TAX' as const,
          unitBasis,
        },
      }
    : {
        originalAssertion: {
          monetaryAmount: { amount: amountWithVat, currencyCode },
          monetaryBoundary: 'TAX_INCLUSIVE' as const,
          unitBasis,
        },
        preTaxNormalization: {
          authority: sourceAuthority,
          normalizedMonetaryAmount: { amount, currencyCode },
        },
      };
};

export interface HeldPriceWriteInput {
  readonly held: SymmyHeldPrice;
  /** The instant of the first admission. */
  readonly importedAt: DateTime.Utc;
  readonly money: SymmyPriceMoney;
  readonly occurrenceId: string;
  readonly priceSource: PriceSource;
  /** The record ref of a price this source never wrote. */
  readonly recordRef: string;
  readonly sourceSystem: SourceSystem;
}

const millis = (instant: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(instant));
const canonicalInstant = (value: string) => DateTime.formatIso(DateTime.makeUnsafe(value));

const startOf = (revision: SymmyHeldRevision) => millis(revision.definition.revision.effectiveFrom);

const sameMoney = (revision: SymmyHeldRevision, input: HeldPriceWriteInput): boolean => {
  const held = heldAmountWithVat(revision, input.sourceSystem);
  const { amount, amountWithVat } = input.money;
  return (
    priceDecimalValuesEqual(revision.definition.revision.monetaryAmount.amount, amount) &&
    (held === undefined || amountWithVat === undefined
      ? held === amountWithVat
      : priceDecimalValuesEqual(held, amountWithVat))
  );
};

/** The record ref a revision was written with by this source, else the one derived for this price. */
const recordRefOf = (revision: SymmyHeldRevision, input: HeldPriceWriteInput): string => {
  const { provenance } = revision;
  return provenance.kind === 'SOURCE_ASSERTION' &&
    provenance.sourceSystem.ownerModuleId === input.sourceSystem.ownerModuleId &&
    provenance.sourceSystem.sourceSystemRef === input.sourceSystem.sourceSystemRef
    ? provenance.sourceRecordRef
    : input.recordRef;
};

interface Assertion {
  readonly effectiveFrom: string;
  readonly lineage:
    | { readonly kind: 'INITIAL' }
    | { readonly correctedSourceAssertionId: string; readonly kind: 'CORRECTION'; readonly reason: string }
    | { readonly kind: 'SUPERSESSION'; readonly reason: string; readonly supersededSourceAssertionId: string };
  readonly recordRef: string;
}

/** A revision without any source assertion leaves nothing to supersede or correct, so the write is its first one. */
const lineageOf = (kind: 'CORRECTION' | 'SUPERSESSION', revision: SymmyHeldRevision): Assertion['lineage'] => {
  const { provenance } = revision;
  if (provenance.kind === 'NO_SOURCE_ASSERTION') {
    return { kind: 'INITIAL' };
  }
  return kind === 'CORRECTION'
    ? { correctedSourceAssertionId: provenance.sourceAssertionId, kind, reason: SYMMY_PRICE_BATCH_REASON }
    : { kind, reason: SYMMY_PRICE_BATCH_REASON, supersededSourceAssertionId: provenance.sourceAssertionId };
};

const sourceAssertionOf = (input: HeldPriceWriteInput, assertion: Assertion) => {
  const { effectiveFrom, lineage, recordRef } = assertion;
  const { held, importedAt, money, occurrenceId, priceSource, sourceSystem } = input;
  return {
    lineage,
    mapping: priceSource.mapping,
    ...symmyOriginalPriceAssertion(money, held.identityKey.unitBasis, priceSource.sourceAuthority),
    sourceAssertionId: occurrenceId,
    sourceAuthority: priceSource.sourceAuthority,
    sourceRecord: {
      sourceChangeCorrelation: occurrenceId,
      sourceRecordRef: recordRef,
      sourceRecordVersion: symmyPriceRecordVersion(occurrenceId, money.amountWithVat),
      sourceSystem,
    },
    timing: {
      importedAt: DateTime.formatIso(importedAt),
      ownerBusinessEffectiveAt: effectiveFrom,
      sourceEffectiveAt: effectiveFrom,
    },
  };
};

const monetaryAmountOf = ({ money }: HeldPriceWriteInput) => ({
  amount: money.amount,
  currencyCode: money.currencyCode,
});

/** Nothing is written: Pricing already holds exactly this, in the revision the plan was compared with. */
const keep = (input: HeldPriceWriteInput, revision: SymmyHeldRevision) => {
  const recordRef = recordRefOf(revision, input);
  return {
    intent: {
      _tag: 'PriceKeep',
      identity: input.held.identityKey,
      mapping: input.priceSource.mapping,
      priceRef: input.held.priceRef,
      revisionId: revision.definition.revision.revisionId,
      sourceRecord: { sourceRecordRef: recordRef, sourceSystem: input.sourceSystem },
    },
    recordRef,
  };
};

const revise = <Payload extends { readonly intent: string }>(
  input: HeldPriceWriteInput,
  recordRef: string,
  payload: Payload,
) => ({
  intent: {
    _tag: 'PriceRevise',
    identity: input.held.identityKey,
    payload: {
      ...payload,
      monetaryAmount: monetaryAmountOf(input),
      priceRef: input.held.priceRef,
      reason: SYMMY_PRICE_BATCH_REASON,
    },
  },
  recordRef,
});

/** The amounts of a revision restated in place: the same period, what the ERP states now. */
const correct = (input: HeldPriceWriteInput, target: SymmyHeldRevision) => {
  const recordRef = recordRefOf(target, input);
  return revise(input, recordRef, {
    expectedScheduleRevision: input.held.scheduleRevision,
    intent: 'CORRECT_REVISION',
    sourceAssertion: sourceAssertionOf(input, {
      effectiveFrom: target.definition.revision.effectiveFrom,
      lineage: lineageOf('CORRECTION', target),
      recordRef,
    }),
    targetRevisionId: target.definition.revision.revisionId,
  });
};

/**
 * An amount for an instant at which the Price holds nothing: it was retired, or only starts later. The new revision
 * supersedes what held last, else the first scheduled one, which stays as it is.
 */
const openWrite = (input: HeldPriceWriteInput, start: string) => {
  const { held } = input;
  const anchor = held.outcome === 'NO_CURRENT' ? (held.previous ?? held.future[0]) : undefined;
  if (anchor === undefined) {
    return Option.none<ReturnType<typeof keep> | ReturnType<typeof revise>>();
  }
  const recordRef = recordRefOf(anchor, input);
  return Option.some(
    revise(input, recordRef, {
      effectiveFrom: start,
      expectedScheduleRevision: held.scheduleRevision,
      intent: 'OPEN_PERIOD',
      sourceAssertion: sourceAssertionOf(input, {
        effectiveFrom: start,
        lineage: lineageOf('SUPERSESSION', anchor),
        recordRef,
      }),
    }),
  );
};

/** A row whose date is ahead: the revision that starts then is kept or restated, otherwise one is scheduled. */
const futureWrite = (input: HeldPriceWriteInput, start: string) => {
  const { held } = input;
  const startMillis = millis(start);
  const revisions = [
    ...(held.outcome === 'NO_CURRENT' && held.previous !== undefined ? [held.previous] : []),
    ...(held.outcome === 'CURRENT' ? [held.current] : []),
    ...held.future,
  ];
  const target = held.future.find((revision) => startOf(revision) === startMillis);
  if (target !== undefined) {
    return Option.some(sameMoney(target, input) ? keep(input, target) : correct(input, target));
  }
  const predecessor = revisions.findLast((revision) => startOf(revision) < startMillis);
  if (predecessor === undefined) {
    return openWrite(input, start);
  }
  const { effectiveTo } = predecessor.effectivePeriod;
  const next = revisions.find((revision) => startOf(revision) > startMillis);
  const recordRef = recordRefOf(predecessor, input);
  return Option.some(
    revise(input, recordRef, {
      effectivePeriod: {
        effectiveFrom: start,
        effectiveTo:
          effectiveTo === null || startMillis < millis(effectiveTo)
            ? effectiveTo
            : (next?.definition.revision.effectiveFrom ?? null),
      },
      expectedScheduleRevision: held.scheduleRevision,
      intent: 'SCHEDULE_REVISION',
      sourceAssertion: sourceAssertionOf(input, {
        effectiveFrom: start,
        lineage: lineageOf('SUPERSESSION', predecessor),
        recordRef,
      }),
    }),
  );
};

/** A row that holds now: the current amount is kept, restated in place or revised from the admission. */
const currentWrite = (input: HeldPriceWriteInput) => {
  const { held, importedAt } = input;
  if (held.outcome !== 'CURRENT') {
    return openWrite(input, DateTime.formatIso(importedAt));
  }
  const { current } = held;
  if (sameMoney(current, input)) {
    return Option.some(keep(input, current));
  }
  // An unchanged amount is no new value, so a changed assertion restates the revision instead.
  if (priceDecimalValuesEqual(current.definition.revision.monetaryAmount.amount, input.money.amount)) {
    return Option.some(correct(input, current));
  }
  const imported = DateTime.formatIso(importedAt);
  const recordRef = recordRefOf(current, input);
  return Option.some(
    revise(input, recordRef, {
      // The source asserts the change at admission; the owner takes it as the instant the new value starts.
      effectiveFrom: imported,
      expectedCurrent: {
        effectivePeriod: current.effectivePeriod,
        priceRef: held.priceRef,
        revision: current.definition.revision.revision,
        revisionId: current.definition.revision.revisionId,
        scheduleRevision: held.scheduleRevision,
      },
      intent: 'VALUE_ONLY_CURRENT',
      sourceAssertion: sourceAssertionOf(input, {
        effectiveFrom: imported,
        lineage: lineageOf('SUPERSESSION', current),
        recordRef,
      }),
    }),
  );
};

/** The one write (or keep) of a held price, or none when Pricing has no way to hold what the row says. */
export const planSymmyHeldPrice = (input: HeldPriceWriteInput) => {
  const { effectiveFrom } = input.money;
  return effectiveFrom !== undefined && millis(effectiveFrom) > DateTime.toEpochMillis(input.importedAt)
    ? futureWrite(input, canonicalInstant(effectiveFrom))
    : currentWrite(input);
};
