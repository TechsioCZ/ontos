import type { CartHeldSelection } from '@app/commerce-cart-contracts/domain/cart-draft';
import { CartBlockerCodeSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartOwnerVerdict } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartAdditionSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import { CatalogSelectionRevisionSchema } from '@app/catalog-selection-contracts';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { projectCartChange } from '../../src/services/cart-candidate.ts';
import type { CartChange, ProjectedOccurrence } from '../../src/services/cart-candidate.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';
import { decideAdmission, decideCartReadiness, evaluateCandidate } from '../../src/services/cart-evaluation.ts';
import {
  additionOf,
  answered,
  approvingPorts,
  contextRef,
  guestScope,
  occurrenceId,
  packagedSetSelection,
  readyAnswer,
  selectionOf,
  unitRef,
  verdict,
} from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';

/*
 * E29 C1 to C7 (#1946 to #1956), the part that the first tests of the lane left open: what the Cart hands each owner
 * after a removal, an edit, a normalization or a Set; that a Set stays one occurrence; and that readiness states a
 * blocker per condition and nothing else. The owners are scripted ports that RECORD what they were asked, so every
 * test states what each owner answered and what the Cart asked it.
 */

const ids = () => {
  let next = 100;
  return () => {
    const id = occurrenceId(next);
    next += 1;
    return id;
  };
};
const held = (n: number, amount: string, selection = selectionOf(n)): CartHeldSelection => ({
  originRevisionId: occurrenceId(1),
  quantity: { amount, unitRef },
  selection,
  selectionId: occurrenceId(n),
  sourceActionInvocationId: occurrenceId(2),
});
const retainedOf = (heldEntries: readonly CartHeldSelection[]): ProjectedOccurrence[] =>
  heldEntries.map(({ quantity, selection, selectionId }) => ({
    material: false,
    occurrenceId: selectionId,
    requested: quantity,
    selection,
  }));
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
const readiness = (occurrenceIds: readonly string[], verdicts: readonly CartOwnerVerdict[]) =>
  decideCartReadiness({
    authority: { outcome: 'CURRENT', owner: 'PURCHASING_CONTEXT' },
    occurrenceIds,
    reconfirmation: { kind: 'NOT_REQUIRED' },
    revision: 4,
    status: 'OPEN',
    verdicts,
  });
const current = (owner: CartOwnerVerdict['owner'], id?: string): CartOwnerVerdict =>
  id === undefined ? { outcome: 'CURRENT', owner } : { occurrenceId: id, outcome: 'CURRENT', owner };

type Asked = { name: string; request: CandidateRequest }[];
const approvingAndRecording =
  (asked: Asked, name: 'ASSORTMENT' | 'AVAILABILITY' | 'QUANTITY_RESOLUTION') => (request: CandidateRequest) =>
    Effect.sync(() => {
      asked.push({ name, request });
      return answered(request.occurrences.map(({ occurrenceId: id }) => current(name, id)));
    });
/** Every owner port records the candidate it was asked about, in the order the owners were asked. */
const recording = (asked: Asked): PortOverrides => ({
  assortment: { decide: approvingAndRecording(asked, 'ASSORTMENT') },
  availability: { assess: approvingAndRecording(asked, 'AVAILABILITY') },
  quantityResolution: { resolve: approvingAndRecording(asked, 'QUANTITY_RESOLUTION') },
});
const amountsOf = (request: CandidateRequest | undefined) =>
  request?.occurrences.map(({ occurrenceId: id, resulting }) => [id, resulting.amount]);

it.effect(
  'asks the owners again about the lines that remain after a removal, never about the removed one (#1946)',
  () =>
    Effect.gen(function* afterRemoval() {
      const remaining = projectedOf([held(1, '1'), held(2, '3')], { kind: 'REMOVE', occurrenceId: occurrenceId(1) });
      const asked: Asked = [];
      const evaluation = yield* evaluate(remaining, recording(asked), 'ALL');
      expect(asked.map(({ name }) => name).toSorted((left, right) => left.localeCompare(right))).toEqual([
        'ASSORTMENT',
        'AVAILABILITY',
        'QUANTITY_RESOLUTION',
      ]);
      for (const { request } of asked) {
        expect(amountsOf(request)).toEqual([[occurrenceId(2), '3']]);
      }
      expect(readiness([occurrenceId(2)], evaluation.verdicts).state).toBe('READY');
    }),
);

