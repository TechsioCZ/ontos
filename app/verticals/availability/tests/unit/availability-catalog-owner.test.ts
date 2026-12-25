import type { CallOutcome } from '@app/core-runtime/sdk';
import {
  SelectionStockMeaningAnswerSchema,
  SelectionStockMeaningItemSchema,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { SelectionStockMeaningAnswer } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { Effect, Match, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityOwnerAttestation } from '../../shared/domain/availability-owner-attestation.ts';
import {
  availabilityCatalogOwnerService,
  stockMeaningsForSet,
} from '../../src/services/availability-catalog-owner.service.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';

type Response = Exclude<SelectionStockMeaningAnswer, { readonly outcome: 'NOT_FOUND' | 'UNAVAILABLE' }>;

const { subject, useBoundary } = makeCurrentnessInput(['3'], '2');
const scope = {
  authBindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  authContextRef: 'session:test',
  authMethod: 'session' as const,
  correlationId: 'availability-catalog-test',
  principalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  tenantId: subject.selection.productRef.tenantId,
};
const question = { scope, subject, useBoundary };
const meaning = { id: 'catalog-variant:variant-1', kind: 'PRODUCT_VARIANT' as const };
const stated: Response = Schema.decodeUnknownSync(SelectionStockMeaningAnswerSchema.members[0])({
  assessedAt: useBoundary.requiredAt,
  exactSelectionMeaning: meaning,
  outcome: 'STATED',
  sourceRevisionRefs: ['commerce.catalog.variant:variant-1@5'],
});

const answering = (outcome: CallOutcome<Response>) => {
  const asked: unknown[] = [];
  const owner = availabilityCatalogOwnerService((request) => {
    asked.push(request);
    return Effect.succeed(outcome);
  });
  return { asked, owner };
};
const ok = (value: Response) => answering({ _tag: 'Ok', value });

/** What one attestation says: its evidence, or why the owner does not hold it Current. */
const said = (attestation: AvailabilityOwnerAttestation) =>
  Match.value(attestation).pipe(
    Match.tag('CURRENT', ({ materialEvidence }) => materialEvidence),
    Match.tag('NOT_CURRENT', ({ reason }) => reason),
    Match.exhaustive,
  );

it.effect('asks Catalog for the exact Selection, Unit and Quantity each time and attests its revisions', () =>
  Effect.gen(function* statedMeaning() {
    const { asked, owner } = ok(stated);
    expect(yield* owner.resolveStockMeaning({ subject })).toEqual(meaning);
    const attestation = yield* owner.attest(question);
    expect(attestation).toMatchObject({ exactSelectionMeaning: meaning });
    expect(said(attestation)).toEqual({
      businessAt: useBoundary.requiredAt,
      contractRef: 'commerce.catalog.api.selection-stock-meaning@1',
      evidenceRef: meaning.id,
      invalidationConditions: ['CATALOG_SELECTION_CHANGED', 'CATALOG_UNIT_RULE_CHANGED'],
      observedAt: useBoundary.requiredAt,
      owner: 'CATALOG',
      sourceRevisionRefs: ['commerce.catalog.variant:variant-1@5'],
      validFrom: useBoundary.requiredAt,
    });
    const request = {
      amount: subject.quantity.amount,
      selection: subject.selection,
      unitRef: subject.quantity.unitRef,
    };
    expect(asked).toEqual([request, request]);
  }),
);

it.effect('never turns a Catalog refusal into a meaning or a stock fact', () =>
  Effect.gen(function* refusals() {
    for (const outcome of [
      'MEANING_NOT_PUBLISHED',
      'QUANTITY_NOT_SUPPORTED',
      'SELECTION_NOT_CURRENT',
      'UNIT_NOT_SUPPORTED',
    ] as const) {
      const { owner } = ok({ outcome });
      const refused = yield* owner.resolveStockMeaning({ subject }).pipe(Effect.flip);
      expect(Schema.is(AvailabilityOwnerEvidenceUnverifiable)(refused)).toBe(true);
      expect(said(yield* owner.attest(question))).toBe(`CATALOG_${outcome}`);
    }
  }),
);

it.effect('keeps an unverifiable Catalog apart from an unavailable one', () =>
  Effect.gen(function* failures() {
    const unverifiable = Schema.is(AvailabilityOwnerEvidenceUnverifiable);
    const unavailable = Schema.is(AvailabilityOwnerEvidenceUnavailable);
    const cases: readonly (readonly [CallOutcome<Response>, (failure: AvailabilityOwnerFailure) => boolean])[] = [
      [{ _tag: 'Ok', value: { outcome: 'UNVERIFIABLE' } }, unverifiable],
      [{ _tag: 'NotFound', reason: 'controlled' }, unverifiable],
      [{ _tag: 'Unavailable', reason: 'controlled', retryable: true }, unavailable],
      [{ _tag: 'Forbidden', reason: 'controlled' }, unavailable],
    ];
    for (const [outcome, isExpected] of cases) {
      const { owner } = answering(outcome);
      expect(isExpected(yield* owner.resolveStockMeaning({ subject }).pipe(Effect.flip))).toBe(true);
      expect(isExpected(yield* owner.attest(question).pipe(Effect.flip))).toBe(true);
    }
  }),
);

it.effect('puts the items of a set in one read and hands each what Catalog says of it', () =>
  Effect.gen(function* wholeSet() {
    const items = ['1', '2', '3', '4'].map((amount) =>
      Schema.decodeUnknownSync(Schema.toType(SelectionStockMeaningItemSchema))({
        amount,
        selection: subject.selection,
        unitRef: subject.quantity.unitRef,
      }),
    );
    const stating = new Map<string, SelectionStockMeaningAnswer>([
      ['1', stated],
      ['2', { outcome: 'NOT_FOUND' }],
      ['3', { outcome: 'UNAVAILABLE' }],
      ['4', { outcome: 'UNIT_NOT_SUPPORTED' }],
    ]);
    const asked: (readonly string[])[] = [];
    const answers = yield* stockMeaningsForSet(({ items: together }) =>
      Effect.sync(() => {
        asked.push(together.map(({ amount }) => amount));
        return {
          _tag: 'Ok' as const,
          value: { answers: together.flatMap(({ amount }) => stating.get(amount) ?? []) },
        };
      }),
    )(items);
    expect(asked).toEqual([['1', '2', '3', '4']]);
    // Each reads as a call that asked for the item alone: absent, down, or Catalog's own refusal.
    expect(answers.map(Result.getOrThrow)).toMatchObject([
      { _tag: 'Ok', value: stated },
      { _tag: 'NotFound' },
      { _tag: 'Unavailable', retryable: true },
      { _tag: 'Ok', value: { outcome: 'UNIT_NOT_SUPPORTED' } },
    ]);
  }),
);
