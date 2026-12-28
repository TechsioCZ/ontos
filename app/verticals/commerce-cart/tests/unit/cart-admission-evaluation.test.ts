import type { CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import type { CartHeldSelection } from '@app/commerce-cart-contracts/domain/cart-draft';
import type { CartOwnerVerdict } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { cartVerdictLine } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import {
  CatalogSelectionRevisionSchema,
  CatalogSelectionSchema,
  ProductUnitRefSchema,
} from '@app/catalog-selection-contracts';
import { CartAdditionSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { assessCatalogPreparation, projectCartChange } from '../../src/services/cart-candidate.ts';
import type { CartChange, ProjectedOccurrence } from '../../src/services/cart-candidate.ts';
import { decideAdmission, decideCartReadiness, evaluateCandidate } from '../../src/services/cart-evaluation.ts';
import {
  additionOf,
  answered,
  approvingPorts,
  contextRef,
  guestScope,
  occurrenceId,
  packagedSetSelection,
  productId,
  pricedTermsOf,
  readyAnswer,
  selectionOf,
  tenantId,
  unavailableAnswer,
  unitRef,
  variantId,
  verdict,
} from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';

/*
 * E29 #1946, #1947, #1948, #1949, #1951, #1955, #1956: what a change needs before it is written and what continuing
 * needs afterwards. The owners are scripted ports: every test states what each owner answered, so an unavailable
 * owner, a known refusal and a success are never confused.
 */

const ids = () => {
  let next = 100;
  return () => {
    const id = occurrenceId(next);
    next += 1;
    return id;
  };
};
const heldPreparation: NonNullable<CartHeldSelection['preparation']> = {
  changed: true,
  equivalentSelectionKey: 'eq',
  notice: 'ROUNDED',
  ownerRevision: 'owner-rev-1',
  purpose: 'CART_VALIDATION',
  requestedAmount: '2.537',
  resultingAmount: '2.54',
  rounding: 'UP',
  step: '0.01',
  unitRef,
  unitRuleRevision: 3,
};
const held = (n: number, amount: string, preparation?: CartHeldSelection['preparation']): CartHeldSelection => {
  const entry = {
    originRevisionId: occurrenceId(1),
    quantity: { amount, unitRef },
    selection: selectionOf(n),
    selectionId: occurrenceId(n),
    sourceActionInvocationId: occurrenceId(2),
  };
  return preparation === undefined ? entry : { ...entry, preparation };
};
const projectedOf = (heldEntries: readonly CartHeldSelection[], change: CartChange) => {
  const projection = projectCartChange(heldEntries, change, ids());
  return projection.kind === 'PROJECTED' ? projection.occurrences : [];
};
const evaluate = (
  occurrences: readonly ProjectedOccurrence[],
  overrides: PortOverrides = {},
  prepare: 'ALL' | 'MATERIAL' = 'MATERIAL',
) =>
  evaluateCandidate(approvingPorts(overrides), {
    candidateMaterial: '{}',
    contextRef,
    occurrences,
    prepare,
    scope: guestScope,
  });
const subjectOf = (n: number, amount: string): ProjectedOccurrence => ({
  material: true,
  occurrenceId: occurrenceId(n),
  requested: { amount, unitRef },
  selection: selectionOf(n),
});
const tupleOf = (occurrences: readonly ProjectedOccurrence[]) =>
  occurrences.map(({ material, occurrenceId: id }) => [id, material]);

it.effect('keeps unrelated occurrence identities and judges only the new one (#1946)', () =>
  Effect.sync(() => {
    const occurrences = projectedOf([held(1, '2')], { additions: [additionOf(2, '1')], kind: 'ADD' });
    expect(tupleOf(occurrences)).toEqual([
      [occurrenceId(1), false],
      [occurrenceId(100), true],
    ]);
  }),
);

it.effect('merges an unambiguous repeated addition into one new occurrence at its position (#1927)', () =>
  Effect.sync(() => {
    const occurrences = projectedOf([held(1, '1.5'), held(2, '1')], { additions: [additionOf(1, '1')], kind: 'ADD' });
    expect(occurrences.map(({ occurrenceId: id, requested }) => [id, requested.amount])).toEqual([
      [occurrenceId(100), '2.5'],
      [occurrenceId(2), '1'],
    ]);
  }),
);

it.effect('never merges two independent occurrences of the same selection (#1927)', () =>
  Effect.sync(() => {
    const occurrences = projectedOf([held(1, '1')], {
      additions: [additionOf(1, '1', 'INDEPENDENT')],
      kind: 'ADD',
    });
    expect(occurrences.map(({ requested }) => requested.amount)).toEqual(['1', '1']);
  }),
);

it.effect('removes exactly the named occurrence and leaves nothing new to judge (#1946)', () =>
  Effect.sync(() => {
    const occurrences = projectedOf([held(1, '1'), held(2, '1')], { kind: 'REMOVE', occurrenceId: occurrenceId(1) });
    expect(tupleOf(occurrences)).toEqual([[occurrenceId(2), false]]);
  }),
);

it.effect('refuses a change or removal of an occurrence the Cart does not hold', () =>
  Effect.sync(() => {
    expect(projectCartChange([held(1, '1')], { kind: 'REMOVE', occurrenceId: occurrenceId(7) }, ids()).kind).toBe(
      'UNKNOWN_OCCURRENCE',
    );
    expect(
      projectCartChange(
        [held(1, '1')],
        { kind: 'CHANGE', occurrenceId: occurrenceId(7), quantity: { amount: '2', unitRef } },
        ids(),
      ).kind,
    ).toBe('UNKNOWN_OCCURRENCE');
  }),
);

it.effect('changes quantity into a new occurrence without touching the others (#1927)', () =>
  Effect.sync(() => {
    const occurrences = projectedOf([held(1, '2'), held(2, '1')], {
      kind: 'CHANGE',
      occurrenceId: occurrenceId(1),
      quantity: { amount: '3', unitRef },
    });
    expect(occurrences.map(({ material, occurrenceId: id, requested }) => [id, material, requested.amount])).toEqual([
      [occurrenceId(100), true, '3'],
      [occurrenceId(2), false, '1'],
    ]);
  }),
);

it.effect('keeps requested and resulting quantity with the owner rule when Catalog normalizes (#1949)', () =>
  Effect.sync(() => {
    const subject = subjectOf(1, '2.537');
    expect(assessCatalogPreparation(subject, readyAnswer(subject.selection, '2.537', '2.54'), tenantId)).toEqual({
      kind: 'PREPARED',
      preparation: { ...heldPreparation, equivalentSelectionKey: `eq:${subject.selection.variantRef.resourceId}` },
    });
  }),
);

it.effect('keeps an exact decimal as it is (#1949)', () =>
  Effect.sync(() => {
    const subject = subjectOf(1, '1.5');
    expect(assessCatalogPreparation(subject, readyAnswer(subject.selection, '1.5'), tenantId)).toMatchObject({
      preparation: { changed: false, requestedAmount: '1.5', resultingAmount: '1.5' },
    });
  }),
);

it.effect('treats a known invalid preparation as a rejection and an unproven one as unverifiable (#1947)', () =>
  Effect.sync(() => {
    const subject = subjectOf(1, '0.5');
    expect(assessCatalogPreparation(subject, { status: 'INVALID' }, tenantId)).toMatchObject({
      verdict: { outcome: 'REJECTED', reason: 'SELECTION_INVALID' },
    });
    expect(assessCatalogPreparation(subject, { status: 'UNVERIFIABLE' }, tenantId)).toMatchObject({
      verdict: { outcome: 'UNVERIFIABLE', reason: 'EVIDENCE_INDETERMINATE' },
    });
    expect(assessCatalogPreparation(subject, { status: 'STALE' }, tenantId)).toMatchObject({
      verdict: { outcome: 'UNVERIFIABLE', reason: 'EVIDENCE_STALE' },
    });
    expect(assessCatalogPreparation(subject, { status: 'UNAVAILABLE' }, tenantId)).toMatchObject({
      verdict: { outcome: 'UNVERIFIABLE', reason: 'OWNER_UNAVAILABLE' },
    });
  }),
);

it.effect('never accepts an answer about another selection, another amount or a foreign Tenant (#1947)', () =>
  Effect.sync(() => {
    const subject = subjectOf(1, '2');
    expect(assessCatalogPreparation(subject, readyAnswer(selectionOf(2), '2'), tenantId)).toMatchObject({
      verdict: { outcome: 'UNVERIFIABLE', reason: 'EVIDENCE_STALE' },
    });
    expect(assessCatalogPreparation(subject, readyAnswer(subject.selection, '3'), tenantId)).toMatchObject({
      verdict: { outcome: 'UNVERIFIABLE' },
    });
    expect(
      assessCatalogPreparation(subject, readyAnswer(subject.selection, '2'), '10000000-0000-4000-8000-0000000000ff'),
    ).toMatchObject({ verdict: { outcome: 'UNVERIFIABLE' } });
  }),
);

it.effect('refuses a resulting amount that is not a positive quantity instead of removing or defaulting it', () =>
  Effect.sync(() => {
    const subject = subjectOf(1, '0.001');
    expect(assessCatalogPreparation(subject, readyAnswer(subject.selection, '0.001', '0'), tenantId)).toMatchObject({
      verdict: { outcome: 'REJECTED', reason: 'QUANTITY_INVALID' },
    });
  }),
);

const decodeRevision = Schema.decodeUnknownSync(CatalogSelectionRevisionSchema);

it.effect('keeps the pinned package revision and Set composition, never the latest (#1948)', () =>
  Effect.sync(() => {
    const selection = packagedSetSelection(1, 5);
    const subject: ProjectedOccurrence = { ...subjectOf(1, '2'), selection };
    const pinnedPackage = selection.packageOption?.contentRevision;
    const pinnedSet = selection.setComposition;
    if (pinnedPackage === undefined || pinnedSet === undefined) {
      throw new Error('fixture must pin a package and a Set composition');
    }
    const answerWith = (packageRevision: number, compositionRevision: number | null) => {
      const reference = decodeRevision({ ...pinnedPackage, revision: packageRevision });
      return readyAnswer(selection, '2', '2', {
        packageRevision:
          compositionRevision === null
            ? { reference }
            : { reference, setComposition: decodeRevision({ ...pinnedSet, revision: compositionRevision }) },
      });
    };
    expect(assessCatalogPreparation(subject, answerWith(1, 5), tenantId).kind).toBe('PREPARED');
    // A newer package content revision, a newer or missing Set composition and a missing package all prove nothing.
    expect(assessCatalogPreparation(subject, answerWith(2, 5), tenantId)).toMatchObject({
      verdict: { outcome: 'UNVERIFIABLE', reason: 'EVIDENCE_STALE' },
    });
    expect(assessCatalogPreparation(subject, answerWith(1, 6), tenantId).kind).toBe('VERDICT');
    expect(assessCatalogPreparation(subject, answerWith(1, null), tenantId).kind).toBe('VERDICT');
    expect(assessCatalogPreparation(subject, readyAnswer(selection, '2'), tenantId).kind).toBe('VERDICT');
  }),
);

it.effect('admits a new occurrence when every owner proves its condition and the whole candidate is priced', () =>
  Effect.gen(function* admitted() {
    const occurrences = projectedOf([], { additions: [additionOf(1, '1.5')], kind: 'ADD' });
    const evaluation = yield* evaluate(occurrences);
    expect(decideAdmission(evaluation, occurrences)).toEqual({ kind: 'ADMITTED' });
    expect(evaluation.preparations.get(occurrences[0]?.occurrenceId ?? '')?.resultingAmount).toBe('1.5');
  }),
);

it.effect('rejects as unverifiable, never as success, when any one required owner is unavailable (#1946)', () =>
  Effect.gen(function* unavailableOwners() {
    const occurrences = projectedOf([], { additions: [additionOf(1, '1')], kind: 'ADD' });
    const cases: readonly PortOverrides[] = [
      { assortment: { decide: unavailableAnswer } },
      { availability: { assess: unavailableAnswer } },
      { quantityResolution: { resolve: unavailableAnswer } },
      { pricing: { evaluate: unavailableAnswer } },
    ];
    const decisions: string[] = [];
    for (const override of cases) {
      const evaluation = yield* evaluate(occurrences, override);
      decisions.push(decideAdmission(evaluation, occurrences).kind);
    }
    expect(decisions).toEqual(['UNVERIFIABLE', 'UNVERIFIABLE', 'UNVERIFIABLE', 'UNVERIFIABLE']);
  }),
);

it.effect('keeps a known refusal distinct from an unverifiable owner', () =>
  Effect.gen(function* refusalVersusOutage() {
    const occurrences = projectedOf([], { additions: [additionOf(1, '1')], kind: 'ADD' });
    const id = occurrences[0]?.occurrenceId ?? '';
    const ports: PortOverrides = {
      assortment: {
        decide: () => Effect.succeed(answered([verdict('ASSORTMENT', id, 'REJECTED', 'NOT_PURCHASABLE')])),
      },
      availability: { assess: unavailableAnswer },
    };
    const decision = decideAdmission(yield* evaluate(occurrences, ports), occurrences);
    expect(decision.kind).toBe('REJECTED');
    expect(decision).toMatchObject({
      verdicts: [
        { outcome: 'REJECTED', owner: 'ASSORTMENT' },
        { outcome: 'UNVERIFIABLE', owner: 'AVAILABILITY' },
      ],
    });
  }),
);

it.effect('does not credit an owner for an occurrence it did not answer for (#1946)', () =>
  Effect.gen(function* wrongOccurrence() {
    const occurrences = projectedOf([], { additions: [additionOf(1, '1')], kind: 'ADD' });
    const ports: PortOverrides = {
      availability: {
        assess: () => Effect.succeed(answered([verdict('AVAILABILITY', occurrenceId(555), 'CURRENT')])),
      },
    };
    expect(decideAdmission(yield* evaluate(occurrences, ports), occurrences)).toMatchObject({
      kind: 'UNVERIFIABLE',
      verdicts: [{ owner: 'AVAILABILITY', reason: 'EVIDENCE_MISSING' }],
    });
  }),
);

it.effect('lets an independent eligible addition through while a held occurrence is out of stock (#1946, #1956)', () =>
  Effect.gen(function* independentAddition() {
    const heldEntry = held(1, '1');
    const occurrences = projectedOf([heldEntry], { additions: [additionOf(2, '1')], kind: 'ADD' });
    const ports: PortOverrides = {
      availability: {
        assess: (request) =>
          Effect.succeed(
            answered(
              request.occurrences.map(({ occurrenceId: id }) =>
                id === heldEntry.selectionId
                  ? verdict('AVAILABILITY', id, 'REJECTED', 'NOT_AVAILABLE')
                  : verdict('AVAILABILITY', id, 'CURRENT'),
              ),
            ),
          ),
      },
    };
    expect(decideAdmission(yield* evaluate(occurrences, ports), occurrences)).toEqual({ kind: 'ADMITTED' });
    // The held occurrence stays unchanged and the Cart still cannot continue: the continue check judges every held
    // occurrence again, as a read does.
    const full = yield* evaluate(occurrences, ports, 'ALL');
    const result = decideCartReadiness({
      authority: { outcome: 'CURRENT', owner: 'PURCHASING_CONTEXT' },
      occurrenceIds: occurrences.map(({ occurrenceId: id }) => id),
      reconfirmation: { kind: 'NOT_REQUIRED' },
      revision: 2,
      status: 'OPEN',
      verdicts: full.verdicts,
    });
    expect(result.state).toBe('NOT_READY');
    expect(result.blockers).toEqual([
      {
        code: 'AVAILABILITY',
        occurrenceId: heldEntry.selectionId,
        outcome: 'REJECTED',
        owner: 'AVAILABILITY',
        reason: 'NOT_AVAILABLE',
      },
    ]);
  }),
);

it.effect('rejects an addition when the whole candidate cannot be priced, however eligible the new occurrence is', () =>
  Effect.gen(function* unpricedCandidate() {
    const occurrences = projectedOf([held(1, '1')], { additions: [additionOf(2, '1')], kind: 'ADD' });
    const evaluation = yield* evaluate(occurrences, { pricing: { evaluate: unavailableAnswer } });
    expect(decideAdmission(evaluation, occurrences).kind).toBe('UNVERIFIABLE');
  }),
);

const readiness = (
  input: Partial<Parameters<typeof decideCartReadiness>[0]> &
    Pick<Parameters<typeof decideCartReadiness>[0], 'occurrenceIds' | 'verdicts'>,
) =>
  decideCartReadiness({
    authority: { outcome: 'CURRENT', owner: 'PURCHASING_CONTEXT' },
    reconfirmation: { kind: 'NOT_REQUIRED' },
    revision: 4,
    status: 'OPEN',
    ...input,
  });
interface PricedPatch {
  readonly coveredOccurrenceIds?: string[];
  readonly currencyCode?: string;
  readonly tax?: 'NOT_ESTABLISHED';
  readonly termsCurrency?: string;
  readonly withoutTerms?: true;
}
const termsOf = (
  patch: PricedPatch,
  request: { readonly occurrences: readonly { readonly occurrenceId: string }[] },
) => {
  if (patch.withoutTerms !== undefined) {
    return {};
  }
  const currency = patch.termsCurrency ?? patch.currencyCode ?? 'CZK';
  return {
    terms: pricedTermsOf(
      request.occurrences.map(({ occurrenceId: id }) => id),
      '100',
      currency,
    ),
  };
};
const pricedWith = (patch: PricedPatch): PortOverrides => ({
  pricing: {
    evaluate: (request) =>
      Effect.succeed({
        coveredOccurrenceIds: patch.coveredOccurrenceIds ?? request.occurrences.map(({ occurrenceId: id }) => id),
        currencyCode: patch.currencyCode ?? 'CZK',
        merchandiseTax: patch.tax ?? 'VERIFIED',
        status: 'PRICED',
        ...termsOf(patch, request),
      }),
  },
});

it.effect('refuses a price that covers another purchase, another currency or unverified merchandise Tax', () =>
  Effect.gen(function* refusedPrices() {
    const occurrences = projectedOf([], { additions: [additionOf(1, '1')], kind: 'ADD' });
    const decide = (overrides: PortOverrides) =>
      evaluate(occurrences, overrides).pipe(Effect.map((evaluation) => decideAdmission(evaluation, occurrences)));
    expect(yield* decide(pricedWith({ coveredOccurrenceIds: [occurrenceId(999)] }))).toMatchObject({
      kind: 'UNVERIFIABLE',
    });
    expect(yield* decide(pricedWith({ currencyCode: 'EUR', termsCurrency: 'CZK' }))).toMatchObject({
      kind: 'REJECTED',
      verdicts: [{ owner: 'PRICING', reason: 'CURRENCY_UNSUPPORTED' }],
    });
    // No currency is assumed beforehand: a candidate priced in EUR throughout is the price Pricing stated.
    expect(yield* decide(pricedWith({ currencyCode: 'EUR', termsCurrency: 'EUR' }))).toEqual({ kind: 'ADMITTED' });
    // The answer's own summary never stands in for the terms: CZK in the answer, EUR in the terms, is one currency too many.
    expect(yield* decide(pricedWith({ termsCurrency: 'EUR' }))).toMatchObject({
      kind: 'REJECTED',
      verdicts: [{ owner: 'PRICING', reason: 'CURRENCY_UNSUPPORTED' }],
    });
    // A price without the terms it rests on prices nothing.
    expect(yield* decide(pricedWith({ withoutTerms: true }))).toMatchObject({
      kind: 'UNVERIFIABLE',
      verdicts: [{ owner: 'PRICING', reason: 'EVIDENCE_MISSING' }],
    });
  }),
);

it.effect(
  'treats merchandise Tax that is not verified as a retryable readiness blocker, not an add refusal (#1958)',
  () =>
    Effect.gen(function* untaxed() {
      const occurrences = projectedOf([], { additions: [additionOf(1, '1')], kind: 'ADD' });
      const evaluation = yield* evaluate(occurrences, pricedWith({ tax: 'NOT_ESTABLISHED' }));
      expect(decideAdmission(evaluation, occurrences)).toEqual({ kind: 'ADMITTED' });
      expect(evaluation.verdicts).toContainEqual({ outcome: 'UNVERIFIABLE', owner: 'TAX', reason: 'EVIDENCE_MISSING' });
      const result = readiness({
        occurrenceIds: occurrences.map(({ occurrenceId: id }) => id),
        verdicts: evaluation.verdicts,
      });
      expect(result.state).toBe('UNVERIFIABLE');
      expect(result.blockers).toMatchObject([{ code: 'TAX', outcome: 'UNVERIFIABLE', owner: 'TAX' }]);
      const eur = yield* evaluate(occurrences, pricedWith({ termsCurrency: 'EUR' }));
      expect(
        readiness({ occurrenceIds: occurrences.map(({ occurrenceId: id }) => id), verdicts: eur.verdicts }).state,
      ).toBe('NOT_READY');
    }),
);

it.effect('never offers an occurrence Catalog could not prepare to the other owners with an invented quantity', () =>
  Effect.gen(function* unpreparable() {
    const occurrences = projectedOf([], { additions: [additionOf(1, '0.5')], kind: 'ADD' });
    const asked: string[] = [];
    const ports: PortOverrides = {
      catalog: { prepare: () => Effect.succeed({ status: 'INVALID' }) },
      pricing: {
        evaluate: () =>
          Effect.sync(() => {
            asked.push('pricing');
            return { status: 'UNAVAILABLE' } as const;
          }),
      },
    };
    expect(decideAdmission(yield* evaluate(occurrences, ports), occurrences).kind).toBe('REJECTED');
    expect(asked).toEqual([]);
  }),
);

it.effect('prepares no quantity for a removal, so no owner is asked about it (#1946)', () =>
  Effect.sync(() => {
    const occurrences = projectedOf([held(1, '1'), held(2, '1')], { kind: 'REMOVE', occurrenceId: occurrenceId(1) });
    expect(occurrences.some(({ material }) => material)).toBe(false);
  }),
);

it.effect('confirms an unchanged held selection and keeps the held preparation (#1951)', () =>
  Effect.gen(function* unchangedHeld() {
    const occurrences = projectedOf([held(1, '2.537', heldPreparation)], { additions: [], kind: 'ADD' });
    const ports: PortOverrides = {
      catalog: { prepare: ({ selection }) => Effect.succeed(readyAnswer(selection, '2.537', '2.54')) },
    };
    const evaluation = yield* evaluate(occurrences, ports, 'ALL');
    expect(evaluation.verdicts.filter(({ owner }) => owner === 'CATALOG')).toEqual([
      { occurrenceId: occurrenceId(1), outcome: 'CURRENT', owner: 'CATALOG' },
    ]);
    expect(evaluation.preparations.get(occurrenceId(1))?.resultingAmount).toBe('2.54');
  }),
);

it.effect('reports a changed Unit rule as a rejection and never overwrites the held request (#1951, #1949)', () =>
  Effect.gen(function* changedUnitRule() {
    const occurrences = projectedOf([held(1, '2.537', heldPreparation)], { additions: [], kind: 'ADD' });
    const ports: PortOverrides = {
      catalog: { prepare: ({ selection }) => Effect.succeed(readyAnswer(selection, '2.537', '2.6')) },
    };
    const evaluation = yield* evaluate(occurrences, ports, 'ALL');
    expect(evaluation.verdicts.find(({ owner }) => owner === 'CATALOG')).toMatchObject({
      outcome: 'REJECTED',
      reason: 'QUANTITY_INVALID',
    });
    expect(occurrences[0]?.requested.amount).toBe('2.537');
    expect(occurrences[0]?.preparation?.resultingAmount).toBe('2.54');
  }),
);

it.effect('keeps a retired selection and an unreachable Catalog apart (#1951)', () =>
  Effect.gen(function* retiredVersusOutage() {
    const occurrences = projectedOf([held(1, '2.537', heldPreparation)], { additions: [], kind: 'ADD' });
    const retired = yield* evaluate(
      occurrences,
      { catalog: { prepare: () => Effect.succeed({ status: 'INVALID' }) } },
      'ALL',
    );
    const outage = yield* evaluate(
      occurrences,
      { catalog: { prepare: () => Effect.succeed({ status: 'UNAVAILABLE' }) } },
      'ALL',
    );
    expect(retired.verdicts.find(({ owner }) => owner === 'CATALOG')).toMatchObject({
      outcome: 'REJECTED',
      reason: 'SELECTION_INVALID',
    });
    expect(outage.verdicts.find(({ owner }) => owner === 'CATALOG')).toMatchObject({
      outcome: 'UNVERIFIABLE',
      reason: 'OWNER_UNAVAILABLE',
    });
  }),
);

const heldReady = Effect.gen(function* heldReadyFixture() {
  const occurrences = projectedOf([held(1, '1')], { additions: [], kind: 'ADD' });
  const evaluation = yield* evaluate(occurrences, {}, 'ALL');
  return { evaluation, occurrenceIds: occurrences.map(({ occurrenceId: id }) => id) };
});

it.effect('is ready only for a non-empty OPEN Cart with every current result (#1956)', () =>
  Effect.gen(function* readyCart() {
    const { evaluation, occurrenceIds } = yield* heldReady;
    expect(readiness({ occurrenceIds, verdicts: evaluation.verdicts })).toEqual({
      blockers: [],
      revision: 4,
      state: 'READY',
    });
  }),
);

it.effect('never makes an empty OPEN or a CLOSED Cart ready (#1956)', () =>
  Effect.sync(() => {
    expect(readiness({ occurrenceIds: [], verdicts: [] }).blockers).toEqual([
      { code: 'EMPTY_CART', outcome: 'REJECTED', reason: 'NOT_PURCHASABLE' },
    ]);
    expect(readiness({ occurrenceIds: [], status: 'CLOSED', verdicts: [] }).state).toBe('NOT_READY');
  }),
);

it.effect('blocks on each required condition on its own and keeps the others visible (#1956)', () =>
  Effect.gen(function* eachCondition() {
    const { evaluation, occurrenceIds } = yield* heldReady;
    const owners = ['CATALOG', 'QUANTITY_RESOLUTION', 'ASSORTMENT', 'AVAILABILITY', 'PRICING', 'TAX'] as const;
    for (const owner of owners) {
      const result = readiness({
        occurrenceIds,
        verdicts: evaluation.verdicts.filter((candidate) => candidate.owner !== owner),
      });
      expect(result.state).toBe('UNVERIFIABLE');
      expect(result.blockers).toHaveLength(1);
      expect(result.blockers[0]).toMatchObject({ outcome: 'UNVERIFIABLE', owner, reason: 'EVIDENCE_MISSING' });
    }
  }),
);

it.effect('is not ready when authority is not current, and unverifiable authority is not a rejection (#1956)', () =>
  Effect.gen(function* authorityStates() {
    const { evaluation, occurrenceIds } = yield* heldReady;
    expect(
      readiness({
        authority: { outcome: 'REJECTED', owner: 'PURCHASING_CONTEXT', reason: 'NOT_AUTHORIZED' },
        occurrenceIds,
        verdicts: evaluation.verdicts,
      }).state,
    ).toBe('NOT_READY');
    expect(
      readiness({
        authority: { outcome: 'UNVERIFIABLE', owner: 'PURCHASING_CONTEXT', reason: 'OWNER_UNAVAILABLE' },
        occurrenceIds,
        verdicts: evaluation.verdicts,
      }).state,
    ).toBe('UNVERIFIABLE');
  }),
);

it.effect('blocks on a price change in either direction and on a comparison Pricing could not make (#1955)', () =>
  Effect.gen(function* priceChanges() {
    const { evaluation, occurrenceIds } = yield* heldReady;
    for (const direction of ['INCREASED', 'DECREASED', 'MIXED']) {
      expect(
        readiness({
          occurrenceIds,
          reconfirmation: { changedOccurrenceIds: occurrenceIds, direction, kind: 'REQUIRED' },
          verdicts: evaluation.verdicts,
        }),
      ).toMatchObject({ blockers: [{ code: 'PRICE_RECONFIRMATION', outcome: 'REJECTED' }], state: 'NOT_READY' });
    }
    expect(
      readiness({ occurrenceIds, reconfirmation: { kind: 'UNVERIFIABLE' }, verdicts: evaluation.verdicts }),
    ).toMatchObject({ blockers: [{ code: 'PRICE_RECONFIRMATION', outcome: 'UNVERIFIABLE' }], state: 'UNVERIFIABLE' });
  }),
);

it.effect('asks nothing of a Payment Term or delivery the customer has not chosen (#1956)', () =>
  Effect.gen(function* noDownstreamChoices() {
    const { evaluation, occurrenceIds } = yield* heldReady;
    expect(readiness({ occurrenceIds, verdicts: evaluation.verdicts }).blockers).toEqual([]);
  }),
);

it.effect('states a refusal to the Storefront as safe lines of the closed vocabularies only (#1946, #1975)', () =>
  Effect.sync(() => {
    expect(cartVerdictLine(verdict('ASSORTMENT', occurrenceId(1), 'REJECTED', 'NOT_PURCHASABLE'))).toBe(
      `ASSORTMENT:REJECTED:NOT_PURCHASABLE:${occurrenceId(1)}`,
    );
    expect(cartVerdictLine({ outcome: 'UNVERIFIABLE', owner: 'PRICING', reason: 'OWNER_UNAVAILABLE' })).toBe(
      'PRICING:UNVERIFIABLE:OWNER_UNAVAILABLE',
    );
  }),
);

const heldTerm = {
  moduleId: 'payment.term-catalog',
  resourceId: 'cccccccc-cccc-4ccc-8ccc-000000000030',
  resourceType: 'payment.term-catalog.payment-term',
  tenantId,
} as const;
const evaluateWithChoice = (overrides: PortOverrides, choices?: CartChoices) =>
  evaluateCandidate(approvingPorts(overrides), {
    candidateMaterial: '{}',
    choices,
    contextRef,
    occurrences: [subjectOf(1, '2')],
    prepare: 'MATERIAL',
    scope: guestScope,
  });
const heldChoiceVerdicts = (verdicts: readonly CartOwnerVerdict[]) =>
  verdicts.filter(({ owner }) => owner === 'PAYMENT_TERMS' || owner === 'PURCHASE_CURRENCY');

it.effect(
  'asks the currency and Payment Term owners only about the choices the candidate holds, and fails closed',
  () =>
    Effect.gen(function* heldChoices() {
      // No held choice: neither owner is asked, so a Cart without choices is judged exactly as before.
      const none = yield* evaluateWithChoice({
        paymentTerms: { verify: () => Effect.die('asked about a Payment Term the candidate does not hold') },
        purchaseCurrency: { verify: () => Effect.die('asked about a currency choice the candidate does not hold') },
      });
      expect(heldChoiceVerdicts(none.verdicts)).toEqual([]);
      // A held Payment Term: both owners are asked and both are current.
      const withTerm = yield* evaluateWithChoice({}, { paymentTerm: heldTerm });
      expect(heldChoiceVerdicts(withTerm.verdicts)).toEqual([
        { outcome: 'CURRENT', owner: 'PURCHASE_CURRENCY' },
        { outcome: 'CURRENT', owner: 'PAYMENT_TERMS' },
      ]);
      // An owner that gives no answer is unverifiable, never a pass; one that refuses is a known refusal.
      const outage = yield* evaluateWithChoice(
        { paymentTerms: { verify: () => Effect.succeed({ status: 'UNAVAILABLE' }) } },
        { paymentTerm: heldTerm },
      );
      expect(heldChoiceVerdicts(outage.verdicts)).toContainEqual({
        outcome: 'UNVERIFIABLE',
        owner: 'PAYMENT_TERMS',
        reason: 'OWNER_UNAVAILABLE',
      });
      const refused = yield* evaluateWithChoice(
        {
          paymentTerms: {
            verify: () =>
              Effect.succeed({
                status: 'ANSWERED',
                verdict: { outcome: 'REJECTED', owner: 'PAYMENT_TERMS', reason: 'MANDATORY_CHOICE_UNRESOLVED' },
              }),
          },
        },
        { paymentTerm: heldTerm },
      );
      expect(decideAdmission(refused, [subjectOf(1, '2')])).toMatchObject({ kind: 'REJECTED' });
      // Another owner's verdict in the slot is evidence missing, not accepted.
      const foreign = yield* evaluateWithChoice(
        {
          purchaseCurrency: {
            verify: () => Effect.succeed({ status: 'ANSWERED', verdict: { outcome: 'CURRENT', owner: 'PRICING' } }),
          },
        },
        { paymentTerm: heldTerm },
      );
      expect(heldChoiceVerdicts(foreign.verdicts)).toContainEqual({
        outcome: 'UNVERIFIABLE',
        owner: 'PURCHASE_CURRENCY',
        reason: 'EVIDENCE_MISSING',
      });
    }),
);

it.effect(
  'hands the Payment Term owner the candidate and the held choice, and no payable amount or price (#1960)',
  () =>
    Effect.gen(function* noPayableAmount() {
      const asked: CandidateRequest[] = [];
      yield* evaluateWithChoice(
        {
          paymentTerms: {
            verify: (request) => {
              asked.push(request);
              return Effect.succeed({ status: 'ANSWERED', verdict: { outcome: 'CURRENT', owner: 'PAYMENT_TERMS' } });
            },
          },
        },
        { paymentTerm: heldTerm },
      );
      expect(asked).toHaveLength(1);
      const [request] = asked;
      expect(request).toBeDefined();
      // The Cart states the exact candidate, its context and the held choice; Payment applicability is asked for the
      // Payment Term, never for an amount to pay: the Cart holds none and sends none, and it sends no Pricing result.
      expect(Object.keys(request ?? {}).toSorted()).toEqual([
        'candidateMaterial',
        'choices',
        'contextRef',
        'occurrences',
        'scope',
      ]);
      expect(JSON.stringify(request)).not.toMatch(/payable|price|total|terms|currencyCode|materialSnapshot/iu);
    }),
);

const resolvedAs = (currencyCode: string): PortOverrides => ({
  purchaseCurrency: {
    verify: () =>
      Effect.succeed({
        currencyCode,
        status: 'ANSWERED',
        verdict: { outcome: 'CURRENT', owner: 'PURCHASE_CURRENCY' },
      }),
  },
});

it.effect('compares the currency the owner resolved with the currency Pricing priced in, assuming none (#1959)', () =>
  Effect.gen(function* currencyAgrees() {
    // Pricing priced in CZK and the owner resolved CZK: current.
    const agreed = yield* evaluateWithChoice(resolvedAs('CZK'), { paymentTerm: heldTerm });
    expect(heldChoiceVerdicts(agreed.verdicts)).toContainEqual({ outcome: 'CURRENT', owner: 'PURCHASE_CURRENCY' });
    // The owner resolved another currency than the one Pricing priced the candidate in: refused, not assumed away.
    const differs = yield* evaluateWithChoice(resolvedAs('EUR'), { paymentTerm: heldTerm });
    expect(heldChoiceVerdicts(differs.verdicts)).toContainEqual({
      outcome: 'REJECTED',
      owner: 'PURCHASE_CURRENCY',
      reason: 'CURRENCY_UNSUPPORTED',
    });
    expect(decideAdmission(differs, [subjectOf(1, '2')])).toMatchObject({ kind: 'REJECTED' });
    // A refusal that was already stated stays the owner's own, and a candidate Pricing priced in EUR agrees with EUR.
    const eur = yield* evaluateCandidate(
      approvingPorts({ ...resolvedAs('EUR'), ...pricedWith({ currencyCode: 'EUR', termsCurrency: 'EUR' }) }),
      {
        candidateMaterial: '{}',
        choices: { paymentTerm: heldTerm },
        contextRef,
        occurrences: [subjectOf(1, '2')],
        prepare: 'MATERIAL',
        scope: guestScope,
      },
    );
    expect(heldChoiceVerdicts(eur.verdicts)).toContainEqual({ outcome: 'CURRENT', owner: 'PURCHASE_CURRENCY' });
  }),
);

/* E29 #1927: when an occurrence keeps its identity and when it gets a new one (the identity is its minted id, nothing else). */
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});
const configured = (choiceValue: string) =>
  Schema.decodeUnknownSync(CatalogSelectionSchema)({
    configuration: {
      choices: [{ choiceKey: 'finish', value: choiceValue }],
      definition: {
        resourceRef: catalogRef('commerce.catalog.configuration-definition', occurrenceId(50)),
        revision: 1,
      },
      productRef: catalogRef('commerce.catalog.product', productId),
      variantRef: catalogRef('commerce.catalog.variant', variantId(7)),
    },
    productRef: catalogRef('commerce.catalog.product', productId),
    variantRef: catalogRef('commerce.catalog.variant', variantId(7)),
  });