it.effect(
  'blocks the Cart that stops meeting a quantity rule and lets the customer remove the line again (#1950, #1946)',
  () =>
    Effect.gen(function* belowMinimum() {
      const heldEntries = [held(1, '1'), held(2, '1')];
      const refuse: PortOverrides = {
        quantityResolution: {
          resolve: (request) =>
            Effect.succeed(
              answered(
                request.occurrences.map(({ occurrenceId: id }) =>
                  id === occurrenceId(2)
                    ? verdict('QUANTITY_RESOLUTION', id, 'REJECTED', 'QUANTITY_RULE_VIOLATED')
                    : verdict('QUANTITY_RESOLUTION', id, 'CURRENT'),
                ),
              ),
            ),
        },
      };
      const same = retainedOf(heldEntries);
      // The read judges every held occurrence again; the line that now violates the rule blocks, the other stays judged.
      const evaluation = yield* evaluate(same, refuse, 'ALL');
      const blocked = readiness(
        same.map(({ occurrenceId: id }) => id),
        evaluation.verdicts,
      );
      expect(blocked.state).toBe('NOT_READY');
      expect(blocked.blockers).toMatchObject([
        { code: 'QUANTITY', occurrenceId: occurrenceId(2), outcome: 'REJECTED', reason: 'QUANTITY_RULE_VIOLATED' },
      ]);
      // The quantity is never corrected for the customer: the held request is what is judged again, unchanged.
      expect(same.map(({ requested }) => requested.amount)).toEqual(['1', '1']);
      // Removing the line that breaks the rule is a removal of exactly that occurrence and leaves a Cart that is ready.
      const removed = projectedOf(heldEntries, { kind: 'REMOVE', occurrenceId: occurrenceId(2) });
      expect(removed.map(({ occurrenceId: id }) => id)).toEqual([occurrenceId(1)]);
      const again = yield* evaluate(removed, refuse, 'ALL');
      expect(readiness([occurrenceId(1)], again.verdicts).state).toBe('READY');
    }),
);

it.effect('judges an edited occurrence by its new amount only: it replaces its own earlier contribution (#1950)', () =>
  Effect.gen(function* edited() {
    const occurrences = projectedOf([held(1, '2'), held(2, '1')], {
      kind: 'CHANGE',
      occurrenceId: occurrenceId(1),
      quantity: { amount: '3', unitRef },
    });
    const asked: Asked = [];
    yield* evaluate(occurrences, recording(asked));
    const quantity = asked.find(({ name }) => name === 'QUANTITY_RESOLUTION')?.request;
    // The old occurrence (2 pieces) is gone and the new one carries 3: there is no 2 + 3 and no 5.
    expect(amountsOf(quantity)).toEqual([
      [occurrenceId(100), '3'],
      [occurrenceId(2), '1'],
    ]);
    expect(quantity?.occurrences.some(({ occurrenceId: id }) => id === occurrenceId(1))).toBe(false);
    // Assortment is asked about the edited line as the new occurrence it has become, not about the old one (#1952).
    const assortment = asked.find(({ name }) => name === 'ASSORTMENT')?.request;
    expect(assortment?.occurrences.map(({ material, occurrenceId: id }) => [id, material])).toEqual([
      [occurrenceId(100), true],
      [occurrenceId(2), false],
    ]);
  }),
);

it.effect(
  'hands the owners the quantity Catalog resulted in, and Catalog is asked before any other owner (#1949, #1954)',
  () =>
    Effect.gen(function* normalized() {
      const occurrences = projectedOf([], { additions: [additionOf(1, '2.537')], kind: 'ADD' });
      const order: string[] = [];
      const pricingSaw: string[][] = [];
      const asked: Asked = [];
      const ports: PortOverrides = {
        ...recording(asked),
        catalog: {
          prepare: ({ amount, selection }) =>
            Effect.sync(() => {
              order.push('CATALOG');
              return readyAnswer(selection, amount, '2.54');
            }),
        },
        pricing: {
          evaluate: (request) =>
            Effect.sync(() => {
              order.push('PRICING');
              pricingSaw.push(
                ...request.occurrences.map(({ requested, resulting }) => [requested.amount, resulting.amount]),
              );
              return { status: 'UNAVAILABLE' } as const;
            }),
        },
      };
      yield* evaluate(occurrences, ports);
      expect(pricingSaw).toEqual([['2.537', '2.54']]);
      for (const name of ['QUANTITY_RESOLUTION', 'AVAILABILITY', 'ASSORTMENT']) {
        const request = asked.find((one) => one.name === name)?.request;
        expect(request?.occurrences.map(({ requested, resulting }) => [requested.amount, resulting.amount])).toEqual([
          ['2.537', '2.54'],
        ]);
      }
      expect(order[0]).toBe('CATALOG');
      expect(order.indexOf('PRICING')).toBeGreaterThan(order.indexOf('CATALOG'));
    }),
);

it.effect(
  'changes a Variant or a Package Option into a new occurrence and leaves the held list untouched (#1947)',
  () =>
    Effect.sync(() => {
      const heldEntries = Object.freeze([held(1, '1'), held(2, '1')]);
      const packaged = packagedSetSelection(1, 5);
      for (const replacement of [selectionOf(3), packaged]) {
        const occurrences = projectedOf(heldEntries, {
          kind: 'CHANGE',
          occurrenceId: occurrenceId(1),
          selection: replacement,
        });
        expect(occurrences.map(({ material, occurrenceId: id }) => [id, material])).toEqual([
          [occurrenceId(100), true],
          [occurrenceId(2), false],
        ]);
        expect(occurrences[0]?.selection).toEqual(replacement);
        expect(occurrences[1]?.selection).toEqual(selectionOf(2));
      }
      // The previous revision is only read: its entries are as they were.
      expect(heldEntries[0]?.selection).toEqual(selectionOf(1));
      expect(heldEntries[0]?.selectionId).toBe(occurrenceId(1));
    }),
);

it.effect(
  'keeps an invalid held selection as it is and replaces it only when the customer asks for another (#1951)',
  () =>
    Effect.gen(function* explicitReplacement() {
      const heldEntries = [held(1, '1'), held(2, '1')];
      const ports: PortOverrides = {
        catalog: {
          prepare: ({ amount, selection }) =>
            Effect.succeed(
              selection.variantRef.resourceId === selectionOf(1).variantRef.resourceId
                ? ({ status: 'INVALID' } as const)
                : readyAnswer(selection, amount),
            ),
        },
      };
      // A read judges the held occurrence 1 again and finds it invalid; it stays in the Cart, it is not replaced.
      const retained = retainedOf(heldEntries);
      const read = yield* evaluate(retained, ports, 'ALL');
      expect(read.verdicts).toContainEqual({
        occurrenceId: occurrenceId(1),
        outcome: 'REJECTED',
        owner: 'CATALOG',
        reason: 'SELECTION_INVALID',
      });
      expect(retained.map(({ occurrenceId: id, selection }) => [id, selection])).toEqual([
        [occurrenceId(1), selectionOf(1)],
        [occurrenceId(2), selectionOf(2)],
      ]);
      // Only the customer's explicit change puts another selection in its place, as a new occurrence that is judged.
      const replaced = projectedOf(heldEntries, {
        kind: 'CHANGE',
        occurrenceId: occurrenceId(1),
        selection: selectionOf(3),
      });
      expect(replaced.map(({ occurrenceId: id, selection }) => [id, selection.variantRef.resourceId])).toEqual([
        [occurrenceId(100), selectionOf(3).variantRef.resourceId],
        [occurrenceId(2), selectionOf(2).variantRef.resourceId],
      ]);
      const evaluation = yield* evaluate(replaced, ports);
      expect(decideAdmission(evaluation, replaced)).toEqual({ kind: 'ADMITTED' });
    }),
);

it.effect('has no Cart addition without an explicit Variant, even for a Product with one Variant (#1947)', () =>
  Effect.sync(() => {
    const withVariant = { quantity: { amount: '1', unitRef }, selection: selectionOf(1) };
    expect(Schema.is(CartAdditionSchema)(withVariant)).toBe(true);
    const { productRef } = selectionOf(1);
    expect(Schema.is(CartAdditionSchema)({ quantity: { amount: '1', unitRef }, selection: { productRef } })).toBe(
      false,
    );
  }),
);