const otherUnit = Schema.decodeUnknownSync(ProductUnitRefSchema)(
  catalogRef('commerce.catalog.product-unit', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
);

const holdingOf = (
  n: number,
  selection: CartHeldSelection['selection'],
  amount: string,
  unit = unitRef,
): CartHeldSelection => ({
  originRevisionId: occurrenceId(1),
  quantity: { amount, unitRef: unit },
  selection,
  selectionId: occurrenceId(n),
  sourceActionInvocationId: occurrenceId(2),
});
const projected = projectedOf;
const addOf = (selection: CartHeldSelection['selection'], amount: string, unit = unitRef): CartChange => ({
  additions: [Schema.decodeUnknownSync(CartAdditionSchema)({ quantity: { amount, unitRef: unit }, selection })],
  kind: 'ADD',
});

it('keeps the held identity and gives a new one to an addition of another package revision, composition revision or configuration choice (#1927)', () => {
  const cases: readonly [string, CartHeldSelection['selection'], CartHeldSelection['selection']][] = [
    ['package revision 10 to 8', packagedSetSelection(10, 1), packagedSetSelection(8, 1)],
    ['Set composition revision', packagedSetSelection(1, 1), packagedSetSelection(1, 2)],
    ['configuration choice', configured('matte'), configured('gloss')],
  ];
  for (const [, heldSelection, changed] of cases) {
    const result = projected([holdingOf(1, heldSelection, '1')], addOf(changed, '1'));
    expect(result.map(({ occurrenceId: id }) => id)).toEqual([occurrenceId(1), occurrenceId(100)]);
    expect(result.map(({ material }) => material)).toEqual([false, true]);
  }
  // the same package, composition and configuration is the one occurrence: it merges into a new identity in place
  const same = projected([holdingOf(1, configured('matte'), '1')], addOf(configured('matte'), '2'));
  expect(same.map(({ occurrenceId: id, requested }) => [id, requested.amount])).toEqual([[occurrenceId(100), '3']]);
});

it('gives a changed Quantity, Unit, package, composition or configuration of an occurrence a new identity and leaves the others (#1927)', () => {
  const heldEntries = [holdingOf(1, packagedSetSelection(10, 1), '2'), holdingOf(2, selectionOf(2), '1')];
  const changes: readonly [string, CartChange][] = [
    ['quantity', { kind: 'CHANGE', occurrenceId: occurrenceId(1), quantity: { amount: '3', unitRef } }],
    ['unit', { kind: 'CHANGE', occurrenceId: occurrenceId(1), quantity: { amount: '2', unitRef: otherUnit } }],
    ['package', { kind: 'CHANGE', occurrenceId: occurrenceId(1), selection: packagedSetSelection(8, 1) }],
    ['composition', { kind: 'CHANGE', occurrenceId: occurrenceId(1), selection: packagedSetSelection(10, 2) }],
    ['configuration', { kind: 'CHANGE', occurrenceId: occurrenceId(1), selection: configured('gloss') }],
  ];
  for (const [, change] of changes) {
    const result = projected(heldEntries, change);
    expect(result.map(({ material, occurrenceId: id }) => [id, material])).toEqual([
      [occurrenceId(100), true],
      [occurrenceId(2), false],
    ]);
  }
});

it('adds the same selection in another Unit as a new occurrence and never merges across Units (#1927)', () => {
  const result = projected([holdingOf(1, selectionOf(1), '1')], addOf(selectionOf(1), '1', otherUnit));
  expect(result.map(({ occurrenceId: id }) => id)).toEqual([occurrenceId(1), occurrenceId(100)]);
});

it('gives a re-addition after a removal a new identity, and does not let the position of an occurrence stand for it (#1927)', () => {
  const heldEntries = [holdingOf(1, selectionOf(1), '1'), holdingOf(2, selectionOf(2), '1')];
  const afterRemoval = projected(heldEntries, { kind: 'REMOVE', occurrenceId: occurrenceId(1) });
  expect(afterRemoval.map(({ occurrenceId: id }) => id)).toEqual([occurrenceId(2)]);
  const readded = projectCartChange(
    afterRemoval.map((occurrence) => ({
      originRevisionId: occurrenceId(1),
      quantity: occurrence.requested,
      selection: occurrence.selection,
      selectionId: occurrence.occurrenceId,
      sourceActionInvocationId: occurrenceId(2),
    })),
    { additions: [additionOf(1, '1')], kind: 'ADD' },
    ids(),
  );
  const readdedIds = readded.kind === 'PROJECTED' ? readded.occurrences.map(({ occurrenceId: id }) => id) : [];
  expect(readdedIds).toEqual([occurrenceId(2), occurrenceId(100)]);
  expect(readdedIds).not.toContain(occurrenceId(1));
  // the same held occurrences in another order keep the same identities: the one named is the one changed
  const reordered = projected(
    [heldEntries[1], heldEntries[0]].filter((entry) => entry !== undefined),
    {
      kind: 'CHANGE',
      occurrenceId: occurrenceId(1),
      quantity: { amount: '5', unitRef },
    },
  );
  expect(reordered.map(({ material, occurrenceId: id }) => [id, material])).toEqual([
    [occurrenceId(2), false],
    [occurrenceId(100), true],
  ]);
});