const decodeRevision = Schema.decodeUnknownSync(CatalogSelectionRevisionSchema);
const pinnedSetCatalog = (): NonNullable<PortOverrides['catalog']> => {
  const selection = packagedSetSelection(1, 5);
  const pinnedPackage = selection.packageOption?.contentRevision;
  const pinnedSet = selection.setComposition;
  if (pinnedPackage === undefined || pinnedSet === undefined) {
    throw new Error('fixture must pin a package and a Set composition');
  }
  return {
    prepare: ({ amount, selection: asked }) =>
      Effect.succeed(
        readyAnswer(asked, amount, amount, {
          packageRevision: { reference: decodeRevision(pinnedPackage), setComposition: decodeRevision(pinnedSet) },
        }),
      ),
  };
};
const setAddition = Schema.decodeUnknownSync(CartAdditionSchema)({
  quantity: { amount: '1', unitRef },
  selection: packagedSetSelection(1, 5),
});

it.effect(
  'keeps a Set one purchase occurrence: the owners are asked about it once, with its pinned composition (#1948, #1953)',
  () =>
    Effect.gen(function* oneOccurrence() {
      const occurrences = projectedOf([], { additions: [setAddition], kind: 'ADD' });
      expect(occurrences).toHaveLength(1);
      const asked: Asked = [];
      const evaluation = yield* evaluate(occurrences, { ...recording(asked), catalog: pinnedSetCatalog() });
      expect(decideAdmission(evaluation, occurrences)).toEqual({ kind: 'ADMITTED' });
      expect(asked.map(({ name }) => name).toSorted((left, right) => left.localeCompare(right))).toEqual([
        'ASSORTMENT',
        'AVAILABILITY',
        'QUANTITY_RESOLUTION',
      ]);
      for (const { request } of asked) {
        // One line for the whole Set: no component becomes a sale line, and the pinned revisions travel with it.
        expect(request.occurrences).toHaveLength(1);
        expect(request.occurrences[0]?.selection.setComposition?.revision).toBe(5);
        expect(request.occurrences[0]?.selection.packageOption?.contentRevision.revision).toBe(1);
      }
      expect(evaluation.verdicts.filter(({ owner }) => owner === 'ASSORTMENT')).toEqual([
        current('ASSORTMENT', occurrences[0]?.occurrenceId),
      ]);
    }),
);

it.effect(
  'takes the Set outcome of Assortment as it is: a refusal refuses the add, an unproven constituent proves nothing (#1953)',
  () =>
    Effect.gen(function* setOutcomes() {
      const occurrences = projectedOf([], { additions: [setAddition], kind: 'ADD' });
      const id = occurrences[0]?.occurrenceId ?? '';
      const decide = (answer: CartOwnerVerdict) =>
        evaluate(occurrences, {
          assortment: { decide: () => Effect.succeed(answered([answer])) },
          catalog: pinnedSetCatalog(),
        }).pipe(Effect.map((evaluation) => decideAdmission(evaluation, occurrences)));
      expect(yield* decide(current('ASSORTMENT', id))).toEqual({ kind: 'ADMITTED' });
      expect(yield* decide(verdict('ASSORTMENT', id, 'REJECTED', 'NOT_PURCHASABLE'))).toMatchObject({
        kind: 'REJECTED',
        verdicts: [{ occurrenceId: id, outcome: 'REJECTED', owner: 'ASSORTMENT', reason: 'NOT_PURCHASABLE' }],
      });
      expect(yield* decide(verdict('ASSORTMENT', id, 'UNVERIFIABLE', 'EVIDENCE_INDETERMINATE'))).toMatchObject({
        kind: 'UNVERIFIABLE',
        verdicts: [{ occurrenceId: id, outcome: 'UNVERIFIABLE', owner: 'ASSORTMENT' }],
      });
    }),
);

it.effect(
  'marks a held Set that Assortment now refuses as a known refusal, keeps it, and keeps the others independent (#1953, #1952)',
  () =>
    Effect.gen(function* heldSetRefused() {
      const heldEntries = [held(1, '1', packagedSetSelection(1, 5)), held(2, '1')];
      const occurrences = retainedOf(heldEntries);
      const catalog = pinnedSetCatalog();
      const ports: PortOverrides = {
        assortment: {
          decide: (request) =>
            Effect.succeed(
              answered(
                request.occurrences.map(({ occurrenceId: id }) =>
                  id === occurrenceId(1)
                    ? verdict('ASSORTMENT', id, 'REJECTED', 'NOT_PURCHASABLE')
                    : verdict('ASSORTMENT', id, 'CURRENT'),
                ),
              ),
            ),
        },
        catalog: {
          prepare: (input) =>
            input.selection.setComposition === undefined
              ? Effect.succeed(readyAnswer(input.selection, input.amount))
              : catalog.prepare(input),
        },
      };
      const evaluation = yield* evaluate(occurrences, ports, 'ALL');
      const result = readiness(
        occurrences.map(({ occurrenceId: id }) => id),
        evaluation.verdicts,
      );
      expect(result.state).toBe('NOT_READY');
      expect(result.blockers).toEqual([
        {
          code: 'PURCHASE_ELIGIBILITY',
          occurrenceId: occurrenceId(1),
          outcome: 'REJECTED',
          owner: 'ASSORTMENT',
          reason: 'NOT_PURCHASABLE',
        },
      ]);
      // Nothing is removed or changed by the verdict: both held occurrences are still judged.
      expect(
        evaluation.verdicts.filter(({ owner }) => owner === 'AVAILABILITY').map(({ occurrenceId: id }) => id),
      ).toEqual([occurrenceId(1), occurrenceId(2)]);
    }),
);

it.effect('ignores a late answer that was given for an older occurrence of the same line (#1955)', () =>
  Effect.gen(function* lateAnswer() {
    const occurrences = projectedOf([held(1, '2')], {
      kind: 'CHANGE',
      occurrenceId: occurrenceId(1),
      quantity: { amount: '3', unitRef },
    });
    const newId = occurrences[0]?.occurrenceId ?? '';
    expect(newId).not.toBe(occurrenceId(1));
    // Availability answers CURRENT, but for the occurrence of the revision before the change.
    const evaluation = yield* evaluate(occurrences, {
      availability: { assess: () => Effect.succeed(answered([current('AVAILABILITY', occurrenceId(1))])) },
    });
    expect(decideAdmission(evaluation, occurrences)).toMatchObject({
      kind: 'UNVERIFIABLE',
      verdicts: [{ occurrenceId: newId, outcome: 'UNVERIFIABLE', owner: 'AVAILABILITY', reason: 'EVIDENCE_MISSING' }],
    });
  }),
);

it.effect('changes one input of shared evidence and only that blocker appears or goes away (#1956, #1955)', () =>
  Effect.gen(function* oneInput() {
    const occurrences = projectedOf([], { additions: [additionOf(1, '1')], kind: 'ADD' });
    const idList = occurrences.map(({ occurrenceId: id }) => id);
    const evaluation = yield* evaluate(occurrences);
    const base = evaluation.verdicts;
    expect(readiness(idList, base).state).toBe('READY');
    const without = (owner: CartOwnerVerdict['owner']) => base.filter((one) => one.owner !== owner);
    const id = idList[0] ?? '';
    // Two conditions unresolved at once: both are listed.
    const two = [
      ...without('TAX').filter((one) => one.owner !== 'AVAILABILITY'),
      verdict('AVAILABILITY', id, 'REJECTED', 'NOT_AVAILABLE'),
    ];
    const both = readiness(idList, two);
    expect(both.state).toBe('NOT_READY');
    expect(both.blockers.map(({ owner }) => owner ?? '').toSorted((left, right) => left.localeCompare(right))).toEqual([
      'AVAILABILITY',
      'TAX',
    ]);
    // The same evidence with the Availability input changed: that blocker goes, the Tax blocker stays.
    const resolved = readiness(idList, [
      ...without('TAX').filter((one) => one.owner !== 'AVAILABILITY'),
      current('AVAILABILITY', id),
    ]);
    expect(resolved.state).toBe('UNVERIFIABLE');
    expect(resolved.blockers.map(({ owner }) => owner)).toEqual(['TAX']);
    // With Tax proven as well, nothing blocks.
    expect(readiness(idList, [...without('TAX'), current('TAX')]).state).toBe('READY');
  }),
);

it.effect(
  'states readiness as a state and blockers of a closed vocabulary, and creates no lifecycle state or commitment (#1956)',
  () =>
    Effect.gen(function* onlyReadiness() {
      const occurrences = projectedOf([], { additions: [additionOf(1, '1')], kind: 'ADD' });
      const result = readiness(
        occurrences.map(({ occurrenceId: id }) => id),
        (yield* evaluate(occurrences)).verdicts,
      );
      expect(Object.keys(result).toSorted((left, right) => left.localeCompare(right))).toEqual([
        'blockers',
        'revision',
        'state',
      ]);
      expect(['READY', 'NOT_READY', 'UNVERIFIABLE']).toContain(result.state);
      const codes: readonly string[] = CartBlockerCodeSchema.literals;
      expect(codes.filter((code) => /APPROVAL|RESERV|COMMIT|ORDER|ACCEPT/u.test(code))).toEqual([]);
    }),
);

it.effect(
  'blocks a held Set whose pinned composition Catalog no longer confirms, and keeps it and the other lines (#1948, #1951)',
  () =>
    Effect.gen(function* changedComposition() {
      const heldEntries = [held(1, '1', packagedSetSelection(1, 5)), held(2, '1')];
      const occurrences = retainedOf(heldEntries);
      const selection = packagedSetSelection(1, 5);
      const pinnedPackage = selection.packageOption?.contentRevision;
      const pinnedSet = selection.setComposition;
      if (pinnedPackage === undefined || pinnedSet === undefined) {
        throw new Error('fixture must pin a package and a Set composition');
      }
      const catalogAt = (compositionRevision: number): NonNullable<PortOverrides['catalog']> => ({
        prepare: ({ amount, selection: asked }) =>
          Effect.succeed(
            asked.setComposition === undefined
              ? readyAnswer(asked, amount)
              : readyAnswer(asked, amount, amount, {
                  packageRevision: {
                    reference: decodeRevision(pinnedPackage),
                    setComposition: decodeRevision({ ...pinnedSet, revision: compositionRevision }),
                  },
                }),
          ),
      });
      const idList = occurrences.map(({ occurrenceId: id }) => id);
      // The composition the Set was pinned to is still the effective one (a future revision does not matter): ready.
      expect(readiness(idList, (yield* evaluate(occurrences, { catalog: catalogAt(5) }, 'ALL')).verdicts).state).toBe(
        'READY',
      );
      // Another composition revision is a material change: nothing proves the held Set, the Cart cannot continue, and
      // the held Set is not replaced by the newer composition.
      const changed = yield* evaluate(occurrences, { catalog: catalogAt(6) }, 'ALL');
      const result = readiness(idList, changed.verdicts);
      expect(result.state).toBe('UNVERIFIABLE');
      expect(result.blockers[0]).toMatchObject({
        code: 'SELECTION',
        occurrenceId: occurrenceId(1),
        outcome: 'UNVERIFIABLE',
        owner: 'CATALOG',
        reason: 'EVIDENCE_STALE',
      });

      expect(occurrences[0]?.selection.setComposition?.revision).toBe(5);
    }),
);

it.effect('shows a recovered owner as a new usable result and not as the fading of an error (#1955)', () =>
  Effect.gen(function* recovery() {
    const occurrences = retainedOf([held(1, '1')]);
    const idList = occurrences.map(({ occurrenceId: id }) => id);
    let outage = true;
    const ports: PortOverrides = {
      availability: {
        assess: (request) =>
          outage
            ? Effect.succeed({ status: 'UNAVAILABLE' } as const)
            : Effect.succeed(answered(request.occurrences.map(({ occurrenceId: id }) => current('AVAILABILITY', id)))),
      },
    };
    const during = readiness(idList, (yield* evaluate(occurrences, ports, 'ALL')).verdicts);
    // An outage is unverifiable, not a known shortage: nothing is refused and nothing is proven.
    expect(during.state).toBe('UNVERIFIABLE');
    expect(during.blockers).toMatchObject([
      { code: 'AVAILABILITY', outcome: 'UNVERIFIABLE', reason: 'OWNER_UNAVAILABLE' },
    ]);
    outage = false;
    // Ready again only because the owner answered CURRENT for these occurrences again.
    const { verdicts } = yield* evaluate(occurrences, ports, 'ALL');
    expect(verdicts).toContainEqual(current('AVAILABILITY', idList[0]));
    expect(readiness(idList, verdicts).state).toBe('READY');
  }),
);
